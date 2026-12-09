import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type EscalationEvent, Escalator, escalationEvents, holdReadyForAutoMerge, KEYS_MAX, type NotifySettings, runCommand, terminalSequence } from "../src/core/escalation.ts";
import type { PullRequestInfo } from "../src/types.ts";
import { PrObserver, REPAIR_BUDGET } from "../src/core/pr-observer.ts";
import { GhError } from "../src/core/gh.ts";
import { FakeGh, failing, ghPr, ManualClock, passing, pending } from "./helpers/fake-gh.ts";
import { type Harness, harness, sh } from "./helpers/fixtures.ts";

interface Setup extends Harness {
	esc: Escalator;
	settings: NotifySettings;
	notes: Array<{ text: string; level: string }>;
	term: string[];
	ran: Array<{ command: string; event: EscalationEvent }>;
	make(): Escalator;
}

async function setup(h?: Harness): Promise<Setup> {
	h ??= await harness();
	h.m.claim();
	const out = { ...h, settings: { enabled: true } as NotifySettings, notes: [], term: [], ran: [] } as unknown as Setup;
	out.make = () =>
		new Escalator({
			dir: h!.registry.dir,
			repo: h!.repo,
			cwd: h!.repo,
			records: () => h!.registry.all(),
			isOwner: () => h!.registry.isOwner(),
			settings: () => out.settings,
			notice: (text, level) => out.notes.push({ text, level }),
			terminal: (seq) => out.term.push(seq),
			run: async (command, event) => {
				out.ran.push({ command, event });
				return undefined;
			},
		});
	out.esc = out.make();
	return out;
}

const pr = (over: Partial<PullRequestInfo> = {}): PullRequestInfo => ({
	number: 7,
	url: "https://github.com/o/r/pull/7",
	state: "open",
	draft: false,
	headSha: "abc",
	ci: "passing",
	mergeable: "mergeable",
	behindBase: false,
	reviewDecision: "none",
	observedAt: 5,
	...over,
});

async function worker(s: Setup, name = "feat") {
	const r = await s.m.spawn({ name, prompt: "task", publish: true });
	s.host.h(r.id).finish();
	return r.id;
}

test("escalation: a needs_input report notifies once, also across a reload", async () => {
	const s = await setup();
	try {
		const id = await worker(s);
		assert.deepEqual(s.esc.scan(), [], "first scan here: baseline only");
		assert.ok(existsSync(join(s.registry.dir, "escalations.json")));
		s.m.report(id, "needs_input", "which database?\nplease advise");
		const ev = s.esc.scan();
		assert.equal(ev.length, 1);
		assert.equal(ev[0].type, "needs_input");
		assert.deepEqual(s.notes, [{ text: `orchestrator: ${id} "feat" needs input: which database? please advise`, level: "warning" }]);
		assert.equal(s.term.length, 1);
		assert.match(s.term[0], /^\x07\x1b\]9;pi-orchestrator: .*needs input.*\x07$/);
		assert.deepEqual(s.esc.scan(), [], "not again");
		assert.deepEqual(s.make().scan(), [], "a new Escalator (reload) reads the persisted keys");
		// a new report is a new event
		s.m.report(id, "checkpoint", "working");
		assert.deepEqual(s.esc.scan(), []);
		await new Promise((r) => setTimeout(r, 2));
		s.m.report(id, "needs_input", "again?");
		assert.equal(s.esc.scan().length, 1);
		assert.equal(s.notes.length, 2);
	} finally {
		s.cleanup();
	}
});

test("escalation: ready to merge per PR head, stuck reports and the CI repair budget", async () => {
	const s = await setup();
	try {
		const id = await worker(s);
		s.esc.scan();
		s.registry.update(id, { pr: pr({ gate: { head: "abc", ready: false, reasons: ["ci pending"], at: 1 } }) });
		assert.deepEqual(s.esc.scan(), []);
		s.registry.update(id, { pr: pr({ gate: { head: "abc", ready: true, reasons: [], at: 2 } }) });
		let ev = s.esc.scan();
		assert.equal(ev.length, 1);
		assert.equal(ev[0].type, "ready_to_merge");
		assert.equal(ev[0].text, `${id} "feat": PR #7 is ready to merge: https://github.com/o/r/pull/7`);
		assert.equal(s.notes.at(-1)?.level, "info");
		s.registry.update(id, { pr: pr({ gate: { head: "abc", ready: true, reasons: [], at: 3 } }) });
		assert.deepEqual(s.esc.scan(), [], "same head: once");
		s.registry.update(id, { pr: pr({ headSha: "def", gate: { head: "def", ready: true, reasons: [], at: 4 } }) });
		assert.equal(s.esc.scan().length, 1, "a new head that is ready again notifies again");
		s.registry.update(id, { pr: pr({ state: "merged", headSha: "x", gate: { head: "x", ready: true, reasons: [], at: 5 } }) });
		assert.deepEqual(s.esc.scan(), [], "a merged PR is not ready to merge");

		s.registry.update(id, { pr: pr(), prFeedback: { url: pr().url, repairs: 5, repairBudgetReported: true } });
		ev = s.esc.scan();
		assert.equal(ev.length, 1);
		assert.equal(ev[0].type, "stuck");
		assert.match(ev[0].text, /out of repair budget on PR #7/);

		s.m.report(id, "stuck", "cannot reproduce");
		ev = s.esc.scan();
		assert.deepEqual(
			ev.map((e) => [e.type, e.note]),
			[["stuck", "cannot reproduce"]],
		);
		// done / checkpoint never escalate
		s.m.report(id, "done", "finished");
		assert.deepEqual(s.esc.scan(), []);
	} finally {
		s.cleanup();
	}
});

test("escalation: notify off silences (events are recorded, not replayed); not owner = nothing", async () => {
	const s = await setup();
	try {
		const id = await worker(s);
		s.esc.scan();
		s.settings.enabled = false;
		s.m.report(id, "needs_input", "q1");
		assert.equal(s.esc.scan().length, 1);
		assert.equal(s.notes.length, 0);
		assert.equal(s.term.length, 0);
		s.settings.enabled = true;
		assert.deepEqual(s.esc.scan(), [], "not replayed when turned back on");

		s.registry.release();
		await new Promise((r) => setTimeout(r, 2));
		s.m.report(id, "needs_input", "q2");
		assert.deepEqual(s.esc.scan(), [], "another process owns the repo (or nobody)");
		s.m.claim(); // takes over what is on disk (a non-owner's change is not written)
		await new Promise((r) => setTimeout(r, 2));
		s.m.report(id, "needs_input", "q2b");
		assert.equal(s.esc.scan().length, 1, "the owner notifies it");
		// terminated workers never escalate
		s.registry.update(id, { terminated: true });
		await new Promise((r) => setTimeout(r, 2));
		s.registry.update(id, { lastReport: { kind: "needs_input", note: "q3", at: Date.now() } });
		assert.deepEqual(s.esc.scan(), []);
	} finally {
		s.cleanup();
	}
});

test("escalation: the command gets the event as JSON on stdin; registry changes schedule scans", async () => {
	const s = await setup();
	try {
		const id = await worker(s);
		s.esc.scan();
		s.settings.command = "my-notifier --flag";
		s.m.report(id, "needs_input", "x");
		s.esc.scan();
		await s.esc.idle();
		assert.equal(s.ran.length, 1);
		assert.equal(s.ran[0].command, "my-notifier --flag");
		assert.equal(s.ran[0].event.session, id);

		// wired to registry changes (as index.ts does), coalesced into one scan per burst
		const stop = s.registry.onChange(() => s.esc.schedule());
		await new Promise((r) => setTimeout(r, 2));
		s.m.report(id, "needs_input", "y");
		s.registry.update(id, { name: "renamed" });
		await new Promise((r) => setTimeout(r, 0));
		stop();
		assert.equal(s.ran.length, 2);
		assert.equal(s.ran[1].event.note, "y");
	} finally {
		s.cleanup();
	}
});

test("escalation: an unreadable key file starts over; keys are bounded", async () => {
	const s = await setup();
	try {
		const id = await worker(s);
		writeFileSync(join(s.registry.dir, "escalations.json"), "{nope");
		s.m.report(id, "needs_input", "q");
		assert.equal(s.esc.scan().length, 1);
		const keys = Array.from({ length: KEYS_MAX + 10 }, (_, i) => `k${i}`);
		writeFileSync(join(s.registry.dir, "escalations.json"), JSON.stringify({ version: 1, keys }));
		await new Promise((r) => setTimeout(r, 2));
		s.m.report(id, "needs_input", "q2");
		s.esc.scan();
		const saved = JSON.parse(readFileSync(join(s.registry.dir, "escalations.json"), "utf8")).keys as string[];
		assert.equal(saved.length, KEYS_MAX);
		assert.match(saved.at(-1)!, /^needs_input:/);
	} finally {
		s.cleanup();
	}
});

test("escalation: runCommand never puts event text in the command line, reports failures", async () => {
	const s = await setup();
	try {
		const out = join(s.repo, "..", "event.json");
		const evil = "$(touch pwned) `touch pwned2`; touch pwned3";
		const ev: EscalationEvent = { type: "needs_input", key: "k", session: "w-1", name: evil, text: evil, note: evil, repo: s.repo, at: 1 };
		assert.equal(await runCommand(`cat > ${JSON.stringify(out)}`, ev, s.repo), undefined);
		assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), ev);
		for (const f of ["pwned", "pwned2", "pwned3"]) assert.equal(existsSync(join(s.repo, f)), false);
		assert.match((await runCommand("echo oops >&2; exit 3", ev, s.repo))!, /exited with 3: oops/);
		assert.equal(await runCommand("true", ev, s.repo), undefined, "a command that ignores stdin is fine");
		assert.match((await runCommand("sleep 5", ev, s.repo, 100))!, /timed out/);

		// a failing command becomes a warning notice
		const esc = new Escalator({
			dir: s.registry.dir,
			repo: s.repo,
			cwd: s.repo,
			records: () => s.registry.all(),
			isOwner: () => true,
			settings: () => ({ enabled: true, command: "exit 1" }),
			notice: (text, level) => s.notes.push({ text, level }),
			terminal: () => {},
		});
		const id = await worker(s);
		esc.scan();
		s.m.report(id, "needs_input", "q");
		esc.scan();
		await esc.idle();
		assert.match(s.notes.at(-1)!.text, /notify command failed for needs_input .*: exited with 1/);
	} finally {
		s.cleanup();
	}
});

test("escalation: terminal sequence strips control characters; events derive from records", () => {
	const seq = terminalSequence("a\x07b\x1b]9;c\nd\x1b[31me");
	assert.equal(seq, "\x07\x1b]9;pi-orchestrator: ab]9;c de\x07");
	assert.deepEqual(escalationEvents([], "/r"), []);
});

test("escalation through the real PR observer: the merge gate turning ready notifies exactly once; repair budget too", async () => {
	const gh = new FakeGh();
	const h = await harness({ gh });
	const s = await setup(h);
	try {
		const time = { now: Date.now() };
		const obs = new PrObserver({ target: h.m, gh, notice: () => {}, schedule: new ManualClock().schedule, now: () => time.now });
		h.m.setActive(true);
		const id = await worker(s);
		const branch = h.m.get(id)!.branch;
		sh(h.repo, `git update-ref refs/remotes/origin/${branch} ${branch}`);
		const head = sh(h.repo, `git rev-parse ${branch}`);
		const set = (over: Parameters<typeof ghPr>[0] = {}) => {
			gh.prs[branch] = [ghPr({ headRefName: branch, headRefOid: head, statusCheckRollup: [passing()], ...over })];
		};
		// wired like index.ts: every registry change schedules a scan
		const stop = h.registry.onChange(() => s.esc.schedule());
		const settle = () => new Promise((r) => setTimeout(r, 0));
		s.esc.scan(); // baseline
		const ready = () => s.notes.filter((n) => /is ready to merge/.test(n.text));

		set({ statusCheckRollup: [pending()] });
		await obs.poll();
		await settle();
		assert.equal(h.m.get(id)?.pr?.gate?.ready, false);
		assert.equal(ready().length, 0);

		set();
		await obs.poll();
		await settle();
		assert.equal(h.m.get(id)?.pr?.gate?.ready, true, "the observer wrote a ready gate");
		assert.equal(ready().length, 1);
		assert.equal(ready()[0].text, `orchestrator: ${id} "feat": PR #7 is ready to merge: https://github.com/o/r/pull/7`);
		assert.equal(s.term.length, 1);

		await obs.poll();
		await obs.poll();
		await settle();
		assert.equal(ready().length, 1, "polls with the same ready head: no repeat");
		s.make().scan();
		assert.equal(ready().length, 1, "nor after a reload");

		// repair budget spent (CI keeps failing on new heads): one stuck notification
		for (let i = 0; i <= REPAIR_BUDGET; i++) {
			set({ headRefOid: `${i}`.repeat(40).slice(0, 40), statusCheckRollup: [failing("test", 100 + i, 200 + i)] });
			gh.logs.test = `failure ${i}`;
			await obs.poll();
			h.host.h(id).finish();
		}
		await settle();
		assert.equal(h.m.get(id)?.prFeedback?.repairBudgetReported, true);
		const stuck = s.notes.filter((n) => /out of repair budget/.test(n.text));
		assert.equal(stuck.length, 1, s.notes.map((n) => n.text).join("\n"));
		stop();
	} finally {
		s.cleanup();
	}
});

/** A publishing worker with a pushed branch, the real PR observer and an Escalator wired like index.ts. */
async function observed() {
	const gh = new FakeGh();
	const h = await harness({ gh });
	const s = await setup(h);
	const obs = new PrObserver({ target: h.m, gh, notice: () => {}, schedule: new ManualClock().schedule, now: () => Date.now() });
	h.m.setActive(true);
	const esc = new Escalator({
		dir: h.registry.dir,
		repo: h.repo,
		cwd: h.repo,
		records: () => h.registry.all(),
		isOwner: () => h.registry.isOwner(),
		settings: () => s.settings,
		holdReady: (r) => holdReadyForAutoMerge(r, !!h.registry.settings.autoMerge, (id) => h.m.isMerging(id)),
		notice: (text, level) => s.notes.push({ text, level }),
		terminal: () => {},
	});
	const stops = [h.registry.onChange(() => esc.schedule()), obs.subscribe(() => esc.schedule())];
	esc.scan(); // baseline
	const id = await worker(s);
	const branch = h.m.get(id)!.branch;
	sh(h.repo, `git update-ref refs/remotes/origin/${branch} ${branch}`);
	const head = sh(h.repo, `git rev-parse ${branch}`);
	gh.prs[branch] = [ghPr({ headRefName: branch, headRefOid: head, statusCheckRollup: [passing()] })];
	const poll = async () => {
		await obs.poll();
		await new Promise((r) => setTimeout(r, 0));
	};
	const ready = () => s.notes.filter((n) => /is ready to merge/.test(n.text));
	return { s, h, gh, id, head, poll, ready, stop: () => stops.forEach((f) => f()) };
}

test("escalation with autoMerge: a PR merged automatically never notifies ready-to-merge", async () => {
	const o = await observed();
	try {
		o.h.m.setAutoMerge(true);
		await o.poll();
		assert.deepEqual(o.gh.merges, [[7, o.head, "squash"]]);
		assert.equal(o.h.m.get(o.id)?.pr?.state, "merged");
		await o.poll();
		assert.equal(o.ready().length, 0);
	} finally {
		o.stop();
		o.s.cleanup();
	}
});

test("escalation with autoMerge: a failed automatic merge notifies ready-to-merge once", async () => {
	const o = await observed();
	try {
		o.h.m.setAutoMerge(true);
		o.gh.mergeError = new GhError("other", "base branch policy prohibits the merge");
		await o.poll();
		assert.equal(o.h.m.get(o.id)?.prFeedback?.autoMergeSha, o.head, "the attempt was made");
		assert.equal(o.h.m.get(o.id)?.pr?.state, "open");
		await o.poll(); // the next observation: the attempt is over and the PR is still open
		assert.equal(o.ready().length, 1);
		await o.poll();
		await o.poll();
		assert.equal(o.ready().length, 1, "once");
	} finally {
		o.stop();
		o.s.cleanup();
	}
});

test("escalation with autoMerge off: ready notifies at once; holdReadyForAutoMerge rules", async () => {
	const o = await observed();
	try {
		await o.poll();
		assert.equal(o.ready().length, 1);
		assert.equal(o.gh.merges.length, 0);
	} finally {
		o.stop();
		o.s.cleanup();
	}
	const rec = (sha?: string) => ({ id: "w", pr: { gate: { head: "h" } }, prFeedback: sha ? { url: "u", autoMergeSha: sha } : undefined }) as never;
	assert.equal(holdReadyForAutoMerge(rec(), false, () => false), false);
	assert.equal(holdReadyForAutoMerge(rec(), true, () => false), true, "not attempted yet");
	assert.equal(holdReadyForAutoMerge(rec("old"), true, () => false), true, "attempted on another head");
	assert.equal(holdReadyForAutoMerge(rec("h"), true, () => true), true, "merge running");
	assert.equal(holdReadyForAutoMerge(rec("h"), true, () => false), false, "attempted, over, still open");
});

test("escalation: stuck detection and a rollover out of retries reach the human once each", async () => {
	const s = await setup();
	try {
		const id = await worker(s);
		s.esc.scan();
		// stuck detection through the manager: idle without a report, nudged, still idle, flagged
		const t0 = Date.now();
		s.m.checkStuck(t0 + 11 * 60_000);
		s.host.h(id).finish("no report");
		assert.deepEqual(s.esc.scan(), [], "nudged only: nothing for the human yet");
		s.m.checkStuck(t0 + 22 * 60_000);
		let ev = s.esc.scan();
		assert.deepEqual(
			ev.map((e) => e.type),
			["stuck"],
		);
		assert.match(ev[0].text, /looks stuck: idle without reporting done or needs_input/);
		s.m.checkStuck(t0 + 60 * 60_000);
		assert.deepEqual(s.esc.scan(), [], "one notification per episode");
		assert.deepEqual(s.make().scan(), [], "not again after a reload");

		// the worker's rollover gives up after its retry budget
		s.registry.update(id, { rolloverRetry: { failures: 2, retryAt: 1, error: "provider down" } });
		assert.deepEqual(s.esc.scan(), [], "still retrying: nothing");
		s.registry.update(id, { rolloverRetry: { failures: 4, gaveUp: true, error: "provider down" } });
		ev = s.esc.scan();
		assert.equal(ev.length, 1);
		assert.match(ev[0].text, /rollover failed 4 times \(provider down\); automatic retries stopped/);
		assert.deepEqual(s.esc.scan(), [], "once per give-up");
		assert.equal(s.notes.length, 2, "two notifications in total");
	} finally {
		s.cleanup();
	}
});
