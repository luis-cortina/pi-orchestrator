/**
 * Durable worker host: workers run on pi-durable (an agent harness that commits conversations, model
 * turns, tool calls and queued input to SQLite before showing them), inside the pi process.
 *
 * - One SQLite store per repository (`<state dir>/durable.sqlite`), opened only by the pi process
 *   that owns the repository (one writer: pi-durable has no cross-process locking).
 * - One ownerless durable conversation per worker; cwd = its worktree; tools = pi-durable's read /
 *   write / edit / bash plus the worker tools (orch_report, orch_send, orch_list).
 * - A crash or reload loses nothing: reopening the store resumes the unfinished run where it stopped.
 *   A bash / edit / write call that was running is not run again: the model gets an "interrupted"
 *   error result (pi-durable's rule for tools that are not replay-safe).
 * - Resuming is store-wide in pi-durable, but whether a worker runs is the manager's decision. Before
 *   scheduling starts, every conversation with unfinished work is put to `admit`: "run" lets it resume,
 *   "drop" (killed or unknown worker) aborts it, "hold" (a worker that is not restored now) aborts it
 *   and hands its queued messages back (`onHeld`) so a later restore re-delivers them.
 * - When a worker's context passes the rollover threshold at the end of a run, a handoff note is
 *   written with a dedicated prompt and the conversation is reset to it. The old entries stay in the
 *   store; pi-durable's own compaction remains as the safety net for a context that fills mid-run.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	type Conversation,
	type ConversationId,
	type ConversationView,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	Harness,
	type InboxState,
	type LiveState,
	section,
	type WatchHandle,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { join } from "node:path";
import { ChildTracker, EnvPool, type OrphanReport } from "./durable-env.ts";
import { handoffRequest, serializeTranscript, WORKER_HANDOFF_SYSTEM, workerHandoffMessage } from "./handoff.ts";
import type { SessionHost, StartOptions, WorkerEvent, WorkerHandle } from "./host.ts";
import { failed, failureNotice, mayRetry, type RetryState } from "./retry.ts";

// biome-ignore lint: heterogeneous tool definitions
type AnyTool = ToolDefinition<any, any>;
/** The pi-ai Models surface we use (pi's ModelRuntime implements it). */
// biome-ignore lint: pi-ai types are structural here
export type ModelsLike = { getModel(provider: string, id: string): any; completeSimple(model: any, context: any, options?: any): Promise<any> };

const ctx = BACKGROUND_CONTEXT;
export const DURABLE_FILE = "durable.sqlite";
const HISTORY_MAX = 500;

const PREAMBLE = `You are an expert coding agent working in a git worktree, driven by an orchestrator.
You have these tools: read (read a file), write (create or overwrite a file), edit (exact text replacement in a file), bash (run a shell command in the working directory; use it for ls, rg/grep, find, git, tests and builds).
Prefer small, verified steps. Read files before editing them. Report with orch_report as your role describes.`;

export interface DurableStoreOptions {
	/** The repository's orchestrator state dir; the store is `<dir>/durable.sqlite`. */
	dir: string;
	// biome-ignore lint: pi-ai Models
	models: any;
	/**
	 * May this conversation's unfinished work resume when the store opens? Default "run". Asked once per
	 * conversation with live work, before anything is scheduled.
	 */
	admit?: (conversationId: number) => Admission;
	/** Conversations whose work was stopped at open ("hold" / "drop"), with what was queued for them. */
	onHeld?: (held: HeldWork[]) => void;
	/** Worker id of a durable conversation (so tools of a worker resumed before it is re-attached still work). */
	workerFor: (conversationId: number) => string | undefined;
	/** The worker's pi tools (closures into the manager). */
	toolsFor: (workerId: string) => readonly AnyTool[];
	/** Tool shapes (name, description, schema) to register; their execute is never called. */
	toolTemplates: readonly AnyTool[];
	/** Failures pi-durable reports without failing a call (a faulted task, a throwing hook). */
	onReport?: (text: string) => void;
}

export type Admission = "run" | "hold" | "drop";

export interface HeldWork {
	conversationId: number;
	admission: Exclude<Admission, "run">;
	/** A run was in progress (it was aborted). */
	hadRun: boolean;
	/** Messages that were queued for it (withdrawn), oldest first. */
	queued: string[];
}

/** Texts queued in a conversation's inbox (read through a watch, which schedules nothing). */
async function queuedTexts(conv: Conversation): Promise<string[]> {
	const w = await conv.watch(ctx);
	try {
		const q = inboxTexts(w.value.docs["pi.inbox"] as InboxState | undefined);
		return [...q.steering, ...q.followUp];
	} finally {
		await w.stop();
	}
}

/**
 * Before scheduling starts: stop the unfinished work of conversations the manager does not run now.
 * abortTask / abortSubmission do not enable scheduling, so nothing of theirs runs before it is stopped.
 */
async function gate(harness: Harness, admit: ((c: number) => Admission) | undefined): Promise<HeldWork[]> {
	if (!admit) return [];
	const insp = await harness.inspect(ctx);
	const work = new Map<number, { tasks: unknown[]; subs: unknown[] }>();
	const at = (c: number) => work.get(c) ?? (work.set(c, { tasks: [], subs: [] }), work.get(c)!);
	for (const t of insp.tasks) if (!t.record.abortRequested) at(t.record.conversationId as number).tasks.push(t.record.id);
	for (const s of insp.submissions) if (s.status === "queued") at(s.conversationId as number).subs.push(s.id);
	const held: HeldWork[] = [];
	for (const [c, w] of work) {
		const admission = admit(c);
		if (admission === "run") continue;
		const conv = await harness.conversation(c as ConversationId, ctx);
		const queued = admission === "hold" && conv ? await queuedTexts(conv).catch(() => []) : [];
		// biome-ignore lint: ids come from inspect()
		for (const s of w.subs) await harness.abortSubmission(s as any, ctx, c as ConversationId).catch(() => {});
		// biome-ignore lint: ids come from inspect()
		for (const t of w.tasks) await harness.abortTask(t as any, ctx).catch(() => {});
		held.push({ conversationId: c, admission, hadRun: w.tasks.length > 0, queued });
	}
	return held;
}

/** The open store: one Harness over one SQLite file. */
export class DurableStore {
	readonly harness: Harness;
	readonly file: string;
	readonly orphans: OrphanReport;
	private readonly envs: EnvPool;
	private constructor(harness: Harness, file: string, envs: EnvPool, orphans: OrphanReport) {
		this.harness = harness;
		this.file = file;
		this.envs = envs;
		this.orphans = orphans;
	}

	static async open(o: DurableStoreOptions): Promise<DurableStore> {
		const file = join(o.dir, DURABLE_FILE);
		const tracker = new ChildTracker(join(o.dir, "durable-children.json"));
		// bash children a crashed process left running: kill them before anything resumes
		const orphans = tracker.reapOrphans();
		const envs = new EnvPool(tracker);
		const workerTools = o.toolTemplates.map((t) =>
			defineTool({
				name: t.name,
				description: t.description,
				// TypeBox schemas are JSON Schema; pi-durable validates them with pi-schema
				// biome-ignore lint: schema types differ between typebox and pi-schema
				parameters: t.parameters as any,
				execute: async (args, api, c) => {
					const wid = o.workerFor(api.conversationId as number);
					if (!wid) throw new Error("this conversation is not an orchestrator worker");
					const tool = o.toolsFor(wid).find((x) => x.name === t.name);
					if (!tool) throw new Error(`tool ${t.name} is not available`);
					// biome-ignore lint: pi tool context is unused by the worker tools
					const r = await tool.execute(api.callId, args, c.abortSignal, undefined, undefined as any);
					// biome-ignore lint: content blocks are the same shape
					return { output: r.content as any };
				},
			}),
		);
		const Worker = defineExtension({
			name: "pi-orchestrator-worker",
			sections: [section("preamble", () => PREAMBLE, { tag: false })],
			tools: workerTools,
		});
		const registry = createRegistry();
		registry.install(CodingTools);
		registry.install(Worker);
		const storage = await openNodeSqliteStorage(file);
		const harness = await Harness.open(
			storage,
			{
				models: () => o.models,
				registry,
				env: ({ cwd }) => (cwd ? envs.get(cwd) : undefined),
				settings: { afterFailedRun: "continue", compaction: { backgroundTokens: 0 } },
				onReport: (r) => o.onReport?.(`${r.kind}${"reason" in r && r.reason ? ` (${r.reason})` : ""}: ${(r.error as Error)?.message ?? String(r.error)}`),
			},
			ctx,
		);
		const store = new DurableStore(harness, file, envs, orphans);
		// stop what the manager does not run now, then continue the rest of what was left unfinished
		const held = await gate(harness, o.admit);
		harness.resume();
		if (held.length) o.onHeld?.(held);
		return store;
	}

	async close(): Promise<void> {
		try {
			await this.harness.close(ctx);
		} finally {
			await this.envs.cleanup();
		}
	}
}

// ---- view → WorkerEvent ---------------------------------------------------------------------

// biome-ignore lint: pi-ai message JSON
type AnyMsg = any;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: "text"; text: string } => c?.type === "text")
		.map((c) => c.text)
		.join("");
}

/** Events an entry stands for (in order). */
export function entryEvents(e: EntryRecord): WorkerEvent[] {
	const out: WorkerEvent[] = [];
	const msgs = (e.model ?? []) as AnyMsg[];
	if (e.kind === "pi.compaction") return [{ type: "notice", text: "context compacted" }];
	if (e.kind === "pi.system") return out;
	for (const m of msgs) {
		if (m.role === "user") out.push({ type: "user", text: textOf(m.content) });
		else if (m.role === "assistant") {
			const text = textOf(m.content);
			const error = m.stopReason === "error" || m.stopReason === "aborted" ? m.errorMessage || m.stopReason : undefined;
			if (text || error) out.push({ type: "assistant", text, done: true, error: m.stopReason === "aborted" ? undefined : error });
			if (Array.isArray(m.content))
				for (const c of m.content as AnyMsg[])
					if (c?.type === "toolCall") out.push({ type: "tool_start", id: c.id ?? "", name: c.name ?? "tool", args: c.arguments });
		} else if (m.role === "toolResult")
			out.push({ type: "tool_end", id: m.toolCallId ?? "", name: m.toolName ?? "tool", text: textOf(m.content), isError: !!m.isError });
	}
	return out;
}

function inboxTexts(inbox: InboxState | undefined): { steering: string[]; followUp: string[] } {
	const steering: string[] = [];
	const followUp: string[] = [];
	for (const it of inbox?.items ?? []) {
		if (it.mode === "write") continue;
		const text = typeof it.content === "string" ? it.content : textOf(it.content);
		(it.mode === "steer" ? steering : followUp).push(text);
	}
	return { steering, followUp };
}

/** Context tokens of the newest assistant answer (what the next request starts from). */
function usageTokens(m: AnyMsg): number {
	const u = m?.usage;
	if (!u) return 0;
	return u.totalTokens || (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
}

/**
 * Rollover threshold in tokens: `percent` of the model's window (an absolute `override` wins).
 * pi-durable's background compaction is switched off, so its blocking compaction (window minus
 * 16k) only runs when a single run fills the context past the rollover point.
 */
export function rolloverThreshold(contextWindow: number | undefined, percent: number, override?: number): number {
	if (override && override > 0) return override;
	const w = contextWindow && contextWindow > 0 ? contextWindow : 128_000;
	return Math.max(1, Math.floor((w * percent) / 100));
}

// ---- host -------------------------------------------------------------------------------------

export interface DurableHostDeps extends Omit<DurableStoreOptions, "dir" | "models"> {
	dir: string;
	/** pi-ai Models: pi's own ModelRuntime, else a fallback; rejects when neither is usable. */
	// biome-ignore lint: pi-ai Models
	models: () => Promise<any>;
	thinkingLevel?: () => string | undefined;
	/** A notice for the human (orphaned processes killed, rollover failures). */
	notice?: (text: string, level: "info" | "warning" | "error") => void;
	/** Rollover point, percent of the model's context window (setting rolloverAt; default 70). */
	rolloverAt?: () => number;
	/** Absolute rollover threshold in tokens (tests); overrides rolloverAt. */
	rolloverTokens?: number;
	/** Clock for the rollover backoff (tests). */
	now?: () => number;
}

export class DurableSessionHost implements SessionHost {
	readonly durable = true;
	private storeP: Promise<DurableStore> | undefined;
	private store: DurableStore | undefined;
	// biome-ignore lint: pi-ai Models
	private models: any;
	private readonly d: DurableHostDeps;

	constructor(d: DurableHostDeps) {
		this.d = d;
	}

	/** Open (once) the repository's store. */
	open(): Promise<DurableStore> {
		this.storeP ??= (async () => {
			this.models = await this.d.models();
			const store = await DurableStore.open({ ...this.d, models: this.models });
			this.store = store;
			if (store.orphans.killed.length)
				this.d.notice?.(
					`orchestrator: killed ${store.orphans.killed.length} bash process(es) a crashed pi left running for durable workers (pids ${store.orphans.killed.map((k) => k.pid).join(", ")})`,
					"warning",
				);
			return store;
		})().catch((err) => {
			this.storeP = undefined;
			throw err;
		});
		return this.storeP;
	}

	/** Why the durable runtime cannot be used here, or undefined when it can. */
	async unavailable(): Promise<string | undefined> {
		try {
			await this.open();
			return undefined;
		} catch (err) {
			return (err as Error).message;
		}
	}

	/**
	 * Stop a worker's durable work when it has no live handle (killed while detached, restore failed):
	 * abort its run and withdraw what was queued for it, returning those texts.
	 */
	async release(conversationId: number): Promise<string[]> {
		const store = await this.open();
		const conv = await store.harness.conversation(conversationId as ConversationId, ctx);
		if (!conv) return [];
		const queued = await queuedTexts(conv).catch(() => []);
		await conv.abort(ctx);
		return queued;
	}

	async checkModel(spec: string): Promise<void> {
		await this.open();
		this.resolveModel(spec);
	}

	private resolveModel(spec: string) {
		const slash = spec.indexOf("/");
		if (slash <= 0) throw new Error(`model must be "provider/id", got "${spec}"`);
		const provider = spec.slice(0, slash);
		const modelId = spec.slice(slash + 1);
		const model = this.models?.getModel(provider, modelId);
		if (!model) throw new Error(`unknown model "${spec}"`);
		return { ref: { provider, modelId }, model };
	}

	/** Close the store (clean shutdown: running work is resumed by the next owner). */
	async close(): Promise<void> {
		const p = this.storeP;
		this.storeP = undefined;
		this.store = undefined;
		if (!p) return;
		const store = await p.catch(() => undefined);
		await store?.close();
	}

	async start(opts: StartOptions, onEvent: (e: WorkerEvent) => void): Promise<WorkerHandle> {
		const store = await this.open();
		const h = store.harness;
		const { ref, model } = this.resolveModel(opts.model);
		const thinkingLevel = this.d.thinkingLevel?.();
		const agent = {
			model: ref,
			cwd: opts.cwd,
			instructions: opts.appendSystemPrompt,
			// biome-ignore lint: thinking level names are shared with pi
			...(thinkingLevel ? { thinkingLevel: thinkingLevel as any } : {}),
		};
		let conv: Conversation | undefined;
		if (opts.conversationId !== undefined) {
			conv = await h.conversation(opts.conversationId as ConversationId, ctx);
			if (!conv) throw new Error(`durable conversation ${opts.conversationId} not found in ${store.file}`);
			await conv.configure(agent, ctx); // model, cwd and role prompt may have changed
		} else conv = await h.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
		const handle = new DurableHandle(conv, h, model, opts, onEvent, this.models, this.d);
		await handle.init();
		return handle;
	}
}

class DurableHandle implements WorkerHandle {
	readonly durable = true;
	readonly sessionFile = undefined;
	readonly conversationId: number;
	history: WorkerEvent[] = [];
	private watch: WatchHandle<ConversationView> | undefined;
	private lastId = 0;
	private run = false;
	private sending = 0;
	private inbox: InboxState | undefined;
	private queueKey = "";
	private lastText: string | undefined;
	private resets = 0;
	private rolling = false;
	/** Messages sent while a rollover is being written: submitted after the reset. */
	private held: string[] = [];
	private rollAbort: AbortController | undefined;
	/** A finished note whose reset was deferred, and the newest entry it covers. */
	private keptNote: { note: string; upTo: number } | undefined;
	private disposed = false;
	/** Backoff of a rollover that keeps failing (persisted by the manager through rollover_retry events). */
	private retry: RetryState | undefined;
	private readonly onEvent: (e: WorkerEvent) => void;
	private readonly conv: Conversation;
	private readonly h: Harness;
	// biome-ignore lint: pi-ai Model
	private readonly model: any;
	private readonly opts: StartOptions;
	// biome-ignore lint: pi-ai Models
	private readonly models: any;
	private readonly d: DurableHostDeps;

	// biome-ignore lint: pi-ai Model / Models
	constructor(conv: Conversation, h: Harness, model: any, opts: StartOptions, onEvent: (e: WorkerEvent) => void, models: any, d: DurableHostDeps) {
		this.conv = conv;
		this.h = h;
		this.model = model;
		this.opts = opts;
		this.models = models;
		this.d = d;
		this.conversationId = conv.id as number;
		this.retry = opts.rolloverRetry;
		this.onEvent = (e) => {
			if (!this.disposed) onEvent(e);
		};
	}

	/** Load history, then follow the conversation live. Initial run/queue state is emitted after start returns. */
	async init(): Promise<void> {
		const page = await this.conv.entries({ order: "descending" }, HISTORY_MAX, undefined, ctx);
		const items = [...page.items].reverse();
		for (const e of items) {
			this.lastId = Math.max(this.lastId, e.id as number);
			if (e.kind === "pi.reset") this.resets++;
			if (e.kind === "pi.assistant" || e.kind === "pi.reset") this.lastContext = e;
			for (const ev of entryEvents(e)) {
				this.history.push(ev);
				if (ev.type === "assistant" && ev.text) this.lastText = ev.text;
			}
		}
		// a page that started mid-history may hold tool results without their calls: fine for display
		this.watch = await this.conv.watch(ctx, { from: (this.lastId + 1) as never, min: 50, max: 100 });
		// the initial state is applied after start() returned (the manager marks the worker idle first);
		// values that arrive before that are kept and applied in order after it
		const pending: ConversationView[] = [];
		let ready = false;
		const first = this.watch.value;
		setTimeout(() => {
			ready = true;
			this.emitContext(this.lastContext);
			this.apply(first, true);
			for (const v of pending.splice(0)) this.apply(v, false);
			// re-attached idle past the threshold with no reset after the last answer: the rollover that
			// settle should have started never ran (it was cut off by a dispose, e.g. a reload or the
			// orchestrator's own chat switch). Run it now instead of waiting for a settle that may not come.
			if (!this.run && this.lastContext?.kind === "pi.assistant") void this.maybeRollover(this.lastContext);
		}, 0);
		this.watch.start(async (call) => {
			if (call.kind !== "value") return;
			if (ready) this.apply(call.value, false);
			else pending.push(call.value);
		});
	}

	private apply(v: ConversationView, initial: boolean): void {
		if (this.disposed) return;
		const live = v.docs["pi.live"] as LiveState | undefined;
		const running = !!live?.run;
		// a run that starts in this commit starts before its first entry (the user message)
		if (running && !this.run) {
			this.run = true;
			this.onEvent({ type: "run_start" });
		}
		for (const e of v.entries) {
			const id = e.id as number;
			if (id <= this.lastId) continue;
			this.lastId = id;
			if (e.kind === "pi.reset") this.resets++;
			for (const ev of entryEvents(e)) {
				if (ev.type === "assistant" && ev.text) this.lastText = ev.text;
				this.onEvent(ev);
			}
			this.emitContext(e);
		}
		const partial = live?.generation?.message as AnyMsg | undefined;
		if (partial && partial.role === "assistant") {
			const text = textOf(partial.content);
			if (text) this.onEvent({ type: "assistant", text, done: false });
		}
		this.inbox = v.docs["pi.inbox"] as InboxState | undefined;
		const q = inboxTexts(this.inbox);
		q.followUp.push(...this.held);
		const key = JSON.stringify(q);
		if (key !== this.queueKey || (initial && (q.steering.length || q.followUp.length))) {
			this.queueKey = key;
			this.onEvent({ type: "queue", ...q });
		}
		if (!running && this.run) {
			this.run = false;
			const failure = live?.runFailure;
			if (failure && failure.reason !== "aborted") this.onEvent({ type: "error", message: `run ended without an answer: ${failure.reason}${failure.detail ? ` (${failure.detail})` : ""}` });
			const aborted = failure?.reason === "aborted";
			this.onEvent({ type: "settled", aborted });
			if (!aborted && !failure) void this.maybeRollover([...v.entries].reverse().find((e) => e.kind === "pi.assistant") ?? this.lastContext);
		}
	}

	private lastContext: EntryRecord | undefined;

	/** Context use after an answer (its usage) or after a reset (the handoff note only, estimated). */
	private emitContext(e: EntryRecord | undefined): void {
		if (!e) return;
		const window = this.model?.contextWindow;
		if (!window) return;
		if (e.kind === "pi.assistant") {
			const tokens = usageTokens((e.model ?? [])[0]);
			if (tokens) this.onEvent({ type: "context", tokens, window });
		} else if (e.kind === "pi.reset") {
			const text = (e.model ?? []).map((m) => textOf((m as AnyMsg).content)).join("");
			this.onEvent({ type: "context", tokens: Math.ceil(text.length / 4), window });
		} else return;
		this.lastContext = e;
	}

	isBusy(): boolean {
		return this.run || this.sending > 0 || this.rolling;
	}

	send(text: string): void {
		if (this.rolling) {
			this.held.push(text);
			this.emitQueue();
			return;
		}
		this.sending++;
		this.conv.submit({ type: "input", content: text, whenBusy: "followUp" }, ctx).then(
			() => {
				this.sending--;
			},
			(err: unknown) => {
				this.sending--;
				this.onEvent({ type: "error", message: err instanceof Error ? err.message : String(err) });
			},
		);
	}

	async abort(): Promise<void> {
		this.held = [];
		this.rollAbort?.abort();
		await this.conv.abort(ctx);
	}

	/** Messages held during a rollover (not in the store yet): taken out, for the manager to keep. */
	takeHeld(): string[] {
		const out = this.held.splice(0);
		if (out.length) this.emitQueue();
		return out;
	}

	private emitQueue(): void {
		const q = inboxTexts(this.inbox);
		q.followUp.push(...this.held);
		this.queueKey = JSON.stringify(q);
		this.onEvent({ type: "queue", ...q });
	}

	clearQueue(): string[] {
		const q = inboxTexts(this.inbox);
		for (const it of this.inbox?.items ?? []) if (it.mode !== "write") void this.h.abortSubmission(it.id, ctx, this.conv.id).catch(() => {});
		const held = this.held.splice(0);
		this.inbox = { items: (this.inbox?.items ?? []).filter((it) => it.mode === "write") };
		this.queueKey = JSON.stringify({ steering: [], followUp: [] });
		this.onEvent({ type: "queue", steering: [], followUp: [] });
		return [...q.steering, ...q.followUp, ...held];
	}

	/**
	 * Stop following the conversation. Its work goes on (or stays pending in the store). Messages held
	 * by a rollover are not in the store: the manager takes them out first (takeHeld).
	 */
	dispose(): void {
		this.disposed = true;
		this.rollAbort?.abort();
		void this.watch?.stop();
		this.watch = undefined;
	}

	lastAssistantText(): string | undefined {
		return this.lastText;
	}

	/**
	 * `/orchestrator rollover <id>`: roll over now, whatever the context use, and start the backoff over.
	 * Refused while the worker has work; a failure is thrown (the caller reports it).
	 */
	async rolloverNow(): Promise<string> {
		if (this.rolling) return "a rollover is already running";
		if (this.hasWork() || (await this.busyInStore())) throw new Error(`${this.opts.id} is busy; retry the rollover once it is idle`);
		if (this.lastContext?.kind !== "pi.assistant") return `${this.opts.id} has nothing new to roll over`;
		this.setRetry(undefined);
		const outcome = await this.maybeRollover(this.lastContext, true);
		if (outcome.kind === "failed") throw new Error(`rollover of ${this.opts.id} failed: ${outcome.error}`);
		if (outcome.kind === "deferred") return `${this.opts.id} got new work; the rollover runs at its next settle`;
		if (outcome.kind === "rolled") return `${this.opts.id} rolled over to a handoff note`;
		return `${this.opts.id}: nothing to roll over`;
	}

	private setRetry(next: RetryState | undefined): void {
		if (!next && !this.retry) return;
		this.retry = next;
		this.onEvent({ type: "rollover_retry", state: next });
	}

	/**
	 * At the end of a run (or when re-attached idle): past the threshold, write a handoff note and reset
	 * the conversation to it. `last` is the newest answer; a reset after it means it was rolled over.
	 * A rollover that fails is retried with a backoff and a cap (core/retry.ts), not at every settle;
	 * `manual` (rolloverNow) ignores the threshold and the backoff, and leaves the reporting to its caller.
	 */
	private async maybeRollover(
		last: EntryRecord | undefined,
		manual = false,
	): Promise<{ kind: "skipped" | "rolled" | "deferred" } | { kind: "failed"; error: string }> {
		if (last?.kind !== "pi.assistant") return { kind: "skipped" };
		const now = this.d.now ?? Date.now;
		const msg = (last.model ?? [])[0] as AnyMsg | undefined;
		const tokens = usageTokens(msg);
		const threshold = rolloverThreshold(
			this.model?.contextWindow,
			this.d.rolloverAt?.() ?? 70,
			this.d.rolloverTokens ?? (Number(process.env.PI_ORCHESTRATOR_ROLLOVER_TOKENS) || undefined),
		);
		if (this.rolling || this.disposed) return { kind: "skipped" };
		if (!manual && (!tokens || tokens < threshold || !mayRetry(this.retry, now()))) return { kind: "skipped" };
		// new work already on its way: a reset now would end its run; the next settle tries again
		if (this.hasWork()) return { kind: "deferred" };
		this.rolling = true;
		this.rollAbort = new AbortController();
		const signal = this.rollAbort.signal;
		const why = manual ? "rollover requested by hand" : tokens ? `context at ${tokens} tokens` : "context past the rollover point";
		this.onEvent({ type: "notice", text: `${why}: writing a handoff note and rolling over` });
		const rolled = () => {
			if (this.retry?.failures && !manual)
				this.d.notice?.(`orchestrator: rollover of ${this.opts.id} succeeded after ${this.retry.failures} failed attempt(s)`, "info");
			this.setRetry(undefined);
			return { kind: "rolled" as const };
		};
		try {
			const view = await this.conv.context(ctx);
			const upTo = Math.max(0, ...view.entries.map((e) => e.id as number));
			const kept = this.keptNote;
			if (kept) {
				// a note written before a deferral: reuse it, with what happened since as a verbatim transcript
				const since = view.entries.flatMap((e, i) => ((e.id as number) > kept.upTo ? view.contributions[i] : []));
				const tail = serializeTranscript(since as AnyMsg[], 60_000);
				const note = tail ? `${kept.note}\n\n## Since this note was written (transcript)\n\n${tail}` : kept.note;
				if (await this.placeReset(note)) {
					this.keptNote = undefined;
					return rolled();
				}
				this.keptNote = { note, upTo };
				return { kind: "deferred" };
			}
			const transcript = serializeTranscript(view.messages as AnyMsg[]);
			const answer = await this.models.completeSimple(
				this.model,
				{
					systemPrompt: WORKER_HANDOFF_SYSTEM,
					messages: [
						{
							role: "user",
							content: handoffRequest(transcript, `The agent's role prompt (its standing instructions):\n<role>\n${this.opts.appendSystemPrompt}\n</role>`),
							timestamp: Date.now(),
						},
					],
				},
				{ signal },
			);
			if (signal.aborted || this.disposed) return { kind: "skipped" };
			const note = textOf(answer?.content).trim();
			if (!note || answer?.stopReason === "error" || answer?.stopReason === "aborted") throw new Error(answer?.errorMessage || "empty handoff note");
			// a run that started while the note was written must not be ended by the reset: keep the note
			if (await this.placeReset(note)) return rolled();
			this.keptNote = { note, upTo };
			return { kind: "deferred" };
		} catch (err) {
			if (signal.aborted || this.disposed) return { kind: "skipped" };
			const error = (err as Error).message;
			this.onEvent({ type: "notice", text: `rollover failed, keeping the current context: ${error}` });
			const next = failed(this.retry, error, now());
			this.setRetry(next);
			const text = manual ? undefined : failureNotice(next, `rollover of ${this.opts.id}`, `/orchestrator rollover ${this.opts.id}`, now());
			if (text) this.d.notice?.(text, "warning");
			return { kind: "failed", error };
		} finally {
			this.rolling = false;
			this.rollAbort = undefined;
			// after a dispose the manager took the held messages out (takeHeld) before detaching
			if (!this.disposed) for (const t of this.held.splice(0)) this.send(t);
		}
	}

	/** Reset to the note unless new work arrived; false = deferred to the next settle. */
	private async placeReset(note: string): Promise<boolean> {
		if (this.hasWork() || (await this.busyInStore())) {
			this.onEvent({ type: "notice", text: "rollover deferred: the worker has new work; the handoff note is kept for the next settle" });
			return false;
		}
		const n = this.resets + 1;
		await this.conv.reset(workerHandoffMessage(note, n), ctx);
		this.onEvent({ type: "rollover", count: n, note });
		return true;
	}

	/** Work this handle knows of: a run, a submit in flight, queued input. */
	private hasWork(): boolean {
		return this.run || this.sending > 0 || (this.inbox?.items ?? []).some((it) => it.mode !== "write");
	}

	/** Live tasks or queued input of this conversation, as the store has them now. */
	private async busyInStore(): Promise<boolean> {
		const insp = await this.h.inspect(ctx);
		return (
			insp.tasks.some((t) => (t.record.conversationId as number) === this.conversationId && !t.record.background) ||
			insp.submissions.some((s) => (s.conversationId as number) === this.conversationId && s.status === "queued")
		);
	}
}
