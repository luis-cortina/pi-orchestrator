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
		const a = r.add({ ...base, id: r.nextId(), index: r.nextIndex(), name: "a", activity: "active" });
		const b = r.add({ ...base, id: r.nextId(), index: r.nextIndex(), name: "b", activity: "idle" });
		assert.deepEqual([a.id, a.index, b.id, b.index], ["my-project-1", 1, "my-project-2", 2]);
		assert.equal(a.status, "working");
		r.update(a.id, { terminated: true, index: 0 });
		assert.equal(r.nextIndex(), 1, "freed slot is reused");
		assert.deepEqual(r.live().map((x) => x.id), ["my-project-2"]);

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

		// once the owner is gone, b can claim, and its save keeps what a wrote
		a.release();
		assert.equal(b.claim("s"), undefined);
		b.update("stale", { name: "b2" });
		const after = JSON.parse(readFileSync(join(a.dir, "registry.json"), "utf8"));
		assert.deepEqual(after.sessions.map((r: { id: string }) => r.id).sort(), [id1, "stale"].sort());
		assert.ok(after.counter >= 2);
		assert.equal(b.claim("s"), undefined, "re-claim by the owner is fine");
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
		r.save();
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
