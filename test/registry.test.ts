import assert from "node:assert/strict";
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

test("one orchestrator per repo: claim refuses another live pid", () => {
	const t = tempRepo();
	try {
		const r = new Registry(t.repo, t.home);
		assert.equal(r.claim("s1"), undefined);
		// pretend a different, live process owns it (pid 1 always exists)
		(r as unknown as { owner: unknown }).owner = { pid: 1, sessionFile: "other" };
		assert.equal(r.claim("s1"), 1);
		(r as unknown as { owner: unknown }).owner = { pid: 999999, sessionFile: "other" };
		assert.equal(r.claim("s1"), undefined, "dead owner is replaced");
		r.release();
		assert.equal(new Registry(t.repo, t.home).claim("s2"), undefined);
	} finally {
		t.cleanup();
	}
});
