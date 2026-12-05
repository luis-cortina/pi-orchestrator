import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Registry } from "../src/core/registry.ts";
import { branchExists, worktreeExists } from "../src/core/worktree.ts";
import { harness, sh } from "./helpers/fixtures.ts";

test("spawn: worktree + branch, role prompt, worker tools, initial prompt delivered", async () => {
	const h = await harness();
	try {
		const r = await h.m.spawn({ name: "Add feature", prompt: "do the thing" });
		assert.equal(r.id, "my-project-1");
		assert.equal(r.index, 1);
		assert.equal(r.branch, "orch/my-project-1");
		assert.equal(r.model, "test/model");
		assert.ok(worktreeExists(r.worktreePath));
		assert.ok(r.worktreePath.startsWith(h.home));
		assert.equal(sh(r.worktreePath, "git rev-parse --abbrev-ref HEAD"), "orch/my-project-1");
		const start = h.host.starts[0];
		assert.equal(start.cwd, r.worktreePath);
		assert.match(start.appendSystemPrompt, /worker session my-project-1/);
		assert.match(start.appendSystemPrompt, /my-project-orchestrator/);
		assert.deepEqual(start.tools.map((t) => t.name), ["orch_report", "orch_send", "orch_list"]);
		assert.deepEqual(h.host.h(r.id).sent, ["do the thing"], "initial task is delivered unframed");
		assert.equal(h.m.get(r.id)?.status, "working");
		assert.ok(r.sessionFile);
		assert.equal(h.m.transcript(r.id)[0].text, "do the thing");

		await assert.rejects(h.m.spawn({ name: "x".repeat(101), prompt: "p" }), /100 characters/);
		const custom = await h.m.spawn({ name: "b", prompt: "p", branch: "feature/x", model: "other/m" });
		assert.equal(custom.branch, "feature/x");
		assert.equal(custom.model, "other/m");
		assert.equal(custom.index, 2);
	} finally {
		h.cleanup();
	}
});

test("messaging: framing, busy -> follow-up queue, refusal when terminated or exited", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "task" });
		const w = h.host.h(a.id);
		await h.m.send(h.m.orchestratorId, a.id, "also do X");
		assert.deepEqual(w.followUps, [`[from my-project-orchestrator] also do X`], "busy worker gets a follow-up, not an interrupt");
		assert.equal(w.aborted, 0);
		w.finish();
		await h.m.sendFromUser(a.id, "human here");
		assert.equal(w.sent.at(-1), "human here", "human input is unframed and starts a turn when idle");

		await h.m.kill(a.id);
		await assert.rejects(h.m.send(h.m.orchestratorId, a.id, "hi"), /terminated; restore it/);

		const b = await h.m.spawn({ name: "b", prompt: "task" });
		h.host.h(b.id).finish();
		await h.m.shutdown();
		assert.equal(h.m.get(b.id)?.status, "exited");
		await assert.rejects(h.m.sendFromUser(b.id, "hi"), /exited; restore it/);
	} finally {
		h.cleanup();
	}
});

test("worker tools: peer and orchestrator messages, list", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		const b = await h.m.spawn({ name: "b", prompt: "t" });
		h.host.h(b.id).finish();
		await h.host.h(a.id).tool("orch_send", { id: b.id, message: "use the v2 API" });
		assert.equal(h.host.h(b.id).sent.at(-1), `[from ${a.id}] use the v2 API`);
		await h.host.h(a.id).tool("orch_send", { id: "my-project-orchestrator", message: "which DB?" });
		const last = h.delivered.at(-1)!;
		assert.match(last.text, /\[from my-project-1\] which DB\?/);
		assert.equal(last.trigger, true);
		const list = await h.host.h(a.id).tool("orch_list", {});
		assert.match((list.content[0] as { text: string }).text, /my-project-2\s+b\s+working/);
	} finally {
		h.cleanup();
	}
});

test("reports: kinds, sticky waiting_input, trigger rules, note limit", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		const w = h.host.h(a.id);
		await w.tool("orch_report", { kind: "checkpoint", note: "halfway" });
		assert.equal(h.delivered.length, 0, "checkpoint does not trigger a turn");
		assert.equal(h.m.get(a.id)?.lastReport?.kind, "checkpoint");

		await w.tool("orch_report", { kind: "needs_input", note: "which color?" });
		assert.equal(h.m.get(a.id)?.status, "needs_input");
		assert.equal(h.delivered.length, 1);
		assert.equal(h.delivered[0].trigger, true);
		assert.match(h.delivered[0].text, /\[checkpoint\] my-project-1 "a"\nhalfway\n\n\[needs_input\] my-project-1 "a"\nwhich color\?/);
		w.finish("waiting");
		assert.equal(h.m.get(a.id)?.status, "needs_input", "waiting_input is sticky past settle");
		assert.equal(h.delivered.length, 1, "no synthetic idle when a report was filed");

		await h.m.send(h.m.orchestratorId, a.id, "blue");
		assert.equal(h.m.get(a.id)?.status, "working", "the next prompt clears needs_input");

		await assert.rejects(w.tool("orch_report", { kind: "done", note: "x".repeat(1001) }), /1000 characters/);
		await assert.rejects(w.tool("orch_report", { kind: "nope", note: "x" }), /kind must be/);
		await w.tool("orch_report", { kind: "done", note: "finished" });
		assert.equal(h.m.get(a.id)?.status, "working", "done does not terminate the session");
		assert.match(h.delivered.at(-1)?.text ?? "", /\[done\] my-project-1 "a"\nfinished/);
	} finally {
		h.cleanup();
	}
});

test("synthetic idle report when a worker settles without reporting", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		h.host.h(a.id).finish("I made the change but forgot to report.");
		assert.equal(h.m.get(a.id)?.status, "idle");
		assert.equal(h.delivered.length, 1);
		assert.match(h.delivered[0].text, /\[idle\] my-project-1 "a"\nI made the change but forgot to report\./);
		assert.equal(h.delivered[0].trigger, true);

		// a human-driven turn does not wake the orchestrator; the note rides along with its next turn
		await h.m.sendFromUser(a.id, "hi");
		h.host.h(a.id).finish("hello human");
		assert.equal(h.delivered.length, 1);
		assert.match(h.m.takeInbox()?.text ?? "", /\[idle\] my-project-1 "a"\nhello human/);

		// aborted turns produce no idle note
		await h.m.sendFromUser(a.id, "long task");
		await h.m.abort(a.id);
		assert.equal(h.m.takeInbox(), undefined);
	} finally {
		h.cleanup();
	}
});

test("reports while the orchestrator is busy are batched until it settles", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		const b = await h.m.spawn({ name: "b", prompt: "t" });
		h.orch.idle = false;
		await h.host.h(a.id).tool("orch_report", { kind: "done", note: "A done" });
		await h.host.h(b.id).tool("orch_report", { kind: "stuck", note: "B stuck" });
		assert.equal(h.delivered.length, 0);
		h.orch.idle = true;
		h.m.inboxSettled();
		assert.equal(h.delivered.length, 1);
		assert.match(h.delivered[0].text, /^Reports since your previous turn:\n\n\[done\] my-project-1 "a"\nA done\n\n\[stuck\] my-project-2 "b"\nB stuck$/);
	} finally {
		h.cleanup();
	}
});

test("kill: clean worktree removed + branch kept; dirty worktree preserved", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		const b = await h.m.spawn({ name: "b", prompt: "t" });
		sh(a.worktreePath, "echo x > f && git add f && git commit -qm work");
		writeFileSync(join(b.worktreePath, "wip.txt"), "uncommitted");

		const ka = await h.m.kill(a.id);
		assert.deepEqual(ka, { worktreePreserved: false, reason: undefined });
		assert.equal(existsSync(a.worktreePath), false);
		assert.ok(await branchExists(h.repo, a.branch));
		assert.ok(h.host.h(a.id).disposed);
		assert.ok(h.host.h(a.id).aborted >= 1);
		const ra = h.m.get(a.id)!;
		assert.deepEqual([ra.status, ra.terminated, ra.index], ["terminated", true, 0]);

		const kb = await h.m.kill(b.id);
		assert.equal(kb.worktreePreserved, true);
		assert.match(kb.reason ?? "", /uncommitted/);
		assert.ok(existsSync(join(b.worktreePath, "wip.txt")));

		assert.deepEqual(h.m.list().map((r) => r.id), []);
		assert.deepEqual(h.m.list({ includeTerminated: true }).map((r) => r.id).sort(), [a.id, b.id]);
	} finally {
		h.cleanup();
	}
});

test("cleanup removes terminated clean worktrees and skips dirty ones", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		const b = await h.m.spawn({ name: "b", prompt: "t" });
		writeFileSync(join(a.worktreePath, "wip.txt"), "x");
		writeFileSync(join(b.worktreePath, "wip.txt"), "x");
		await h.m.kill(a.id);
		await h.m.kill(b.id);
		sh(b.worktreePath, "rm wip.txt");
		const dry = await h.m.cleanup(true);
		assert.deepEqual(dry, { removed: [b.id], skipped: [{ id: a.id, reason: "worktree has uncommitted changes" }] });
		assert.ok(worktreeExists(b.worktreePath), "dry run removes nothing");
		const real = await h.m.cleanup();
		assert.deepEqual(real.removed, [b.id]);
		assert.equal(worktreeExists(b.worktreePath), false);
		assert.ok(worktreeExists(a.worktreePath));
	} finally {
		h.cleanup();
	}
});

test("restore: resumes the saved session file; restarts the task when the file is gone", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "original task" });
		h.host.h(a.id).finish();
		const sessionFile = h.m.get(a.id)!.sessionFile!;
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(sessionFile, "{}\n");
		await h.m.kill(a.id);
		assert.equal(worktreeExists(a.worktreePath), false);

		h.host.history = [{ type: "user", text: "original task" }, { type: "assistant", text: "earlier reply", done: true }];
		const r = await h.m.restore(a.id);
		assert.deepEqual([r.status, r.terminated, r.index], ["idle", false, 1]);
		assert.ok(worktreeExists(a.worktreePath), "worktree re-attached to the saved branch");
		assert.equal(h.host.starts.at(-1)?.sessionFile, sessionFile, "native resume of the saved session file");
		assert.deepEqual(h.host.h(a.id).sent, [], "a resumed session is not re-prompted");
		assert.deepEqual(h.m.transcript(a.id).map((i) => i.text), ["original task", "earlier reply"]);
		await assert.rejects(h.m.restore(a.id), /already running/);

		// exited (pi restarted) with the session file gone -> fresh start with the saved prompt
		await h.m.shutdown();
		sh(h.repo, `rm -f '${sessionFile}'`);
		await h.m.restore(a.id);
		assert.equal(h.host.starts.at(-1)?.sessionFile, undefined);
		assert.deepEqual(h.host.h(a.id).sent, ["original task"]);
	} finally {
		h.cleanup();
	}
});

test("rename, unread counter, markViewed, change events, byIndex", async () => {
	const h = await harness();
	try {
		const events: string[] = [];
		h.m.onChange((e) => events.push(`${e.type}:${e.id ?? ""}`));
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		assert.equal(h.m.byIndex(1)?.id, a.id);
		assert.ok(events.includes(`transcript:${a.id}`));
		h.host.h(a.id).finish("reply");
		assert.ok((h.m.get(a.id)?.unread ?? 0) >= 2);
		h.m.markViewed(a.id);
		assert.equal(h.m.get(a.id)?.unread, 0);
		assert.equal(h.m.rename(a.id, "  better name ").name, "better name");
		assert.throws(() => h.m.rename(a.id, "y".repeat(101)), /100 characters/);
		h.m.setActive(true);
		assert.ok(h.m.active);
		assert.equal(events.at(-1), "sessions:");
	} finally {
		h.cleanup();
	}
});

test("spawn: a host start failure rolls back worktree, new branch and slot", async () => {
	const h = await harness();
	try {
		h.host.failNext = true;
		await assert.rejects(h.m.spawn({ name: "a", prompt: "t" }), /boom/);
		const r = h.m.get("my-project-1")!;
		assert.deepEqual([r.status, r.index], ["terminated", 0]);
		assert.equal(worktreeExists(r.worktreePath), false, "worktree removed");
		assert.equal(await branchExists(h.repo, r.branch), false, "branch this spawn created is deleted");
		assert.deepEqual(h.m.list(), [], "no slot occupied");
		const next = await h.m.spawn({ name: "b", prompt: "t" });
		assert.equal(next.index, 1);

		// an existing branch is never deleted by the rollback
		sh(h.repo, "git branch keep-me");
		h.host.failNext = true;
		await assert.rejects(h.m.spawn({ name: "c", prompt: "t", branch: "keep-me" }), /boom/);
		assert.ok(await branchExists(h.repo, "keep-me"));
	} finally {
		h.cleanup();
	}
});

test("spawn: a bad model or a ref starting with '-' fails before anything is created", async () => {
	const h = await harness();
	try {
		h.host.badModels.add("nope/model");
		await assert.rejects(h.m.spawn({ name: "a", prompt: "t", model: "nope/model" }), /unknown model/);
		await assert.rejects(h.m.spawn({ name: "a", prompt: "t", branch: "--force" }), /must not start with "-"/);
		await assert.rejects(h.m.spawn({ name: "a", prompt: "t", base: "-q" }), /must not start with "-"/);
		assert.equal(h.host.starts.length, 0);
		assert.deepEqual(h.m.list({ includeTerminated: true }), []);
		assert.equal(sh(h.repo, "git worktree list").split("\n").length, 1);
		assert.equal((await h.m.spawn({ name: "a", prompt: "t" })).id, "my-project-1", "no ids were consumed");
	} finally {
		h.cleanup();
	}
});

test("restore: a start failure leaves the record as it was", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		await h.m.kill(a.id);
		h.host.failNext = true;
		await assert.rejects(h.m.restore(a.id), /boom/);
		const r = h.m.get(a.id)!;
		assert.deepEqual([r.status, r.index], ["terminated", 0]);
	} finally {
		h.cleanup();
	}
});

test("mutations are refused while another live pi process owns the repo", async () => {
	const h = await harness();
	try {
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		const dead = await h.m.spawn({ name: "d", prompt: "t" });
		await h.m.kill(dead.id);
		assert.ok(h.registry.isOwner(), "spawning claims the repo");
		h.registry.release();
		const other = new Registry(h.repo, h.home, { pid: 1 });
		assert.equal(other.claim(), undefined);
		const refused = /another pi process \(pid 1\) is the orchestrator/;
		await assert.rejects(h.m.spawn({ name: "b", prompt: "t" }), refused);
		await assert.rejects(h.m.sendFromUser(a.id, "hi"), refused);
		await assert.rejects(h.m.send(h.m.orchestratorId, a.id, "hi"), refused);
		await assert.rejects(h.m.kill(a.id), refused);
		await assert.rejects(h.m.restore(dead.id), refused);
		assert.throws(() => h.m.rename(a.id, "x"), refused);
		await assert.rejects(h.m.cleanup(), refused);
		assert.ok(worktreeExists(a.worktreePath));
		other.release();
		await h.m.kill(a.id);
		assert.ok(h.registry.isOwner());
	} finally {
		h.cleanup();
	}
});
