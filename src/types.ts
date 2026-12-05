/**
 * THE CONTRACT between the orchestrator core (src/core) and the UI (src/ui).
 *
 * The UI imports only from this file. Core may add to it, but must not change or remove
 * existing members without telling the UI side.
 */

export type SessionKind = "orchestrator" | "worker";

/** Raw, event-driven activity of a worker session. */
export type Activity = "starting" | "active" | "idle" | "waiting_input" | "exited";

/** What the dashboard shows. Derived: terminated > needs_input > working > idle > exited. */
export type DisplayStatus = "starting" | "working" | "needs_input" | "idle" | "exited" | "terminated";

export type ReportKind = "checkpoint" | "needs_input" | "stuck" | "done";

export interface SessionReport {
	kind: ReportKind;
	note: string;
	at: number;
}

/**
 * Set on a worker that was running when the host pi session shut down (/reload, quit, session
 * switch) or when the pi process that ran it died. Such a worker is restored automatically.
 * Never set for a worker that was killed or that was not running. Cleared once a restore starts.
 */
export interface InterruptedState {
	at: number;
	/** session_shutdown reason ("reload" | "quit" | "new" | "resume" | "fork"), or "host_exited". */
	reason: string;
	/** It was running a turn or had queued messages when it was stopped. */
	midTurn: boolean;
	/**
	 * Messages that were queued for it and not yet delivered, in delivery order: who sent each
	 * (as Orchestrator.queued shows it) plus `wire`, the text exactly as the worker gets it.
	 */
	queued: Array<QueuedMessage & { wire: string }>;
	/** It had asked for input (needs_input / stuck) and was waiting: it comes back that way. */
	waitingInput?: boolean;
}

export interface SessionRecord {
	/** "<prefix>-<n>", per-project counter; prefix = first 12 chars of the repo name. */
	id: string;
	/** 1-based dashboard slot, stable while the session is live. 0 once terminated. */
	index: number;
	/** Display label, <= 100 chars. */
	name: string;
	kind: SessionKind;
	branch: string;
	worktreePath: string;
	/** "provider/id" */
	model: string;
	/** Initial task. */
	prompt: string;
	activity: Activity;
	terminated: boolean;
	status: DisplayStatus;
	lastReport?: SessionReport;
	lastActivityAt: number;
	createdAt: number;
	/** Worker session file, used by restore. */
	sessionFile?: string;
	/** Transcript events since the user last viewed this session. */
	unread: number;
	/** Stopped by a host shutdown; pending automatic restore. */
	interrupted?: InterruptedState;
	/** Why the last automatic restore of this worker failed (cleared by a successful restore). */
	restoreError?: string;
}

/** One rendered line-group in the session view. */
export interface TranscriptItem {
	role: "user" | "assistant" | "tool" | "system";
	text: string;
	toolName?: string;
	isError?: boolean;
	at: number;
	/** True while an assistant message or tool call is still streaming / running. */
	streaming?: boolean;
}

/**
 * A message handed to a busy worker that it has not received yet (pi queued it as a follow-up).
 * It leaves the queue when the worker receives it (it then appears in the transcript as a user item),
 * or when the queue is cleared (abort) or the worker stops (kill / exit).
 */
export interface QueuedMessage {
	/** The message as its sender wrote it (without the `[from <id>]` frame). */
	text: string;
	/** Who sent it: the human in a session view, the orchestrator, or another worker. */
	from: "user" | "orchestrator" | "worker";
	/** Sending session id when `from` is not "user". */
	fromId?: string;
	/** When it was queued (ms epoch). */
	at: number;
}

/**
 * Change notification.
 * - "sessions": the session list or any record changed (status, report, unread, name...),
 *   and also when orchestrator mode is switched on or off.
 * - "transcript": the transcript of session `id` changed, or its queued messages did.
 */
export interface OrchestratorChange {
	type: "sessions" | "transcript";
	id?: string;
}

/** Facade exported by core: the ONLY thing src/ui imports (besides pi itself). */
export interface Orchestrator {
	/** Is /orchestrator mode on. */
	readonly active: boolean;
	/** Live sessions sorted by index; terminated ones are appended when includeTerminated. */
	list(opts?: { includeTerminated?: boolean }): SessionRecord[];
	get(id: string): SessionRecord | undefined;
	/** Live session in dashboard slot n (1-based). */
	byIndex(n: number): SessionRecord | undefined;
	transcript(id: string): readonly TranscriptItem[];
	/** Messages queued for worker `id` and not yet delivered, oldest first (empty when none). */
	queued(id: string): readonly QueuedMessage[];
	/**
	 * Synchronously take every queued message out of worker `id`'s queue (pi's clearQueue) and return them,
	 * oldest first, so the caller can put them back in front of the human. The session view does this right
	 * before abort, as pi's escape does; the caller owns the returned messages from then on.
	 */
	takeQueued(id: string): readonly QueuedMessage[];
	/** Returns an unsubscribe function. */
	onChange(listener: (e: OrchestratorChange) => void): () => void;
	/** The human typing in a session view: delivered unframed; queued as a follow-up if busy. */
	sendFromUser(id: string, text: string): Promise<void>;
	/** Abort the worker's current turn (no-op when idle). Leaves the queue alone; see takeQueued. */
	abort(id: string): Promise<void>;
	/** Reset the unread counter. */
	markViewed(id: string): void;
	/** Abort + dispose, remove a clean worktree, keep the branch, mark terminated. */
	kill(id: string): Promise<{ worktreePreserved: boolean }>;
}
