/** The durable worker host (pi-durable over SQLite) with a faux model: no network. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { parseEtime } from "../src/core/durable-env.ts";
import { rolloverThreshold } from "../src/core/durable-host.ts";
import { durableHost, EventLog, fauxModels, startOpts } from "./helpers/durable.ts";

const CHILD = fileURLToPath(new URL("./helpers/durable-crash-child.ts", import.meta.url));

function tempDirs() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-durable-")));
	const state = join(root, "state");
	const cwd = join(root, "work");
	mkdirSync(state, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	return { root, state, cwd, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Run a durable worker in a child process and SIGKILL it while its bash command runs. */
async function crashMidBash(t: { state: string; cwd: string }, queue = false): Promise<number> {
	const child = spawn(process.execPath, [CHILD, t.state, t.cwd, ...(queue ? ["queue"] : [])], { stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	let err = "";
	child.stderr.on("data", (d) => (err += d));
	const t0 = Date.now();
	while (!(/READY (\d+)/.test(out) && existsSync(join(t.cwd, "count.txt")))) {
		if (Date.now() - t0 > 20_000 || child.exitCode !== null) throw new Error(`child never started the command: ${out} ${err}`);
		await new Promise((r) => setTimeout(r, 50));
	}
	await new Promise((r) => setTimeout(r, queue ? 600 : 300)); // the bash pid (and the queued message) are recorded
	child.kill("SIGKILL");
	await new Promise((r) => child.on("exit", r));
	return Number(/READY (\d+)/.exec(out)![1]);
}

const toolUse = (calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });

test("durable: a worker runs tools in its cwd, reports, streams events and keeps its history", async () => {
	const t = tempDirs();
	try {
		const { models } = fauxModels([
			toolUse([fauxToolCall("write", { path: "hello.txt", content: "hi" }, { id: "c1" })]),
			toolUse([fauxToolCall("orch_report", { kind: "done", note: "wrote hello" }, { id: "c2" })]),
			fauxAssistantMessage("DONE"),
		]);
		const workers = new Map<number, string>();
		const { host, reports } = durableHost(t.state, models, workers);
		const log = new EventLog();
		const h = await host.start(startOpts("w-1", t.cwd), log.on);
		assert.equal(h.durable, true);
		assert.equal(typeof h.conversationId, "number");
		workers.set(h.conversationId!, "w-1");
		h.send("write hello.txt then report");
		await log.settled(1);
		assert.equal(readFileSync(join(t.cwd, "hello.txt"), "utf8"), "hi");
		assert.deepEqual(reports, [{ id: "w-1", kind: "done", note: "wrote hello" }]);
		const types = log.events.map((e) => e.type);
		assert.ok(types.indexOf("run_start") < types.indexOf("user"));
		assert.ok(log.events.some((e) => e.type === "tool_start" && e.name === "write"));
		assert.ok(log.events.some((e) => e.type === "tool_end" && e.name === "orch_report" && !e.isError));
		assert.ok(log.events.some((e) => e.type === "assistant" && e.done && e.text === "DONE"));
		assert.equal(h.lastAssistantText(), "DONE");
		assert.equal(h.isBusy(), false);
		h.dispose();
		await host.close();

		// reopened: the same conversation, with its history replayed for the session view
		const again = durableHost(t.state, models, workers);
		const h2 = await again.host.start(startOpts("w-1", t.cwd, { conversationId: h.conversationId }), () => {});
		assert.equal(h2.conversationId, h.conversationId);
		assert.ok(h2.history.some((e) => e.type === "user" && e.text === "write hello.txt then report"));
		assert.ok(h2.history.some((e) => e.type === "tool_end" && e.name === "write"));
		h2.dispose();
		await again.host.close();
	} finally {
		t.cleanup();
	}
});

test("durable: a message to a busy worker queues; clearQueue takes it back; abort ends the run", async () => {
	const t = tempDirs();
	try {
		const { models } = fauxModels([toolUse([fauxToolCall("bash", { command: "sleep 5" }, { id: "s1" })]), fauxAssistantMessage("never")]);
		const { host } = durableHost(t.state, models, new Map());
		const log = new EventLog();
		const h = await host.start(startOpts("w-1", t.cwd), log.on);
		h.send("sleep please");
		await log.wait((e) => e.type === "tool_start" && e.name === "bash");
		assert.equal(h.isBusy(), true);
		h.send("and then this");
		await log.wait((e) => e.type === "queue" && e.followUp.includes("and then this"));
		assert.deepEqual(h.clearQueue(), ["and then this"]);
		await h.abort();
		await log.settled(1);
		assert.ok(log.events.some((e) => e.type === "settled" && e.aborted));
		assert.ok(!log.events.some((e) => e.type === "user" && e.text === "and then this"));
		h.dispose();
		await host.close();
	} finally {
		t.cleanup();
	}
});

test("durable: after a crash mid-bash the run resumes from SQLite, the command is NOT run again, its orphan is killed", async () => {
	const t = tempDirs();
	try {
		const conversationId = await crashMidBash(t);

		const { models } = fauxModels([fauxAssistantMessage("resumed and finished")]);
		const workers = new Map([[conversationId, "w-1"]]);
		const { host, notices } = durableHost(t.state, models, workers);
		const log = new EventLog();
		const h = await host.start(startOpts("w-1", t.cwd, { conversationId }), log.on);
		await log.wait((e) => e.type === "assistant" && e.done && e.text === "resumed and finished", 15_000, "the resumed answer");
		// the interrupted call got an error result instead of a rerun
		const end = h.history.concat(log.events).find((e) => e.type === "tool_end" && e.name === "bash");
		assert.ok(end && end.type === "tool_end" && end.isError, `bash result: ${JSON.stringify(end)}`);
		assert.match(end.text, /interrupted/i);
		assert.equal(readFileSync(join(t.cwd, "count.txt"), "utf8"), "run\n", "the command ran exactly once");
		// the orphaned `sleep 60` was killed when the store was reopened
		assert.ok(notices.some((n) => /killed 1 bash process/.test(n)), notices.join("\n"));
		const store = await host.open();
		assert.equal(store.orphans.killed.length, 1);
		assert.throws(() => process.kill(store.orphans.killed[0].pid, 0));
		h.dispose();
		await host.close();
	} finally {
		t.cleanup();
	}
});

test("durable: past the threshold a worker rolls over to a handoff note; old entries stay in the store", async () => {
	const t = tempDirs();
	try {
		const { models, faux } = fauxModels([
			fauxAssistantMessage("first answer"),
			// the handoff note request (WORKER_HANDOFF_SYSTEM)
			(ctx) => {
				assert.match(JSON.stringify(ctx), /Write the handoff note now/);
				return fauxAssistantMessage("## Task\nNOTE-TEXT");
			},
			fauxAssistantMessage("second answer"),
		]);
		const { host } = durableHost(t.state, models, new Map(), { rolloverTokens: 1 });
		const log = new EventLog();
		const h = await host.start(startOpts("w-1", t.cwd), log.on);
		h.send("hello");
		const roll = await log.wait((e) => e.type === "rollover", 10_000, "rollover");
		assert.equal(roll.type === "rollover" && roll.count, 1);
		const store = await host.open();
		const conv = (await store.harness.conversation(h.conversationId as never, (await import("@earendil-works/chord/context")).BACKGROUND_CONTEXT))!;
		const ctx = (await import("@earendil-works/chord/context")).BACKGROUND_CONTEXT;
		const view = await conv.context(ctx);
		assert.equal(view.entries[0].kind, "pi.reset");
		assert.match(JSON.stringify(view.entries[0].model), /NOTE-TEXT/);
		const all = await conv.entries({ order: "ascending" }, 100, undefined, ctx);
		assert.ok(all.items.some((e) => e.kind === "pi.user"), "the old user message is still stored");
		assert.ok(all.items.some((e) => e.kind === "pi.assistant" && JSON.stringify(e.model).includes("first answer")));
		// the next message runs in the new context
		h.send("go on");
		await log.wait((e) => e.type === "assistant" && e.done && e.text === "second answer");
		assert.equal(faux.state.callCount, 3);
		h.dispose();
		await host.close();
	} finally {
		t.cleanup();
	}
});

test("durable: the rollover threshold follows rolloverAt, an absolute override wins", () => {
	assert.equal(rolloverThreshold(200_000, 70), 140_000);
	assert.equal(rolloverThreshold(200_000, 50), 100_000);
	assert.equal(rolloverThreshold(undefined, 70), 89_600);
	assert.equal(rolloverThreshold(200_000, 70, 5), 5);
});

test("durable: ps etime parsing", () => {
	assert.equal(parseEtime("00:05"), 5);
	assert.equal(parseEtime("01:02:03"), 3723);
	assert.equal(parseEtime("2-00:00:01"), 172801);
	assert.equal(parseEtime("garbage"), undefined);
});

test("durable: unavailable() explains why the runtime cannot open", async () => {
	const t = tempDirs();
	try {
		const { host } = durableHost(t.state, undefined, new Map(), {
			models: async () => {
				throw new Error("no model runtime for durable workers");
			},
		});
		assert.match((await host.unavailable()) ?? "", /no model runtime/);
	} finally {
		t.cleanup();
	}
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("durable: at open, a dropped conversation's unfinished run is aborted and never resumes", async () => {
	const t = tempDirs();
	try {
		const conversationId = await crashMidBash(t);
		const { models, faux } = fauxModels([fauxAssistantMessage("must not run")]);
		const asked: number[] = [];
		const { host, held } = durableHost(t.state, models, new Map(), {
			admit: (c) => {
				asked.push(c);
				return "drop"; // the worker was killed while it was detached
			},
		});
		const store = await host.open();
		assert.deepEqual(asked, [conversationId]);
		assert.deepEqual(held, [{ conversationId, admission: "drop", hadRun: true, queued: [] }]);
		const conv = (await store.harness.conversation(conversationId as never, BACKGROUND_CONTEXT))!;
		await conv.waitForIdle(BACKGROUND_CONTEXT);
		await sleep(300);
		assert.equal(faux.state.callCount, 0, "no model call for a dropped worker");
		assert.equal(readFileSync(join(t.cwd, "count.txt"), "utf8"), "run\n");
		await host.close();

		// reopened again (any later spawn or restore): still nothing to resume
		const again = durableHost(t.state, models, new Map(), { admit: () => "run" });
		await again.host.open();
		await sleep(300);
		assert.equal(faux.state.callCount, 0);
		assert.deepEqual(again.held, []);
		await again.host.close();
	} finally {
		t.cleanup();
	}
});

test("durable: at open, a held conversation's run is aborted and its queued messages handed back", async () => {
	const t = tempDirs();
	try {
		const conversationId = await crashMidBash(t, true);
		const { models, faux } = fauxModels([fauxAssistantMessage("must not run")]);
		const { host, held } = durableHost(t.state, models, new Map(), { admit: () => "hold" });
		await host.open();
		await sleep(300);
		assert.deepEqual(held, [{ conversationId, admission: "hold", hadRun: true, queued: ["queued while busy"] }]);
		assert.equal(faux.state.callCount, 0);
		await host.close();
	} finally {
		t.cleanup();
	}
});

test("durable: killing a detached worker (release) aborts its run; a store reopen resumes nothing", async () => {
	const t = tempDirs();
	try {
		const { models, faux } = fauxModels([toolUse([fauxToolCall("bash", { command: "sleep 30" }, { id: "s1" })]), fauxAssistantMessage("must not run")]);
		const { host } = durableHost(t.state, models, new Map(), { admit: () => "run" });
		const log = new EventLog();
		const h = await host.start(startOpts("w-1", t.cwd), log.on);
		h.send("sleep");
		await log.wait((e) => e.type === "tool_start" && e.name === "bash");
		h.send("queued for later");
		await log.wait((e) => e.type === "queue" && e.followUp.includes("queued for later"));
		h.dispose(); // detached (reload), the run goes on in the store
		assert.deepEqual(await host.release(h.conversationId!), ["queued for later"]);
		const store = await host.open();
		const conv = (await store.harness.conversation(h.conversationId as never, BACKGROUND_CONTEXT))!;
		await conv.waitForIdle(BACKGROUND_CONTEXT);
		await host.close();

		const calls = faux.state.callCount;
		const again = durableHost(t.state, models, new Map(), { admit: () => "run" });
		await again.host.open();
		await sleep(300);
		assert.equal(faux.state.callCount, calls, "nothing left to resume");
		await again.host.close();
	} finally {
		t.cleanup();
	}
});

test("durable: a message sent during a rollover is held, shown as queued, and taken out before a dispose", async () => {
	const t = tempDirs();
	try {
		let noteAsked!: () => void;
		const asked = new Promise<void>((r) => (noteAsked = r));
		const { models, faux } = fauxModels([
			fauxAssistantMessage("first answer"),
			() => {
				noteAsked();
				return new Promise((res) => setTimeout(() => res(fauxAssistantMessage("## Task\nNOTE")), 500));
			},
		]);
		const { host } = durableHost(t.state, models, new Map(), { rolloverTokens: 1 });
		const log = new EventLog();
		const h = await host.start(startOpts("w-1", t.cwd), log.on);
		h.send("hello");
		await asked;
		assert.equal(h.isBusy(), true, "busy while the note is written");
		h.send("sent during the rollover");
		await log.wait((e) => e.type === "queue" && e.followUp.includes("sent during the rollover"));
		assert.deepEqual(h.takeHeld!(), ["sent during the rollover"]);
		h.dispose(); // reload: the rollover is abandoned, nothing is re-sent by the handle
		await sleep(700);
		const store = await host.open();
		const conv = (await store.harness.conversation(h.conversationId as never, BACKGROUND_CONTEXT))!;
		const all = await conv.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
		assert.ok(!all.items.some((e) => e.kind === "pi.reset"), "no reset after the dispose");
		assert.ok(!JSON.stringify(all.items).includes("sent during the rollover"), "the held message is the manager's now");
		assert.equal(faux.state.callCount, 2);
		await host.close();
	} finally {
		t.cleanup();
	}
});

test("durable: a message sent as a run settles is answered before any rollover (no reset cuts it)", async () => {
	const t = tempDirs();
	try {
		const { models } = fauxModels([
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("second answer"),
			fauxAssistantMessage("## Task\nNOTE"),
		]);
		const { host } = durableHost(t.state, models, new Map(), { rolloverTokens: 1 });
		const log = new EventLog();
		let h!: Awaited<ReturnType<typeof host.start>>;
		let sentOnSettle = false;
		h = await host.start(startOpts("w-1", t.cwd), (e) => {
			log.on(e);
			// a submit in flight at settle time
			if (e.type === "settled" && !sentOnSettle) {
				sentOnSettle = true;
				h.send("right at the settle");
			}
		});
		h.send("hello");
		await log.wait((e) => e.type === "rollover", 10_000, "the rollover after the second run");
		const types = log.events.filter((e) => e.type === "assistant" && e.done).map((e) => e.type === "assistant" && e.text);
		assert.deepEqual(types, ["first answer", "second answer"], "the second message got its answer before the reset");
		assert.ok(!log.events.some((e) => e.type === "error"), JSON.stringify(log.events.filter((e) => e.type === "error")));
		h.dispose();
		await host.close();
	} finally {
		t.cleanup();
	}
});

test("durable: a run that starts while the handoff note is written defers the reset; the note is kept and reused", async () => {
	const t = tempDirs();
	try {
		let noteAsked!: () => void;
		const asked = new Promise<void>((r) => (noteAsked = r));
		const { models, faux } = fauxModels([
			fauxAssistantMessage("first answer"),
			() => {
				noteAsked();
				return new Promise((res) => setTimeout(() => res(fauxAssistantMessage("## Task\nNOTE")), 400));
			},
			// still running when the note comes back
			() => new Promise((res) => setTimeout(() => res(fauxAssistantMessage("answer to the other input")), 1200)),
		]);
		const { host } = durableHost(t.state, models, new Map(), { rolloverTokens: 1 });
		const log = new EventLog();
		const h = await host.start(startOpts("w-1", t.cwd), log.on);
		h.send("hello");
		await asked;
		// input that does not go through the handle (e.g. resumed or queued elsewhere)
		const store = await host.open();
		const conv = (await store.harness.conversation(h.conversationId as never, BACKGROUND_CONTEXT))!;
		await conv.submit({ type: "input", content: "other input", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
		await log.wait((e) => e.type === "notice" && /rollover deferred/.test(e.text), 10_000, "the deferred notice");
		const roll = await log.wait((e) => e.type === "rollover", 10_000, "the rollover at the next settle");
		const answered = log.events.findIndex((e) => e.type === "assistant" && e.done && e.text === "answer to the other input");
		assert.ok(answered !== -1 && answered < log.events.indexOf(roll), "the other run finished before the reset");
		assert.ok(roll.type === "rollover" && roll.note.startsWith("## Task\nNOTE"), "the kept note");
		assert.ok(roll.type === "rollover" && /Since this note was written[\s\S]*other input[\s\S]*answer to the other input/.test(roll.note), "plus what happened since");
		assert.equal(faux.state.callCount, 3, "no second handoff request");
		h.dispose();
		await host.close();
	} finally {
		t.cleanup();
	}
});

test("durable: a rollover cut off by a dispose (reload, orchestrator chat switch) runs when the worker is re-attached idle", async () => {
	const t = tempDirs();
	try {
		let noteAsked!: () => void;
		const asked = new Promise<void>((r) => (noteAsked = r));
		const { models, faux } = fauxModels([
			fauxAssistantMessage("first answer"),
			// the first note request: cut off by the dispose
			() => {
				noteAsked();
				return new Promise((res) => setTimeout(() => res(fauxAssistantMessage("## Task\nLOST")), 500));
			},
			// re-attached: the rollover runs again, without a new message
			fauxAssistantMessage("## Task\nNOTE-AFTER-REATTACH"),
		]);
		const { host } = durableHost(t.state, models, new Map(), { rolloverTokens: 1 });
		const log = new EventLog();
		const h = await host.start(startOpts("w-1", t.cwd), log.on);
		h.send("hello");
		await asked;
		h.dispose(); // the session switch stops the worker while the note is written
		await sleep(700);
		const log2 = new EventLog();
		const h2 = await host.start(startOpts("w-1", t.cwd, { conversationId: h.conversationId }), log2.on);
		const roll = await log2.wait((e) => e.type === "rollover", 10_000, "rollover after re-attach");
		assert.equal(roll.type === "rollover" && roll.count, 1);
		const conv = (await (await host.open()).harness.conversation(h.conversationId as never, BACKGROUND_CONTEXT))!;
		const view = await conv.context(BACKGROUND_CONTEXT);
		assert.equal(view.entries[0].kind, "pi.reset");
		assert.match(JSON.stringify(view.entries[0].model), /NOTE-AFTER-REATTACH/);
		assert.equal(faux.state.callCount, 3, "one answer, the cut-off note, the note after re-attach");
		// re-attached again after the reset: nothing more to do
		h2.dispose();
		const log3 = new EventLog();
		const h3 = await host.start(startOpts("w-1", t.cwd, { conversationId: h.conversationId }), log3.on);
		await sleep(300);
		assert.equal(faux.state.callCount, 3, "no rollover after a reset");
		h3.dispose();
		await host.close();
	} finally {
		t.cleanup();
	}
});
