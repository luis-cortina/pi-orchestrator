/** The manager with the durable runtime (fake hosts): runtime choice, shutdown/restore, context use. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { continuationMessage } from "../src/core/prompts.ts";
import { FakeHost, type Harness, harness } from "./helpers/fixtures.ts";

async function durableHarness(at?: Harness): Promise<Harness> {
	const h = await harness({ durableHost: new FakeHost({ durable: true }), ...(at ? { at: { repo: at.repo, home: at.home, cleanup: () => {} } } : {}) });
	h.m.claim();
	return h;
}

test("durable: new workers run on the durable host by default and record their conversation", async () => {
	const h = await durableHarness();
	try {
		const w = await h.m.spawn({ name: "d", prompt: "task" });
		assert.equal(w.runtime, "durable");
		assert.equal(w.durableConversationId, 1);
		assert.equal(w.sessionFile, undefined);
		assert.ok(h.durableHost!.handles.has(w.id));
		assert.ok(!h.host.handles.has(w.id));
		assert.deepEqual(h.durableHost!.h(w.id).sent, ["task"]);
	} finally {
		h.cleanup();
	}
});

test("durable: runtime classic sends new workers to the classic host; existing workers keep theirs", async () => {
	const h = await durableHarness();
	try {
		const d = await h.m.spawn({ name: "d", prompt: "task" });
		h.m.setRuntime("classic");
		const c = await h.m.spawn({ name: "c", prompt: "task" });
		assert.equal(c.runtime, "classic");
		assert.ok(h.host.handles.has(c.id));
		assert.equal(h.m.get(d.id)!.runtime, "durable");
		const disk = JSON.parse(readFileSync(join(h.registry.dir, "registry.json"), "utf8"));
		assert.equal(disk.settings.runtime, "classic");
	} finally {
		h.cleanup();
	}
});

test("durable: when the durable runtime cannot open, a spawn falls back to classic with a notice", async () => {
	const h = await durableHarness();
	try {
		h.durableHost!.unavailableReason = "no model runtime for durable workers";
		const w = await h.m.spawn({ name: "c", prompt: "task" });
		assert.equal(w.runtime, "classic");
		assert.ok(h.host.handles.has(w.id));
		assert.ok(h.notices.some((n) => /durable runtime unavailable \(no model runtime/.test(n)), h.notices.join("\n"));
	} finally {
		h.cleanup();
	}
});

test("durable: records from before the durable runtime (no runtime field) stay classic", async () => {
	const h = await durableHarness();
	try {
		h.m.setRuntime("classic");
		const w = await h.m.spawn({ name: "old", prompt: "task" });
		h.registry.update(w.id, { runtime: undefined });
		await h.m.shutdown("reload");
		const next = await durableHarness(h);
		await next.m.autoRestore();
		assert.ok(next.host.handles.has(w.id), "restored on the classic host");
		assert.ok(!next.durableHost!.handles.has(w.id));
	} finally {
		h.cleanup();
	}
});

test("durable: shutdown detaches a busy durable worker without aborting it or taking its queue out", async () => {
	const h = await durableHarness();
	try {
		const w = await h.m.spawn({ name: "d", prompt: "task" });
		await h.m.send(h.m.orchestratorId, w.id, "queued for later");
		const handle = h.durableHost!.h(w.id);
		await h.m.shutdown("reload");
		assert.equal(handle.aborted, 0, "the run goes on from the store");
		assert.ok(handle.disposed);
		assert.deepEqual(handle.followUps, [`[from ${h.m.orchestratorId}] queued for later`], "the queue stays with the run");
		const r = h.m.get(w.id)!;
		assert.equal(r.interrupted?.midTurn, true);
		assert.deepEqual(r.interrupted?.queued, []);
	} finally {
		h.cleanup();
	}
});

test("durable: after a reload a mid-turn durable worker is re-attached without a continuation message", async () => {
	const h = await durableHarness();
	try {
		const w = await h.m.spawn({ name: "d", prompt: "task" });
		await h.m.shutdown("reload");
		const next = await durableHarness(h);
		const summary = await next.m.autoRestore();
		assert.deepEqual(summary?.continuing, [w.id]);
		const handle = next.durableHost!.h(w.id);
		assert.equal(next.durableHost!.starts[0].conversationId, w.durableConversationId, "reattached to its conversation");
		assert.deepEqual(handle.sent, [], "no continuation message and no re-sent task: the store resumes the run");
		assert.ok(!(handle.sent as string[]).includes(continuationMessage("reload")));
	} finally {
		h.cleanup();
	}
});

test("durable: kill aborts the durable run", async () => {
	const h = await durableHarness();
	try {
		const w = await h.m.spawn({ name: "d", prompt: "task" });
		const handle = h.durableHost!.h(w.id);
		await h.m.kill(w.id);
		assert.equal(handle.aborted, 1);
		assert.ok(handle.disposed);
	} finally {
		h.cleanup();
	}
});

test("context: usage events set the record's percentage; one notice within 10 points of rolloverAt", async () => {
	const h = await durableHarness();
	try {
		const w = await h.m.spawn({ name: "d", prompt: "task" });
		const handle = h.durableHost!.h(w.id);
		handle.emit({ type: "context", tokens: 30_000, window: 100_000 });
		assert.deepEqual(
			(({ tokens, window, percent }) => ({ tokens, window, percent }))(h.m.get(w.id)!.context!),
			{ tokens: 30_000, window: 100_000, percent: 30 },
		);
		assert.equal(h.notices.length, 0);
		handle.emit({ type: "context", tokens: 61_000, window: 100_000 }); // 61%: within 10 of 70
		handle.emit({ type: "context", tokens: 65_000, window: 100_000 });
		assert.equal(h.notices.filter((n) => /context at 61%; it rolls over to a handoff note at 70%/.test(n)).length, 1);
		assert.equal(h.notices.length, 1, "warned once per context");
		handle.emit({ type: "context", tokens: 5_000, window: 100_000 }); // after a rollover: re-armed
		handle.emit({ type: "context", tokens: 62_000, window: 100_000 });
		assert.equal(h.notices.length, 2);
		handle.emit({ type: "rollover", count: 1, note: "n" });
		assert.equal(h.m.get(w.id)!.rollovers, 1);
	} finally {
		h.cleanup();
	}
});

test("context: rolloverAt is a whole percentage from 20 to 90 and persists", async () => {
	const h = await durableHarness();
	try {
		assert.equal(h.m.rolloverAt, 70);
		h.m.setRolloverAt(80);
		assert.equal(h.m.rolloverAt, 80);
		for (const bad of [10, 95, 50.5, Number.NaN]) assert.throws(() => h.m.setRolloverAt(bad), /rolloverAt must be/);
		const disk = JSON.parse(readFileSync(join(h.registry.dir, "registry.json"), "utf8"));
		assert.equal(disk.settings.rolloverAt, 80);
	} finally {
		h.cleanup();
	}
});

test("durable: killing a detached worker stops its run in the store", async () => {
	const h = await durableHarness();
	try {
		const w = await h.m.spawn({ name: "d", prompt: "task" });
		await h.m.shutdown("reload");
		const next = await harness({ durableHost: new FakeHost({ durable: true }), at: { repo: h.repo, home: h.home, cleanup: () => {} } });
		next.m.claim();
		// killed before any restore: no live handle
		await next.m.kill(w.id);
		assert.deepEqual(next.durableHost!.released, [w.durableConversationId]);
		assert.equal(next.m.get(w.id)!.terminated, true);
		assert.equal(next.m.admitDurable(w.durableConversationId!), "drop", "a terminated worker's work never resumes");
	} finally {
		h.cleanup();
	}
});

test("durable: admission at store open follows the manager", async () => {
	const h = await durableHarness();
	try {
		const live = await h.m.spawn({ name: "live", prompt: "task" });
		const idle = await h.m.spawn({ name: "detached", prompt: "task" });
		assert.equal(h.m.admitDurable(live.durableConversationId!), "run", "running here");
		assert.equal(h.m.admitDurable(999), "drop", "unknown conversation");
		await h.m.shutdown("reload");
		const next = await harness({ durableHost: new FakeHost({ durable: true }), at: { repo: h.repo, home: h.home, cleanup: () => {} } });
		next.m.claim();
		const c = idle.durableConversationId!;
		assert.equal(next.m.admitDurable(c), "run", "interrupted and restored automatically");
		next.m.setAutoRestore(false);
		assert.equal(next.m.admitDurable(c), "hold", "autoRestore off: no headless resume");
		next.m.setAutoRestore(true);
		next.registry.update(idle.id, { restoreError: "boom" });
		assert.equal(next.m.admitDurable(c), "hold", "a failed restore: no headless resume");
	} finally {
		h.cleanup();
	}
});

test("durable: held work keeps its queue; a restore continues it with the continuation message", async () => {
	const h = await durableHarness();
	try {
		const w = await h.m.spawn({ name: "d", prompt: "task" });
		await h.m.shutdown("reload");
		const next = await harness({ durableHost: new FakeHost({ durable: true }), at: { repo: h.repo, home: h.home, cleanup: () => {} } });
		next.m.claim();
		next.m.setAutoRestore(false);
		next.m.heldDurable([{ conversationId: w.durableConversationId!, admission: "hold", hadRun: true, queued: [`[from ${next.m.orchestratorId}] later`] }]);
		const intr = next.m.get(w.id)!.interrupted!;
		assert.equal(intr.held, true);
		assert.equal(intr.midTurn, true);
		assert.deepEqual(
			intr.queued.map((q) => [q.wire, q.text, q.from]),
			[[`[from ${next.m.orchestratorId}] later`, "later", "orchestrator"]],
		);
		await next.m.restore(w.id);
		const handle = next.durableHost!.h(w.id);
		assert.deepEqual([...handle.sent, ...handle.followUps], [continuationMessage("reload"), `[from ${next.m.orchestratorId}] later`]);
	} finally {
		h.cleanup();
	}
});

test("durable: messages held by a rollover survive a shutdown and are delivered after the restore", async () => {
	const h = await durableHarness();
	try {
		const w = await h.m.spawn({ name: "d", prompt: "task" });
		await h.m.send(h.m.orchestratorId, w.id, "during the rollover");
		const handle = h.durableHost!.h(w.id);
		// the fake queues sends while busy; play the durable handle holding it during a rollover
		handle.held = handle.followUps.splice(0);
		await h.m.shutdown("reload");
		const intr = h.m.get(w.id)!.interrupted!;
		assert.deepEqual(
			intr.queued.map((q) => [q.wire, q.from]),
			[[`[from ${h.m.orchestratorId}] during the rollover`, "orchestrator"]],
		);
		const next = await durableHarness(h);
		await next.m.autoRestore();
		assert.deepEqual(next.durableHost!.h(w.id).sent, [`[from ${h.m.orchestratorId}] during the rollover`], "no continuation message, the held message delivered");
	} finally {
		h.cleanup();
	}
});

test("durable: a failed restore stops the run the store resumed and keeps its queue", async () => {
	const h = await durableHarness();
	try {
		const w = await h.m.spawn({ name: "d", prompt: "task" });
		await h.m.shutdown("reload");
		const host = new FakeHost({ durable: true });
		host.failNext = true;
		host.releaseQueued = ["queued in the store"];
		const next = await harness({ durableHost: host, at: { repo: h.repo, home: h.home, cleanup: () => {} } });
		next.m.claim();
		const summary = await next.m.autoRestore();
		assert.equal(summary?.failed.length, 1);
		assert.deepEqual(host.released, [w.durableConversationId]);
		const intr = next.m.get(w.id)!.interrupted!;
		assert.equal(intr.held, true);
		assert.deepEqual(intr.queued.map((q) => q.wire), ["queued in the store"]);
		assert.equal(next.m.admitDurable(w.durableConversationId!), "hold");
	} finally {
		h.cleanup();
	}
});

test("own chat switch: workers come back in the new chat even with autoRestore off", async () => {
	for (const own of [true, false]) {
		const h = await durableHarness();
		try {
			const w = await h.m.spawn({ name: "d", prompt: "task" });
			h.m.setAutoRestore(false);
			if (own) h.m.markOwnSwitch(true); // a rollover / latest-chat switch is about to replace the session
			await h.m.shutdown("new");
			assert.equal(h.m.get(w.id)!.interrupted?.reason, own ? "chat_switch" : "new");
			const next = await durableHarness(h);
			const summary = await next.m.autoRestore();
			if (own) {
				assert.deepEqual(summary?.continuing, [w.id], "restored after our own switch");
				assert.match(summary!.text, /after orchestrator chat switch/);
				assert.equal(next.m.admitDurable(w.durableConversationId!), "run");
			} else assert.equal(summary, undefined, "a user's session switch with autoRestore off: left stopped");
		} finally {
			h.cleanup();
		}
	}
});
