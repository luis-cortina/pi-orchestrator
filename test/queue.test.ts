import assert from "node:assert/strict";
import { test } from "node:test";
import { harness } from "./helpers/fixtures.ts";

const texts = (q: readonly { text: string }[]) => q.map((m) => m.text);

test("queue: a message for a busy worker is queued (with its sender) until the worker receives it", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "task" }); // busy with the task
		const w = h.host.h(a.id);
		const events: string[] = [];
		h.m.onChange((e) => e.type === "transcript" && events.push(e.id!));

		await h.m.sendFromUser(a.id, "also update the README");
		const [q] = h.m.queued(a.id);
		assert.equal(q?.text, "also update the README");
		assert.equal(q?.from, "user");
		assert.ok(q!.at > 0);
		assert.ok(events.includes(a.id), "queueing fires a transcript change");
		assert.ok(!h.m.transcript(a.id).some((i) => i.text === "also update the README"), "not in the transcript yet");

		w.finish();
		w.deliverFollowUp();
		assert.deepEqual(h.m.queued(a.id), [], "delivery removes it");
		assert.equal(h.m.transcript(a.id).at(-1)?.text, "also update the README", "and it shows up in the transcript");
	} finally {
		h.cleanup();
	}
});

test("queue: several messages keep their order and senders; each delivery removes the oldest", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "task" });
		const b = await h.m.spawn({ name: "b", prompt: "task" });
		const w = h.host.h(a.id);
		await h.m.sendFromUser(a.id, "one");
		await h.m.send(h.m.orchestratorId, a.id, "two\nlines");
		await h.host.h(b.id).tool("orch_send", { id: a.id, message: "three" });
		await h.m.sendFromUser(a.id, "one"); // same text twice is two entries
		const q = h.m.queued(a.id);
		assert.deepEqual(texts(q), ["one", "two\nlines", "three", "one"]);
		assert.deepEqual(q.map((m) => [m.from, m.fromId]), [
			["user", undefined],
			["orchestrator", h.m.orchestratorId],
			["worker", b.id],
			["user", undefined],
		]);
		w.finish();
		w.deliverFollowUp();
		assert.deepEqual(texts(h.m.queued(a.id)), ["two\nlines", "three", "one"]);
		w.deliverFollowUp();
		assert.equal(h.m.transcript(a.id).at(-1)?.text, `[from ${h.m.orchestratorId}] two\nlines`);
		assert.deepEqual(h.m.queued(a.id).map((m) => m.from), ["worker", "user"]);
	} finally {
		h.cleanup();
	}
});

test("queue: a message to an idle worker starts a turn and is never shown as queued", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "task" });
		h.host.h(a.id).finish();
		let sawQueued = false;
		h.m.onChange(() => (sawQueued ||= h.m.queued(a.id).length > 0));
		await h.m.sendFromUser(a.id, "go");
		await h.m.send(h.m.orchestratorId, a.id, "and this"); // now busy: this one queues
		assert.equal(h.host.h(a.id).sent.at(-1), "go");
		assert.deepEqual(texts(h.m.queued(a.id)), ["and this"]);
		assert.ok(sawQueued);
		h.host.h(a.id).clearQueue();
		sawQueued = false;
		h.host.h(a.id).finish();
		await h.m.sendFromUser(a.id, "idle again");
		assert.equal(sawQueued, false, "idle send never flashes as queued");
	} finally {
		h.cleanup();
	}
});

test("queue: takeQueued empties pi's queue synchronously and returns it with senders; abort leaves the queue alone", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "task" });
		const w = h.host.h(a.id);
		await h.m.sendFromUser(a.id, "mine");
		await h.m.send(h.m.orchestratorId, a.id, "theirs");
		const restored = h.m.takeQueued(a.id);
		assert.deepEqual(restored.map((m) => [m.text, m.from]), [["mine", "user"], ["theirs", "orchestrator"]]);
		assert.deepEqual(h.m.queued(a.id), []);
		assert.deepEqual(w.followUps, [], "pi's queue is cleared too");
		assert.deepEqual(h.m.takeQueued(a.id), [], "an empty queue returns nothing");
		await h.m.sendFromUser(a.id, "later");
		await h.m.abort(a.id);
		assert.equal(w.aborted, 1);
		assert.deepEqual(w.followUps, ["later"], "abort alone never drops the queue");
	} finally {
		h.cleanup();
	}
});

test("queue: kill and exit clear it", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "task" });
		const b = await h.m.spawn({ name: "b", prompt: "task" });
		await h.m.sendFromUser(a.id, "x");
		await h.m.sendFromUser(b.id, "y");
		assert.equal(h.m.queued(a.id).length + h.m.queued(b.id).length, 2);
		let fired = false;
		h.m.onChange((e) => (fired ||= e.type === "transcript" && e.id === a.id));
		await h.m.kill(a.id);
		assert.deepEqual(h.m.queued(a.id), []);
		assert.ok(fired);
		await h.m.shutdown();
		assert.deepEqual(h.m.queued(b.id), []);
	} finally {
		h.cleanup();
	}
});

test("queue: a text pi queued that this manager did not send still shows (as the user's)", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "task" });
		h.host.h(a.id).emit({ type: "queue", steering: ["steer me"], followUp: [] });
		assert.deepEqual(h.m.queued(a.id).map((m) => [m.text, m.from]), [["steer me", "user"]]);
	} finally {
		h.cleanup();
	}
});
