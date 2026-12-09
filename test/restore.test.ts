/**
 * Automatic restore of workers interrupted by a host shutdown (/reload, quit, session switch) or by
 * the death of the pi process that ran them. A "reload" is played by shutting a Manager down and
 * building a new one (new Registry, new FakeHost) over the same repo and state home, as pi does.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { continuationMessage } from "../src/core/prompts.ts";
import { Registry } from "../src/core/registry.ts";
import { worktreeExists } from "../src/core/worktree.ts";
import { type Harness, harness, sh } from "./helpers/fixtures.ts";

/** Give a worker a real session file so restore resumes it natively. */
function touchSession(h: Harness, id: string): string {
	const f = h.m.get(id)!.sessionFile!;
	mkdirSync(dirname(f), { recursive: true });
	writeFileSync(f, "{}\n");
	return f;
}

/** The same repo and state home seen by a fresh extension instance (after /reload or a restart). */
async function reopen(h: Harness, opts?: { restoreConcurrency?: number }): Promise<Harness> {
	const next = await harness({ at: { repo: h.repo, home: h.home, cleanup: () => {} }, ...opts });
	next.m.claim();
	return next;
}

function registryFile(h: Harness): { settings?: { autoRestore?: boolean }; sessions: Array<Record<string, any>> } {
	return JSON.parse(readFileSync(join(h.registry.dir, "registry.json"), "utf8"));
}

test("shutdown marks running workers interrupted (mid-turn with queue, idle) and writes it before disposing", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "busy", prompt: "task a" });
		const b = await h.m.spawn({ name: "idle", prompt: "task b" });
		h.host.h(b.id).finish();
		await h.m.send(h.m.orchestratorId, a.id, "first follow-up");
		await h.m.sendFromUser(a.id, "second follow-up");

		await h.m.shutdown("reload");
		assert.ok(h.host.h(a.id).disposed && h.host.h(b.id).disposed);
		assert.deepEqual(h.host.h(a.id).followUps, [], "the queue is taken out before the abort, so nothing runs after it");
		const disk = registryFile(h).sessions;
		const da = disk.find((r) => r.id === a.id)!;
		const db = disk.find((r) => r.id === b.id)!;
		assert.equal(da.interrupted.reason, "reload");
		assert.equal(da.interrupted.midTurn, true);
		assert.deepEqual(
			da.interrupted.queued.map((q: Record<string, unknown>) => [q.wire, q.text, q.from]),
			[
				[`[from ${h.m.orchestratorId}] first follow-up`, "first follow-up", "orchestrator"],
				["second follow-up", "second follow-up", "user"],
			],
			"what was queued, with who sent it (main's queue tracking)",
		);
		assert.equal(db.interrupted.midTurn, false);
		assert.deepEqual(db.interrupted.queued, []);
		assert.equal(da.activity, "exited");
	} finally {
		h.cleanup();
	}
});

test("killed and crashed workers are not interrupted and do not come back", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const alive = await h.m.spawn({ name: "alive", prompt: "t" });
		const killed = await h.m.spawn({ name: "killed", prompt: "t" });
		const crashed = await h.m.spawn({ name: "crashed", prompt: "t" });
		h.host.h(alive.id).finish();
		await h.m.kill(killed.id);
		// "crashed": its session went away on its own and a restore attempt failed, so it is not running
		await h.m.shutdown("reload");
		const h1 = await reopen(h);
		h1.host.failNext = true;
		const s1 = await h1.m.autoRestore();
		const crashedNow = h1.m.get(s1!.failed[0]?.id ?? "");
		assert.ok(crashedNow, "one worker failed to restore");
		// that one stays exited without a marker; a second host shutdown must not mark it
		await h1.m.shutdown("reload");
		const h2 = await reopen(h);
		const s2 = await h2.m.autoRestore();
		const restoredIds = [...(s2?.continuing ?? []), ...(s2?.idle ?? [])];
		assert.ok(!restoredIds.includes(crashedNow!.id), "a worker that was not running at shutdown is not restored");
		assert.ok(!restoredIds.includes(killed.id), "a killed worker is not restored");
		assert.equal(h2.m.get(killed.id)?.status, "terminated");
		assert.equal(h2.m.get(crashedNow!.id)?.status, "exited");
		assert.ok(h2.m.get(crashedNow!.id)?.restoreError, "it keeps its restore error (orch_restore retries it by hand)");
		await h2.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("reload: mid-turn worker resumes natively, gets one continuation message, then its queued messages in order", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "busy", prompt: "task a" });
		const b = await h.m.spawn({ name: "idle", prompt: "task b" });
		h.host.h(b.id).finish();
		const fa = touchSession(h, a.id);
		const fb = touchSession(h, b.id);
		await h.m.send(h.m.orchestratorId, a.id, "q1");
		await h.m.sendFromUser(a.id, "q2");
		await h.m.shutdown("reload");

		const h1 = await reopen(h);
		h1.host.history = [
			{ type: "user", text: "task a" },
			{ type: "tool_start", id: "t1", name: "bash", args: { command: "ls" } },
		];
		const s = await h1.m.autoRestore();
		assert.ok(s);
		assert.deepEqual(s.continuing, [a.id]);
		assert.deepEqual(s.idle, [b.id]);
		assert.equal(s.text, "restored 2 workers after reload (1 continuing, 1 idle)");

		const wa = h1.host.h(a.id);
		assert.equal(wa.opts.sessionFile, fa, "native resume of its own session file");
		assert.deepEqual(wa.sent, [continuationMessage("reload")]);
		assert.match(wa.sent[0], /^\[from orchestrator system\] Your session was interrupted by a reload of the host\. .*git status/);
		assert.deepEqual(wa.followUps, [`[from ${h1.m.orchestratorId}] q1`, "q2"], "queued messages re-queued in order after it");
		assert.deepEqual(
			h1.m.queued(a.id).map((q) => [q.text, q.from]),
			[["q1", "orchestrator"], ["q2", "user"]],
			"the session view shows the re-queued messages with their original senders",
		);

		const wb = h1.host.h(b.id);
		assert.equal(wb.opts.sessionFile, fb);
		assert.deepEqual(wb.sent, [], "an idle worker gets no message and no model call");
		assert.equal(h1.m.get(b.id)?.status, "idle");

		// identity kept: id, slot, name, branch
		for (const [old, now] of [[a, h1.m.get(a.id)!], [b, h1.m.get(b.id)!]] as const) {
			assert.equal(now.index, old.index);
			assert.equal(now.name, old.name);
			assert.equal(now.branch, old.branch);
			assert.equal(now.interrupted, undefined, "marker cleared");
		}
		assert.equal(h1.m.get(a.id)?.status, "working");

		// transcript rebuilt from the resumed session, with an open tool call closed
		const tr = h1.m.transcript(b.id);
		assert.equal(tr[0].text, "task a");
		assert.equal(tr[1].toolName, "bash");
		assert.equal(tr[1].streaming, false);
		assert.match(tr.at(-1)!.text, /restored after a reload/);

		// one inbox line for the orchestrator, not one per worker; no turn started for a clean pass
		assert.equal(h1.delivered.length, 0);
		const batch = h1.m.takeInbox()!;
		assert.equal(batch.entries.filter((e) => e.kind === "notice").length, 1);
		assert.match(batch.text, /\[orchestrator-system\] restored 2 workers after reload \(1 continuing, 1 idle\)/);

		// never twice for one interruption
		assert.equal(await h1.m.autoRestore(), undefined);
		assert.equal(h1.host.starts.length, 2);
		await h1.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("missing session file: falls back to the saved prompt (mid-turn) or a fresh idle session (idle)", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "busy", prompt: "the original task" });
		const b = await h.m.spawn({ name: "idle", prompt: "task b" });
		h.host.h(b.id).finish();
		await h.m.send(h.m.orchestratorId, a.id, "q1");
		await h.m.shutdown("quit"); // the session files were never written (fake host)

		const h1 = await reopen(h);
		const s = await h1.m.autoRestore();
		assert.equal(s?.text, "restored 2 workers after restart (1 continuing, 1 idle)");
		assert.equal(h1.host.h(a.id).opts.sessionFile, undefined, "new session: the old file is gone");
		assert.deepEqual(h1.host.h(a.id).sent, ["the original task"]);
		assert.deepEqual(h1.host.h(a.id).followUps, [`[from ${h1.m.orchestratorId}] q1`]);
		assert.deepEqual(h1.host.h(b.id).sent, []);
		await h1.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("restore failure: worker left exited with the error, reported once, not retried automatically", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		const b = await h.m.spawn({ name: "b", prompt: "t" });
		touchSession(h, a.id);
		h.host.h(b.id).finish();
		const brokenModel = "gone/model";
		h.registry.update(b.id, { model: brokenModel });
		await h.m.shutdown("reload");

		const h1 = await reopen(h);
		h1.host.badModels.add(brokenModel);
		h1.orch.idle = true;
		const s = await h1.m.autoRestore();
		assert.deepEqual(s?.continuing, [a.id]);
		assert.deepEqual(s?.failed.map((f) => f.id), [b.id]);
		assert.match(s!.text, /restored 1 worker after reload \(1 continuing\); failed to restore my-project-2 \(unknown model "gone\/model"\)/);
		const rb = h1.m.get(b.id)!;
		assert.equal(rb.status, "exited");
		assert.match(rb.restoreError ?? "", /unknown model/);
		assert.ok(rb.interrupted, "the interruption is kept for orch_restore; restoreError keeps it out of later passes");
		assert.equal(h1.delivered.length, 1, "a failure starts one orchestrator turn");
		assert.equal(h1.delivered[0].trigger, true);
		assert.equal(h1.delivered[0].entries.length, 1);

		assert.equal(await h1.m.autoRestore(), undefined, "no loop");
		assert.equal(h1.delivered.length, 1, "reported once");
		await h1.m.shutdown("reload");
		const h2 = await reopen(h);
		h2.host.badModels.add(brokenModel);
		const s2 = await h2.m.autoRestore();
		assert.deepEqual(s2?.failed ?? [], [], "the failed worker is not retried after the next reload either");
		assert.deepEqual(s2?.continuing.concat(s2.idle), [a.id]);

		// a manual restore clears the error once it works
		h2.host.badModels.clear();
		await h2.m.restore(b.id);
		assert.equal(h2.m.get(b.id)?.restoreError, undefined);
		await h2.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("a missing worktree is a restore failure: auto-restore never creates worktrees", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		await h.m.shutdown("reload");
		sh(h.repo, `git worktree remove --force '${a.worktreePath}'`);
		const h1 = await reopen(h);
		const s = await h1.m.autoRestore();
		assert.match(s?.failed[0]?.error ?? "", /worktree .* is missing/);
		assert.equal(worktreeExists(a.worktreePath), false);
		assert.equal(h1.host.starts.length, 0);
	} finally {
		h.cleanup();
	}
});

test("second pi process: never restores workers it does not own", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		await h.m.shutdown("reload");
		h.registry.release();

		// another live pi process (pid 1) took the repo over meanwhile
		const other = new Registry(h.repo, h.home, { pid: 1 });
		assert.equal(other.claim(), undefined);

		const h1 = await harness({ at: { repo: h.repo, home: h.home, cleanup: () => {} } });
		assert.throws(() => h1.m.claim(), /another pi process \(pid 1\)/);
		assert.equal(await h1.m.autoRestore(), undefined);
		assert.equal(h1.host.starts.length, 0);
		assert.ok(registryFile(h).sessions.find((r) => r.id === a.id)?.interrupted, "the marker stays for the owner");
	} finally {
		h.cleanup();
	}
});

test("autoRestore off: persisted, nothing restored, marker kept; orch_restore still continues the work", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		touchSession(h, a.id);
		h.m.setAutoRestore(false);
		assert.equal(registryFile(h).settings?.autoRestore, false);
		await h.m.shutdown("reload");

		const h1 = await reopen(h);
		assert.equal(h1.registry.settings.autoRestore, false, "the setting survives the reload");
		assert.equal(await h1.m.autoRestore(), undefined);
		assert.equal(h1.host.starts.length, 0);
		assert.equal(h1.m.get(a.id)?.status, "exited");
		assert.equal(h1.m.get(a.id)?.interrupted?.midTurn, true);

		await h1.m.restore(a.id);
		assert.deepEqual(h1.host.h(a.id).sent, [continuationMessage("reload")]);
		assert.equal(h1.m.get(a.id)?.interrupted, undefined);

		h1.m.setAutoRestore(true);
		assert.equal(registryFile(h).settings?.autoRestore, true);
		await h1.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("restores run at most N at a time", async () => {
	const h = await harness();
	try {
		h.m.claim();
		h.m.setMaxWorkers(10);
		const ids: string[] = [];
		for (let i = 0; i < 5; i++) ids.push((await h.m.spawn({ name: `w${i}`, prompt: "t" })).id);
		await h.m.shutdown("reload");

		const h1 = await reopen(h, { restoreConcurrency: 2 });
		h1.host.startDelayMs = 20;
		const s = await h1.m.autoRestore();
		assert.equal(s?.continuing.length, 5);
		assert.equal(h1.host.maxRunning, 2);
		await h1.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("a shutdown during a restore pass keeps the not-yet-restored workers interrupted", async () => {
	const h = await harness();
	try {
		h.m.claim();
		for (let i = 0; i < 4; i++) await h.m.spawn({ name: `w${i}`, prompt: "t" });
		await h.m.shutdown("reload");

		const h1 = await reopen(h, { restoreConcurrency: 1 });
		h1.host.startDelayMs = 30;
		const pass = h1.m.autoRestore();
		await new Promise((r) => setTimeout(r, 10));
		await h1.m.shutdown("reload");
		assert.equal(await pass, undefined, "no notice from a session that is shutting down");
		assert.equal(h1.m.takeInbox(), undefined, "nothing added to its inbox");
		assert.equal(h1.host.starts.length, 1, "the shutdown does not wait for the rest of the pass to start");
		const disk = registryFile(h).sessions;
		assert.equal(disk.filter((r) => r.interrupted?.midTurn).length, 4, "every worker is still due for a restore, mid-turn");
		for (const handle of h1.host.handles.values()) assert.ok(handle.disposed, "nothing left running");

		const h2 = await reopen(h);
		const s = await h2.m.autoRestore();
		assert.equal(s?.continuing.length, 4);
		await h2.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("pi process died without shutting down: its live workers are marked interrupted on the next start", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "busy", prompt: "t" });
		const b = await h.m.spawn({ name: "idle", prompt: "t" });
		h.host.h(b.id).finish();
		touchSession(h, a.id);
		// the owning process vanished (SIGKILL): the registry still says pid 999999 runs them
		const file = join(h.registry.dir, "registry.json");
		const disk = JSON.parse(readFileSync(file, "utf8"));
		disk.owner = { pid: 999999 };
		writeFileSync(file, JSON.stringify(disk));

		const h1 = await reopen(h);
		const s = await h1.m.autoRestore();
		assert.equal(s?.text, "restored 2 workers after restart (1 continuing, 1 idle)");
		assert.match(h1.host.h(a.id).sent[0], /interrupted by a restart of the host/);

		// but while that process is alive, nothing is marked
		await h1.m.shutdown("quit");
		rmSync(file);
	} finally {
		h.cleanup();
	}
});

test("a live owner's workers are not marked interrupted when another process loads the registry", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		const file = join(h.registry.dir, "registry.json");
		const disk = JSON.parse(readFileSync(file, "utf8"));
		disk.owner = { pid: 1 }; // alive
		writeFileSync(file, JSON.stringify(disk));
		const peek = new Registry(h.repo, h.home, { pid: 2 });
		assert.equal(peek.get(a.id)?.interrupted, undefined);
	} finally {
		h.cleanup();
	}
});

test("failed auto-restore keeps the mid-turn state and queue: orch_restore continues, then re-queues in order", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		touchSession(h, a.id);
		await h.m.sendFromUser(a.id, "typed by the human");
		await h.m.shutdown("reload");

		const h1 = await reopen(h);
		h1.host.failNext = true;
		const s = await h1.m.autoRestore();
		assert.deepEqual(s?.failed.map((f) => f.id), [a.id]);
		const r = h1.m.get(a.id)!;
		assert.equal(r.interrupted?.midTurn, true);
		assert.deepEqual(r.interrupted?.queued.map((q) => q.text), ["typed by the human"]);
		assert.equal(await h1.m.autoRestore(), undefined, "not retried automatically");
		await h1.m.shutdown("reload");
		const h2 = await reopen(h);
		assert.equal(await h2.m.autoRestore(), undefined, "nor after the next reload");
		assert.equal(h2.host.starts.length, 0);

		await h2.m.restore(a.id);
		const w = h2.host.h(a.id);
		assert.deepEqual(w.sent, [continuationMessage("reload")]);
		assert.deepEqual(w.followUps, ["typed by the human"]);
		assert.deepEqual(h2.m.queued(a.id).map((q) => [q.text, q.from]), [["typed by the human", "user"]]);
		assert.equal(h2.m.get(a.id)?.interrupted, undefined);
		assert.equal(h2.m.get(a.id)?.restoreError, undefined);
		await h2.m.shutdown();
	} finally {
		h.cleanup();
	}
});

test("a worker killed during a restore pass is not restored, not reported, and left with no session running", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) ids.push((await h.m.spawn({ name: `w${i}`, prompt: "t" })).id);
		// keep every worktree dirty so the kill keeps them (the harder case: the start can proceed)
		for (const id of ids) sh(h.m.get(id)!.worktreePath, "echo x > dirty.txt");
		await h.m.shutdown("reload");

		const h1 = await reopen(h, { restoreConcurrency: 1 });
		h1.host.startDelayMs = 40;
		const pass = h1.m.autoRestore();
		// deterministic: wait until ids[0]'s session start is in flight (ids[1] and ids[2] wait for the lane)
		while (!h1.host.starts.some((o) => o.id === ids[0])) await new Promise((r) => setTimeout(r, 1));
		// both kills land now: ids[0] while its start is in flight, ids[2] while it waits for a lane. A kill
		// finishes only after its own git checks, which can outlast the start (a loaded machine): the pass
		// must still not restore either of them
		const [k0, k2] = await Promise.all([h1.m.kill(ids[0]), h1.m.kill(ids[2])]);
		assert.ok(k0.worktreePreserved && k2.worktreePreserved);
		const s = await pass;

		assert.deepEqual(s?.continuing, [ids[1]]);
		assert.deepEqual(s?.failed, []);
		assert.equal(s?.text, "restored 1 worker after reload (1 continuing)");
		assert.equal(h1.delivered.length, 0, "no orchestrator turn for workers the user killed");
		assert.ok(h1.host.h(ids[0]).disposed, "the session started for the killed worker is stopped");
		assert.deepEqual(h1.host.h(ids[0]).sent, [], "and never got work");
		assert.equal(h1.host.handles.has(ids[2]), false, "never started");
		for (const id of [ids[0], ids[2]]) {
			assert.equal(h1.m.get(id)?.status, "terminated");
			assert.equal(h1.m.get(id)?.interrupted, undefined);
		}
		assert.equal(h1.m.hasRunningWorkers(), true);
		await h1.m.shutdown();
		assert.ok(h1.host.h(ids[1]).disposed);
	} finally {
		h.cleanup();
	}
});

test("a worker waiting on input comes back as needs-input, without a message", async () => {
	const h = await harness();
	try {
		h.m.claim();
		const a = await h.m.spawn({ name: "a", prompt: "t" });
		touchSession(h, a.id);
		await h.host.h(a.id).tool("orch_report", { kind: "needs_input", note: "which DB?" });
		h.host.h(a.id).finish();
		assert.equal(h.m.get(a.id)?.status, "needs_input");
		await h.m.shutdown("reload");

		const h1 = await reopen(h);
		const s = await h1.m.autoRestore();
		assert.deepEqual(s?.idle, [a.id]);
		assert.equal(h1.m.get(a.id)?.status, "needs_input");
		assert.deepEqual(h1.host.h(a.id).sent, []);
		await h1.m.shutdown();
	} finally {
		h.cleanup();
	}
});
