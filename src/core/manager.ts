/**
 * Worker lifecycle and messaging: spawn / send / report / kill / restore / cleanup / rename.
 * Implements the Orchestrator facade the UI consumes. Knows nothing about pi's UI.
 */
import { existsSync } from "node:fs";
import type { InterruptedState, Orchestrator, PullRequestInfo, OrchestratorChange, QueuedMessage, ReportKind, SessionRecord, TranscriptItem, WorkerRuntime } from "../types.ts";
import type { SessionHost, StartOptions, WorkerEvent, WorkerHandle } from "./host.ts";
import type { Inbox, InboxEntry } from "./inbox.ts";
import { type GhClient, type MergeMethod, pickPr, toPrInfo } from "./gh.ts";
import { REVIEW_ROUNDS_DEFAULT } from "./auto-review.ts";
import { autoReviewReason, CI_GRACE_SEC, computeGate, type Gate } from "./merge-gate.ts";
import { type PrObserverTarget, prIdentity } from "./pr-observer.ts";
import { continuationMessage, interruptionCause, OWN_SWITCH, workerPrompt } from "./prompts.ts";
import { type Registry, ROLLOVER_MAX, ROLLOVER_MIN, ROLLOVER_WARN_POINTS, validateName } from "./registry.ts";
import { Transcript, truncate } from "./transcript.ts";
import * as wt from "./worktree.ts";

export const REPORT_NOTE_MAX = 1000;
const IDLE_TEXT_MAX = 600;
/** Bound on messages handed to a worker whose delivery has not been seen yet (attribution only). */
const OUTBOX_MAX = 100;

export interface SpawnOptions {
	name: string;
	prompt: string;
	model?: string;
	branch?: string;
	base?: string;
	/** Push the branch and open a PR when done. Default: deps.publishDefault(). */
	publish?: boolean;
	/** Issue intake: the GitHub issue this worker is for (persisted on the record). */
	issue?: import("../types.ts").IssueLink;
}

/** Prefix of PR feedback-loop messages to workers (CI failures, conflicts, base updates). */
export const SYSTEM_FRAME = "[from orchestrator system]";

export interface ManagerDeps {
	registry: Registry;
	host: SessionHost;
	inbox: Inbox;
	/** Worker tool set, bound to a worker id. */
	workerTools: (id: string) => StartOptions["tools"];
	/** Orchestrator's current model as "provider/id". */
	defaultModel: () => string | undefined;
	/** Workers restored at the same time by autoRestore (default 2). */
	restoreConcurrency?: number;
	/** Pause after a worker is restored with work to continue, before its slot takes the next one (default 1000 ms). */
	restoreStaggerMs?: number;
	/** Publishing default for new workers: GitHub origin + authenticated gh. Default false. */
	publishDefault?: () => Promise<boolean>;
	/**
	 * Durable runtime host (pi-durable over SQLite). Workers whose record says "durable" run on it;
	 * absent = every worker runs on `host` (classic).
	 */
	durableHost?: SessionHost & {
		unavailable?(): Promise<string | undefined>;
		/** Stop the durable work of a worker that has no live handle; returns what was queued for it. */
		release?(conversationId: number): Promise<string[]>;
	};
	/** A notice for the human (e.g. the durable runtime is unavailable and a worker falls back). */
	notice?: (text: string, level: "info" | "warning" | "error") => void;
	/** GitHub access for merging (orch_merge, autoMerge); absent = merging is unavailable. */
	gh?: GhClient;
}

/** Outcome of a merge (orch_merge or autoMerge). */
export interface MergeOutcome {
	id: string;
	number: number;
	url: string;
	head: string;
	method: MergeMethod;
	worktreeRemoved: boolean;
	branchDeleted: boolean;
	/** Why the worktree or branch was kept, if it was. */
	kept?: string;
	/** The PR was merged but terminating the worker or removing its worktree failed. */
	cleanupError?: string;
	/** One line for the orchestrator. */
	text: string;
}

/** Outcome of one automatic restore pass. */
export interface AutoRestoreSummary {
	/** "reload" | "restart" | "session switch" */
	cause: string;
	continuing: string[];
	idle: string[];
	failed: Array<{ id: string; error: string }>;
	/** One line for the human and the orchestrator inbox. */
	text: string;
}

/** Who started a worker turn. "system" = the PR feedback loop (its idle notes do not wake the orchestrator). */
type TurnSource = "orchestrator" | "peer" | "user" | "system";

/** A message as handed to the host (`wire`, framed) and as shown to the human (`msg`). */
interface Sent {
	wire: string;
	msg: QueuedMessage;
}

interface Live {
	handle?: WorkerHandle;
	transcript: Transcript;
	/** A report was filed since the last prompt reached the worker. */
	reported: boolean;
	/** Who started the current work, undefined when nothing was delivered since the last settle. */
	source?: TurnSource;
	/** Handed to the host and not yet seen arriving at the worker; used to attribute queue entries. */
	outbox: Sent[];
	/** Mirror of the worker session's pending queue (from pi's queue_update), in delivery order. */
	queued: Sent[];
	/** The near-rollover warning was shown for the current context (re-armed when usage drops). */
	warned?: boolean;
}

export class Manager implements Orchestrator, PrObserverTarget {
	active = false;
	private workers = new Map<string, Live>();
	private listeners = new Set<(e: OrchestratorChange) => void>();
	/** Workers whose (auto or manual) restore is in progress. */
	private restoringIds = new Set<string>();
	/** The next shutdown is the orchestrator's own chat switch (rollover, latest chat). */
	private ownSwitch = false;
	/** Workers being killed: their durable work must not resume if the store opens meanwhile. */
	private killing = new Set<string>();
	private restoring: Promise<AutoRestoreSummary | undefined> | undefined;
	/** shutdown() started: no new restores; pending stagger pauses end now. */
	private closing = false;
	private wakeSleepers = new Set<() => void>();
	/** Workers whose PR is being merged by this process (merge + cleanup). */
	private merging = new Set<string>();

	private readonly d: ManagerDeps;

	constructor(d: ManagerDeps) {
		this.d = d;
		d.registry.onChange((id) => this.emit({ type: "sessions", id }));
	}

	get registry(): Registry {
		return this.d.registry;
	}

	get orchestratorId(): string {
		return this.d.registry.orchestratorId;
	}

	get repoRoot(): string {
		return this.d.registry.repoRoot;
	}

	// ---- Orchestrator facade ------------------------------------------------------------------

	setActive(on: boolean): void {
		this.active = on;
		this.emit({ type: "sessions" });
	}

	list(opts?: { includeTerminated?: boolean }): SessionRecord[] {
		const live = this.d.registry.live();
		if (!opts?.includeTerminated) return live;
		return [...live, ...this.d.registry.all().filter((r) => r.terminated)];
	}

	get(id: string): SessionRecord | undefined {
		return this.d.registry.get(id);
	}

	byIndex(n: number): SessionRecord | undefined {
		return this.d.registry.live().find((r) => r.index === n);
	}

	transcript(id: string): readonly TranscriptItem[] {
		return this.workers.get(id)?.transcript.items ?? [];
	}

	queued(id: string): readonly QueuedMessage[] {
		return this.workers.get(id)?.queued.map((q) => q.msg) ?? [];
	}

	onChange(listener: (e: OrchestratorChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async sendFromUser(id: string, text: string): Promise<void> {
		this.ensureOwner();
		this.deliver(id, text, "user", { text, from: "user", at: Date.now() });
	}

	takeQueued(id: string): readonly QueuedMessage[] {
		const live = this.workers.get(id);
		const handle = live?.handle;
		if (!live || !handle) return [];
		const pending = [...live.queued];
		const cleared = handle.clearQueue().map((wire) => takeSent(pending, wire)?.msg ?? userMsg(wire));
		for (const m of cleared) {
			const i = live.outbox.findIndex((s) => s.msg === m);
			if (i !== -1) live.outbox.splice(i, 1);
		}
		this.setQueued(id, live, []);
		return cleared;
	}

	async abort(id: string): Promise<void> {
		await this.workers.get(id)?.handle?.abort();
	}

	markViewed(id: string): void {
		const r = this.get(id);
		if (r?.unread) this.d.registry.update(id, { unread: 0 }, { lazy: true });
	}

	// ---- lifecycle ----------------------------------------------------------------------------

	/** Claim (or confirm) this process as the repo's orchestrator; throws if another live pi process is. */
	claim(sessionFile?: string): void {
		const other = this.d.registry.claim(sessionFile);
		if (other !== undefined) throw new Error(`another pi process (pid ${other}) is the orchestrator for this repository`);
	}

	private ensureOwner(): void {
		if (!this.d.registry.isOwner()) this.claim();
	}

	/** Does this process run any worker session right now? */
	hasRunningWorkers(): boolean {
		return [...this.workers.values()].some((w) => w.handle);
	}

	async spawn(opts: SpawnOptions): Promise<SessionRecord> {
		const name = validateName(opts.name);
		if (!opts.prompt?.trim()) throw new Error("prompt is required");
		for (const [key, v] of [["branch", opts.branch], ["base", opts.base]] as const)
			if (v !== undefined && (!v.trim() || v.startsWith("-"))) throw new Error(`${key} must be a ref name and must not start with "-"`);
		const model = opts.model ?? this.d.defaultModel();
		if (!model) throw new Error("no model: pass model or select one in pi first");
		this.ensureOwner();
		const runtime = await this.spawnRuntime();
		await this.hostFor(runtime).checkModel?.(model); // fail before anything is created
		const reg = this.d.registry;
		const id = reg.nextId();
		const branch = opts.branch ?? `orch/${id}`;
		const worktreePath = reg.worktreePath(id);
		const newBranch = !(await wt.branchExists(reg.repoRoot, branch));
		const startPoint = opts.base ?? (await wt.defaultBase(reg.repoRoot));
		const publish = opts.publish ?? ((await this.d.publishDefault?.().catch(() => false)) || false);
		await wt.createWorktree(reg.repoRoot, worktreePath, branch, startPoint);
		const now = Date.now();
		reg.add({
			id,
			index: reg.nextIndex(),
			name,
			kind: "worker",
			branch,
			worktreePath,
			model,
			prompt: opts.prompt,
			activity: "starting",
			terminated: false,
			lastActivityAt: now,
			createdAt: now,
			unread: 0,
			base: await wt.prBaseFor(reg.repoRoot, startPoint),
			publish,
			runtime,
			...(opts.issue ? { issue: opts.issue } : {}),
		});
		try {
			await this.startSession(id);
		} catch (err) {
			// roll back: the session never ran, so the worktree is clean and a new branch has no work
			const kept = await this.keepReason(reg.get(id)!);
			if (!kept) {
				await wt.removeWorktree(reg.repoRoot, worktreePath).catch(() => {});
				if (newBranch) await wt.deleteBranch(reg.repoRoot, branch).catch(() => {});
			}
			// a worker that never started does not hold its issue (intake may spawn for it again)
			reg.update(id, { terminated: true, activity: "exited", index: 0, issue: undefined });
			throw err;
		}
		this.deliver(id, opts.prompt, "orchestrator", { text: opts.prompt, from: "orchestrator", fromId: this.orchestratorId, at: Date.now() });
		return reg.get(id)!;
	}

	/** Framed message from another session (orchestrator or worker) to a worker or the orchestrator. */
	async send(from: string, to: string, message: string): Promise<void> {
		if (!message.trim()) throw new Error("message is required");
		if (to === this.orchestratorId || to === "orchestrator") {
			if (from === this.orchestratorId) throw new Error("cannot send a message to yourself");
			const sender = this.get(from);
			const live = this.workers.get(from);
			if (live) live.reported = true; // the worker spoke up: no synthetic idle report needed
			this.d.inbox.add({ kind: "message", from, name: sender?.name ?? from, text: message, trigger: true });
			return;
		}
		if (to === from) throw new Error("cannot send a message to yourself");
		this.ensureOwner();
		const fromOrch = from === this.orchestratorId;
		this.deliver(to, `[from ${from}] ${message}`, fromOrch ? "orchestrator" : "peer", {
			text: message,
			from: fromOrch ? "orchestrator" : "worker",
			fromId: from,
			at: Date.now(),
		});
	}

	report(id: string, kind: ReportKind, note: string): void {
		const r = this.mustGet(id);
		if (note.length > REPORT_NOTE_MAX) throw new Error(`note must be ${REPORT_NOTE_MAX} characters or fewer (got ${note.length})`);
		const live = this.workers.get(id);
		if (live) live.reported = true;
		const sticky = kind === "needs_input" || kind === "stuck";
		this.d.registry.update(id, {
			lastReport: { kind, note, at: Date.now() },
			lastActivityAt: Date.now(),
			...(sticky ? { activity: "waiting_input" as const } : {}),
		});
		this.d.inbox.add({ kind, from: id, name: r.name, text: note, trigger: kind !== "checkpoint" });
	}

	async kill(id: string): Promise<{ worktreePreserved: boolean; reason?: string }> {
		const r = this.mustGet(id);
		this.ensureOwner();
		this.killing.add(id);
		try {
			await this.stopSession(id);
			// detached durable worker (interrupted, restore failed, not restored yet): its run is still
			// in the store, and would resume the next time the store opens
			await this.releaseDurable(r);
		} finally {
			this.killing.delete(id);
		}
		let worktreePreserved = false;
		let reason: string | undefined;
		if (r.terminated) {
			worktreePreserved = wt.worktreeExists(r.worktreePath);
			reason = "already terminated";
		} else {
			reason = await this.keepReason(r);
			worktreePreserved = reason !== undefined;
			if (!worktreePreserved) await wt.removeWorktree(this.d.registry.repoRoot, r.worktreePath);
		}
		this.d.registry.update(id, {
			terminated: true,
			activity: "exited",
			index: 0,
			lastActivityAt: Date.now(),
			interrupted: undefined,
			restoreError: undefined,
		});
		return { worktreePreserved, reason };
	}

	/**
	 * Restore by hand (orch_restore): re-creates a missing worktree from the branch. A worker that
	 * was interrupted mid-turn continues as it would after an automatic restore.
	 */
	async restore(id: string): Promise<SessionRecord> {
		const r = this.mustGet(id);
		if (this.workers.get(id)?.handle) throw new Error(`${id} is already running`);
		if (this.restoringIds.has(id)) throw new Error(`${id} is already being restored`);
		this.ensureOwner();
		this.restoringIds.add(id);
		try {
			return await this.restoreByHand(r);
		} finally {
			this.restoringIds.delete(id);
		}
	}

	private async restoreByHand(r: SessionRecord): Promise<SessionRecord> {
		const id = r.id;
		await this.hostFor(r.runtime).checkModel?.(r.model);
		const reg = this.d.registry;
		const interrupted = r.interrupted;
		const before = { terminated: r.terminated, activity: r.activity, index: r.index, sessionFile: r.sessionFile, interrupted, restoreError: r.restoreError };
		if (!wt.worktreeExists(r.worktreePath)) {
			if (!(await wt.branchExists(reg.repoRoot, r.branch))) throw new Error(`branch ${r.branch} no longer exists; cannot restore ${id}`);
			await wt.createWorktree(reg.repoRoot, r.worktreePath, r.branch);
		}
		const resume = hasSession(r);
		reg.update(id, {
			terminated: false,
			activity: "starting",
			index: r.terminated || !r.index ? reg.nextIndex() : r.index,
			lastActivityAt: Date.now(),
			interrupted: undefined,
			restoreError: undefined,
			...(resume ? {} : { sessionFile: undefined }),
		});
		try {
			await this.startSession(id);
		} catch (err) {
			reg.update(id, { ...before, activity: before.terminated ? "exited" : before.activity, index: before.terminated ? 0 : before.index });
			throw err;
		}
		if (interrupted?.midTurn) this.continueWork(id, interrupted, resume);
		else if (!resume) this.deliver(id, r.prompt, "orchestrator", this.fromOrchestrator(r.prompt));
		return reg.get(id)!;
	}

	/**
	 * Bring back, without being asked, every worker a host shutdown interrupted (see InterruptedState).
	 * Only in the process that owns the repo and only when the autoRestore setting is on. Each
	 * interruption gets one attempt: the marker is removed before the attempt. A failure puts it
	 * back together with restoreError, which keeps it out of later passes (reported once) while
	 * orch_restore can still continue the work. Workers killed during the pass are skipped. Worktrees
	 * are never created or removed here. Concurrent calls share one pass.
	 */
	autoRestore(): Promise<AutoRestoreSummary | undefined> {
		if (this.restoring) return this.restoring;
		const reg = this.d.registry;
		if (this.closing || !reg.isOwner()) return Promise.resolve(undefined);
		// autoRestore off still restores what the orchestrator's own chat switch stopped
		const wanted = (i: InterruptedState) => reg.settings.autoRestore || i.reason === OWN_SWITCH;
		const jobs = reg
			.live()
			.filter((r) => r.interrupted && wanted(r.interrupted) && !r.restoreError && !this.workers.get(r.id)?.handle && !this.restoringIds.has(r.id))
			.map((r) => ({ id: r.id, intr: r.interrupted as InterruptedState }));
		if (!jobs.length) return Promise.resolve(undefined);
		for (const j of jobs) this.restoringIds.add(j.id);
		const run = this.runRestores(jobs).finally(() => {
			this.restoring = undefined;
		});
		this.restoring = run;
		return run;
	}

	/**
	 * When the durable store opens: may this conversation's unfinished work resume? Only for a worker
	 * that runs here or is being (or will be automatically) restored; a killed or unknown worker's work
	 * is dropped, and the rest is held until the worker is restored.
	 */
	admitDurable(conversationId: number): "run" | "hold" | "drop" {
		const r = this.d.registry.all().find((x) => x.runtime === "durable" && x.durableConversationId === conversationId);
		if (!r || r.terminated || this.killing.has(r.id)) return "drop";
		if (this.workers.get(r.id)?.handle || this.restoringIds.has(r.id)) return "run";
		if (
			r.interrupted &&
			!r.restoreError &&
			!r.interrupted.held &&
			(this.d.registry.settings.autoRestore || r.interrupted.reason === OWN_SWITCH) &&
			!this.closing
		)
			return "run";
		return "hold";
	}

	/** Durable work stopped when the store opened: keep what was queued, so a restore re-delivers it. */
	heldDurable(held: Array<{ conversationId: number; admission: "hold" | "drop"; hadRun: boolean; queued: string[] }>): void {
		for (const h of held) {
			if (h.admission !== "hold") continue;
			const r = this.d.registry.all().find((x) => x.runtime === "durable" && x.durableConversationId === h.conversationId);
			if (!r || r.terminated) continue;
			this.keepHeld(r, h.queued, h.hadRun);
		}
	}

	/** Mark a durable worker's stopped work as interrupted (held), with the withdrawn messages queued. */
	private keepHeld(r: SessionRecord, wires: string[], hadRun: boolean, base?: InterruptedState): void {
		const prev = base ?? r.interrupted;
		const queued = wires.map((wire) => ({ ...wireMsg(wire, this.orchestratorId), wire }));
		this.d.registry.update(r.id, {
			interrupted: {
				at: prev?.at ?? Date.now(),
				reason: prev?.reason ?? "host_exited",
				midTurn: hadRun || queued.length > 0 || !!prev?.midTurn,
				queued: [...(prev?.queued ?? []), ...queued],
				waitingInput: !!prev?.waitingInput,
				held: true,
			},
		});
	}

	/** Stop a detached durable worker's work in the store (no live handle); returns the withdrawn messages. */
	private async releaseDurable(r: SessionRecord): Promise<string[]> {
		if (r.runtime !== "durable" || r.durableConversationId === undefined || this.workers.get(r.id)?.handle) return [];
		if (!this.d.durableHost?.release) return [];
		try {
			return await this.d.durableHost.release(r.durableConversationId);
		} catch (err) {
			this.d.notice?.(`orchestrator: could not stop the durable run of ${r.id}: ${(err as Error).message}`, "warning");
			return [];
		}
	}

	/** The orchestrator is about to replace its pi session itself (true), or that was cancelled (false). */
	markOwnSwitch(on: boolean): void {
		this.ownSwitch = on;
	}

	/** Change the autoRestore setting (persisted with the registry). */
	setAutoRestore(on: boolean): void {
		this.ensureOwner();
		this.d.registry.setSettings({ autoRestore: on });
	}

	rename(id: string, name: string): SessionRecord {
		this.mustGet(id);
		const n = validateName(name);
		this.ensureOwner();
		return this.d.registry.update(id, { name: n });
	}

	/** Remove worktrees of terminated sessions; dirty or shared ones are skipped with a reason. */
	async cleanup(dryRun = false): Promise<{ removed: string[]; skipped: Array<{ id: string; reason: string }> }> {
		const removed: string[] = [];
		const skipped: Array<{ id: string; reason: string }> = [];
		if (!dryRun) this.ensureOwner();
		for (const r of this.d.registry.all()) {
			if (!r.terminated || !wt.worktreeExists(r.worktreePath)) continue;
			const reason = await this.keepReason(r);
			if (reason) {
				skipped.push({ id: r.id, reason });
				continue;
			}
			if (!dryRun) await wt.removeWorktree(this.d.registry.repoRoot, r.worktreePath);
			removed.push(r.id);
		}
		return { removed, skipped };
	}

	/** Record + recent transcript + git status, for orch_get. */
	async describe(id: string, lastN = 20): Promise<{ record: SessionRecord; transcript: TranscriptItem[]; gitStatus: string }> {
		const record = this.mustGet(id);
		return {
			record,
			transcript: this.transcript(id).slice(-lastN),
			gitStatus: await wt.statusShort(record.worktreePath).catch((e: Error) => e.message),
		};
	}

	/** Pending inbox entries for the orchestrator turn that is starting. */
	takeInbox(): ReturnType<Inbox["takeForTurn"]> {
		return this.d.inbox.takeForTurn();
	}

	/** The orchestrator settled: deliver whatever waited for it. */
	inboxSettled(): void {
		this.d.inbox.onSettled();
	}

	/**
	 * The host pi session is going away (reason = pi's session_shutdown reason): mark every running
	 * worker interrupted, with whether it was mid-turn and what was queued for it, then abort and
	 * dispose it. Written to disk before anything is disposed. Never removes worktrees.
	 */
	async shutdown(reason = "quit"): Promise<void> {
		this.closing = true;
		// our own session switch: the workers come back in the new chat whatever autoRestore says
		if (this.ownSwitch) reason = OWN_SWITCH;
		for (const wake of this.wakeSleepers) wake();
		await this.restoring?.catch(() => {});
		const reg = this.d.registry;
		const at = Date.now();
		for (const [id, live] of this.workers) {
			const h = live.handle;
			const r = this.get(id);
			if (!h || !r || r.terminated) continue;
			const busy = h.isBusy();
			let queued: InterruptedState["queued"] = [];
			try {
				// classic: taken out (with who sent each) so nothing queued runs after the abort below;
				// durable: the queue stays in the store and is delivered when the run resumes, except
				// messages held in memory during a rollover, which are kept here
				queued = h.durable ? this.takeHeldWire(id) : this.takeQueuedWire(id);
			} catch {}
			const prev = r.interrupted; // set when a restore was cut short by this shutdown
			reg.update(id, {
				interrupted: {
					at,
					reason,
					midTurn: busy || queued.length > 0 || !!prev?.midTurn,
					queued: [...(prev?.queued ?? []), ...queued],
					waitingInput: r.activity === "waiting_input" || !!prev?.waitingInput,
				},
			});
		}
		reg.flush();
		// durable workers are detached, not aborted: their run goes on from the store next time
		await Promise.all([...this.workers.keys()].map((id) => this.stopSession(id, { detach: true })));
		reg.flush();
	}

	/** Runtime of a new worker: the setting, unless the durable runtime is unavailable here. */
	private async spawnRuntime(): Promise<WorkerRuntime> {
		const want = this.d.registry.settings.runtime ?? "durable";
		if (want !== "durable" || !this.d.durableHost) return "classic";
		const why = await this.d.durableHost.unavailable?.().catch((e: Error) => e.message);
		if (!why) return "durable";
		this.d.notice?.(`orchestrator: durable runtime unavailable (${why}); the worker runs on the classic runtime`, "warning");
		return "classic";
	}

	/** Context percentage at which chats roll over (setting). */
	get rolloverAt(): number {
		return this.d.registry.settings.rolloverAt ?? 70;
	}

	/** Change the rollover point, in percent of the context window (persisted with the registry). */
	setRolloverAt(percent: number): void {
		if (!Number.isInteger(percent) || percent < ROLLOVER_MIN || percent > ROLLOVER_MAX)
			throw new Error(`rolloverAt must be a whole percentage from ${ROLLOVER_MIN} to ${ROLLOVER_MAX}`);
		this.ensureOwner();
		this.d.registry.setSettings({ rolloverAt: percent });
	}

	/** Change the runtime of new workers (persisted with the registry). */
	setRuntime(runtime: WorkerRuntime): void {
		this.ensureOwner();
		this.d.registry.setSettings({ runtime });
	}

	private hostFor(runtime: WorkerRuntime | undefined): SessionHost {
		if (runtime !== "durable") return this.d.host;
		if (!this.d.durableHost) throw new Error("this worker runs on the durable runtime, which is not available in this pi process");
		return this.d.durableHost;
	}

	// ---- PR feedback loop (PrObserverTarget) ----------------------------------------------------

	isOwner(): boolean {
		return this.d.registry.isOwner();
	}

	prWorkers(): SessionRecord[] {
		return this.d.registry.live().filter((r) => r.kind === "worker");
	}

	canNudge(id: string, urgent = false): boolean {
		const r = this.get(id);
		if (!r || r.terminated || !this.workers.get(id)?.handle) return false;
		if (r.activity === "exited" || r.activity === "starting") return false;
		return urgent || r.activity !== "waiting_input";
	}

	nudge(id: string, text: string): void {
		this.deliver(id, `${SYSTEM_FRAME} ${text}`, "system", { text, from: "orchestrator", fromId: "orchestrator system", at: Date.now() });
	}

	notifyOrchestrator(entry: InboxEntry): void {
		this.d.inbox.add(entry);
	}

	updatePr(id: string, patch: Pick<SessionRecord, "pr" | "prFeedback">): void {
		const r = this.get(id);
		// a poll that read the PR before a merge must not write it back as open: not while the merge and
		// its cleanup run, not on a terminated worker, never over the same PR recorded merged
		if (!r || r.terminated || this.merging.has(id)) return;
		if (patch.pr && patch.pr.state !== "merged" && r.pr?.url === patch.pr.url && r.pr.state === "merged") return;
		this.d.registry.update(id, { ...patch, ...(patch.pr ? { pr: this.withCurrentFields(r, patch.pr) } : {}) });
	}

	/**
	 * A freshly observed PR, written over the record's: fields others wrote on the record (the automatic
	 * reviewer's verdict, written while the gh calls ran) are re-read from the record now, not taken
	 * from the snapshot the observation started from.
	 */
	private withCurrentFields(r: SessionRecord, pr: PullRequestInfo): PullRequestInfo {
		if (r.pr?.url !== pr.url) return pr;
		const next: PullRequestInfo = { ...r.pr, ...pr };
		if (r.pr.autoReview) next.autoReview = r.pr.autoReview;
		else delete next.autoReview;
		return next;
	}

	remoteBranchSha(branch: string): Promise<string | undefined> {
		return wt.remoteBranchSha(this.d.registry.repoRoot, branch);
	}

	// ---- merge gate and merge -------------------------------------------------------------------

	/** Merge-gate CI policy from the settings (PrObserverTarget). */
	ciPolicy(): { requireCi: boolean; graceSec: number } {
		const st = this.d.registry.settings;
		return { requireCi: !!st.requireCi, graceSec: st.ciGraceSec ?? CI_GRACE_SEC };
	}

	/** Merge-gate automatic-review policy for worker `r`'s PR (PrObserverTarget). */
	reviewPolicy(r: SessionRecord): { autoReview: boolean; reviewCapped: boolean } {
		const st = this.d.registry.settings;
		const b = r.autoReviewBook;
		const capped = !!b && b.url === r.pr?.url && b.rounds >= (st.reviewRounds ?? REVIEW_ROUNDS_DEFAULT);
		return { autoReview: !!st.autoReview, reviewCapped: capped };
	}

	/** requireCi: a PR with no CI checks never passes the merge gate (persisted with the registry). */
	setRequireCi(on: boolean): void {
		this.ensureOwner();
		this.d.registry.setSettings({ requireCi: on });
	}

	/** How long a new head with no checks waits for them to register, in seconds (persisted). */
	setCiGrace(sec: number): void {
		if (!Number.isInteger(sec) || sec < 0 || sec > 3600) throw new Error("ciGrace must be a whole number of seconds from 0 to 3600");
		this.ensureOwner();
		this.d.registry.setSettings({ ciGraceSec: sec });
	}

	/** Change the autoMerge setting (persisted with the registry). */
	setAutoMerge(on: boolean): void {
		this.ensureOwner();
		this.d.registry.setSettings({ autoMerge: on });
	}

	/**
	 * orch_merge: re-read the worker's PR and its reviews, recompute the gate for the current head, and
	 * merge it pinned to that head (`gh pr merge --match-head-commit`). Refuses (throws, with the gate's
	 * reasons) when the gate is not ready. Then the worker is done and cleaned up (see finishMerge).
	 */
	async merge(id: string, method: MergeMethod = "squash"): Promise<MergeOutcome> {
		const r = this.mustGet(id);
		const gh = this.d.gh;
		if (!gh) throw new Error("merging needs the GitHub CLI (gh), which is not available here");
		if (r.terminated) throw new Error(`${id} is terminated`);
		if (!r.pr) throw new Error(`${id} has no pull request`);
		this.ensureOwner();
		const reg = this.d.registry;
		const gpr = pickPr(await gh.prsForBranch(reg.repoRoot, r.branch));
		if (!gpr || gpr.url !== r.pr.url) throw new Error(`${id}: pull request ${r.pr.url} was not found for branch ${r.branch}`);
		const now = Date.now();
		const pr = toPrInfo(gpr, undefined, now);
		pr.behindBase = pr.behindBase || r.pr.behindBase;
		if (r.pr.autoReview) pr.autoReview = r.pr.autoReview;
		const feedback = pr.state === "open" ? await gh.reviewFeedback(reg.repoRoot, gpr) : undefined;
		const seen = r.prFeedback?.url === pr.url && r.prFeedback.headSeen?.sha === pr.headSha ? r.prFeedback.headSeen.at : undefined;
		pr.gate = computeGate(pr, gpr, feedback, now, { ...this.ciPolicy(), ...this.reviewPolicy(r), headSeenAt: seen });
		this.updatePr(id, { pr });
		if (!pr.gate.ready) throw new Error(`${prIdentity(pr)} is not ready to merge at ${pr.headSha.slice(0, 7)}: ${pr.gate.reasons.join("; ")}`);
		return this.finishMerge(id, pr.gate.head, method);
	}

	/**
	 * PrObserverTarget.autoMerge, after each observation: with autoMerge on, merge a PR whose gate (just
	 * computed by the observer) is ready for its current head. One attempt per head; a worker in the
	 * middle of a turn is left to finish first. Failures are reported to the orchestrator, never thrown.
	 */
	/** Is a merge of worker `id`'s PR running right now (orch_merge or autoMerge)? */
	isMerging(id: string): boolean {
		return this.merging.has(id);
	}

	async autoMerge(id: string, observed: Gate): Promise<void> {
		const r = this.get(id);
		const pr = r?.pr;
		const g = pr?.gate;
		if (!r || r.terminated || this.merging.has(id) || !this.d.gh || !this.d.registry.settings.autoMerge) return;
		if (!pr || pr.state !== "open" || !g?.ready || g.head !== pr.headSha) return;
		// only the gate this poll just computed counts, never one left on the record by an earlier poll
		if (!observed.ready || observed.head !== g.head) return;
		// the automatic reviewer may have written a verdict while the poll ran: it must approve this head
		if (autoReviewReason(pr.autoReview, g.head, this.reviewPolicy(r))) return;
		if (r.prFeedback?.url !== pr.url || r.prFeedback.autoMergeSha === g.head) return;
		if (r.activity === "active" || r.activity === "starting") return; // let it finish its turn first
		this.d.registry.update(id, { prFeedback: { ...r.prFeedback, autoMergeSha: g.head } });
		let out: MergeOutcome;
		try {
			out = await this.finishMerge(id, g.head, "squash");
		} catch (err) {
			const text = `autoMerge of ${prIdentity(pr, r.branch)} at ${g.head.slice(0, 7)} failed: ${(err as Error).message.split("\n")[0]}. Merge it with orch_merge once the problem is fixed.`;
			this.d.inbox.add({ kind: "stuck", from: id, name: r.name, text, trigger: true });
			return;
		}
		// merged; a cleanup failure is reported as such, never as a failed merge
		this.d.inbox.add({ kind: out.cleanupError ? "stuck" : "pr", from: id, name: r.name, text: `autoMerge: ${out.text}`, trigger: true });
	}

	/**
	 * Merge the PR pinned to `head`, then: the worker's PR is recorded merged, a done report is filed, the
	 * worker is stopped and terminated, its worktree removed when clean (as orch_cleanup does) and its
	 * local branch deleted when it points at the merged head (nothing unmerged on it).
	 */
	private async finishMerge(id: string, head: string, method: MergeMethod): Promise<MergeOutcome> {
		if (this.merging.has(id)) throw new Error(`${id}: a merge is already in progress`);
		// set before the first await: observations that land from here on are not written (see updatePr)
		this.merging.add(id);
		try {
			const r = this.mustGet(id);
			const pr = r.pr!;
			const reg = this.d.registry;
			await this.d.gh!.mergePr(reg.repoRoot, pr.number, head, method);
			const ident = prIdentity(pr, r.branch);
			const at = Date.now();
			const cur = this.mustGet(id);
			reg.update(id, {
				pr: { ...(cur.pr ?? pr), state: "merged", observedAt: at },
				prFeedback: { ...(cur.prFeedback ?? { url: pr.url }), notifiedState: "merged" },
				lastReport: { kind: "done", note: truncate(`${ident} merged at ${head.slice(0, 7)} (${method})`, REPORT_NOTE_MAX), at },
			});
			try {
				return await this.cleanupMerged(id, r.branch, ident, pr, head, method);
			} catch (err) {
				// the PR is merged: say so, and that the cleanup did not finish
				const cleanupError = (err as Error).message.split("\n")[0];
				const text = `${ident} merged (${method}) at ${head.slice(0, 7)}: ${pr.url}, but cleanup failed: ${cleanupError}. ${id} may still be running; stop it with orch_kill.`;
				return { id, number: pr.number, url: pr.url, head, method, worktreeRemoved: false, branchDeleted: false, cleanupError, text };
			}
		} finally {
			this.merging.delete(id);
		}
	}

	/** After a merge: terminate the worker, remove its clean worktree, delete its local branch when it is the merged head. */
	private async cleanupMerged(id: string, branch: string, ident: string, pr: PullRequestInfo, head: string, method: MergeMethod): Promise<MergeOutcome> {
		const reg = this.d.registry;
		const r = { branch };
		const killed = await this.kill(id);
		let branchDeleted = false;
		let kept = killed.worktreePreserved ? `worktree kept: ${killed.reason}` : undefined;
		if (!killed.worktreePreserved) {
			const local = await wt.git(reg.repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${r.branch}^{commit}`]).catch(() => "");
			if (local.trim() === head) {
				await wt.deleteBranch(reg.repoRoot, r.branch).then(
					() => (branchDeleted = true),
					(e: Error) => (kept = `branch kept: ${e.message.split("\n")[0]}`),
				);
			} else if (local.trim()) kept = `branch ${r.branch} kept: it has commits that were not merged`;
		}
		const cleanup = killed.worktreePreserved
			? `worktree kept (${killed.reason})`
			: `worktree removed${branchDeleted ? `, branch ${r.branch} deleted` : kept ? `; ${kept}` : ""}`;
		const text = `${ident} merged (${method}) at ${head.slice(0, 7)}: ${pr.url}. ${id} is done and terminated; ${cleanup}.`;
		return { id, number: pr.number, url: pr.url, head, method, worktreeRemoved: !killed.worktreePreserved, branchDeleted, kept, text };
	}

	// ---- internals ----------------------------------------------------------------------------

	private async runRestores(jobs: Array<{ id: string; intr: InterruptedState }>): Promise<AutoRestoreSummary | undefined> {
		const reg = this.d.registry;
		const latest = jobs.reduce((a, b) => (b.intr.at > a.intr.at ? b : a));
		const summary: AutoRestoreSummary = { cause: interruptionCause(latest.intr.reason), continuing: [], idle: [], failed: [], text: "" };
		const stagger = this.d.restoreStaggerMs ?? 1000;
		let next = 0;
		const lane = async () => {
			while (next < jobs.length) {
				const { id, intr } = jobs[next++];
				try {
					if (this.get(id)?.terminated) continue; // killed while waiting for a lane
					if (this.closing) continue; // not attempted: its marker stays for the next start
					reg.update(id, { interrupted: undefined }); // one attempt per interruption, persisted first
					const outcome = await this.restoreInterrupted(id, intr);
					if (outcome === "killed") continue;
					summary[outcome].push(id);
					if (outcome === "continuing" && stagger > 0) await this.pause(stagger);
				} catch (err) {
					const error = (err as Error).message;
					const r = this.get(id);
					if (!r || r.terminated) continue; // killed meanwhile: not a failure
					// keep what the interruption knew, so orch_restore continues the work; restoreError
					// keeps it out of later automatic passes
					reg.update(id, { activity: "exited", interrupted: intr, restoreError: error, lastActivityAt: Date.now() });
					// a durable run the store already resumed must not go on headless: stop it, keep its queue
					const released = await this.releaseDurable(r);
					if (r.runtime === "durable") this.keepHeld(this.mustGet(id), released, false, intr);
					summary.failed.push({ id, error });
				} finally {
					this.restoringIds.delete(id);
				}
			}
		};
		const lanes = Math.max(1, Math.min(this.d.restoreConcurrency ?? 2, jobs.length));
		await Promise.all(Array.from({ length: lanes }, lane));

		const restored = summary.continuing.length + summary.idle.length;
		if (!restored && !summary.failed.length) return undefined;
		if (this.closing) return undefined; // this session is going away: its restores are re-marked by the shutdown
		const parts: string[] = [];
		if (restored) {
			const how = [summary.continuing.length && `${summary.continuing.length} continuing`, summary.idle.length && `${summary.idle.length} idle`]
				.filter(Boolean)
				.join(", ");
			parts.push(`restored ${restored} worker${restored === 1 ? "" : "s"} after ${summary.cause} (${how})`);
		}
		if (summary.failed.length)
			parts.push(`failed to restore ${summary.failed.map((f) => `${f.id} (${f.error})`).join(", ")}; it stays exited, orch_restore retries`);
		summary.text = parts.join("; ");
		// one entry for the whole pass; it only starts an orchestrator turn when something needs a decision
		this.d.inbox.add({ kind: "notice", from: this.orchestratorId, name: "orchestrator", text: summary.text, trigger: summary.failed.length > 0 });
		return summary;
	}

	/** Restore one interrupted worker in place (native resume, else the saved prompt) and continue its work. */
	private async restoreInterrupted(id: string, intr: InterruptedState): Promise<"continuing" | "idle" | "killed"> {
		const r = this.mustGet(id);
		const reg = this.d.registry;
		await this.hostFor(r.runtime).checkModel?.(r.model);
		if (r.terminated) return "killed";
		if (!wt.worktreeExists(r.worktreePath)) throw new Error(`worktree ${r.worktreePath} is missing`);
		const resume = hasSession(r);
		reg.update(id, { activity: "starting", lastActivityAt: Date.now(), restoreError: undefined, ...(resume ? {} : { sessionFile: undefined }) });
		await this.startSession(id);
		if (this.get(id)?.terminated) {
			// killed while its session was starting: the kill found no session to stop, so stop it here
			await this.stopSession(id);
			reg.update(id, { activity: "exited" });
			return "killed";
		}
		const live = this.workers.get(id);
		live?.transcript.push({ role: "system", text: `restored after a ${interruptionCause(intr.reason)} of the host`, at: Date.now() });
		this.emit({ type: "transcript", id });
		if (this.closing) {
			// shut down while starting: the shutdown marks it again; keep what this interruption knew
			reg.update(id, { interrupted: intr });
			return "idle";
		}
		if (!intr.midTurn) {
			if (intr.waitingInput) reg.setActivity(id, "waiting_input"); // it had asked for input: still does
			return "idle";
		}
		this.continueWork(id, intr, resume);
		return "continuing";
	}

	/** After a restore: one continuation message (or the saved task when the session is gone), then what was queued. */
	private continueWork(id: string, intr: InterruptedState, resumed: boolean): void {
		const r = this.mustGet(id);
		// durable: the store resumed the unfinished run by itself (no continuation message) and its queue
		// never left the store; only a run that was held at open is continued like a classic one
		const durableResumed = resumed && !!this.workers.get(id)?.handle?.durable && !intr.held;
		if (!durableResumed) {
			const first = resumed ? continuationMessage(intr.reason) : r.prompt;
			this.deliver(id, first, "orchestrator", this.fromOrchestrator(first));
		}
		// re-queued in order, keeping who sent each one (the session view shows them as before)
		// a PR-loop nudge goes back as "system": it was already counted against the CI budget when the
		// observer first handed it over, and its idle note must not wake the orchestrator
		for (const q of intr.queued) {
			const { wire, ...msg } = q;
			const source: TurnSource = msg.from === "user" ? "user" : msg.from === "worker" ? "peer" : wire.startsWith(SYSTEM_FRAME) ? "system" : "orchestrator";
			this.deliver(id, wire, source, msg);
		}
	}

	private fromOrchestrator(text: string): QueuedMessage {
		return { text, from: "orchestrator", fromId: this.orchestratorId, at: Date.now() };
	}

	/** A durable handle's rollover-held messages, with who sent each (from the outbox). */
	private takeHeldWire(id: string): InterruptedState["queued"] {
		const live = this.workers.get(id);
		const wires = live?.handle?.takeHeld?.() ?? [];
		return wires.map((wire) => {
			const sent = live && (takeSent(live.outbox, wire) ?? takeSent(live.queued, wire));
			return { ...(sent?.msg ?? wireMsg(wire, this.orchestratorId)), wire };
		});
	}

	/** takeQueued, also returning each message as the worker received it (framed), for re-delivery. */
	private takeQueuedWire(id: string): InterruptedState["queued"] {
		const live = this.workers.get(id);
		const wires = new Map((live?.queued ?? []).map((s) => [s.msg, s.wire]));
		return this.takeQueued(id).map((msg) => ({ ...msg, wire: wires.get(msg) ?? msg.text }));
	}

	/** Sleep that shutdown() cuts short. */
	private pause(ms: number): Promise<void> {
		return new Promise((res) => {
			const done = () => {
				clearTimeout(t);
				this.wakeSleepers.delete(done);
				res();
			};
			const t = setTimeout(done, ms);
			t.unref?.();
			this.wakeSleepers.add(done);
		});
	}

	private emit(e: OrchestratorChange): void {
		for (const l of this.listeners) l(e);
	}

	private mustGet(id: string): SessionRecord {
		const r = this.get(id);
		if (!r) throw new Error(`unknown session ${id}`);
		return r;
	}

	/** Why a session's worktree must be kept, or undefined if it may be removed. */
	private async keepReason(r: SessionRecord): Promise<string | undefined> {
		const sharedWith = this.d.registry.live().find((o) => o.id !== r.id && o.worktreePath === r.worktreePath);
		if (sharedWith) return `worktree is in use by ${sharedWith.id}`;
		if (await wt.isDirty(r.worktreePath)) return "worktree has uncommitted changes";
		return undefined;
	}

	private async startSession(id: string): Promise<void> {
		const r = this.mustGet(id);
		const reg = this.d.registry;
		const live: Live = { transcript: new Transcript(), reported: false, outbox: [], queued: [] };
		this.workers.set(id, live);
		try {
			const handle = await this.hostFor(r.runtime).start(
				{
					id,
					cwd: r.worktreePath,
					model: r.model,
					appendSystemPrompt: workerPrompt({
						id,
						orchestratorId: this.orchestratorId,
						branch: r.branch,
						worktreePath: r.worktreePath,
						repoRoot: reg.repoRoot,
						publish: !!r.publish,
						base: r.base,
					}),
					tools: this.d.workerTools(id),
					sessionDir: reg.sessionsDir,
					sessionFile: r.sessionFile,
					conversationId: r.durableConversationId,
				},
				(e) => this.onWorkerEvent(id, e),
			);
			live.handle = handle;
			for (const e of handle.history) live.transcript.apply(e, r.lastActivityAt);
			// close tool calls the reopened session never got a result for (an interrupted turn)
			if (handle.history.length) live.transcript.apply({ type: "settled", aborted: false }, r.lastActivityAt);
			reg.update(id, {
				activity: "idle",
				sessionFile: handle.sessionFile,
				...(handle.conversationId !== undefined ? { durableConversationId: handle.conversationId } : {}),
				lastActivityAt: Date.now(),
			});
		} catch (err) {
			live.transcript.apply({ type: "error", message: `failed to start: ${(err as Error).message}` });
			reg.update(id, { activity: "exited" });
			throw err;
		}
	}

	private async stopSession(id: string, opts?: { detach?: boolean }): Promise<void> {
		const live = this.workers.get(id);
		const handle = live?.handle;
		if (!live || !handle) return;
		live.handle = undefined;
		// a disposed session delivers nothing more: its queue goes with it
		live.outbox = [];
		this.setQueued(id, live, []);
		if (!(opts?.detach && handle.durable))
			await Promise.race([handle.abort().catch(() => {}), new Promise((res) => setTimeout(res, 3000))]);
		handle.dispose();
		const r = this.get(id);
		if (r && !r.terminated) this.d.registry.update(id, { activity: "exited", lastActivityAt: Date.now() });
	}

	/** Deliver text to a worker: start a turn if idle, queue as a follow-up if busy. */
	private deliver(id: string, text: string, source: TurnSource, msg: QueuedMessage): void {
		const r = this.mustGet(id);
		const live = this.workers.get(id);
		if (r.terminated) throw new Error(`${id} is terminated; restore it with orch_restore first`);
		if (!live?.handle || r.activity === "exited") throw new Error(`${id} has exited; restore it with orch_restore first`);
		live.reported = false;
		// the orchestrator's (or a peer's) involvement wins over the human's for idle notifications
		// a system (PR feedback) nudge never replaces who started the work it is queued behind
		if (source === "system") live.source ??= "system";
		else if (live.source !== "orchestrator") live.source = source;
		this.d.registry.update(id, { activity: "active", lastActivityAt: Date.now() });
		live.outbox.push({ wire: text, msg });
		if (live.outbox.length > OUTBOX_MAX) live.outbox.splice(0, live.outbox.length - OUTBOX_MAX);
		live.handle.send(text);
	}

	/** Replace the queue mirror and tell the UI when it changed. */
	private setQueued(id: string, live: Live, next: Sent[]): void {
		const same = next.length === live.queued.length && next.every((s, i) => s === live.queued[i]);
		live.queued = next;
		if (!same) this.emit({ type: "transcript", id });
	}

	private onWorkerEvent(id: string, e: WorkerEvent): void {
		const live = this.workers.get(id);
		const r = this.get(id);
		if (!live || !r) return;
		const reg = this.d.registry;
		if (e.type === "queue") {
			// pi's queue is the source of truth; the outbox only says who sent each text
			const pool = [...live.queued, ...live.outbox.filter((s) => !live.queued.includes(s))];
			this.setQueued(id, live, [...e.steering, ...e.followUp].map((wire) => takeSent(pool, wire) ?? { wire, msg: userMsg(wire) }));
			return;
		}
		if (e.type === "user") {
			const i = live.outbox.findIndex((s) => s.wire === e.text);
			if (i !== -1) live.outbox.splice(i, 1);
		}
		if (live.transcript.apply(e)) {
			this.emit({ type: "transcript", id });
			const finished = e.type !== "assistant" || e.done;
			if (finished && e.type !== "settled") reg.update(id, { unread: r.unread + 1, lastActivityAt: Date.now() }, { lazy: true });
		}
		switch (e.type) {
			case "context": {
				const percent = Math.min(100, Math.round((e.tokens / e.window) * 100));
				reg.update(id, { context: { tokens: e.tokens, window: e.window, percent, at: Date.now() } }, { lazy: true });
				const warnAt = this.rolloverAt - ROLLOVER_WARN_POINTS;
				if (percent < warnAt) live.warned = false;
				else if (!live.warned && percent < this.rolloverAt) {
					live.warned = true;
					const how = r.runtime === "durable" ? "rolls over to a handoff note" : "is compacted by pi";
					this.d.notice?.(`${id} "${r.name}": context at ${percent}%; it ${how} at ${this.rolloverAt}%`, "info");
				}
				break;
			}
			case "rollover":
				reg.update(id, { rollovers: e.count, lastActivityAt: Date.now() });
				break;
			case "run_start":
				if (r.activity !== "waiting_input" && r.activity !== "active") reg.setActivity(id, "active");
				break;
			case "error":
				if (!live.handle?.isBusy() && r.activity === "active") reg.setActivity(id, "idle");
				break;
			case "settled": {
				if (r.activity !== "waiting_input" && !r.terminated) reg.setActivity(id, "idle");
				const source = live.source;
				live.source = undefined;
				if (!e.aborted && !live.reported && source) {
					const text = truncate(live.handle?.lastAssistantText()?.trim() || "(no reply)", IDLE_TEXT_MAX);
					this.d.inbox.add({ kind: "idle", from: id, name: r.name, text, trigger: source !== "user" && source !== "system" });
				}
				live.reported = false;
				// anything handed over but neither queued nor delivered by now was never accepted (send failed)
				live.outbox = live.outbox.filter((s) => live.queued.includes(s));
				break;
			}
		}
	}
}

/** Does the worker have a session to resume (a durable conversation, or a classic session file on disk)? */
function hasSession(r: SessionRecord): boolean {
	if (r.runtime === "durable") return r.durableConversationId !== undefined;
	return !!r.sessionFile && existsSync(r.sessionFile);
}

/** Remove and return the first entry of `pool` carrying `wire`. */
function takeSent(pool: Sent[], wire: string): Sent | undefined {
	const i = pool.findIndex((s) => s.wire === wire);
	return i === -1 ? undefined : pool.splice(i, 1)[0];
}

/** Who sent a message, guessed from its wire form (`[from <id>] ...`) when the outbox no longer knows. */
function wireMsg(wire: string, orchestratorId: string): QueuedMessage {
	const m = /^\[from ([^\]]+)\] ([\s\S]*)$/.exec(wire);
	if (!m) return userMsg(wire);
	if (m[1] === orchestratorId) return { text: m[2], from: "orchestrator", fromId: orchestratorId, at: Date.now() };
	if (m[1] === "orchestrator system") return { text: wire, from: "orchestrator", fromId: orchestratorId, at: Date.now() };
	return { text: m[2], from: "worker", fromId: m[1], at: Date.now() };
}

/** A queued text with no known sender (not sent through this manager). */
function userMsg(text: string): QueuedMessage {
	return { text, from: "user", at: Date.now() };
}
