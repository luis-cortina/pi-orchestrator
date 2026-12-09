import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { deriveStatus, idPrefix, projectKey, Registry, validateName } from "../src/core/registry.ts";
import { tempRepo } from "./helpers/fixtures.ts";

const base = { kind: "worker" as const, branch: "b", worktreePath: "/x", model: "p/m", prompt: "p", terminated: false, lastActivityAt: 0, createdAt: 0, unread: 0 };

test("projectKey and idPrefix", () => {
	assert.match(projectKey("/a/b/my-project"), /^my-project-[0-9a-f]{8}$/);
	assert.notEqual(projectKey("/a/my-project"), projectKey("/b/my-project"));
	assert.equal(idPrefix("/x/My Big_Project.Name"), "my-big-proje");
	assert.equal(idPrefix("/x/app"), "app");
});

test("status derivation: terminated > needs_input > working > idle > exited", () => {
	assert.equal(deriveStatus({ terminated: true, activity: "active" }), "terminated");
	const stuck = { reason: "no_progress" as const, nudgedAt: 1, flaggedAt: 2 };
	assert.equal(deriveStatus({ terminated: false, activity: "active", stuck }), "stuck");
	assert.equal(deriveStatus({ terminated: false, activity: "idle", stuck }), "stuck");
	assert.equal(deriveStatus({ terminated: false, activity: "waiting_input", stuck }), "needs_input");
	assert.equal(deriveStatus({ terminated: false, activity: "active", stuck: { ...stuck, flaggedAt: undefined } }), "working", "nudged, not flagged yet");
	assert.equal(deriveStatus({ terminated: false, activity: "waiting_input" }), "needs_input");
	assert.equal(deriveStatus({ terminated: false, activity: "active" }), "working");
	assert.equal(deriveStatus({ terminated: false, activity: "idle" }), "idle");
	assert.equal(deriveStatus({ terminated: false, activity: "exited" }), "exited");
	assert.equal(deriveStatus({ terminated: false, activity: "starting" }), "starting");
});

test("name validation", () => {
	assert.equal(validateName("  ok "), "ok");
	assert.throws(() => validateName(""), /required/);
	assert.throws(() => validateName("x".repeat(101)), /100 characters/);
	assert.equal(validateName("x".repeat(100)).length, 100);
});

test("id and slot allocation, persistence, exited on reload", () => {
	const t = tempRepo();
	try {
		const r = new Registry(t.repo, t.home);
		assert.equal(r.claim(), undefined);
		const a = r.add({ ...base, id: r.nextId(), index: r.nextIndex(), name: "a", activity: "active" });
		const b = r.add({ ...base, id: r.nextId(), index: r.nextIndex(), name: "b", activity: "idle" });
		assert.deepEqual([a.id, a.index, b.id, b.index], ["my-project-1", 1, "my-project-2", 2]);
		assert.equal(a.status, "working");
		r.update(a.id, { terminated: true, index: 0 });
		assert.equal(r.nextIndex(), 1, "freed slot is reused");
		assert.deepEqual(r.live().map((x) => x.id), ["my-project-2"]);
		r.release();

		const again = new Registry(t.repo, t.home);
		assert.equal(again.get("my-project-2")?.activity, "exited", "live sessions come back exited");
		assert.equal(again.get("my-project-2")?.status, "exited");
		assert.equal(again.get("my-project-1")?.status, "terminated");
		assert.equal(again.nextId(), "my-project-3", "counter persists");
	} finally {
		t.cleanup();
	}
});

test("one orchestrator per repo: decided on disk, even for processes started earlier", () => {
	const t = tempRepo();
	try {
		// both "processes" load the (empty) registry before either claims
		const a = new Registry(t.repo, t.home, { pid: 1 }); // pid 1 always exists: plays another live pi
		const b = new Registry(t.repo, t.home);
		assert.equal(a.claim(), undefined);
		assert.equal(b.claim(), 1, "b's stale in-memory view must not let it claim");
		assert.equal(b.claim(undefined), 1, "equal (undefined) session files do not bypass the guard");
		assert.equal(b.isOwner(), false);

		// a hands out an id and records a session; b's stale writes cannot clobber them
		const id1 = a.nextId();
		a.add({ ...base, id: id1, index: 1, name: "a", activity: "active" });
		b.add({ ...base, id: "stale", index: 1, name: "b", activity: "idle" });
		const disk = JSON.parse(readFileSync(join(a.dir, "registry.json"), "utf8"));
		assert.equal(disk.owner.pid, 1);
		assert.deepEqual(disk.sessions.map((r: { id: string }) => r.id), [id1], "non-owner never writes");
		assert.equal(b.nextId(), "my-project-2", "ids are allocated from the on-disk counter: no reuse");
	} finally {
		t.cleanup();
	}
});

/** Scenario: B starts first and loads w1; A owns the repo, changes w1 and quits; B must not revert it. */
function staleProcessScenario(t: ReturnType<typeof tempRepo>) {
	const seed = new Registry(t.repo, t.home, { pid: 1 });
	seed.claim();
	seed.add({ ...base, id: "w1", index: 1, name: "w1", activity: "active" });
	seed.release();
	const b = new Registry(t.repo, t.home); // loads w1 as exited, slot 1
	const a = new Registry(t.repo, t.home, { pid: 1 });
	assert.equal(a.claim(), undefined);
	a.update("w1", { name: "renamed", lastReport: { kind: "done", note: "ok", at: 1 }, sessionFile: "/s/w1.jsonl" });
	a.update("w1", { terminated: true, index: 0 });
	a.release();
	const onDisk = () => JSON.parse(readFileSync(join(a.dir, "registry.json"), "utf8")).sessions.find((r: { id: string }) => r.id === "w1");
	return { a, b, onDisk };
}

test("a process that never owned the repo cannot revert newer state: flush alone", () => {
	const t = tempRepo();
	try {
		const { b, onDisk } = staleProcessScenario(t);
		b.update("w1", { unread: 3 }, { lazy: true }); // e.g. the UI touched its stale copy
		b.flush();
		assert.deepEqual([onDisk().name, onDisk().terminated, onDisk().sessionFile], ["renamed", true, "/s/w1.jsonl"]);
	} finally {
		t.cleanup();
	}
});

test("a process that never owned the repo cannot revert newer state: taking ownership reloads from disk", () => {
	const t = tempRepo();
	try {
		const { b, onDisk } = staleProcessScenario(t);
		let notified = 0;
		b.onChange(() => notified++);
		assert.equal(b.claim(), undefined);
		assert.ok(notified > 0, "listeners hear about the reloaded view");
		const w1 = b.get("w1")!;
		assert.deepEqual([w1.name, w1.status, w1.index, w1.lastReport?.kind], ["renamed", "terminated", 0, "done"], "b's view now matches disk");
		assert.deepEqual(b.live(), []);
		b.add({ ...base, id: "w2", index: b.nextIndex(), name: "w2", activity: "idle" });
		assert.deepEqual([onDisk().name, onDisk().terminated, onDisk().lastReport.kind, onDisk().sessionFile], ["renamed", true, "done", "/s/w1.jsonl"]);
	} finally {
		t.cleanup();
	}
});

test("a dead owner's claim is replaced", () => {
	const t = tempRepo();
	try {
		const dead = new Registry(t.repo, t.home, { pid: 999999 });
		assert.equal(dead.claim(), undefined);
		const live = new Registry(t.repo, t.home);
		assert.equal(live.claim(), undefined);
		assert.ok(live.isOwner());
	} finally {
		t.cleanup();
	}
});

test("corrupt registry.json is reported as such", () => {
	const t = tempRepo();
	try {
		const r = new Registry(t.repo, t.home);
		r.claim();
		writeFileSync(join(r.dir, "registry.json"), "{ not json");
		assert.throws(() => new Registry(t.repo, t.home), /cannot read .*registry\.json.*Fix or remove/);
	} finally {
		t.cleanup();
	}
});

test("lazy updates are debounced until flush", () => {
	const t = tempRepo();
	try {
		const r = new Registry(t.repo, t.home);
		r.claim();
		r.add({ ...base, id: "x-1", index: 1, name: "a", activity: "idle" });
		let notified = 0;
		r.onChange(() => notified++);
		r.update("x-1", { unread: 5 }, { lazy: true });
		assert.equal(notified, 1, "listeners still hear about it at once");
		const read = () => JSON.parse(readFileSync(join(r.dir, "registry.json"), "utf8")).sessions[0].unread;
		assert.equal(read(), 0);
		r.flush();
		assert.equal(read(), 5);
	} finally {
		t.cleanup();
	}
});
