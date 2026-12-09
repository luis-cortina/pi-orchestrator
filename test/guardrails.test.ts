/** Guardrails (worker cap, stuck detection) and the three bugs: mode off during a start, owner pid reuse, rollover retries. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { Registry } from "../src/core/registry.ts";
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
