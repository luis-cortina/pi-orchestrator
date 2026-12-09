import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	actionsIds,
	CliGhClient,
	ciState,
	checkStatus,
	failedChecks,
	GhError,
	mergeability,
	pickPr,
	runGh,
	tailLines,
	toPrInfo,
} from "../src/core/gh.ts";
import { SYSTEM_FRAME } from "../src/core/manager.ts";
import { CI_NUDGE_BUDGET, MAX_BACKOFF_MS, POLL_MS, PrObserver } from "../src/core/pr-observer.ts";
import { formatTable, orchestratorTools, prSummary } from "../src/core/tools.ts";
import { prText } from "../src/ui/format.ts";
import { FakeGh, failing, ghPr, ManualClock, passing, pending } from "./helpers/fake-gh.ts";
import { FakeHost, type Harness, harness, sh } from "./helpers/fixtures.ts";

const BRANCH = "orch/my-project-1";
const URL = "https://github.com/o/r/pull/7";
const IDENT = `PR #7 "Add feature" (${BRANCH} → main)`;

interface Setup extends Harness {
	gh: FakeGh;
	clock: ManualClock;
	obs: PrObserver;
	notices: string[];
	id: string;
	/** Everything delivered to the worker (turn starts and follow-ups), in order. */
	received(): string[];
	/** Inbox envelopes delivered to the orchestrator. */
	inbox(): string[];
	worker(): import("./helpers/fixtures.ts").FakeHandle;
	push(): void;
	poll(): Promise<void>;
}

async function setup(h?: Harness, opts: { behindBaseCompare?: boolean; publish?: boolean } = {}): Promise<Setup> {
	const gh = new FakeGh();
	h ??= await harness({ gh });
	const clock = new ManualClock();
	const notices: string[] = [];
	const obs = new PrObserver({
		target: h.m,
		gh,
		notice: (t) => notices.push(t),
		schedule: clock.schedule,
		now: () => 1000,
		behindBaseCompare: opts.behindBaseCompare,
	});
	h.m.setActive(true);
	let id = h.m.list()[0]?.id;
	if (!id) {
		id = (await h.m.spawn({ name: "feat", prompt: "task", publish: opts.publish ?? true })).id;
		h.host.h(id).finish();
	}
	h.delivered.length = 0; // the spawn turn's idle note is not under test
	const s: Setup = {
		...h,
		gh,
		clock,
		obs,
		notices,
		id,
		worker: () => h!.host.h(id!),
		received: () => [...h!.host.h(id!).sent.slice(1), ...h!.host.h(id!).followUps],
		inbox: () => h!.delivered.map((d) => d.text),
		push: () => sh(h!.repo, `git update-ref refs/remotes/origin/${BRANCH} HEAD`),
		poll: () => obs.poll(),
	};
	return s;
}

const nudges = (s: Setup) => s.received().filter((t) => t.startsWith(SYSTEM_FRAME));

// ---- gh mapping ---------------------------------------------------------------------------------

test("gh mapping: check status, CI roll-up, mergeability, PR choice, log tails, actions ids", () => {
	assert.equal(checkStatus({ __typename: "CheckRun", conclusion: "TIMED_OUT", status: "COMPLETED" }), "failed");
	assert.equal(checkStatus({ __typename: "CheckRun", conclusion: "CANCELLED" }), "cancelled");
	assert.equal(checkStatus({ __typename: "CheckRun", conclusion: "SKIPPED" }), "skipped");
	assert.equal(checkStatus({ __typename: "CheckRun", status: "QUEUED", conclusion: "" }), "pending");
	assert.equal(checkStatus({ __typename: "StatusContext", context: "ci/x", state: "ERROR" }), "failed");
	assert.equal(checkStatus({ __typename: "StatusContext", context: "ci/x", state: "PENDING" }), "pending");

	assert.equal(ciState(undefined), "none");
	assert.equal(ciState([]), "none");
	assert.equal(ciState([passing(), passing("lint")]), "passing");
	assert.equal(ciState([passing(), pending("lint")]), "pending");
	assert.equal(ciState([pending(), failing("build")]), "failing", "a failure wins over pending");
	assert.equal(ciState([{ __typename: "CheckRun", conclusion: "SKIPPED" }]), "none");
	assert.deepEqual(failedChecks([passing(), failing("build", 1, 2)]), [{ name: "build", status: "failed", url: "https://github.com/o/r/actions/runs/1/job/2" }]);

	assert.equal(mergeability({ mergeable: "CONFLICTING", mergeStateStatus: "UNKNOWN" }), "conflicting");
	assert.equal(mergeability({ mergeable: "UNKNOWN", mergeStateStatus: "DIRTY" }), "conflicting");
	assert.equal(mergeability({ mergeable: "MERGEABLE", mergeStateStatus: "BEHIND" }), "mergeable");
	assert.equal(mergeability({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }), "unknown");

	const info = toPrInfo(ghPr({ mergeStateStatus: "BEHIND", reviewDecision: "CHANGES_REQUESTED", isDraft: true }), undefined, 5);
	assert.deepEqual(info, {
		number: 7,
		url: URL,
		title: "Add feature",
		state: "open",
		draft: true,
		headSha: "aaaaaaa1111",
		baseBranch: "main",
		ci: "pending",
		mergeable: "mergeable",
		behindBase: true,
		reviewDecision: "changes_requested",
		observedAt: 5,
	});
	assert.equal(toPrInfo(ghPr(), 2).behindBase, true, "compare says behind");
	assert.equal(toPrInfo(ghPr({ mergeable: "CONFLICTING" }), 2).behindBase, false, "conflicting is never 'behind'");
	assert.equal(toPrInfo(ghPr({ state: "MERGED" }), 0).state, "merged");

	assert.equal(pickPr([ghPr({ number: 9, state: "CLOSED" }), ghPr({ number: 7 })])?.number, 7, "an open PR wins");
	assert.equal(pickPr([ghPr({ number: 3, state: "CLOSED" }), ghPr({ number: 9, state: "MERGED" })])?.number, 9, "else the newest");
	assert.equal(pickPr([]), undefined);

	const log = Array.from({ length: 30 }, (_, i) => `build\tRun tests\t2026-01-01T00:00:00Z line ${i + 1}`).join("\r\n");
	const tail = tailLines(log, 20).split("\n");
	assert.equal(tail.length, 20);
	assert.equal(tail[0], "2026-01-01T00:00:00Z line 11");
	assert.equal(tail[19], "2026-01-01T00:00:00Z line 30");
	assert.deepEqual(actionsIds("https://github.com/o/r/actions/runs/123/job/456"), { run: "123", job: "456" });
	assert.deepEqual(actionsIds("https://github.com/o/r/actions/runs/123"), { run: "123", job: undefined });
	assert.deepEqual(actionsIds("https://ci.example.com/x"), {});
});

test("CliGhClient: gh arguments, exact head-branch match, log tail by job, error kinds", async () => {
	const calls: string[][] = [];
	let reply: (args: string[]) => string = () => "";
	const gh = new CliGhClient(async (_cwd, args) => {
		calls.push(args);
		return reply(args);
	});
	reply = () =>
		JSON.stringify([
			ghPr(),
			ghPr({ number: 8, headRefName: "other" }),
			ghPr({ number: 9, isCrossRepository: true }), // a fork's PR with the same head branch name
			ghPr({ number: 10, isCrossRepository: undefined }), // unknown origin: not trusted either
		]);
	const prs = await gh.prsForBranch("/r", BRANCH);
	assert.deepEqual(
		prs.map((p) => p.number),
		[7],
	);
	assert.deepEqual(calls[0].slice(0, 7), ["pr", "list", "--head", BRANCH, "--state", "all", "--limit"]);
	assert.match(calls[0].join(" "), /--json number,url,title,state,isDraft,headRefName,headRefOid,baseRefName,baseRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,updatedAt,isCrossRepository/);

	reply = () => "a\tb\tone\na\tb\ttwo\n";
	assert.equal(await gh.failedLogTail("/r", { name: "build", status: "failed", url: "https://github.com/o/r/actions/runs/1/job/2" }, 20), "one\ntwo");
	assert.deepEqual(calls.at(-1), ["run", "view", "--job", "2", "--log-failed"]);
	assert.equal(await gh.failedLogTail("/r", { name: "ext", status: "failed", url: "https://ci.example.com" }, 20), undefined);

	reply = () => "3\n";
	assert.equal(await gh.behindBy("/r", "b", "h"), 3);
	assert.deepEqual(calls.at(-1), ["api", "repos/{owner}/{repo}/compare/b...h", "--jq", ".behind_by"]);

	const failingGh = new CliGhClient(async (_c, args) => {
		if (args[0] === "auth") throw new GhError("other", "You are not logged into any GitHub hosts.");
		return "";
	});
	await assert.rejects(failingGh.check("/r"), (e: GhError) => e.kind === "auth" && /gh auth login/.test(e.message));

	// a gh that is not on PATH
	const empty = mkdtempSync(join(tmpdir(), "pi-orch-nogh-"));
	const path = process.env.PATH;
	try {
		process.env.PATH = empty;
		await assert.rejects(runGh(empty, ["--version"]), (e: GhError) => e.kind === "missing");
		// and one that reports a rate limit
		writeFileSync(join(empty, "gh"), "#!/bin/sh\necho 'API rate limit exceeded for user' >&2\nexit 1\n");
		chmodSync(join(empty, "gh"), 0o755);
		process.env.PATH = `${empty}:/bin:/usr/bin`;
		await assert.rejects(runGh(empty, ["pr", "list"]), (e: GhError) => e.kind === "rate_limit");
	} finally {
		process.env.PATH = path;
		rmSync(empty, { recursive: true, force: true });
	}
});

// ---- discovery and state --------------------------------------------------------------------------

test("discovery: only pushed branches are looked up; PR persisted; orchestrator told once", async () => {
	const s = await setup();
	try {
		s.gh.prs[BRANCH] = [ghPr()];
		await s.poll();
		assert.equal(s.gh.count("prs"), 0, "branch not on the remote: no gh call");
		assert.equal(s.m.get(s.id)?.pr, undefined);

		s.push();
		await s.poll();
		const pr = s.m.get(s.id)?.pr;
		assert.equal(pr?.number, 7);
		assert.equal(pr?.ci, "pending");
		assert.equal(pr?.mergeable, "mergeable");
		assert.equal(pr?.url, URL);
		assert.equal(s.inbox().length, 1);
		assert.equal(s.inbox()[0], `Reports since your previous turn:\n\n[pr] my-project-1 "feat"\n${IDENT} opened: ${URL} (CI pending, mergeable)`);
		assert.equal(s.delivered[0].trigger, true);

		await s.poll();
		assert.equal(s.inbox().length, 1, "no repeat notice");
		assert.equal(nudges(s).length, 0, "pending CI: nothing for the worker");

		// a tracked PR keeps being polled even if the remote-tracking ref goes away
		sh(s.repo, `git update-ref -d refs/remotes/origin/${BRANCH}`);
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [passing()] })];
		await s.poll();
		assert.equal(s.m.get(s.id)?.pr?.ci, "passing");

		// status surfaces
		assert.equal(prSummary(s.m.get(s.id)?.pr), "#7 ci:passing mergeable ready");
		assert.match(formatTable(s.m.list()), /pr\s+last report/);
		assert.match(formatTable(s.m.list()), /#7 ci:passing mergeable ready/);
		const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
		assert.equal(prText(theme, s.m.get(s.id)!), "#7✓ ready");
		assert.equal(prText(theme, { ...s.m.get(s.id)!, pr: { ...s.m.get(s.id)!.pr!, ci: "failing", mergeable: "conflicting", gate: undefined } }), "#7✗⚠");
		const get = orchestratorTools(() => s.m).find((t) => t.name === "orch_get")!;
		const out = await get.execute("c", { id: s.id }, undefined, undefined, undefined as never);
		assert.match((out.content[0] as { text: string }).text, /pr: #7 ci:passing mergeable ready https:\/\/github.com\/o\/r\/pull\/7\ngate: ready to merge at aaaaaaa/);
	} finally {
		s.cleanup();
	}
});

test("CI green: told once per head sha; merged and closed are reported", async () => {
	const s = await setup();
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [passing()] })];
		await s.poll();
		assert.match(
			s.inbox()[0],
			/opened: .* \(CI passing, mergeable\)\nCI is passing on PR #7 "Add feature" \(orch\/my-project-1 → main\) at aaaaaaa: https:\/\/github.com\/o\/r\/pull\/7\nPR #7 .* is ready to merge at aaaaaaa \(merge gate passed\): https:\/\/github.com\/o\/r\/pull\/7$/,
		);
		await s.poll();
		assert.equal(s.inbox().length, 1);
		s.gh.prs[BRANCH] = [ghPr({ headRefOid: "ccccccc3333", statusCheckRollup: [pending()] })];
		await s.poll();
		s.gh.prs[BRANCH] = [ghPr({ headRefOid: "ccccccc3333", statusCheckRollup: [passing()] })];
		await s.poll();
		assert.equal(s.inbox().length, 2);
		assert.match(s.inbox()[1], /CI is passing on PR #7 .* at ccccccc/);

		s.gh.prs[BRANCH] = [ghPr({ state: "MERGED", headRefOid: "ccccccc3333", statusCheckRollup: [failing()] })];
		await s.poll();
		assert.match(s.inbox()[2], /\[pr\] my-project-1 "feat"\nPR #7 .* was merged: https:\/\/github.com\/o\/r\/pull\/7/);
		assert.equal(nudges(s).length, 0, "no CI nudge on a merged PR");
		assert.equal(s.m.get(s.id)?.pr?.state, "merged");
		await s.poll();
		assert.equal(s.inbox().length, 3);

		s.gh.prs[BRANCH] = [ghPr({ state: "CLOSED" })];
		await s.poll();
		assert.match(s.inbox()[3], /was closed without merging/);
	} finally {
		s.cleanup();
	}
});

// ---- CI loop -----------------------------------------------------------------------------------

test("CI failure: AO's message with log tail, framed as the orchestrator system, deduped, queued when busy", async () => {
	const s = await setup();
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [failing("build", 100, 200), passing("lint")] })];
		s.gh.logs.build = "npm test\nerror: boom";
		await s.poll();
		assert.deepEqual(nudges(s), [
			`${SYSTEM_FRAME} CI is failing on ${IDENT}.\n\nFailed: build (failed)\nFailure URL: https://github.com/o/r/actions/runs/100/job/200\n\nLog tail (last 2 lines):\n\`\`\`\nnpm test\nerror: boom\n\`\`\`\n\nUse the included log tail and failure URL first; fetch full CI logs only if you need additional context. Fix the issues and push again.\nPR: ${URL}`,
		]);
		assert.equal(s.m.get(s.id)?.status, "working", "an idle worker starts a turn");
		assert.equal(s.m.get(s.id)?.prFeedback?.repairs, 1);

		await s.poll();
		await s.poll();
		assert.equal(nudges(s).length, 1, "same failure: not re-sent");
		assert.equal(s.gh.count("log"), 1, "logs are fetched only for a new failure");

		// a new failing head while the worker is still busy: queued as a follow-up, never an abort
		s.gh.prs[BRANCH] = [ghPr({ headRefOid: "ddddddd4444", statusCheckRollup: [failing("build", 101, 201)] })];
		s.gh.logs.build = "error: still";
		await s.poll();
		assert.equal(s.worker().followUps.length, 1);
		assert.match(s.worker().followUps[0], /^\[from orchestrator system\] CI is failing on PR #7/);
		assert.match(s.worker().followUps[0], /error: still/);
		assert.equal(s.worker().aborted, 0);

		// a turn the system started does not wake the orchestrator with an idle note
		const before = s.delivered.length;
		s.worker().finish("fixed");
		assert.equal(s.delivered.length, before);
	} finally {
		s.cleanup();
	}
});

test("CI repair budget: 5 nudges per PR, then one [stuck] report to the orchestrator", async () => {
	const s = await setup();
	try {
		s.push();
		for (let i = 0; i < CI_NUDGE_BUDGET + 3; i++) {
			s.gh.prs[BRANCH] = [ghPr({ headRefOid: `sha${i}`, statusCheckRollup: [failing("build", 100 + i, 200 + i)] })];
			await s.poll();
			if (s.worker().busy) s.worker().finish();
		}
		assert.equal(nudges(s).length, CI_NUDGE_BUDGET);
		const stuck = s.inbox().filter((t) => t.includes("[stuck]"));
		assert.equal(stuck.length, 1, "the stuck report is sent once");
		assert.match(stuck[0], /\[stuck\] my-project-1 "feat"\nRepair budget spent on PR #7 .*https:\/\/github.com\/o\/r\/pull\/7.*5 automated fix requests .* were sent and CI still fails \(build\)/s);
		assert.equal(s.m.get(s.id)?.prFeedback?.repairBudgetReported, true);
	} finally {
		s.cleanup();
	}
});

test("hold: no CI or behind-base nudge while waiting on input or exited; the conflict nudge still reaches a waiting worker", async () => {
	const s = await setup(undefined, { behindBaseCompare: true });
	try {
		s.push();
		await s.worker().tool("orch_report", { kind: "needs_input", note: "which DB?" });
		assert.equal(s.m.get(s.id)?.status, "needs_input");
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [failing()] })];
		s.gh.behind["bbbbbbb2222..aaaaaaa1111"] = 2;
		await s.poll();
		assert.equal(nudges(s).length, 0, "held while waiting on input");
		assert.equal(s.m.get(s.id)?.prFeedback?.repairs, undefined, "a held nudge is not recorded");

		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [failing()], mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" })];
		await s.poll();
		assert.equal(nudges(s).length, 1);
		assert.match(nudges(s)[0], /There are merge conflicts/);
		s.worker().finish();

		// once the worker is workable again the held CI nudge fires
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [failing()] })];
		await s.poll();
		assert.equal(nudges(s).length, 3);
		assert.match(nudges(s)[1], /CI is failing/);
		assert.match(nudges(s)[2], /behind its base branch main/);

		// exited (pi shut down): the still-queued behind-base nudge moves into the restore marker
		// (re-delivered after a restore); nothing new is delivered, but the PR is still tracked
		await s.m.shutdown();
		assert.equal(nudges(s).length, 2);
		assert.deepEqual(
			s.m.get(s.id)?.interrupted?.queued.map((q) => q.wire.startsWith(SYSTEM_FRAME) && /behind its base branch/.test(q.wire)),
			[true],
		);
		s.gh.prs[BRANCH] = [ghPr({ headRefOid: "eeeeeee", statusCheckRollup: [failing("build", 9, 9)] })];
		await s.poll();
		assert.equal(nudges(s).length, 2);
		assert.equal(s.m.get(s.id)?.pr?.headSha, "eeeeeee");
	} finally {
		s.cleanup();
	}
});

// ---- conflicts and base updates -------------------------------------------------------------------

test("merge conflict: AO's message once, unknown does not re-arm, mergeable does", async () => {
	const s = await setup();
	try {
		s.push();
		const set = (mergeable: string, mergeStateStatus: string) => (s.gh.prs[BRANCH] = [ghPr({ mergeable, mergeStateStatus })]);
		set("CONFLICTING", "DIRTY");
		await s.poll();
		await s.poll();
		assert.deepEqual(nudges(s), [
			`${SYSTEM_FRAME} There are merge conflicts on ${IDENT}. Rebase onto the base branch and resolve them.\nPR: ${URL}`,
		]);
		set("UNKNOWN", "UNKNOWN");
		await s.poll();
		set("CONFLICTING", "DIRTY");
		await s.poll();
		assert.equal(nudges(s).length, 1, "unknown (GitHub recomputing) does not re-arm");
		set("MERGEABLE", "CLEAN");
		await s.poll();
		set("CONFLICTING", "DIRTY");
		await s.poll();
		assert.equal(nudges(s).length, 2, "re-armed once the PR was mergeable again");
		assert.equal(s.m.get(s.id)?.pr?.mergeable, "conflicting");
	} finally {
		s.cleanup();
	}
});

test("behind base (compare opted in): one message per base-branch head; comparison cached; not while conflicting", async () => {
	const s = await setup(undefined, { behindBaseCompare: true });
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr()];
		s.gh.behind["bbbbbbb2222..aaaaaaa1111"] = 3;
		await s.poll();
		assert.deepEqual(nudges(s), [
			`${SYSTEM_FRAME} ${IDENT} is behind its base branch main. Update your branch from main: fetch origin, then merge origin/main into your branch (preferred: it avoids a force push) or rebase onto it, run the tests, and push again. Push without force unless you rebased your own branch.\nPR: ${URL}`,
		]);
		assert.equal(s.m.get(s.id)?.pr?.behindBase, true);
		s.worker().finish();
		await s.poll();
		assert.equal(nudges(s).length, 1);
		assert.equal(s.gh.count("behind"), 1, "compare is cached per (base, head)");

		// base moved again
		s.gh.prs[BRANCH] = [ghPr({ baseRefOid: "fffffff" })];
		s.gh.behind["fffffff..aaaaaaa1111"] = 4;
		await s.poll();
		assert.equal(nudges(s).length, 2);
		s.worker().finish();

		// GitHub's own BEHIND state counts too
		s.gh.prs[BRANCH] = [ghPr({ baseRefOid: "ggggggg", mergeStateStatus: "BEHIND" })];
		await s.poll();
		assert.equal(nudges(s).length, 3);
		s.worker().finish();

		// conflicting: only the conflict nudge
		s.gh.prs[BRANCH] = [ghPr({ baseRefOid: "hhhhhhh", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" })];
		await s.poll();
		assert.equal(nudges(s).length, 4);
		assert.match(nudges(s)[3], /merge conflicts/);

		// updated and up to date: no message
		s.worker().finish();
		s.gh.prs[BRANCH] = [ghPr({ baseRefOid: "hhhhhhh", headRefOid: "iiiiiii" })];
		await s.poll();
		assert.equal(nudges(s).length, 4);
		assert.equal(s.m.get(s.id)?.pr?.behindBase, false);
	} finally {
		s.cleanup();
	}
});

// ---- scheduling ------------------------------------------------------------------------------------

test("observer: polls only while the mode is on and this process owns the repo", async () => {
	const s = await setup();
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr()];
		s.m.setActive(false);
		await s.poll();
		assert.equal(s.gh.count("prs"), 0);
		s.m.setActive(true);
		s.registry.release();
		await s.poll();
		assert.equal(s.gh.count("prs"), 0, "not the owner");
		s.m.claim();
		await s.poll();
		assert.equal(s.gh.count("prs"), 1);
	} finally {
		s.cleanup();
	}
});

test("observer: start/stop, 30s cadence, back-off doubling to 10m on gh errors, recovery", async () => {
	const s = await setup();
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr()];
		assert.match(s.obs.status(), /stopped/);
		s.obs.start();
		s.obs.start(); // idempotent
		assert.equal(s.clock.pending().length, 1);
		assert.equal(await s.clock.next(s.obs), 0, "first poll right away");
		assert.equal(s.gh.count("check"), 1);
		assert.equal(s.clock.pending()[0].ms, POLL_MS);
		assert.match(s.obs.status(), /PR tracking on \(every 30s\)/);

		s.gh.error = new GhError("rate_limit", "API rate limit exceeded");
		const delays: number[] = [];
		for (let i = 0; i < 6; i++) {
			await s.clock.next(s.obs);
			delays.push(s.clock.pending()[0].ms);
		}
		assert.deepEqual(delays, [60_000, 120_000, 240_000, 480_000, MAX_BACKOFF_MS, MAX_BACKOFF_MS]);
		assert.match(s.obs.status(), /backing off .*API rate limit exceeded/);
		assert.deepEqual(s.notices, [], "transient errors are not announced");

		s.gh.error = undefined;
		await s.clock.next(s.obs);
		assert.equal(s.clock.pending()[0].ms, POLL_MS, "recovered");
		assert.equal(s.gh.count("check"), 1, "gh is checked once");

		s.obs.stop();
		assert.equal(s.clock.pending().length, 0);
		assert.match(s.obs.status(), /stopped/);
		s.obs.start();
		assert.equal(s.clock.pending().length, 1);
		s.obs.stop();
	} finally {
		s.cleanup();
	}
});

test("observer: missing or unauthenticated gh disables it with one notice", async () => {
	for (const [kind, re] of [
		["missing", /gh is not installed/],
		["auth", /gh auth login/],
	] as const) {
		const s = await setup();
		try {
			s.gh.checkError = new GhError(kind, "nope");
			s.obs.start();
			await s.clock.next(s.obs);
			assert.equal(s.clock.pending().length, 0, "not rescheduled");
			assert.equal(s.notices.length, 1);
			assert.match(s.notices[0], re);
			s.obs.start();
			assert.equal(s.clock.pending().length, 0, "stays disabled");
			assert.match(s.obs.status(), /disabled/);
		} finally {
			s.cleanup();
		}
	}
	// auth lost mid-run
	const s = await setup();
	try {
		s.push();
		s.obs.start();
		await s.clock.next(s.obs);
		s.gh.error = new GhError("auth", "HTTP 401");
		await s.clock.next(s.obs);
		assert.equal(s.clock.pending().length, 0);
		assert.equal(s.notices.length, 1);
	} finally {
		s.cleanup();
	}
});

test("persistence: PR state and nudge dedup survive a pi restart", async () => {
	const s = await setup();
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [failing()], mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" })];
		await s.poll();
		assert.equal(nudges(s).length, 2);
		await s.m.shutdown();
		s.registry.release();

		// a new pi process: fresh registry + manager from disk
		const h2 = await harness({ at: { repo: s.repo, home: s.home, cleanup: () => {} }, host: new FakeHost() });
		assert.equal(h2.m.get(s.id)?.pr?.number, 7);
		assert.equal(h2.m.get(s.id)?.pr?.mergeable, "conflicting");
		assert.equal(h2.m.get(s.id)?.prFeedback?.repairs, 2, "CI and conflict nudges share the repair budget");
		h2.m.claim();
		await h2.m.restore(s.id);
		// the conflict nudge was still queued at shutdown: the restore re-delivers it once, after the
		// continuation message (here the saved task), without counting it again
		const w2 = h2.host.h(s.id);
		assert.deepEqual(w2.sent, ["task"], "no session file in this fake: the saved task first, then the queue");
		assert.deepEqual(w2.followUps.map((t) => /There are merge conflicts/.test(t)), [true]);
		w2.followUps = [];
		w2.finish();
		const s2 = await setup(h2);
		await s2.poll();
		assert.deepEqual(nudges(s2), [], "same failure and same conflict: nothing re-sent by the observer after restart");
		assert.equal(h2.m.get(s.id)?.prFeedback?.repairs, 2, "the re-delivered nudge is not counted against the budget again");
		assert.equal(s2.inbox().length, 0, "the PR is not announced again");

		s2.gh.prs[BRANCH] = [ghPr({ headRefOid: "new", statusCheckRollup: [failing("build", 5, 6)], mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" })];
		await s2.poll();
		assert.equal(nudges(s2).length, 1);
		assert.equal(h2.m.get(s.id)?.prFeedback?.repairs, 3, "the budget carries over");
	} finally {
		s.cleanup();
	}
});

// ---- publish option ---------------------------------------------------------------------------------

test("publish: worker prompt pushes and opens a PR; default from publishDefault; false keeps local-only", async () => {
	const h = await harness();
	try {
		const local = await h.m.spawn({ name: "a", prompt: "t" });
		assert.equal(local.publish, false);
		assert.equal(local.base, "main");
		assert.match(h.host.starts[0].appendSystemPrompt, /Do not push, open PRs, or touch other branches/);
		assert.doesNotMatch(h.host.starts[0].appendSystemPrompt, /gh pr create/);

		const spawn = orchestratorTools(() => h.m).find((t) => t.name === "orch_spawn")!;
		const out = await spawn.execute("c", { name: "b", prompt: "t", publish: true }, undefined, undefined, undefined as never);
		assert.match((out.content[0] as { text: string }).text, /publishes a PR against main/);
		const p = h.host.starts[1].appendSystemPrompt;
		assert.match(p, /git push -u origin orch\/my-project-2/);
		assert.match(p, /gh pr create --base main --head orch\/my-project-2/);
		assert.match(p, /Include the PR URL in your "done" report/);
		assert.match(p, /Never push to main or any branch other than orch\/my-project-2\. Never merge the pull request\./);
		assert.match(p, /Never force-push/);
		assert.match(p, /\[from orchestrator system\]/);
		assert.equal(h.m.get("my-project-2")?.publish, true);
	} finally {
		h.cleanup();
	}
	const h2 = await harness({ publishDefault: async () => true });
	try {
		assert.equal((await h2.m.spawn({ name: "a", prompt: "t" })).publish, true);
		assert.equal((await h2.m.spawn({ name: "b", prompt: "t", publish: false })).publish, false);
		// restore keeps the choice
		await h2.m.kill("my-project-1");
		await h2.m.restore("my-project-1");
		assert.match(h2.host.starts.at(-1)!.appendSystemPrompt, /gh pr create/);
	} finally {
		h2.cleanup();
	}
});

// ---- review follow-ups ----------------------------------------------------------------------------

test("failure mid-observe: a rate-limited log fetch keeps the notes sent (orchestrator told once) and backs off", async () => {
	const s = await setup();
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [failing("build")] })];
		s.gh.logError = new GhError("rate_limit", "API rate limit exceeded");
		await assert.rejects(s.poll(), (e: GhError) => e.kind === "rate_limit");
		await assert.rejects(s.poll(), (e: GhError) => e.kind === "rate_limit");
		assert.equal(s.inbox().filter((t) => /opened:/.test(t)).length, 1, "the PR-seen note is not repeated on retries");
		assert.equal(s.m.get(s.id)?.pr?.number, 7, "PR state saved despite the failure");
		assert.equal(nudges(s).length, 0);
		s.gh.logError = undefined;
		await s.poll();
		assert.equal(nudges(s).length, 1, "the CI nudge goes out once the log fetch works");
		assert.equal(s.inbox().length, 1);
	} finally {
		s.cleanup();
	}
});

test("worker killed during the log fetch: nothing delivered, not a gh error, other workers still served, retried later", async () => {
	const s = await setup();
	try {
		const b = await s.m.spawn({ name: "b", prompt: "t", branch: "feature/b", publish: true });
		s.host.h(b.id).finish();
		s.push();
		sh(s.repo, "git update-ref refs/remotes/origin/feature/b HEAD");
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [failing("build")] })];
		s.gh.prs["feature/b"] = [ghPr({ number: 8, url: "https://github.com/o/r/pull/8", headRefName: "feature/b", mergeable: "CONFLICTING" })];
		s.gh.onLog = async () => {
			s.gh.onLog = undefined;
			await s.m.shutdown(); // every worker exits while the log is being fetched
			await s.m.restore(b.id);
			s.host.h(b.id).finish();
		};
		await s.poll(); // must not throw
		assert.equal(nudges(s).length, 0);
		assert.equal(s.m.get(s.id)?.prFeedback?.repairs, undefined, "not recorded as sent");
		assert.ok(s.host.h(b.id).sent.some((t) => /merge conflicts on PR #8/.test(t)), "the next worker is still served");
		s.obs.start();
		await s.clock.next(s.obs);
		assert.equal(s.clock.pending()[0].ms, POLL_MS, "no back-off for a delivery failure");
		s.obs.stop();
	} finally {
		s.cleanup();
	}
});

test("publish off: PR feedback goes to the orchestrator, never to the worker", async () => {
	const s = await setup(undefined, { publish: false });
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [failing("build")], mergeable: "CONFLICTING" })];
		await s.poll();
		await s.poll();
		assert.equal(nudges(s).length, 0);
		const fwd = s.inbox().join("\n");
		assert.match(fwd, /my-project-1 has publish off, so this PR feedback was not sent to it:\nCI is failing on PR #7/);
		assert.match(fwd, /has publish off, so this PR feedback was not sent to it:\nThere are merge conflicts on PR #7/);
		assert.equal((fwd.match(/has publish off/g) ?? []).length, 2, "deduped like worker nudges");
	} finally {
		s.cleanup();
	}
});

test("merged or closed PRs are not polled again unless new commits are pushed to the branch", async () => {
	const s = await setup();
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr({ state: "MERGED", headRefOid: sh(s.repo, "git rev-parse HEAD") })];
		await s.poll();
		assert.equal(s.m.get(s.id)?.pr?.state, "merged");
		await s.poll();
		await s.poll();
		assert.equal(s.gh.count("prs"), 1);
		sh(s.repo, `git commit -q --allow-empty -m more && git update-ref refs/remotes/origin/${BRANCH} HEAD`);
		s.gh.prs[BRANCH] = [ghPr({ number: 11, url: "https://github.com/o/r/pull/11", headRefOid: sh(s.repo, "git rev-parse HEAD") })];
		await s.poll();
		assert.equal(s.gh.count("prs"), 2);
		assert.equal(s.m.get(s.id)?.pr?.number, 11, "a new PR on the same branch is picked up");
	} finally {
		s.cleanup();
	}
});

test("CI budget resets when CI goes green on a head", async () => {
	const s = await setup();
	try {
		s.push();
		const fail = async (i: number) => {
			s.gh.prs[BRANCH] = [ghPr({ headRefOid: `f${i}`, statusCheckRollup: [failing("build", i, i)] })];
			await s.poll();
			if (s.worker().busy) s.worker().finish();
		};
		for (let i = 0; i < CI_NUDGE_BUDGET; i++) await fail(i);
		assert.equal(s.m.get(s.id)?.prFeedback?.repairs, CI_NUDGE_BUDGET);
		s.gh.prs[BRANCH] = [ghPr({ headRefOid: "green", statusCheckRollup: [passing()] })];
		await s.poll();
		assert.equal(s.m.get(s.id)?.prFeedback?.repairs, undefined);
		await fail(100);
		assert.equal(nudges(s).length, CI_NUDGE_BUDGET + 1, "nudging resumes after green");
		assert.equal(s.inbox().filter((t) => t.includes("[stuck]")).length, 0);
	} finally {
		s.cleanup();
	}
});

test("behind base without the compare opt-in: only GitHub's BEHIND state counts, and no compare calls", async () => {
	const s = await setup();
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr()];
		s.gh.behind["bbbbbbb2222..aaaaaaa1111"] = 5;
		await s.poll();
		assert.equal(s.gh.count("behind"), 0);
		assert.equal(nudges(s).length, 0);
		assert.equal(s.m.get(s.id)?.pr?.behindBase, false);
		s.gh.prs[BRANCH] = [ghPr({ mergeStateStatus: "BEHIND" })];
		await s.poll();
		assert.equal(nudges(s).length, 1);
		assert.match(nudges(s)[0], /is behind its base branch main/);
	} finally {
		s.cleanup();
	}
});

test("turn source: a queued system nudge does not replace a peer's or the human's turn", async () => {
	const s = await setup();
	try {
		s.push();
		const peer = await s.m.spawn({ name: "peer", prompt: "t", publish: true });
		s.host.h(peer.id).finish();
		await s.m.send(peer.id, s.id, "please look at X"); // a peer starts the worker's turn
		s.gh.prs[BRANCH] = [ghPr({ mergeable: "CONFLICTING" })];
		await s.poll(); // queued behind it
		assert.equal(s.worker().followUps.length, 1);
		s.delivered.length = 0;
		s.worker().finish("done with X");
		assert.equal(s.delivered.length, 1, "the peer-started turn still produces a waking idle note");
		assert.match(s.delivered[0].text, /\[idle\] my-project-1/);
	} finally {
		s.cleanup();
	}
});

test("PR base: origin/<x>, local or origin branches, else the default branch (sha, tag, other remote)", async () => {
	const { prBaseFor } = await import("../src/core/worktree.ts");
	const h = await harness();
	try {
		const r = h.repo;
		sh(r, "git branch develop && git tag v1 && git update-ref refs/remotes/upstream/main HEAD");
		assert.equal(await prBaseFor(r, "develop"), "develop");
		assert.equal(await prBaseFor(r, "origin/release"), "release");
		assert.equal(await prBaseFor(r, sh(r, "git rev-parse HEAD")), "main");
		assert.equal(await prBaseFor(r, "v1"), "main");
		assert.equal(await prBaseFor(r, "upstream/main"), "main");
		assert.equal(await prBaseFor(r, "HEAD"), "main");
		const w = await h.m.spawn({ name: "a", prompt: "t", base: "v1", publish: true });
		assert.equal(w.base, "main");
		assert.match(h.host.starts[0].appendSystemPrompt, /gh pr create --base main/);
	} finally {
		h.cleanup();
	}
});

// ---- with auto-restore ----------------------------------------------------------------------------

test("auto-restore + PR loop: PR state survives, a queued nudge is re-delivered once and not re-counted, the observer resumes", async () => {
	const s = await setup();
	try {
		s.push();
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [failing()] })];
		await s.poll(); // the CI nudge starts a turn
		s.gh.prs[BRANCH] = [ghPr({ statusCheckRollup: [failing()], mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" })];
		await s.poll(); // the conflict nudge is queued behind it
		assert.equal(nudges(s).length, 2);
		assert.equal(s.m.get(s.id)?.prFeedback?.repairs, 2);
		const sf = s.m.get(s.id)!.sessionFile!;
		sh(s.repo, `mkdir -p "$(dirname '${sf}')" && echo {} > '${sf}'`); // a real session file: native resume
		await s.m.shutdown("reload");
		s.registry.release();

		// the reloaded extension: fresh registry + manager from disk, auto-restore, then the observer
		const h2 = await harness({ at: { repo: s.repo, home: s.home, cleanup: () => {} }, host: new FakeHost() });
		h2.m.claim();
		const summary = await h2.m.autoRestore();
		assert.deepEqual(summary?.continuing, [s.id]);
		const w = h2.host.h(s.id);
		assert.match(w.sent[0], /^\[from orchestrator system\] Your session was interrupted by a reload of the host/);
		assert.deepEqual(w.followUps.length, 1);
		assert.match(w.followUps[0], /^\[from orchestrator system\] There are merge conflicts/, "the queued nudge is re-delivered once, after the continuation");
		assert.deepEqual(h2.m.queued(s.id).map((q) => [q.from, q.fromId]), [["orchestrator", "orchestrator system"]], "still shown as from the orchestrator system");

		const r = h2.m.get(s.id)!;
		assert.equal(r.pr?.number, 7, "persisted PR state survives the restore");
		assert.equal(r.pr?.mergeable, "conflicting");
		assert.equal(r.prFeedback?.repairs, 2, "the re-delivered nudge is not counted against the budget again");
		assert.equal(r.prFeedback?.conflictSent, true);

		w.deliverFollowUp();
		w.finish();
		const s2 = await setup(h2);
		await s2.poll();
		assert.deepEqual(nudges(s2), [], "same failure and same conflict: the observer does not send them again");

		// the observer works for the restored worker: a new failure on a new head reaches it
		s2.gh.prs[BRANCH] = [ghPr({ headRefOid: "new", statusCheckRollup: [failing("build", 5, 6)] })];
		await s2.poll();
		assert.equal(nudges(s2).length, 1);
		assert.match(nudges(s2)[0], /CI is failing/);
		assert.equal(h2.m.get(s.id)?.prFeedback?.repairs, 3, "the budget carries over: counted once per nudge");
		await h2.m.shutdown();
	} finally {
		s.cleanup();
	}
});
