/** Orchestrator chats: the SQLite store, the rollover controller (fake pi), orch_history. */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChatStore } from "../src/core/chats.ts";
import { historyTool } from "../src/history-tool.ts";
import { HANDOFF_MESSAGE, OrchestratorChat, ROLLOVER_COMMAND } from "../src/orchestrator-chat.ts";

function temp() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-chats-")));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A session file that exists on disk (pi wrote it). */
function sessionFile(dir: string, name: string): string {
	const f = join(dir, `${name}.jsonl`);
	writeFileSync(f, "{}\n");
	return f;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fake pi pieces the controller uses. */
function rig(dir: string, opts: { note?: string; active?: boolean } = {}) {
	const store = new ChatStore(join(dir, "state"));
	const sent: string[] = [];
	const notices: Array<{ text: string; level: string }> = [];
	const completions: unknown[] = [];
	let active = opts.active ?? true;
	let facts = "Orchestrator id: orch-1. Current workers: w-1 (working)";
	const switches: boolean[] = [];
	const chat = new OrchestratorChat({
		pi: { sendUserMessage: ((t: string) => void sent.push(t)) as never },
		store: () => store,
		active: () => active,
		rolloverAt: () => 70,
		facts: () => facts,
		ownSwitch: (on) => switches.push(on),
		modeEntry: () => ({ customType: "orchestrator-mode", data: { active: true } }),
		notice: (text, level) => notices.push({ text, level }),
		pollMs: 5,
	});
	let n = 0;
	const newFiles: string[] = [];
	/** A ctx bound to one session file; newSession / switchSession record what happens. */
	const ctx = (
		file: string | undefined,
		o: { idle?: () => boolean; usage?: { tokens: number | null; contextWindow: number }; branch?: () => unknown[]; cancel?: boolean } = {},
	) => {
		const seeded: Array<{ kind: string; type: string; data: unknown }> = [];
		const calls = { newSession: [] as Array<{ parentSession?: string }>, switchSession: [] as string[], seeded };
		const c = {
			hasUI: false,
			model: { provider: "p", id: "m" },
			isIdle: o.idle ?? (() => true),
			getContextUsage: () => (o.usage ? { ...o.usage, percent: null } : undefined),
			sessionManager: {
				getSessionFile: () => file,
				getBranch:
					o.branch ??
					(() => [
						{ id: "e1", type: "message", message: { role: "user", content: "spawn a worker for the login bug" } },
						{ id: "e2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "spawned w-1" }] } },
					]),
			},
			modelRegistry: {
				complete: async (_m: unknown, context: unknown) => {
					completions.push(context);
					return { role: "assistant", content: [{ type: "text", text: opts.note ?? "## Goal\nFix the login bug" }], stopReason: "stop" };
				},
			},
			newSession: async (o2: { parentSession?: string; setup?: (sm: unknown) => Promise<void> }) => {
				calls.newSession.push({ parentSession: o2.parentSession });
				store.close(); // pi shuts the old session down (closing the store) before setup runs
				const nf = join(dir, `new-${++n}.jsonl`); // not on disk: pi writes it after the first message
				newFiles.push(nf);
				await o2.setup?.({
					getSessionFile: () => nf,
					appendCustomEntry: (type: string, data: unknown) => seeded.push({ kind: "entry", type, data }),
					appendCustomMessageEntry: (type: string, content: string) => seeded.push({ kind: "message", type, data: content }),
				});
				return { cancelled: false };
			},
			switchSession: async (path: string) => {
				calls.switchSession.push(path);
				return { cancelled: !!o.cancel };
			},
		};
		return { c: c as never, calls };
	};
	return {
		store,
		chat,
		sent,
		notices,
		completions,
		ctx,
		newFiles,
		switches,
		setActive: (v: boolean) => (active = v),
		setFacts: (f: string) => (facts = f),
	};
}

test("chats: ensure, latest, rollover chain, successor, search", () => {
	const t = temp();
	try {
		const s = new ChatStore(t.dir);
		const a = s.ensure("/s/a.jsonl", 1);
		assert.equal(s.ensure("/s/a.jsonl").id, a.id, "idempotent");
		assert.equal(s.latest()?.id, a.id);
		s.append(a.id, { role: "user", text: "fix PR #12 please", at: 2 });
		s.append(a.id, { role: "assistant", text: "100% done_ok", at: 3 });
		s.setPending(a.id, "NOTE");
		assert.equal(s.get(a.id)?.pending, "NOTE");
		const b = s.rollOver(a.id, "/s/b.jsonl", "NOTE", 4);
		assert.equal(b.parentId, a.id);
		assert.equal(b.handoff, "NOTE");
		assert.equal(s.get(a.id)?.pending, undefined);
		assert.equal(s.get(a.id)?.closedAt, 4);
		assert.equal(s.latest()?.id, b.id);
		assert.equal(s.successor(a.id)?.id, b.id);
		s.moveSession(b.id, "/s/b2.jsonl");
		assert.equal(s.latest()?.sessionFile, "/s/b2.jsonl");
		assert.deepEqual(
			s.search("pr #12").map((e) => e.text),
			["fix PR #12 please"],
		);
		assert.deepEqual(s.search("100%").length, 1, "LIKE wildcards are escaped");
		assert.deepEqual(s.search("_ok").length, 1);
		assert.equal(s.search("%").length, 1);
		assert.deepEqual(
			s.entries(a.id, { after: 0, limit: 10 }).map((e) => e.role),
			["user", "assistant"],
		);
		s.close();
		// persisted
		const again = new ChatStore(t.dir);
		assert.equal(again.latest()?.id, b.id);
		assert.equal(again.count(a.id), 2);
		again.close();
	} finally {
		t.cleanup();
	}
});

test("rollover: pi's compaction returns the handoff note as summary, then /orchestrator rollover runs once pi is idle", async () => {
	const t = temp();
	try {
		const r = rig(t.dir);
		const old = sessionFile(t.dir, "old");
		let idle = false;
		const { c } = r.ctx(old, { idle: () => idle });
		r.chat.attach(c);
		const res = await r.chat.beforeCompact({ branchEntries: [{ type: "message", message: { role: "user", content: "the task" } }], preparation: { firstKeptEntryId: "e9", tokensBefore: 123 } }, c);
		assert.ok(res);
		assert.match(res.compaction.summary, /^## Goal\nFix the login bug/);
		assert.equal(res.compaction.firstKeptEntryId, "e9");
		assert.equal(res.compaction.tokensBefore, 123);
		const chatId = r.chat.current!.id;
		assert.equal(r.store.get(chatId)?.pending, "## Goal\nFix the login bug", "the note is in SQLite before the rollover");
		assert.match(JSON.stringify(r.completions[0]), /You write the handoff note for the orchestrator/);
		assert.match(JSON.stringify(r.completions[0]), /Current workers: w-1/);
		await sleep(30);
		assert.deepEqual(r.sent, [], "not while pi is busy");
		idle = true;
		await sleep(30);
		assert.deepEqual(r.sent, [ROLLOVER_COMMAND]);
	} finally {
		t.cleanup();
	}
});

test("rollover: the command starts a new chat linked to the old one, seeded with the mode and the handoff", async () => {
	const t = temp();
	try {
		const r = rig(t.dir);
		const old = sessionFile(t.dir, "old");
		const { c, calls } = r.ctx(old);
		r.chat.attach(c);
		const oldId = r.chat.current!.id;
		r.chat.mirror({ role: "user", content: "remember: never merge without asking" });
		const said = await r.chat.rollover(c as never);
		assert.match(said ?? "", /rolled over to orchestrator chat #2; chat #1 is kept at/);
		assert.deepEqual(calls.newSession, [{ parentSession: old }]);
		const latest = r.store.latest()!;
		assert.equal(latest.sessionFile, r.newFiles[0]);
		assert.equal(latest.parentId, oldId);
		assert.ok(r.store.get(oldId)?.closedAt, "the old chat is closed, not deleted");
		assert.equal(r.store.count(oldId), 1, "its mirror is kept");
		assert.deepEqual(calls.seeded[0], { kind: "entry", type: "orchestrator-mode", data: { active: true } });
		const seed = calls.seeded[1];
		assert.equal(seed.type, HANDOFF_MESSAGE);
		assert.match(String(seed.data), /This is orchestrator chat #2\. It continues chat #1/);
		assert.ok(String(seed.data).includes(old), "says where the old chat lives");
		assert.match(String(seed.data), /orch_history/);
		assert.match(String(seed.data), /## Goal\nFix the login bug/);
		assert.equal(r.store.entries(latest.id)[0].role, "handoff", "the seed is in the new chat's mirror");
	} finally {
		t.cleanup();
	}
});

test("rollover: pi killed between the compaction and the rollover; the next start finishes it from SQLite", async () => {
	const t = temp();
	try {
		const old = sessionFile(t.dir, "old");
		// first process: compaction answered, pending note stored, killed before the command ran
		const first = rig(t.dir);
		const a = first.ctx(old, { idle: () => false });
		first.chat.attach(a.c);
		await first.chat.beforeCompact({ branchEntries: [], preparation: { firstKeptEntryId: "e1", tokensBefore: 1 } }, a.c);
		first.chat.detach();
		first.store.close();

		// next start (pi -c reopens the old chat)
		const next = rig(t.dir, { note: "SHOULD NOT BE WRITTEN AGAIN" });
		const b = next.ctx(old);
		next.chat.attach(b.c);
		assert.ok(next.notices.some((n) => /finishing the rollover of chat #1/.test(n.text)));
		await sleep(30);
		assert.deepEqual(next.sent, [ROLLOVER_COMMAND], "the rollover is dispatched by itself");
		await next.chat.rollover(b.c as never);
		assert.equal(next.completions.length, 0, "the stored note is used, no new model call");
		assert.match(String(b.calls.seeded[1].data), /Fix the login bug/);
		assert.equal(next.store.latest()?.parentId, 1);
	} finally {
		t.cleanup();
	}
});

test("rollover: a new chat whose file never reached the disk is re-created from its handoff", async () => {
	const t = temp();
	try {
		const old = sessionFile(t.dir, "old");
		const first = rig(t.dir);
		const a = first.ctx(old);
		first.chat.attach(a.c);
		await first.chat.rollover(a.c as never); // new-1.jsonl is never written (killed before a message)
		first.store.close();

		const next = rig(t.dir);
		const b = next.ctx(old); // pi -c finds the old chat (the newest file on disk)
		next.chat.attach(b.c);
		await sleep(30);
		assert.deepEqual(next.sent, [ROLLOVER_COMMAND]);
		const said = await next.chat.rollover(b.c as never);
		assert.match(said ?? "", /re-created orchestrator chat #2/);
		assert.equal(next.completions.length, 0);
		assert.equal(next.store.latest()?.id, 2);
		assert.equal(next.store.latest()?.sessionFile, next.newFiles[0], "the chat moved to the new file");
	} finally {
		t.cleanup();
	}
});

test("latest: /orchestrator in another session switches to the latest chat; nothing when this is it", async () => {
	const t = temp();
	try {
		const r = rig(t.dir);
		const old = sessionFile(t.dir, "old");
		const latestFile = sessionFile(t.dir, "latest");
		const one = r.store.ensure(old);
		r.store.rollOver(one.id, latestFile, "NOTE");
		const fresh = r.ctx(sessionFile(t.dir, "fresh")); // plain `pi` after a restart: a new empty session
		assert.equal(await r.chat.switchToLatest(fresh.c as never), "continuing the latest orchestrator chat #2");
		assert.deepEqual(fresh.calls.switchSession, [latestFile]);
		const inLatest = r.ctx(latestFile);
		assert.equal(await r.chat.switchToLatest(inLatest.c as never), undefined);
		// an old chat says so when the mode comes on in it
		r.chat.attach(r.ctx(old).c);
		assert.ok(r.notices.some((n) => /older orchestrator chat \(#1\); the latest is #2/.test(n.text)));
	} finally {
		t.cleanup();
	}
});

test("threshold: a warning within 10 points of rolloverAt, a rollover at it (orchestrator)", async () => {
	const t = temp();
	try {
		const r = rig(t.dir);
		const file = sessionFile(t.dir, "o");
		const low = r.ctx(file, { usage: { tokens: 50_000, contextWindow: 100_000 } });
		r.chat.attach(low.c);
		await r.chat.settled(low.c);
		assert.equal(r.notices.length, 0);
		const near = r.ctx(file, { usage: { tokens: 62_000, contextWindow: 100_000 } });
		await r.chat.settled(near.c);
		await r.chat.settled(near.c);
		assert.equal(r.notices.filter((n) => /chat context at 62%; it rolls over .* at 70%/.test(n.text)).length, 1);
		const full = r.ctx(file, { usage: { tokens: 71_000, contextWindow: 100_000 } });
		await r.chat.settled(full.c);
		assert.equal(r.completions.length, 1);
		assert.ok(r.store.get(r.chat.current!.id)?.pending);
		await sleep(30);
		assert.deepEqual(r.sent, [ROLLOVER_COMMAND]);
	} finally {
		t.cleanup();
	}
});

test("mirror: messages go to the store only while the mode is on; nothing without a session file", () => {
	const t = temp();
	try {
		const r = rig(t.dir);
		const file = sessionFile(t.dir, "o");
		r.chat.attach(r.ctx(file).c);
		r.chat.mirror({ role: "user", content: "hello" });
		r.chat.mirror({ role: "toolResult", toolName: "orch_list", content: [{ type: "text", text: "no workers" }] });
		r.chat.mirror({ role: "custom", customType: "orchestrator-inbox", content: "[done] w-1" } as never);
		r.setActive(false);
		r.chat.mirror({ role: "user", content: "mode off" });
		const id = r.chat.current!.id;
		assert.deepEqual(
			r.store.entries(id).map((e) => [e.role, e.name ?? "", e.text]),
			[
				["user", "", "hello"],
				["toolResult", "orch_list", "no workers"],
				["custom", "orchestrator-inbox", "[done] w-1"],
			],
		);
		const none = rig(join(t.dir, "x"));
		none.chat.attach(none.ctx(undefined).c);
		assert.equal(none.chat.current, undefined, "--no-session: no chat");
	} finally {
		t.cleanup();
	}
});

test("orch_history: list, search and read old chats", async () => {
	const t = temp();
	try {
		const s = new ChatStore(t.dir);
		const a = s.ensure("/s/a.jsonl");
		s.append(a.id, { role: "user", text: "the human says: never merge without asking" });
		s.append(a.id, { role: "assistant", text: "ok" });
		s.rollOver(a.id, "/s/b.jsonl", "NOTE");
		const tool = historyTool(() => s);
		const run = async (p: unknown) => ((await tool.execute("c", p, undefined, undefined, undefined as never)) as { content: Array<{ text: string }> }).content[0].text;
		const list = await run({ action: "list" });
		assert.match(list, /^chat 1 · started .* · rolled over .* · 2 entries · \/s\/a\.jsonl\nchat 2 \(latest\) continues 1/);
		assert.match(await run({ action: "search", query: "never merge" }), /chat 1 .*\[user\]\nthe human says: never merge without asking/);
		const read = await run({ action: "read", chat: 1, limit: 1 });
		assert.match(read, /\[user\]/);
		assert.match(read, /\(next: after 1\)$/);
		assert.match(await run({ action: "read", chat: 1, after: 1 }), /\[assistant\]\nok/);
		await assert.rejects(run({ action: "read" }), /read needs a chat number/);
		await assert.rejects(run({ action: "search" }), /search needs a query/);
		s.close();
	} finally {
		t.cleanup();
	}
});

test("rollover: turns between the note and the rollover reach the new chat verbatim, with the workers table of that moment", async () => {
	const t = temp();
	try {
		const r = rig(t.dir);
		const file = sessionFile(t.dir, "o");
		const branch: unknown[] = [
			{ id: "e1", type: "message", message: { role: "user", content: "spawn a worker for the login bug" } },
			{ id: "e2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "spawned w-1" }] } },
		];
		const c = r.ctx(file, { usage: { tokens: 90_000, contextWindow: 100_000 }, branch: () => branch, idle: () => false });
		r.chat.attach(c.c);
		await r.chat.settled(c.c); // the note covers e1..e2
		assert.equal(r.store.get(r.chat.current!.id)?.pendingUpTo, "e2");
		// while the note was written / before pi was idle: a worker report started a turn, the human decided
		branch.push(
			{ id: "e3", type: "custom_message", customType: "orchestrator-inbox", content: "[done] w-1 \"login\"\nPR #31 opened" },
			{ id: "e4", type: "message", message: { role: "user", content: "decision: merge PR #31 only after the staging check" } },
			{ id: "e5", type: "message", message: { role: "assistant", content: [{ type: "text", text: "noted, waiting for staging" }] } },
		);
		r.setFacts("Orchestrator id: orch-1. Current workers: w-1 (done, PR #31)");
		await r.chat.rollover(c.c as never);
		const seed = String(c.calls.seeded[1].data);
		assert.match(seed, /## Goal\nFix the login bug/);
		assert.match(seed, /## Since this note was written \(verbatim transcript of the later turns\)/);
		assert.match(seed, /\[done\] w-1 "login"\nPR #31 opened/);
		assert.match(seed, /decision: merge PR #31 only after the staging check/);
		assert.match(seed, /noted, waiting for staging/);
		assert.doesNotMatch(seed.split("## Since this note")[1], /spawn a worker for the login bug/, "only the later turns");
		assert.match(seed, /## Workers now \(at the rollover\)\n\nOrchestrator id: orch-1\. Current workers: w-1 \(done, PR #31\)/);
		assert.equal(r.completions.length, 1, "no second note request");
		assert.equal(r.store.latest()?.handoff, seed.slice(seed.indexOf("## Goal")), "the new chat's stored handoff is the full one");
	} finally {
		t.cleanup();
	}
});

test("rollover: a pending note reused by a later compaction gets the later turns too", async () => {
	const t = temp();
	try {
		const r = rig(t.dir);
		const file = sessionFile(t.dir, "o");
		const c = r.ctx(file, { idle: () => false });
		r.chat.attach(c.c);
		r.store.setPending(r.chat.current!.id, "OLD NOTE", "e2");
		r.chat.attach(c.c); // reload the chat with its pending note
		const res = await r.chat.beforeCompact(
			{
				branchEntries: [
					{ id: "e2", type: "message", message: { role: "user", content: "before" } },
					{ id: "e7", type: "message", message: { role: "user", content: "a turn after the note" } },
				],
				preparation: { firstKeptEntryId: "e7", tokensBefore: 1 },
			},
			c.c,
		);
		assert.match(res!.compaction.summary, /^OLD NOTE\n\n## Since this note was written[\s\S]*a turn after the note/);
		assert.equal(r.completions.length, 0);
	} finally {
		t.cleanup();
	}
});

test("latest: switching marks the latest chat to turn the mode on; a cancelled switch does not", async () => {
	const t = temp();
	try {
		const r = rig(t.dir);
		const old = sessionFile(t.dir, "old");
		const latestFile = sessionFile(t.dir, "latest");
		r.store.rollOver(r.store.ensure(old).id, latestFile, "NOTE");
		const cancelled = r.ctx(sessionFile(t.dir, "a"), { cancel: true });
		await assert.rejects(r.chat.switchToLatest(cancelled.c as never), /cancelled/);
		assert.deepEqual(r.switches, [true, false], "the manager is told, then told it did not happen");
		assert.equal(r.chat.takeActivation(r.ctx(latestFile).c), false);
		await r.chat.switchToLatest(r.ctx(sessionFile(t.dir, "b")).c as never);
		assert.deepEqual(r.switches, [true, false, true]);
		// the latest chat's session starts with the mode off: it is turned on, once
		r.setActive(false);
		assert.equal(r.chat.takeActivation(r.ctx(latestFile).c), true);
		assert.equal(r.chat.takeActivation(r.ctx(latestFile).c), false);
		assert.ok(r.store.latest(), "the store reopens after the switch closed it");
	} finally {
		t.cleanup();
	}
});

test("chats: a session that is not a recorded chat does not take over from the latest one", async () => {
	const t = temp();
	try {
		const r = rig(t.dir);
		const latestFile = sessionFile(t.dir, "latest");
		r.store.ensure(latestFile);
		const stray = sessionFile(t.dir, "pre-chats-orchestrator");
		r.chat.attach(r.ctx(stray).c);
		assert.equal(r.chat.current, undefined, "not recorded, not mirrored");
		assert.equal(r.store.latest()?.sessionFile, latestFile);
		assert.ok(r.notices.some((n) => /not a recorded orchestrator chat \(the latest is #1\)/.test(n.text)));
		// with no chat yet, the first session the mode runs in becomes chat #1
		const empty = rig(join(t.dir, "fresh"));
		empty.chat.attach(empty.ctx(stray).c);
		assert.equal(empty.chat.current?.id, 1);
	} finally {
		t.cleanup();
	}
});

test("settled: a pending note whose rollover did not run is dispatched again at the next settle", async () => {
	const t = temp();
	try {
		const r = rig(t.dir);
		const file = sessionFile(t.dir, "o");
		const c = r.ctx(file, { usage: { tokens: 10, contextWindow: 100_000 } });
		r.chat.attach(c.c);
		r.store.setPending(r.chat.current!.id, "NOTE", "e2");
		r.chat.attach(c.c); // the note is pending (attach schedules once)
		await new Promise((res) => setTimeout(res, 30));
		assert.deepEqual(r.sent, [ROLLOVER_COMMAND]);
		// the dispatched rollover failed or was cancelled: the note is still pending; the next settle retries
		await r.chat.settled(c.c);
		await new Promise((res) => setTimeout(res, 30));
		assert.deepEqual(r.sent, [ROLLOVER_COMMAND, ROLLOVER_COMMAND], "dispatched again");
		assert.equal(r.completions.length, 0, "the note is not written again");
	} finally {
		t.cleanup();
	}
});
