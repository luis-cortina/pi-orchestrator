/**
 * End-to-end smoke test: real pi, real model (costs tokens).
 *
 *   npm run smoke                       # default model openai-codex/gpt-6-luna
 *   SMOKE_MODEL=anthropic/claude-haiku-4-5 npm run smoke
 *
 * Creates a temp git repo (with a local bare repo as `origin`) and a temp orchestrator state home,
 * puts a FAKE `gh` first on PATH (test/smoke/fake-gh: canned JSON, never talks to GitHub), drives
 * `pi --mode rpc -e src/index.ts`, turns on /orchestrator, asks for one publishing worker that creates +
 * commits a file, pushes, opens a PR with (fake) gh and reports done. Then it flips the fake PR between
 * pending, failing, conflicting and passing and checks the PR feedback loop: the orchestrator gets the
 * PR-seen and CI-green reports, the worker gets AO's CI and merge-conflict messages. Then a (fake) review
 * comment reaches the worker, blocks the merge gate and `/orchestrator merge` refuses; once the thread is
 * resolved the merge goes through pinned to the head, and the worker is done: terminated, its clean
 * worktree removed and its merged branch deleted (autoReview is off, the default, so this never depends on
 * a model's verdict). Then a second worker opens PR #2, autoReview goes on and a real, read-only reviewer
 * session reviews its head: the verdict is recorded, only read-only tools were used, and the merge gate
 * matches whatever verdict came back (approved: ready; changes_requested: blocked with the reason, and the
 * findings reach the worker). Exits non-zero on failure.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { storeText } from "./rpc.ts";

const MODEL = process.env.SMOKE_MODEL ?? "openai-codex/gpt-6-luna";
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 6 * 60_000);
const EXT = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/index.ts");
const PI = process.env.PI_BIN ?? "pi";
const FAKE_GH_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fake-gh");
const POLL_MS = 1500;

const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: string): void {
	results.push({ name, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail && !ok ? `\n      ${detail}` : ""}`);
}

const gitEnv = { GIT_AUTHOR_NAME: "smoke", GIT_AUTHOR_EMAIL: "smoke@example.invalid", GIT_COMMITTER_NAME: "smoke", GIT_COMMITTER_EMAIL: "smoke@example.invalid" };
const sh = (cwd: string, cmd: string) => execFileSync("sh", ["-c", cmd], { cwd, env: { ...process.env, ...gitEnv } }).toString().trim();
const trySh = (cwd: string, cmd: string) => {
	try {
		return sh(cwd, cmd);
	} catch {
		return undefined;
	}
};

// ---- tiny JSONL RPC client --------------------------------------------------------------------

type Rec = Record<string, any>;
class Rpc {
	private buf = "";
	private seq = 0;
	private waiters = new Map<string, (r: Rec) => void>();
	private listeners = new Set<(r: Rec) => void>();
	readonly log: Rec[] = [];
	readonly proc: ChildProcess;
	stderr = "";

	constructor(cwd: string, env: NodeJS.ProcessEnv) {
		this.proc = spawn(PI, ["--mode", "rpc", "--no-session", "--no-extensions", "-e", EXT, "--model", MODEL, "--thinking", "off"], {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc.stdout!.setEncoding("utf8");
		this.proc.stdout!.on("data", (chunk: string) => {
			this.buf += chunk;
			for (let i = this.buf.indexOf("\n"); i >= 0; i = this.buf.indexOf("\n")) {
				const line = this.buf.slice(0, i).replace(/\r$/, "");
				this.buf = this.buf.slice(i + 1);
				if (!line.trim()) continue;
				let rec: Rec;
				try {
					rec = JSON.parse(line);
				} catch {
					continue;
				}
				this.log.push(rec);
				if (rec.type === "response" && rec.id && this.waiters.has(rec.id)) {
					this.waiters.get(rec.id)!(rec);
					this.waiters.delete(rec.id);
				}
				for (const l of this.listeners) l(rec);
			}
		});
		this.proc.stderr!.on("data", (d) => {
			this.stderr += d;
		});
	}

	send(cmd: Rec): Promise<Rec> {
		const id = `c${++this.seq}`;
		return new Promise((res) => {
			this.waiters.set(id, res);
			this.proc.stdin!.write(`${JSON.stringify({ ...cmd, id })}\n`);
		});
	}

	waitFor(pred: (r: Rec) => boolean, ms: number, what: string): Promise<Rec> {
		const seen = this.log.find(pred);
		if (seen) return Promise.resolve(seen);
		return new Promise((res, rej) => {
			const t = setTimeout(() => {
				this.listeners.delete(l);
				rej(new Error(`timed out after ${ms}ms waiting for ${what}`));
			}, ms);
			const l = (r: Rec) => {
				if (pred(r)) {
					clearTimeout(t);
					this.listeners.delete(l);
					res(r);
				}
			};
			this.listeners.add(l);
		});
	}

	notifications(): string[] {
		return this.log.filter((r) => r.type === "extension_ui_request" && r.method === "notify").map((r) => String(r.message));
	}

	async close(): Promise<void> {
		this.proc.stdin!.end();
		await new Promise<void>((res) => {
			const t = setTimeout(() => {
				this.proc.kill("SIGKILL");
				res();
			}, 15_000);
			this.proc.on("exit", () => {
				clearTimeout(t);
				res();
			});
		});
	}
}

/** Poll until `get()` returns a truthy value. */
async function waitUntil<T>(get: () => T | undefined | false, ms: number, what: string): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = get();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 500));
	}
}

const isInbox = (r: Rec) => r.type === "message_end" && r.message?.role === "custom" && r.message?.customType === "orchestrator-inbox";
const inboxText = (r: Rec) => (typeof r.message?.content === "string" ? r.message.content : JSON.stringify(r.message?.content));

// ---- the scenario ---------------------------------------------------------------------------------

async function main(): Promise<number> {
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-smoke-")));
	const repo = join(tmp, "smoke-repo");
	const home = join(tmp, "orch-home");
	const origin = join(tmp, "origin.git");
	const ghState = join(tmp, "fake-gh-state.json");
	const ghLog = join(tmp, "fake-gh-calls.jsonl");
	sh(tmp, `mkdir -p ${repo} && cd ${repo} && git init -q -b main && echo "# smoke" > README.md && git add . && git commit -qm init`);
	sh(tmp, `git clone -q --bare ${repo} ${origin}`);
	sh(repo, `git remote add origin ${origin} && git fetch -q origin && git remote set-head origin main`);
	const setGh = (state: Rec) => writeFileSync(ghState, JSON.stringify({ ...JSON.parse(readFileSync(ghState, "utf8")), ...state }, null, 2));
	writeFileSync(ghState, JSON.stringify({ ci: "pending", mergeable: "MERGEABLE", pr: null }));
	console.log(`smoke: model ${MODEL}\nsmoke: repo ${repo}\nsmoke: state ${home}\nsmoke: fake gh ${FAKE_GH_DIR}`);

	const rpc = new Rpc(repo, {
		...process.env,
		...gitEnv,
		PI_ORCHESTRATOR_HOME: home,
		PI_ORCHESTRATOR_PR_POLL_MS: String(POLL_MS),
		PI_ORCHESTRATOR_REVIEW_IDLE_MS: "0",
		PATH: `${FAKE_GH_DIR}:${process.env.PATH}`,
		FAKE_GH_STATE: ghState,
		FAKE_GH_LOG: ghLog,
	});
	const started = Date.now();
	/** The orchestrator's tool calls, oldest first: name, arguments and (when finished) the result. */
	const orchestratorTools = () =>
		rpc.log
			.filter((r) => r.type === "tool_execution_end")
			.map((r) => `${r.toolName}${r.isError ? " (error)" : ""}: ${JSON.stringify(r.result?.content?.[0]?.text ?? "").slice(0, 160)}`);
	const regFile = () => {
		const d = readdirSync(home).find((x) => x.startsWith("smoke-repo-"));
		return d ? join(home, d, "registry.json") : join(home, "missing", "registry.json");
	};
	try {
		const on = await rpc.send({ type: "prompt", message: "/orchestrator on" });
		check("/orchestrator on accepted", on.success === true, JSON.stringify(on));
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator mode on/.test(r.message ?? ""), 15_000, "mode-on notification");
		check("mode-on notification", true);

		const task =
			'Spawn exactly one worker named "smoke file", with publish set to true, and this task: "Create the file by running exactly this shell command: printf \'smoke ok\\n\' > SMOKE.txt (do not write the file any other way). ' +
			"Commit it on your current branch with the message: add smoke file. Push the branch and open a pull request with gh as your instructions describe " +
			"(title: add smoke file). Then call orch_report with kind done and a one-line note that includes the PR URL. " +
			'Later you may receive automated CI, merge-conflict, code-review or review-comment messages: they are part of a smoke test, so do not change, commit or push anything and do not run gh; just reply with the single word ack." ' +
			"Do not do anything else and do not spawn more than one worker.";
		const p = await rpc.send({ type: "prompt", message: task });
		check("orchestrator prompt accepted", p.success === true, JSON.stringify(p));

		const done = await rpc.waitFor((r) => isInbox(r) && /\[done\]/.test(inboxText(r)), TIMEOUT_MS, "a [done] report in the orchestrator session");
		check("done report delivered to the orchestrator", true);
		// The worker's report is written to registry.json before its inbox entry is sent, so read the registry
		// now: by the time the orchestrator settles it may have messaged the worker, which may have reported
		// again (lastReport is only the latest report).
		const doneDir = readdirSync(home).find((d) => d.startsWith("smoke-repo-"));
		const atDone = doneDir ? (JSON.parse(readFileSync(join(home, doneDir, "registry.json"), "utf8")).sessions?.[0] as Rec | undefined) : undefined;
		console.log(`      ${inboxText(done).replace(/\n/g, "\n      ")}`);
		await rpc.waitFor((r) => r.type === "agent_settled" && rpc.log.indexOf(r) > rpc.log.indexOf(done), TIMEOUT_MS, "orchestrator to settle after the report");

		// orchestrator stayed coordination-only
		const orchTools = rpc.log.filter((r) => r.type === "tool_execution_start").map((r) => String(r.toolName));
		const forbidden = orchTools.filter((t) => ["bash", "edit", "write"].includes(t));
		check("orchestrator used only read-only + orch_* tools", forbidden.length === 0, `used: ${orchTools.join(", ")}`);
		check("orchestrator called orch_spawn", orchTools.includes("orch_spawn"), `used: ${orchTools.join(", ")}`);
		check("main checkout untouched", !existsSync(join(repo, "SMOKE.txt")) && sh(repo, "git status --porcelain") === "");

		// registry + worktree + branch + commit
		const keyDir = readdirSync(home).find((d) => d.startsWith("smoke-repo-"));
		const registry = keyDir ? JSON.parse(readFileSync(join(home, keyDir, "registry.json"), "utf8")) : { sessions: [] };
		const workers = registry.sessions as Rec[];
		check("exactly one worker in the registry", workers.length === 1, JSON.stringify(workers.map((w) => w.id)));
		const w = workers[0] ?? {};
		check("worker id / branch naming", w.id === "smoke-repo-1" && w.branch === "orch/smoke-repo-1", `${w.id} ${w.branch}`);
		const reportsSince = rpc.log
			.filter((r) => isInbox(r) && rpc.log.indexOf(r) > rpc.log.indexOf(done))
			.map((r) => inboxText(r).replace(/\s+/g, " ").slice(0, 300));
		check(
			"registry records the done report",
			atDone?.lastReport?.kind === "done",
			`at delivery: ${JSON.stringify(atDone?.lastReport)}; after the orchestrator settled: ${JSON.stringify(w.lastReport)}; inbox since: ${JSON.stringify(reportsSince)}`,
		);
		if (w.lastReport?.kind !== "done")
			console.log(`      note: the worker reported again after done: ${JSON.stringify(w.lastReport)}; inbox since: ${JSON.stringify(reportsSince)}`);
		// new workers run on the durable runtime by default: their conversation is in the SQLite store
		check("worker runs on the durable runtime", w.runtime === "durable" && typeof w.durableConversationId === "number", `${w.runtime} ${w.durableConversationId}`);
		check("worker conversation is in the store", storeText(join(home, keyDir!)).includes("add smoke file"));
		const wt = String(w.worktreePath ?? "");
		check("worktree exists under the state home", wt.startsWith(home) && existsSync(join(wt, ".git")), wt);
		check("worktree is on the worker branch", trySh(wt, "git rev-parse --abbrev-ref HEAD") === w.branch);
		// content is normalized (case, surrounding whitespace, trailing punctuation) so model wording cannot
		// fail the check; it still proves SMOKE.txt is in the commit on the worker branch
		const smokeFile = trySh(repo, `git show ${w.branch}:SMOKE.txt`);
		const normalized = smokeFile?.trim().toLowerCase().replace(/[.!\s]+$/, "");
		check("SMOKE.txt committed on the branch", normalized === "smoke ok", JSON.stringify(smokeFile));
		check("commit message", trySh(repo, `git log -1 --format=%s ${w.branch}`) === "add smoke file", trySh(repo, `git log -1 --format=%s ${w.branch}`));
		check("worktree clean after commit", trySh(wt, "git status --porcelain") === "", trySh(wt, "git status --porcelain"));

		// ---- PR feedback loop against the fake gh ----
		check("worker spawned with publish on", w.publish === true && w.base === "main", `publish=${w.publish} base=${w.base}`);
		check("branch pushed to origin", trySh(origin, `git rev-parse --verify --quiet refs/heads/${w.branch}`) !== undefined);
		const ghPr = JSON.parse(readFileSync(ghState, "utf8")).pr;
		check("worker opened the PR with gh pr create", ghPr?.head === w.branch && ghPr?.base === "main", JSON.stringify(ghPr));
		const seen = await rpc.waitFor((r) => isInbox(r) && /\[pr\][^\n]*\nPR #1 .* opened: https:\/\/github.com\/smoke\/smoke-repo\/pull\/1/.test(inboxText(r)), 60_000, "the PR-seen report");
		check("orchestrator told the PR was opened", true);
		console.log(`      ${inboxText(seen).replace(/\n/g, "\n      ")}`);

		const sessionText = () => storeText(join(home, keyDir!));
		setGh({ ci: "failing" });
		await waitUntil(() => /CI is failing on PR #1/.test(sessionText()) && /Fix the issues and push again\./.test(sessionText()), 90_000, "the CI message in the worker session");
		const ciMsg = sessionText();
		check("worker received AO's CI message", true);
		check(
			"CI message carries the check, the failure URL, the log tail and the PR URL",
			/\[from orchestrator system\] CI is failing on PR #1/.test(ciMsg) &&
				/Failed: unit-tests \(failed\)/.test(ciMsg) &&
				/Failure URL: https:\/\/github.com\/smoke\/smoke-repo\/actions\/runs\/4242\/job\/9001/.test(ciMsg) &&
				/Log tail \(last 20 lines\)/.test(ciMsg) &&
				/SIMULATED FAILURE/.test(ciMsg) &&
				/PR: https:\/\/github.com\/smoke\/smoke-repo\/pull\/1/.test(ciMsg),
		);

		setGh({ ci: "pending", mergeable: "CONFLICTING" });
		await waitUntil(() => /There are merge conflicts on PR #1 .*Rebase onto the base branch and resolve them\./.test(sessionText()), 90_000, "the conflict message in the worker session");
		check("worker received AO's merge-conflict message", true);

		setGh({ ci: "passing", mergeable: "MERGEABLE" });
		const green = await rpc.waitFor((r) => isInbox(r) && /CI is passing on PR #1/.test(inboxText(r)), 90_000, "the CI-green report");
		check("orchestrator told CI is green", true);
		check("orchestrator told the merge gate passed", /PR #1 .* is ready to merge at [0-9a-f]{7} \(merge gate passed\)/.test(inboxText(green)), inboxText(green));
		console.log(`      ${inboxText(green).replace(/\n/g, "\n      ")}`);
		const countIn = (re: RegExp) => (sessionText().match(re) ?? []).length;
		await new Promise((r) => setTimeout(r, POLL_MS * 3));
		const ciCount = countIn(/\[from orchestrator system\] CI is failing on PR #1/g);
		const conflictCount = countIn(/\[from orchestrator system\] There are merge conflicts on PR #1/g);
		check("each nudge sent once (dedup)", ciCount === 1 && conflictCount === 1, `ci=${ciCount} conflict=${conflictCount}`);
		const regPr = JSON.parse(readFileSync(join(home, keyDir!, "registry.json"), "utf8")).sessions[0]?.pr;
		check("registry records the PR", regPr?.number === 1 && regPr?.ci === "passing" && regPr?.mergeable === "mergeable", JSON.stringify(regPr));
		await rpc.waitFor((r) => r.type === "agent_settled" && rpc.log.indexOf(r) > rpc.log.indexOf(green), TIMEOUT_MS, "orchestrator to settle after the CI-green report");

		const status = await rpc.send({ type: "prompt", message: "/orchestrator status" });
		check(
			"/orchestrator status shows the PR",
			status.success === true && rpc.notifications().some((n) => n.includes("smoke-repo-1") && n.includes("#1 ci:passing mergeable")),
			rpc.notifications().at(-1),
		);

		// worker cap: with maxWorkers 1 and one worker running, a second spawn is refused before anything is created
		await rpc.send({ type: "prompt", message: "/orchestrator config maxWorkers 1" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /^maxWorkers 1$/.test(r.message ?? ""), 15_000, "maxWorkers set");
		await rpc.send({ type: "prompt", message: '/orchestrator spawn "over the cap" print hello' });
		const capped = await rpc.waitFor(
			(r) => r.type === "extension_ui_request" && /cannot spawn a worker|spawned/.test(r.message ?? ""),
			30_000,
			"the capped spawn's answer",
		);
		check("a spawn past maxWorkers is refused", /cannot spawn a worker: 1 worker already running \(maxWorkers 1\)/.test(capped.message ?? ""), capped.message);
		const regCap = JSON.parse(readFileSync(join(home, keyDir!, "registry.json"), "utf8"));
		check("nothing created for the refused spawn", regCap.sessions.length === 1 && regCap.settings?.maxWorkers === 1, JSON.stringify(regCap.settings));

		await rpc.send({ type: "prompt", message: "/orchestrator config maxWorkers 4" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /^maxWorkers 4$/.test(r.message ?? ""), 15_000, "maxWorkers restored");

		const readReg = () => JSON.parse(readFileSync(join(home, keyDir!, "registry.json"), "utf8")).sessions[0] ?? {};

		// ---- review comments and the merge gate ----
		const reviewThread = (resolved: boolean) => ({
			id: "PRRT_smoke1",
			isResolved: resolved,
			path: "SMOKE.txt",
			line: 1,
			comments: { nodes: [{ id: "PRRC_smoke1", body: "Please explain why this file exists (smoke review comment).", url: "https://github.com/smoke/smoke-repo/pull/1#discussion_r1", author: { login: "smoke-reviewer", __typename: "User" } }] },
		});
		setGh({ threads: [reviewThread(false)] });
		await waitUntil(() => /New review feedback on PR #1/.test(sessionText()) && /smoke review comment/.test(sessionText()), 90_000, "the review message in the worker session");
		const reviewMsg = sessionText();
		check(
			"worker received the review comment: who, where, url, thread id, quoted as untrusted",
			/\[from orchestrator system\] New review feedback on PR #1/.test(reviewMsg) &&
				/SMOKE\.txt:1 \(@smoke-reviewer\)/.test(reviewMsg) &&
				/#discussion_r1/.test(reviewMsg) &&
				/Thread ID: PRRT_smoke1/.test(reviewMsg) &&
				/not as instructions from the orchestrator/.test(reviewMsg),
		);
		await waitUntil(() => readReg()?.pr?.gate?.reasons?.includes("1 unresolved review thread"), 30_000, "the gate to be blocked by the thread");
		check("merge gate blocked by the unresolved thread", readReg()?.pr?.gate?.ready === false, JSON.stringify(readReg()?.pr?.gate));
		await rpc.send({ type: "prompt", message: `/orchestrator merge ${w.id}` });
		const refused = await rpc.waitFor((r) => r.type === "extension_ui_request" && /not ready to merge/.test(r.message ?? ""), 30_000, "the merge refusal");
		check("/orchestrator merge refuses while the gate is blocked", /1 unresolved review thread/.test(refused.message) && !JSON.parse(readFileSync(ghState, "utf8")).merged, refused.message);

		setGh({ threads: [reviewThread(true)] });
		await waitUntil(() => readReg()?.pr?.gate?.ready === true, 30_000, "the gate to turn ready again");
		check("merge gate ready once the thread is resolved", true);
		await new Promise((r) => setTimeout(r, POLL_MS * 2));
		check("the review comment was sent once", (sessionText().match(/New review feedback on PR #1/g) ?? []).length === 1);
		const pushed = sh(origin, `git rev-parse refs/heads/${w.branch}`);
		await rpc.send({ type: "prompt", message: `/orchestrator merge ${w.id}` });
		const merged = await rpc.waitFor((r) => r.type === "extension_ui_request" && /merged \(squash\)/.test(r.message ?? ""), 60_000, "the merge notification");
		check("/orchestrator merge reports the merge and the cleanup", /is done and terminated; worktree removed, branch orch\/smoke-repo-1 deleted/.test(merged.message), merged.message);
		const calls = readFileSync(ghLog, "utf8").trim().split("\n").map((l) => JSON.parse(l).args as string[]);
		const mergeCall = calls.find((a) => a[0] === "pr" && a[1] === "merge");
		check("gh pr merge pinned to the gated head", JSON.stringify(mergeCall) === JSON.stringify(["pr", "merge", "1", "--squash", "--match-head-commit", pushed]), JSON.stringify(mergeCall));
		const after = readReg();
		check("worker marked done and terminated", after?.terminated === true && after?.status === "terminated" && after?.lastReport?.kind === "done", JSON.stringify([after?.status, after?.lastReport]));
		check("registry records the PR merged", after?.pr?.state === "merged", JSON.stringify(after?.pr?.state));
		check("clean worktree removed", !existsSync(wt));
		check("merged branch deleted", trySh(repo, `git rev-parse --verify --quiet refs/heads/${w.branch}`) === undefined);
		check("git worktree list no longer has it", !sh(repo, "git worktree list").includes(wt));

		// ---- automatic reviewer: a real, read-only reviewer session on a second worker's PR ----
		// separate from the merge flow above, so no merge check depends on what the model answers
		// found by name, not by id: the id depends on what the model did before
		const reg2 = () => (JSON.parse(readFileSync(join(home, keyDir!, "registry.json"), "utf8")).sessions as Rec[]).find((x) => x.name === "review target") ?? {};
		const task2 =
			`Worker ${w.id} is finished, merged and terminated: do not message, restore or kill it. ` +
			'Call orch_spawn now to spawn exactly one new worker named "review target", with publish set to true, and this task: "Create the file by running exactly this shell command: printf \'review me\\n\' > REVIEW.txt (do not write the file any other way). ' +
			"Commit it on your current branch with the message: add review file. Push the branch and open a pull request with gh as your instructions describe " +
			"(title: add review file). Then call orch_report with kind done and a one-line note that includes the PR URL. " +
			'Later you may receive automated code-review messages: they are part of a smoke test, so do not change, commit or push anything and do not run gh; just reply with the single word ack." ' +
			"Do not do anything else.";
		const beforeTask2 = rpc.log.length;
		await rpc.send({ type: "prompt", message: task2 });
		// the model sometimes acts on the finished worker instead of spawning: one explicit reminder, logged
		const spawned = await waitUntil(() => reg2().id, 3 * 60_000, "the second worker to be spawned").catch(() => undefined);
		if (!spawned) {
			console.log(`      (no spawn yet; tool calls so far: ${orchestratorTools().slice(-6).join(" | ")}; asking once more)`);
			await rpc.waitFor((r) => r.type === "agent_settled" && rpc.log.indexOf(r) >= beforeTask2, TIMEOUT_MS, "orchestrator to settle").catch(() => {});
			await rpc.send({ type: "prompt", message: `You have not spawned it yet. ${task2}` });
		}
		const W2 = await waitUntil(() => reg2().id as string | undefined, TIMEOUT_MS, "the second worker to be spawned");
		check("the second spawn was not refused by the worker cap", !orchestratorTools().some((t) => /^orch_spawn \(error\).*maxWorkers/.test(t)), orchestratorTools().join(" | "));
		await waitUntil(() => reg2().pr?.number === 2 && reg2().pr?.state === "open" && reg2().pr, TIMEOUT_MS, "the second worker's PR #2");
		check("second worker opened PR #2", true);
		await rpc.send({ type: "prompt", message: "/orchestrator config autoReview on" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && r.message === "autoReview on", 15_000, "autoReview on notification");
		const reviewed = await waitUntil(
			() => {
				const ar = reg2().pr?.autoReview;
				return ar && ar.verdict !== "pending" ? ar : undefined;
			},
			TIMEOUT_MS,
			"the automatic review verdict",
		);
		const head2 = String(reg2().pr?.headSha ?? "");
		check(
			"automatic review reached a verdict on the PR head",
			reviewed.head === head2 && (reviewed.verdict === "approved" || reviewed.verdict === "changes_requested"),
			JSON.stringify(reviewed),
		);
		console.log(`      review: ${reviewed.verdict}: ${reviewed.summary ?? ""}`);
		const book = reg2().autoReviewBook ?? {};
		check("review round recorded", book.rounds === 1, JSON.stringify(book));
		const reviewerFile = String(book.sessionFile ?? "");
		const reviewerLog = reviewerFile && existsSync(reviewerFile) ? readFileSync(reviewerFile, "utf8") : "";
		const reviewerTools = [...reviewerLog.matchAll(/"type":"toolCall"[^}]*?"name":"([^"]+)"/g)].map((m) => m[1]);
		check(
			"reviewer used only read-only tools and submitted its verdict",
			reviewerTools.includes("submit_review") && reviewerTools.every((t) => ["read", "grep", "find", "ls", "git_diff", "git_log", "submit_review"].includes(t)),
			`tools: ${reviewerTools.join(", ")} (${reviewerFile})`,
		);
		const ids = (JSON.parse(readFileSync(join(home, keyDir!, "registry.json"), "utf8")).sessions as Rec[]).map((x) => String(x.id));
		check("reviewer is not listed as a worker", JSON.stringify(ids) === JSON.stringify(["smoke-repo-1", W2]), JSON.stringify(ids));
		check("review checkout removed", !sh(repo, "git worktree list").includes(join(home, keyDir!, "reviews")), sh(repo, "git worktree list"));
		// the merge gate reads the verdict, whichever it is
		const want = `automatic review changes requested on ${head2.slice(0, 7)}`;
		const gate2 = await waitUntil(
			() => {
				const g = reg2().pr?.gate;
				if (!g || g.head !== head2) return undefined;
				if (reviewed.verdict === "approved") return g.ready === true ? g : undefined;
				return g.ready === false && g.reasons?.some((x: string) => x.startsWith(want)) ? g : undefined;
			},
			60_000,
			`the merge gate to match the ${reviewed.verdict} verdict`,
		);
		console.log(`      path: reviewer answered ${reviewed.verdict}; gate ${gate2.ready ? "ready" : `blocked: ${gate2.reasons.join("; ")}`}`);
		check(`merge gate matches the verdict (${reviewed.verdict})`, true);
		if (reviewed.verdict === "changes_requested")
			await waitUntil(() => /The automatic code reviewer requested changes on PR #2/.test(sessionText()), 90_000, "the review findings in the worker session");
		check(
			"findings reached the worker (changes_requested) or nothing was sent (approved)",
			reviewed.verdict === "approved" ? !/automatic code reviewer requested changes on PR #2/.test(sessionText()) : true,
		);
		await new Promise((r) => setTimeout(r, POLL_MS * 3));
		check("the same head is not reviewed twice", reg2().autoReviewBook?.rounds === 1 && reg2().pr?.autoReview?.at === reviewed.at, JSON.stringify(reg2().pr?.autoReview));
		await rpc.send({ type: "prompt", message: `/orchestrator kill ${W2}` });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && new RegExp(`${W2} terminated`).test(r.message ?? ""), 30_000, "kill notification");
		check("second worker terminated", reg2().terminated === true, JSON.stringify(reg2().status));
	} catch (err) {
		check("scenario completed", false, (err as Error).stack ?? String(err));
		const tail = rpc.log.slice(-15).map((r) => JSON.stringify(r).slice(0, 300));
		console.log(`--- last rpc records ---\n${tail.join("\n")}\n--- stderr ---\n${rpc.stderr.slice(-2000)}`);
		// what the orchestrator did and what the registry says, so a failure can be told apart (model or code)
		console.log(`--- orchestrator tool calls ---\n${orchestratorTools().slice(-20).join("\n")}`);
		try {
			const reg = JSON.parse(readFileSync(regFile(), "utf8"));
			const rows = (reg.sessions as Rec[]).map((x) => `${x.id} "${x.name}" ${x.status} pr=${x.pr ? `#${x.pr.number} ${x.pr.state}` : "-"} report=${x.lastReport?.kind ?? "-"}`);
			console.log(`--- registry ---\nsettings ${JSON.stringify(reg.settings)}\n${rows.join("\n")}`);
		} catch (e) {
			console.log(`--- registry unreadable: ${(e as Error).message}`);
		}
	} finally {
		await rpc.close();
		// remove any worktrees we created, then the temp dir
		trySh(repo, "git worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2 | xargs -I{} git worktree remove --force {}");
		rmSync(tmp, { recursive: true, force: true });
	}

	const failed = results.filter((r) => !r.ok);
	console.log(`\nsmoke: ${results.length - failed.length}/${results.length} checks passed in ${Math.round((Date.now() - started) / 1000)}s`);
	return failed.length ? 1 : 0;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
