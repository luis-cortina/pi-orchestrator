import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionHost, StartOptions, WorkerEvent, WorkerHandle } from "../../src/core/host.ts";
import { Inbox, type InboxEntry } from "../../src/core/inbox.ts";
import { Manager } from "../../src/core/manager.ts";
import { Registry } from "../../src/core/registry.ts";

export const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
Object.assign(process.env, GIT_ENV);

export function sh(cwd: string, cmd: string): string {
	return execFileSync("sh", ["-c", cmd], { cwd, env: { ...process.env, ...GIT_ENV } }).toString().trim();
}

/** A temp dir holding a git repo (`<dir>/my-project`, branch main, one commit) and a state home. */
export function tempRepo(): { dir: string; repo: string; home: string; cleanup: () => void } {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-test-")));
	const repo = join(dir, "my-project");
	sh(dir, `mkdir -p ${repo} && cd ${repo} && git init -q -b main && echo hi > README.md && git add . && git commit -qm init`);
	return { dir, repo, home: join(dir, "home"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export class FakeHandle implements WorkerHandle {
	sessionFile: string | undefined;
	durable?: boolean;
	conversationId?: number;
	/** Durable: messages held during a rollover (takeHeld). */
	held: string[] = [];
	takeHeld(): string[] {
		return this.held.splice(0);
	}
	history: WorkerEvent[] = [];
	busy = false;
	sent: string[] = [];
	followUps: string[] = [];
	aborted = 0;
	disposed = false;
	lastText: string | undefined;
	readonly opts: StartOptions;
	readonly emit: (e: WorkerEvent) => void;
	constructor(opts: StartOptions, emit: (e: WorkerEvent) => void) {
		this.opts = opts;
		this.emit = emit;
		this.sessionFile = opts.sessionFile ?? join(opts.sessionDir, `${opts.id}.jsonl`);
	}
	isBusy() {
		return this.busy;
	}
	send(text: string) {
		if (this.busy) {
			this.followUps.push(text);
			this.emit({ type: "queue", steering: [], followUp: [...this.followUps] });
		} else {
			this.sent.push(text);
			this.busy = true;
			this.emit({ type: "run_start" });
			this.emit({ type: "user", text });
		}
	}
	/** Finish the current run with an assistant reply. */
	finish(reply = "ok", aborted = false) {
		this.lastText = reply;
		this.emit({ type: "assistant", text: reply, done: true });
		this.busy = false;
		this.emit({ type: "settled", aborted });
	}
	/** The worker pulls its oldest follow-up, as pi does after a turn: queue_update first, then the user message. */
	deliverFollowUp() {
		const text = this.followUps.shift();
		if (text === undefined) throw new Error("no follow-up queued");
		this.emit({ type: "queue", steering: [], followUp: [...this.followUps] });
		this.emit({ type: "user", text });
	}
	clearQueue() {
		const all = this.followUps.splice(0);
		this.emit({ type: "queue", steering: [], followUp: [] });
		return all;
	}
	async abort() {
		this.aborted++;
		if (this.busy) this.finish("", true);
	}
	dispose() {
		this.disposed = true;
	}
	lastAssistantText() {
		return this.lastText;
	}
	/** Call one of this worker's tools by name, as the model would. */
	async tool(name: string, params: unknown) {
		const t = this.opts.tools.find((x) => x.name === name);
		if (!t) throw new Error(`no tool ${name}`);
		return t.execute("call", params, undefined, undefined, undefined as never);
	}
}

export class FakeHost implements SessionHost {
	/** Play the durable runtime: handles are durable, with a conversation id per worker. */
	readonly durable: boolean;
	/** unavailable() answers this (durable runtime cannot open). */
	unavailableReason: string | undefined;
	private nextConversation = 1;
	constructor(opts?: { durable?: boolean }) {
		this.durable = !!opts?.durable;
	}
	async unavailable(): Promise<string | undefined> {
		return this.unavailableReason;
	}
	/** Conversations whose detached work was stopped (release), and what release returns. */
	released: number[] = [];
	releaseQueued: string[] = [];
	async release(conversationId: number): Promise<string[]> {
		this.released.push(conversationId);
		return this.releaseQueued.splice(0);
	}
	handles = new Map<string, FakeHandle>();
	starts: StartOptions[] = [];
	failNext = false;
	badModels = new Set<string>();
	history: WorkerEvent[] = [];
	/** Make start() take this long (to observe concurrent starts). */
	startDelayMs = 0;
	running = 0;
	maxRunning = 0;
	async checkModel(model: string): Promise<void> {
		if (this.badModels.has(model)) throw new Error(`unknown model "${model}"`);
	}
	async start(opts: StartOptions, onEvent: (e: WorkerEvent) => void): Promise<WorkerHandle> {
		this.starts.push(opts);
		if (this.startDelayMs) {
			this.maxRunning = Math.max(this.maxRunning, ++this.running);
			await new Promise((r) => setTimeout(r, this.startDelayMs));
			this.running--;
		}
		if (this.failNext) {
			this.failNext = false;
			throw new Error("boom");
		}
		const h = new FakeHandle(opts, onEvent);
		if (this.durable) {
			h.durable = true;
			h.sessionFile = undefined;
			h.conversationId = opts.conversationId ?? this.nextConversation++;
			if (opts.conversationId !== undefined) h.history = this.history;
		} else if (opts.sessionFile) h.history = this.history;
		this.handles.set(opts.id, h);
		return h;
	}
	h(id: string): FakeHandle {
		const h = this.handles.get(id);
		if (!h) throw new Error(`no handle ${id}`);
		return h;
	}
}

export interface Harness {
	m: Manager;
	host: FakeHost;
	durableHost?: FakeHost;
	notices: string[];
	registry: Registry;
	delivered: Array<{ text: string; entries: InboxEntry[]; trigger: boolean }>;
	orch: { idle: boolean };
	repo: string;
	home: string;
	cleanup: () => void;
}

export async function harness(
	opts: {
		publishDefault?: () => Promise<boolean>;
		at?: { repo: string; home: string; cleanup: () => void };
		host?: FakeHost;
		restoreConcurrency?: number;
		/** A fake durable host (FakeHost({durable: true})); absent = classic only. */
		durableHost?: FakeHost;
		/** gh for merging (orch_merge / autoMerge). */
		gh?: import("../../src/core/gh.ts").GhClient;
	} = {},
): Promise<Harness> {
	const t = opts.at ?? tempRepo();
	const registry = new Registry(t.repo, t.home);
	const host = opts.host ?? new FakeHost();
	const delivered: Harness["delivered"] = [];
	const notices: string[] = [];
	const orch = { idle: true };
	const inbox = new Inbox({ isIdle: () => orch.idle, deliver: (text, entries, trigger) => delivered.push({ text, entries, trigger }) });
	const { workerTools } = await import("../../src/core/tools.ts");
	const m: Manager = new Manager({
		registry,
		host,
		inbox,
		workerTools: (id) => workerTools(m, id),
		defaultModel: () => "test/model",
		publishDefault: opts.publishDefault,
		restoreConcurrency: opts.restoreConcurrency,
		restoreStaggerMs: 0,
		durableHost: opts.durableHost,
		notice: (text) => notices.push(text),
		gh: opts.gh,
	});
	return { m, host, durableHost: opts.durableHost, notices, registry, delivered, orch, repo: t.repo, home: t.home, cleanup: t.cleanup };
}
