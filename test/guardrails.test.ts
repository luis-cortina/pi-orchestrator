/** Guardrails (worker cap, stuck detection) and the three bugs: mode off during a start, owner pid reuse, rollover retries. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { ownerAlive, Registry } from "../src/core/registry.ts";
import { ChatStore } from "../src/core/chats.ts";
import { OrchestratorChat, ROLLOVER_COMMAND } from "../src/orchestrator-chat.ts";
import { durableHost, EventLog, fauxModels, startOpts } from "./helpers/durable.ts";
import { FakeHost, harness } from "./helpers/fixtures.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function diskRegistry(r: Registry) {
	return JSON.parse(readFileSync(join(r.dir, "registry.json"), "utf8"));
}

// ---- bug: /orchestrator off while a worker is still starting ------------------------------------

test("bug: mode off while a worker is starting keeps the claim; the worker ends up tracked", async () => {
	const host = new FakeHost();
	host.startDelayMs = 80;
	const h = await harness({ host });
	try {
		h.m.claim();
		h.m.setActive(true);
		const spawning = h.m.spawn({ name: "w", prompt: "do it" });
		await sleep(20); // the worker's session is starting
		// what /orchestrator off does
		h.m.setActive(false);
		if (!h.m.hasRunningWorkers()) h.registry.release();
		const r = await spawning;
		assert.ok(h.registry.isOwner(), "the claim is kept while a worker starts");
		const disk = diskRegistry(h.registry).sessions.find((s: { id: string }) => s.id === r.id);
		assert.equal(disk.activity, "active", "the worker's state reached registry.json");
	} finally {
		h.cleanup();
	}
});

test("bug: a worker whose start finishes after this process lost the repo is stopped, not left running untracked", async () => {
	const host = new FakeHost();
	host.startDelayMs = 80;
	const h = await harness({ host });
	try {
		h.m.claim();
		const spawning = h.m.spawn({ name: "w", prompt: "do it" });
		await sleep(20);
		h.registry.release();
		const other = new Registry(h.repo, h.home, { pid: 1 }); // another live pi takes the repo over
		assert.equal(other.claim(), undefined);
		await assert.rejects(spawning, /no longer owns|another pi process/);
		const handle = [...host.handles.values()][0];
		assert.ok(handle.disposed, "the session was stopped");
		assert.equal(handle.sent.length, 0, "the task was never delivered");
		assert.equal(h.m.hasRunningWorkers(), false);
	} finally {
		h.cleanup();
	}
});

test("bug: a session shutdown while a spawn is starting marks that worker interrupted and stops it", async () => {
	const host = new FakeHost();
	host.startDelayMs = 80;
	const h = await harness({ host });
	try {
		h.m.claim();
		const spawning = h.m.spawn({ name: "w", prompt: "do it" }).catch((e: Error) => e);
		await sleep(20);
		await h.m.shutdown("reload");
		h.registry.release();
		await spawning;
		const handle = [...host.handles.values()][0];
		assert.ok(!handle || handle.disposed, "no session is left running");
		const disk = diskRegistry(h.registry).sessions[0];
		assert.ok(disk.interrupted || disk.terminated, `tracked: ${JSON.stringify(disk)}`);
	} finally {
		h.cleanup();
	}
});

// ---- bug: owner pid reused by an unrelated process ------------------------------------------------

test("bug: a crashed owner whose pid now belongs to an unrelated process does not block a new claim", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-pid-")));
	const repo = join(dir, "repo");
	mkdirSync(repo);
	// an unrelated live process that got the crashed owner's pid: it started long after the owner did
	const unrelated = spawn("sleep", ["30"], { stdio: "ignore" });
	try {
		await sleep(100);
		const probe = new Registry(repo, join(dir, "home"));
		mkdirSync(probe.dir, { recursive: true });
		const ownerStartedAt = Date.now() - 3_600_000; // the crashed owner started an hour ago
		writeFileSync(
			join(probe.dir, "registry.json"),
			JSON.stringify({ version: 1, counter: 0, owner: { pid: unrelated.pid, startedAt: ownerStartedAt }, settings: {}, sessions: [] }),
		);
		const r = new Registry(repo, join(dir, "home"));
		assert.equal(r.claim(), undefined, "the pid is alive but it is not the owner that recorded it");
		assert.ok(r.isOwner());
		const disk = diskRegistry(r);
		assert.equal(disk.owner.pid, process.pid);
		assert.equal(typeof disk.owner.startedAt, "number", "the new owner records its own start time");
		assert.equal(typeof disk.owner.bootStart, "number", "and its start since boot");
	} finally {
		unrelated.kill();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pid reuse guard: an owner whose pid and start time match still blocks; a record without a start time is trusted by pid", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-pid-")));
	const repo = join(dir, "repo");
	mkdirSync(repo);
	const owner = spawn("sleep", ["30"], { stdio: "ignore" });
	const startedAt = Date.now();
	try {
		await sleep(100);
		const probe = new Registry(repo, join(dir, "home"));
		mkdirSync(probe.dir, { recursive: true });
		const file = join(probe.dir, "registry.json");
		writeFileSync(file, JSON.stringify({ version: 1, counter: 0, owner: { pid: owner.pid, startedAt }, settings: {}, sessions: [] }));
		assert.equal(new Registry(repo, join(dir, "home")).claim(), owner.pid, "same pid, same start time: the owner is alive");
		writeFileSync(file, JSON.stringify({ version: 1, counter: 0, owner: { pid: owner.pid }, settings: {}, sessions: [] }));
		assert.equal(new Registry(repo, join(dir, "home")).claim(), owner.pid, "older records (no start time): pid liveness as before");
	} finally {
		owner.kill();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- bug: a rollover that keeps failing -----------------------------------------------------------

test("bug: a worker rollover that keeps failing backs off, gives up after a cap, notices once per state, and can be retried by hand", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-roll-")));
	const state = join(root, "state");
	const cwd = join(root, "work");
	mkdirSync(state, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	try {
		let noteAsks = 0;
		let noteOk = false;
		let answers = 0;
		const step = (ctx: unknown) => {
			if (/Write the handoff note now/.test(JSON.stringify(ctx))) {
				noteAsks++;
				return noteOk ? fauxAssistantMessage("## Task\nNOTE") : fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider down" });
			}
			return fauxAssistantMessage(`answer ${++answers}`);
		};
		const { models } = fauxModels(Array.from({ length: 40 }, () => step));
		let now = 1_000_000;
		const { host, notices } = durableHost(state, models, new Map(), { rolloverTokens: 1, now: () => now });
		const log = new EventLog();
		const h = await host.start(startOpts("w-1", cwd), log.on);
		const turn = async (n: number, text: string) => {
			h.send(text);
			await log.settled(n);
			await sleep(150); // the rollover attempt after the settle
		};
		await turn(1, "one");
		assert.equal(noteAsks, 1);
		assert.equal(notices.length, 1, `one notice for the first failure: ${notices}`);
		assert.match(notices[0], /rollover of w-1 failed.*provider down.*retry/i);
		await turn(2, "two");
		await turn(3, "three");
		assert.equal(noteAsks, 1, "no attempt while backing off (not every turn)");
		assert.equal(notices.length, 1);
		// backoff over: the next settle tries again; still failing, no new notice
		now += 60 * 60_000;
		await turn(4, "four");
		assert.equal(noteAsks, 2);
		assert.equal(notices.length, 1, "no notice for a repeated failure");
		now += 60 * 60_000;
		await turn(5, "five");
		now += 60 * 60_000;
		await turn(6, "six");
		assert.equal(noteAsks, 4);
		assert.equal(notices.length, 2, `one notice when it gives up: ${notices}`);
		assert.match(notices[1], /stopped|gave up/i);
		now += 24 * 60 * 60_000;
		await turn(7, "seven");
		assert.equal(noteAsks, 4, "no automatic attempt after the cap");
		// manual retry
		noteOk = true;
		const msg = await h.rolloverNow!();
		assert.match(msg, /rolled over/);
		assert.equal(noteAsks, 5);
		assert.ok(log.events.some((e) => e.type === "rollover"));
		const notes = log.events.flatMap((e) => (e.type === "notice" ? [e.text] : []));
		assert.ok(notes.some((t) => /^rollover requested by hand: writing a handoff note/.test(t)), `${notes}`);
		assert.ok(!notes.some((t) => /undefined/.test(t)), `no "undefined" in a notice: ${notes}`);
		h.dispose();
		await host.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("bug: an orchestrator rollover that keeps failing backs off, gives up after a cap, notices once per state; /orchestrator rollover retries", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-chatroll-")));
	try {
		const store = new ChatStore(join(dir, "state"));
		const sent: string[] = [];
		const notices: string[] = [];
		let now = 1_000_000;
		let completions = 0;
		let noteOk = false;
		const chat = new OrchestratorChat({
			pi: { sendUserMessage: ((t: string) => void sent.push(t)) as never },
			store: () => store,
			active: () => true,
			rolloverAt: () => 70,
			facts: () => "",
			modeEntry: () => ({ customType: "orchestrator-mode", data: { active: true } }),
			notice: (text) => notices.push(text),
			pollMs: 5,
			now: () => now,
		});
		const file = join(dir, "o.jsonl");
		writeFileSync(file, "{}\n");
		const ctx = {
			hasUI: false,
			model: { provider: "p", id: "m" },
			isIdle: () => true,
			getContextUsage: () => ({ tokens: 90_000, contextWindow: 100_000, percent: 90 }),
			sessionManager: { getSessionFile: () => file, getBranch: () => [{ id: "e1", type: "message", message: { role: "user", content: "hi" } }] },
			modelRegistry: {
				complete: async () => {
					completions++;
					return noteOk
						? { role: "assistant", content: [{ type: "text", text: "## Goal\nG" }], stopReason: "stop" }
						: { role: "assistant", content: [], stopReason: "error", errorMessage: "provider down" };
				},
			},
			newSession: async () => {
				throw new Error("cannot create session");
			},
		} as never;
		chat.attach(ctx);
		const failures = () => notices.filter((n) => /fail|stopped/i.test(n));
		await chat.settled(ctx);
		assert.equal(completions, 1);
		assert.equal(failures().length, 1, `one notice: ${notices}`);
		await chat.settled(ctx);
		await chat.settled(ctx);
		assert.equal(completions, 1, "no new attempt every turn while backing off");
		assert.equal(failures().length, 1);
		for (let i = 0; i < 3; i++) {
			now += 60 * 60_000;
			await chat.settled(ctx);
		}
		assert.equal(completions, 4);
		assert.equal(failures().length, 2, `a notice when it gives up: ${notices}`);
		now += 24 * 60 * 60_000;
		await chat.settled(ctx);
		assert.equal(completions, 4, "no automatic attempt after the cap");
		assert.deepEqual(sent, []);

		// the note is written now, but the switch itself keeps failing: the dispatched command backs off too
		noteOk = true;
		await assert.rejects(chat.rollover(ctx), /cannot create session/, "a manual retry runs and reports its own error");
		assert.equal(completions, 5);
		// the note is pending now; the automatic dispatch at the next settle is held by the backoff
		await chat.settled(ctx);
		await sleep(30);
		assert.deepEqual(sent, [], "the failed manual retry started a new backoff");
		now += 60 * 60_000;
		await chat.settled(ctx);
		await sleep(30);
		assert.deepEqual(sent, [ROLLOVER_COMMAND]);
		// the dispatched (automatic) command fails: counted, and not reported again
		const before = notices.length;
		assert.equal(await chat.rollover(ctx), undefined);
		assert.equal(notices.length, before, "a repeated failure is not noticed again");
		await chat.settled(ctx);
		await sleep(30);
		assert.deepEqual(sent, [ROLLOVER_COMMAND], "backing off again");
		store.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- worker cap ------------------------------------------------------------------------------------

test("cap: a spawn past maxWorkers fails with code capacity before anything is created; a kill frees a slot", async () => {
	const h = await harness();
	try {
		h.m.claim();
		h.m.setMaxWorkers(2);
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		await h.m.spawn({ name: "b", prompt: "t" });
		const err = await h.m.spawn({ name: "c", prompt: "t" }).catch((e: Error & { code?: string }) => e);
		assert.ok(err instanceof Error);
		assert.equal((err as Error & { code?: string }).code, "capacity");
		assert.match(err.message, /2 workers already running \(maxWorkers 2\)/);
		assert.equal(h.registry.all().length, 2, "no record, worktree or branch for the refused spawn");
		await h.m.kill(a.id);
		await h.m.spawn({ name: "c", prompt: "t" });
		assert.throws(() => h.m.setMaxWorkers(0), /at least 1/);
		assert.equal(diskRegistry(h.registry).settings.maxWorkers, 2, "persisted");
	} finally {
		h.cleanup();
	}
});

test("cap: concurrent spawns cannot overshoot it; exited workers do not count", async () => {
	const host = new FakeHost();
	host.startDelayMs = 30;
	const h = await harness({ host });
	try {
		h.m.claim();
		h.m.setMaxWorkers(2);
		const results = await Promise.allSettled([1, 2, 3].map((i) => h.m.spawn({ name: `w${i}`, prompt: "t" })));
		assert.deepEqual(
			results.map((r) => r.status),
			["fulfilled", "fulfilled", "rejected"],
		);
		// a worker whose session failed holds no slot
		host.failNext = true;
		const [first] = h.m.list();
		await h.m.kill(first.id);
		await assert.rejects(h.m.spawn({ name: "bad", prompt: "t" }), /boom/);
		await h.m.spawn({ name: "ok", prompt: "t" });
	} finally {
		h.cleanup();
	}
});

test("cap: a manual restore past it fails with code capacity", async () => {
	const h = await harness();
	try {
		h.m.claim();
		h.m.setMaxWorkers(1);
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		await h.m.kill(a.id);
		await h.m.spawn({ name: "b", prompt: "t" });
		await assert.rejects(h.m.restore(a.id), (e: Error & { code?: string }) => e.code === "capacity");
	} finally {
		h.cleanup();
	}
});

test("cap: an automatic restore starts at most maxWorkers, queues the rest in slot order, and starts them as slots free up", async () => {
	const h = await harness();
	try {
		h.m.claim();
		h.m.setMaxWorkers(5);
		const ids: string[] = [];
		for (let i = 0; i < 4; i++) ids.push((await h.m.spawn({ name: `w${i}`, prompt: "t" })).id);
		await h.m.shutdown("reload");

		const h1 = await harness({ at: { repo: h.repo, home: h.home, cleanup: () => {} } });
		h1.m.claim();
		h1.m.setMaxWorkers(2);
		h1.m.setActive(true);
		const s = await h1.m.autoRestore();
		assert.deepEqual(s?.continuing, ids.slice(0, 2), "the first two, in dashboard order");
		assert.deepEqual(s?.queued, ids.slice(2));
		assert.match(s!.text, /wait for a free worker slot \(maxWorkers 2\)/);
		assert.ok(h1.registry.get(ids[2])!.interrupted, "a queued worker keeps its interruption (the queue survives a restart)");
		assert.equal(h1.m.occupied(), 2);
		// a slot frees up: the next one comes back by itself
		await h1.m.kill(ids[0]);
		for (let i = 0; i < 50 && !h1.host.handles.has(ids[2]); i++) await sleep(10);
		assert.ok(h1.host.handles.has(ids[2]), "started when a slot freed up");
		assert.ok(!h1.host.handles.has(ids[3]), "the last one still waits");
		assert.ok(h1.notices.some((n) => /restored 1 worker/.test(n)), `a notice for the late restore: ${h1.notices}`);
		// raising the cap starts the rest
		h1.m.setMaxWorkers(3);
		for (let i = 0; i < 50 && !h1.host.handles.has(ids[3]); i++) await sleep(10);
		assert.ok(h1.host.handles.has(ids[3]));
		await h1.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("cap: at store open, a durable worker queued for a slot is held (continued later), not resumed headless", async () => {
	const h = await harness({ durableHost: new FakeHost({ durable: true }) });
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		const b = await h.m.spawn({ name: "b", prompt: "t" });
		await h.m.shutdown("reload");
		const next = await harness({ durableHost: new FakeHost({ durable: true }), at: { repo: h.repo, home: h.home, cleanup: () => {} } });
		next.m.claim();
		next.m.setMaxWorkers(1);
		assert.equal(next.m.admitDurable(a.durableConversationId!), "run", "first in line gets the slot");
		assert.equal(next.m.admitDurable(b.durableConversationId!), "hold", "queued: held");
	} finally {
		h.cleanup();
	}
});

// ---- stuck / idle detection -------------------------------------------------------------------------

const MIN = 60_000;

test("stuck: a running worker with no progress is nudged once, then flagged and reported once per episode", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const r = await h.m.spawn({ name: "w", prompt: "task" });
		const handle = h.host.h(r.id);
		const t0 = Date.now();
		h.m.checkStuck(t0 + 5 * MIN);
		assert.equal(handle.followUps.length, 0, "not before stuckAfter (10 min)");
		h.m.checkStuck(t0 + 11 * MIN);
		assert.equal(handle.followUps.length, 1, "one nudge");
		assert.match(handle.followUps[0], /^\[from orchestrator system\] You have shown no progress for 10 minutes\. Report your status now with orch_report/);
		assert.equal(h.m.get(r.id)!.status, "working", "not flagged yet");
		h.m.checkStuck(t0 + 15 * MIN);
		assert.equal(handle.followUps.length, 1, "no second nudge");
		h.m.checkStuck(t0 + 22 * MIN);
		assert.equal(h.m.get(r.id)!.status, "stuck", "flagged on the dashboard");
		const stuck = h.delivered.flatMap((d) => d.entries).filter((e) => e.kind === "stuck");
		assert.equal(stuck.length, 1);
		assert.match(stuck[0].text, /\[stuck detection\] no progress/);
		h.m.checkStuck(t0 + 40 * MIN);
		assert.equal(h.delivered.flatMap((d) => d.entries).filter((e) => e.kind === "stuck").length, 1, "reported once per episode");
		// progress ends the episode
		handle.emit({ type: "assistant", text: "back", done: false });
		assert.equal(h.m.get(r.id)!.status, "working");
		assert.equal(h.m.get(r.id)!.stuck, undefined);
	} finally {
		h.cleanup();
	}
});

test("stuck: a worker waiting on a long tool call is never flagged", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const r = await h.m.spawn({ name: "w", prompt: "task" });
		const handle = h.host.h(r.id);
		handle.emit({ type: "tool_start", id: "t1", name: "bash", args: { command: "npm test" } });
		const t0 = Date.now();
		for (const m of [11, 25, 60, 120]) h.m.checkStuck(t0 + m * MIN);
		assert.equal(handle.followUps.length, 0);
		assert.equal(h.m.get(r.id)!.stuck, undefined);
		handle.emit({ type: "tool_end", id: "t1", name: "bash", text: "ok", isError: false });
		h.m.checkStuck(Date.now() + 11 * MIN);
		assert.equal(handle.followUps.length, 1, "after the tool call ends, the clock runs again");
	} finally {
		h.cleanup();
	}
});

test("stuck: an idle worker that did not report done / needs_input is nudged, then flagged; a report ends it", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const r = await h.m.spawn({ name: "w", prompt: "task" });
		const handle = h.host.h(r.id);
		handle.finish("I think it works");
		const t0 = Date.now();
		h.m.checkStuck(t0 + 11 * MIN);
		assert.equal(handle.sent.length, 2, "nudged (a turn, the worker was idle)");
		assert.match(handle.sent[1], /went idle without reporting done or needs_input/);
		handle.finish("still nothing"); // the nudge turn ends without a report
		h.m.checkStuck(t0 + 22 * MIN);
		assert.equal(h.m.get(r.id)!.status, "stuck");
		assert.equal(h.delivered.flatMap((d) => d.entries).filter((e) => e.kind === "stuck").length, 1);
		await handle.tool("orch_report", { kind: "done", note: "done now" });
		assert.equal(h.m.get(r.id)!.status, "idle");
		h.m.checkStuck(t0 + 60 * MIN);
		assert.equal(handle.sent.length, 2, "reported done: nothing more");
	} finally {
		h.cleanup();
	}
});

test("stuck: a worker that reported done, or was never given work, or is waiting on input is left alone; stuckAfter 0 turns it off", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const done = await h.m.spawn({ name: "done", prompt: "task" });
		await h.host.h(done.id).tool("orch_report", { kind: "done", note: "ok" });
		h.host.h(done.id).finish("ok");
		const asks = await h.m.spawn({ name: "asks", prompt: "task" });
		await h.host.h(asks.id).tool("orch_report", { kind: "needs_input", note: "which db?" });
		h.host.h(asks.id).finish("waiting");
		h.m.checkStuck(Date.now() + 60 * MIN);
		assert.equal(h.host.h(done.id).sent.length, 1);
		assert.equal(h.host.h(asks.id).sent.length, 1);

		const busy = await h.m.spawn({ name: "busy", prompt: "task" });
		h.m.setStuckAfter(0);
		h.m.checkStuck(Date.now() + 600 * MIN);
		assert.equal(h.host.h(busy.id).followUps.length, 0, "off");
		h.m.setStuckAfter(30);
		h.m.checkStuck(Date.now() + 20 * MIN);
		assert.equal(h.host.h(busy.id).followUps.length, 0, "30 minutes now");
		h.m.checkStuck(Date.now() + 31 * MIN);
		assert.equal(h.host.h(busy.id).followUps.length, 1);
		assert.throws(() => h.m.setStuckAfter(-1), /minutes/);
	} finally {
		h.cleanup();
	}
});

test("stuck: the episode survives a restart (no second nudge); new work from the orchestrator starts a new one", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const r = await h.m.spawn({ name: "w", prompt: "task" });
		h.host.h(r.id).finish("hm");
		h.m.checkStuck(Date.now() + 11 * MIN);
		h.host.h(r.id).finish("hm again");
		assert.ok(h.m.get(r.id)!.stuck?.nudgedAt);
		await h.m.shutdown("quit");
		const h1 = await harness({ at: { repo: h.repo, home: h.home, cleanup: () => {} } });
		h1.m.claim();
		await h1.m.autoRestore();
		const handle = h1.host.h(r.id);
		h1.m.checkStuck(Date.now() + 25 * MIN); // nudged at +11 min before the restart
		assert.equal(handle.sent.length, 0, "no second nudge after the restart");
		assert.equal(h1.m.get(r.id)!.status, "stuck", "flagged instead");
		await h1.m.send(h1.m.orchestratorId, r.id, "try this instead");
		assert.equal(h1.m.get(r.id)!.stuck, undefined, "new work: a new episode");
		await h1.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("rollover by hand: a classic worker has none; an unknown or stopped worker is refused", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const r = await h.m.spawn({ name: "w", prompt: "task" });
		await assert.rejects(h.m.rolloverWorker(r.id), /classic runtime: pi compacts it/);
		await assert.rejects(h.m.rolloverWorker("nope"), /unknown session/);
		await h.m.kill(r.id);
		await assert.rejects(h.m.rolloverWorker(r.id), /not running/);
	} finally {
		h.cleanup();
	}
});

test("rollover backoff is persisted on the worker record and handed to the next session", async () => {
	const h = await harness({ durableHost: new FakeHost({ durable: true }) });
	try {
		h.m.claim();
		const r = await h.m.spawn({ name: "w", prompt: "task" });
		const state = { failures: 2, retryAt: Date.now() + 5 * MIN, error: "provider down" };
		h.durableHost!.h(r.id).emit({ type: "rollover_retry", state });
		assert.deepEqual(h.m.get(r.id)!.rolloverRetry, state);
		await h.m.shutdown("reload");
		const h1 = await harness({ durableHost: new FakeHost({ durable: true }), at: { repo: h.repo, home: h.home, cleanup: () => {} } });
		h1.m.claim();
		await h1.m.autoRestore();
		assert.deepEqual(h1.durableHost!.starts.at(-1)!.rolloverRetry, state);
		h1.durableHost!.h(r.id).emit({ type: "rollover_retry", state: undefined });
		assert.equal(h1.m.get(r.id)!.rolloverRetry, undefined);
		await h1.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("stuck: a checkpoint does not end an idle episode: one nudge, then exactly one stuck report", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const r = await h.m.spawn({ name: "w", prompt: "task" });
		const handle = h.host.h(r.id);
		handle.finish("hm");
		const t0 = Date.now();
		h.m.checkStuck(t0 + 11 * MIN);
		assert.equal(handle.sent.length, 2, "nudged");
		await handle.tool("orch_report", { kind: "checkpoint", note: "still on it" });
		handle.finish("checkpointed");
		h.m.checkStuck(t0 + 22 * MIN);
		h.m.checkStuck(t0 + 40 * MIN);
		assert.equal(handle.sent.length, 2, "no second nudge");
		assert.equal(h.m.get(r.id)!.status, "stuck");
		assert.equal(h.delivered.flatMap((d) => d.entries).filter((e) => e.kind === "stuck").length, 1);
	} finally {
		h.cleanup();
	}
});

test("stuck: a checkpoint ends a no-progress episode (it is progress)", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const r = await h.m.spawn({ name: "w", prompt: "task" });
		h.m.checkStuck(Date.now() + 11 * MIN);
		assert.equal(h.m.get(r.id)!.stuck?.reason, "no_progress");
		await h.host.h(r.id).tool("orch_report", { kind: "checkpoint", note: "progressing" });
		assert.equal(h.m.get(r.id)!.stuck, undefined);
	} finally {
		h.cleanup();
	}
});

test("stuck: a check that throws inside the timer is caught and noticed, never an uncaught exception", async () => {
	const h = await harness();
	try {
		h.m.claim();
		h.m.checkStuck = () => {
			throw new Error("kaboom");
		};
		h.m.setStuckAfter(0.02); // interval 1 s
		h.m.setActive(true);
		await sleep(1200);
		h.m.setActive(false);
		assert.ok(h.notices.some((n) => /stuck check failed: kaboom/.test(n)), `${h.notices}`);
	} finally {
		h.cleanup();
	}
});

test("pid reuse guard: a wall-clock step never makes a live owner look dead; a reused pid is dead either way", () => {
	// the owner started at wall 1_000_000 ms, 500 s after boot; now it has run 100 s
	const owner = { pid: 42, startedAt: 1_000_000, bootStart: 500 };
	const probe = (o: { now: number; uptime: number; age: number }) => ({ alive: () => true, age: () => o.age, now: () => o.now, uptime: () => o.uptime });
	assert.equal(ownerAlive(owner, probe({ now: 1_100_000, uptime: 600, age: 100 })), true, "no step");
	// Linux: ps etime is boot-relative; the wall clock jumped an hour ahead
	assert.equal(ownerAlive(owner, probe({ now: 1_100_000 + 3_600_000, uptime: 600, age: 100 })), true, "wall step, boot-relative etime");
	// macOS: etime and uptime both follow the wall clock
	assert.equal(ownerAlive(owner, probe({ now: 1_100_000 + 3_600_000, uptime: 600 + 3600, age: 100 + 3600 })), true, "wall step, wall-based etime");
	// a process that started 30 s ago with the owner's pid: both comparisons mismatch
	assert.equal(ownerAlive(owner, probe({ now: 1_100_000, uptime: 600, age: 30 })), false, "reused pid");
	assert.equal(ownerAlive(owner, { ...probe({ now: 0, uptime: 0, age: 0 }), age: () => undefined }), true, "start unknown: alive");
	assert.equal(ownerAlive({ pid: 42 }, probe({ now: 0, uptime: 0, age: 5 })), true, "old record without a start: the pid decides");
	assert.equal(ownerAlive(owner, { ...probe({ now: 0, uptime: 0, age: 0 }), alive: () => false }), false, "pid gone");
});

test("orchestrator rollover: a dispatch that never ran expires; a later typed /orchestrator rollover is manual (reports its error)", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-dispatch-")));
	try {
		const store = new ChatStore(join(dir, "state"));
		const sent: string[] = [];
		let now = 1_000_000;
		const chat = new OrchestratorChat({
			pi: { sendUserMessage: ((t: string) => void sent.push(t)) as never },
			store: () => store,
			active: () => true,
			rolloverAt: () => 70,
			facts: () => "",
			modeEntry: () => ({ customType: "orchestrator-mode", data: { active: true } }),
			notice: () => {},
			pollMs: 5,
			now: () => now,
		});
		const file = join(dir, "o.jsonl");
		writeFileSync(file, "{}\n");
		const ctx = {
			hasUI: false,
			model: { provider: "p", id: "m" },
			isIdle: () => true,
			getContextUsage: () => ({ tokens: 10, contextWindow: 100_000, percent: 0 }),
			sessionManager: { getSessionFile: () => file, getBranch: () => [{ id: "e1", type: "message", message: { role: "user", content: "hi" } }] },
			modelRegistry: { complete: async () => ({ role: "assistant", content: [{ type: "text", text: "N" }], stopReason: "stop" }) },
			newSession: async () => {
				throw new Error("cannot create session");
			},
		} as never;
		chat.attach(ctx);
		store.setPending(chat.current!.id, "NOTE", "e1");
		chat.attach(ctx); // the pending note is dispatched
		await sleep(30);
		assert.deepEqual(sent, [ROLLOVER_COMMAND], "dispatched, but the command never runs");
		now += 2 * 60_000;
		await assert.rejects(chat.rollover(ctx), /cannot create session/, "typed by the human: its error is reported");
		store.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
