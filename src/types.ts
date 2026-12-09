/**
 * THE CONTRACT between the orchestrator core (src/core) and the UI (src/ui).
 *
 * The UI imports only from this file. Core may add to it, but must not change or remove
 * existing members without telling the UI side.
 */

export type SessionKind = "orchestrator" | "worker";

/** Raw, event-driven activity of a worker session. */
export type Activity = "starting" | "active" | "idle" | "waiting_input" | "exited";

/** What the dashboard shows. Derived: terminated > needs_input > stuck > working > idle > exited. */
export type DisplayStatus = "starting" | "working" | "needs_input" | "idle" | "exited" | "terminated" | "stuck";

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
	/** session_shutdown reason ("reload" | "quit" | "new" | "resume" | "fork"), "host_exited", or "chat_switch" (the orchestrator's own rollover / latest-chat switch). */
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
	/**
	 * Durable runtime: its unfinished run was stopped in the store (not resumed) because it was not being
	 * restored then; a restore continues it with the continuation message, like a classic worker.
	 */
	held?: boolean;
}

/** CI roll-up of a PR's current head: "none" = no checks reported. */
export type CiState = "none" | "pending" | "passing" | "failing";
export type Mergeability = "mergeable" | "conflicting" | "unknown";
export type ReviewDecision = "approved" | "changes_requested" | "review_required" | "none";

/** A worker's pull request as last observed with gh. */
export interface PullRequestInfo {
	number: number;
	url: string;
	title?: string;
	state: "open" | "merged" | "closed";
	draft: boolean;
	headSha: string;
	baseBranch?: string;
	ci: CiState;
	mergeable: Mergeability;
	/** The base branch has commits the PR head does not. */
	behindBase: boolean;
	reviewDecision: ReviewDecision;
	/** When this was last observed (ms). */
	observedAt: number;
	/** Verdict of the automatic reviewer on `head` (written by the reviewer, read by the merge gate). */
	autoReview?: { head: string; verdict: "pending" | "approved" | "changes_requested" | "failed"; summary?: string; at: number };
	/** Merge gate for the exact head `head`: ready when `reasons` is empty (see src/core/merge-gate.ts). */
	gate?: { head: string; ready: boolean; reasons: string[]; at: number };
}

/** The automatic reviewer's state for one PR head: pending while a review runs, then its verdict (or failed). */
export type AutoReviewState = NonNullable<PullRequestInfo["autoReview"]>;

/** Automatic reviewer bookkeeping for the worker's PR (core-internal; reset when the PR url changes). */
export interface AutoReviewBook {
	url: string;
	/** Reviews that reached a verdict on this PR (the round cap counts these). */
	rounds: number;
	/** The orchestrator was told the round cap was hit. */
	capReported?: boolean;
	/** Failed automatic attempts on head `failedHead` (retried up to a limit). */
	failedHead?: string;
	failures?: number;
	/** Findings not delivered yet (the worker could not take them), for head `heldHead`. */
	held?: string;
	heldHead?: string;
	/** Session file of the latest reviewer session (its transcript). */
	sessionFile?: string;
}

/**
 * Dedup state of the PR feedback loop (CI / conflict / behind-base nudges and orchestrator notices),
 * persisted with the session so it survives a pi restart. Reset when the worker's PR url changes.
 */
export interface PrFeedbackState {
	url: string;
	/** Last PR state the orchestrator was told about. */
	notifiedState?: PullRequestInfo["state"];
	/** Head sha the orchestrator was last told CI passed on. */
	greenSha?: string;
	/** Cheap signature of the failing checks (name + head + status + url) last handled. */
	ciProbe?: string;
	/** Full signature (with log tails) of the last CI nudge sent. */
	ciSig?: string;
	/** Repair nudges (CI, conflict, review) sent for this PR: the shared repair budget. Reset when CI turns green on a new head. */
	repairs?: number;
	/** The "repair budget spent" stuck report was delivered. */
	repairBudgetReported?: boolean;
	/** Ids of review comments and changes-requested reviews already sent to the worker (bounded). */
	reviewSent?: string[];
	/** Head sha the orchestrator was last told the PR is ready to merge on. */
	readySha?: string;
	/** The current head and when it was first seen (start of the CI grace period). */
	headSeen?: { sha: string; at: number };
	/** Head sha an automatic merge was attempted on (one attempt per head). */
	autoMergeSha?: string;
	/** A merge-conflict nudge was sent and not re-armed yet. */
	conflictSent?: boolean;
	/** Base-branch head sha the last behind-base nudge was sent for. */
	behindBaseSha?: string;
	/** Cache for the behind-base comparison: "<baseSha>..<headSha>" → commits behind. */
	behindKey?: string;
	behindBy?: number;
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
	/** Base branch the worker's PR targets (e.g. "main"). */
	base?: string;
	/** The worker pushes its branch and opens a PR when done. Undefined = false (older records). */
	publish?: boolean;
	/** The worker's pull request, once one is seen for its branch. */
	pr?: PullRequestInfo;
	/** PR feedback-loop dedup state (core-internal; the UI can ignore it). */
	prFeedback?: PrFeedbackState;
	/** Automatic reviewer bookkeeping (core-internal; the UI reads pr.autoReview instead). */
	autoReviewBook?: AutoReviewBook;
	/**
	 * How the worker runs: "durable" (pi-durable, SQLite store) or "classic" (in-process pi
	 * AgentSession with a session file). Undefined = classic (records from before the durable runtime).
	 */
	runtime?: WorkerRuntime;
	/** Durable runtime: the worker's conversation id in the repository's SQLite store. */
	durableConversationId?: number;
	/** Durable runtime: how many times the worker's context was rolled over to a handoff note. */
	rollovers?: number;
	/** Context window use as last reported by the worker's session (absent until known). */
	context?: ContextUsage;
	/** Durable runtime: its automatic rollover keeps failing (backoff state); absent when fine. */
	rolloverRetry?: RetryState;
	/** When the orchestrator (or a peer) last gave it work; a done / needs_input report after this settles it. */
	workAt?: number;
	/** Stuck / idle detection: the current episode (nudged, then flagged); cleared by progress, a report or new work. */
	stuck?: StuckState;
	/** The GitHub issue this worker was spawned for by issue intake (never spawned twice per issue). */
	issue?: IssueLink;
}

/**
 * A worker that made no progress (no model output, tool call or report) for the stuckAfter time while
 * running, or that sat idle that long without reporting done / needs_input after it was given work.
 * It is sent one nudge asking for a status report; if nothing changes for another stuckAfter, it is
 * flagged (shown as "stuck") and the orchestrator gets one stuck report.
 */
export interface StuckState {
	reason: "no_progress" | "idle_unreported";
	/** When the nudge was sent (the episode started). */
	nudgedAt: number;
	/** When it was flagged and reported to the orchestrator. */
	flaggedAt?: number;
}

/** A same-repository GitHub issue a worker works on. */
export interface IssueLink {
	number: number;
	url: string;
}

/** A chat within this many percentage points of rolloverAt is shown (and noticed) as close to it. */
export const CONTEXT_WARN_POINTS = 10;

/** How full a session's context window is. */
export interface ContextUsage {
	tokens: number;
	/** The model's context window in tokens. */
	window: number;
	/** tokens / window, 0..100 (rounded). */
	percent: number;
	at: number;
}

export type WorkerRuntime = "durable" | "classic";

/** Backoff of an automatic action that failed (a rollover); see core/retry.ts. */
export interface RetryState {
	/** Consecutive failed attempts. */
	failures: number;
	/** No automatic attempt before this time (ms epoch). */
	retryAt?: number;
	/** The cap was reached: only a manual retry tries again. */
	gaveUp?: boolean;
	/** The last error. */
	error?: string;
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
	/** Context percentage at which a chat rolls over to a handoff note (setting rolloverAt); absent = unknown. */
	readonly rolloverAt?: number;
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
