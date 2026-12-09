// Fake `gh` for the smoke test: canned JSON, no network, never touches GitHub.
//
// State lives in the JSON file $FAKE_GH_STATE, which the smoke test flips:
//   { "ci": "pending" | "failing" | "passing", "mergeable": "MERGEABLE" | "CONFLICTING" | "UNKNOWN", "pr": {...} | null,
//     "threads": [GraphQL reviewThread nodes], "reviews": [GraphQL latestReviews nodes], "issues"?: [gh issue list items] }
// `gh pr create` records the PR there (numbered 1, 2, ...: one PR at a time), `gh pr merge` marks it merged (only at the matching head).
// Every call is appended to $FAKE_GH_LOG.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const stateFile = process.env.FAKE_GH_STATE;
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify({ cwd: process.cwd(), args })}\n`);

const load = () => (stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { ci: "pending", mergeable: "MERGEABLE", pr: null });
const save = (s) => stateFile && writeFileSync(stateFile, JSON.stringify(s, null, 2));
const flag = (name) => {
	const i = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
	if (i < 0) return undefined;
	return args[i].includes("=") ? args[i].slice(name.length + 1) : args[i + 1];
};
const git = (...a) => {
	try {
		return execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return "";
	}
};
const out = (s) => process.stdout.write(typeof s === "string" ? `${s}\n` : `${JSON.stringify(s)}\n`);
const fail = (msg, code = 1) => {
	process.stderr.write(`${msg}\n`);
	process.exit(code);
};

const RUN_URL = "https://github.com/smoke/smoke-repo/actions/runs/4242/job/9001";

function checks(ci) {
	if (ci === "failing")
		return [
			{ __typename: "CheckRun", name: "unit-tests", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: RUN_URL, workflowName: "CI" },
			{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "", workflowName: "CI" },
		];
	if (ci === "passing")
		return [
			{ __typename: "CheckRun", name: "unit-tests", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: RUN_URL, workflowName: "CI" },
			{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "", workflowName: "CI" },
		];
	return [{ __typename: "CheckRun", name: "unit-tests", status: "IN_PROGRESS", conclusion: "", detailsUrl: RUN_URL, workflowName: "CI" }];
}

function prJson(s) {
	const p = s.pr;
	return {
		number: p.number,
		url: p.url,
		title: p.title,
		state: p.state ?? "OPEN",
		isDraft: false,
		headRefName: p.head,
		headRefOid: git("rev-parse", `refs/remotes/origin/${p.head}`) || "0000000000000000000000000000000000000000",
		baseRefName: p.base,
		baseRefOid: git("rev-parse", `refs/remotes/origin/${p.base}`) || "1111111111111111111111111111111111111111",
		mergeable: s.mergeable ?? "MERGEABLE",
		mergeStateStatus: s.mergeable === "CONFLICTING" ? "DIRTY" : s.mergeable === "UNKNOWN" ? "UNKNOWN" : "CLEAN",
		reviewDecision: "",
		statusCheckRollup: checks(s.ci),
		updatedAt: new Date().toISOString(),
		isCrossRepository: false,
	};
}

const [a0, a1] = args;
if (a0 === "--version" || a0 === "version") out("gh version 0.0.0-fake (smoke)");
else if (a0 === "auth" && a1 === "status") out("github.com\n  ✓ Logged in to github.com account smoke (fake)");
else if (a0 === "pr" && a1 === "create") {
	const s = load();
	const head = flag("--head") ?? flag("-H") ?? git("rev-parse", "--abbrev-ref", "HEAD");
	if (s.pr && s.pr.head === head && (s.pr.state ?? "OPEN") === "OPEN") fail(`a pull request for branch "${head}" into branch "${s.pr.base}" already exists:\n${s.pr.url}`);
	const title = flag("--title") ?? flag("-t") ?? git("log", "-1", "--format=%s") ?? "smoke";
	// one PR at a time; a later branch's PR replaces the previous one with the next number
	const number = (s.pr?.number ?? 0) + 1;
	s.pr = { number, url: `https://github.com/smoke/smoke-repo/pull/${number}`, title, base: flag("--base") ?? flag("-B") ?? "main", head };
	save(s);
	out(s.pr.url);
} else if (a0 === "pr" && (a1 === "list" || a1 === "view" || a1 === "status")) {
	const s = load();
	const head = flag("--head");
	const prs = s.pr && (!head || head === s.pr.head) ? [prJson(s)] : [];
	if (a1 === "list") out(args.includes("--json") ? prs : prs.map((p) => `#${p.number}\t${p.title}\t${p.headRefName}\tOPEN`).join("\n"));
	else if (!prs.length) fail("no pull requests found for branch");
	else out(args.includes("--json") ? prs[0] : `${prs[0].title} #${prs[0].number}\n${prs[0].url}`);
} else if (a0 === "issue" && a1 === "list") {
	// issue intake: open issues from the state file (`issues`), filtered by --label like gh
	const label = flag("--label");
	const issues = (load().issues ?? []).filter((i) => !label || (i.labels ?? []).some((l) => l.name === label));
	out(issues);
} else if (a0 === "pr" && a1 === "merge") {
	const s = load();
	if (!s.pr || (s.pr.state ?? "OPEN") !== "OPEN") fail("no open pull request to merge");
	const head = git("rev-parse", `refs/remotes/origin/${s.pr.head}`);
	const want = flag("--match-head-commit");
	if (want && want !== head) fail("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)");
	s.pr.state = "MERGED";
	s.merged = { sha: head, method: ["--squash", "--merge", "--rebase"].find((m) => args.includes(m)) ?? "--merge" };
	save(s);
	out(`✓ Merged pull request #${s.pr.number}`);
} else if (a0 === "api" && a1 === "graphql") {
	const s = load();
	out({ data: { repository: { pullRequest: { latestReviews: { nodes: s.reviews ?? [] }, reviewThreads: { nodes: s.threads ?? [] } } } } });
} else if (a0 === "run" && a1 === "view") {
	const lines = [];
	for (let i = 1; i <= 25; i++) lines.push(`unit-tests\tRun npm test\t2026-12-04T00:00:${String(i).padStart(2, "0")}Z log line ${i}`);
	lines.push("unit-tests\tRun npm test\t2026-12-04T00:00:26Z SIMULATED FAILURE (smoke test): nothing to fix, do not change any files");
	out(lines.join("\n"));
} else if (a0 === "api" && /compare/.test(a1 ?? "")) out("0");
else if (a0 === "repo" && a1 === "view") out(args.includes("--json") ? { nameWithOwner: "smoke/smoke-repo", defaultBranchRef: { name: "main" } } : "smoke/smoke-repo");
else out("");
