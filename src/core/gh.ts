/**
 * GitHub access through the `gh` CLI (JSON output, no shell, no npm dependency).
 *
 * The PR observer only talks to the GhClient interface, so tests use a fake. The pure mapping
 * helpers below turn gh's JSON into the PR vocabulary of src/types.ts, following AO's GitHub
 * adapter (adapters/scm/github/provider.go and observer_provider.go).
 */
import { execFile } from "node:child_process";
import type { CiState, Mergeability, PullRequestInfo, ReviewDecision } from "../types.ts";

/** One entry of gh's `statusCheckRollup`: a CheckRun or a StatusContext. */
export interface GhCheck {
	__typename?: string;
	/** CheckRun */
	name?: string;
	status?: string;
	conclusion?: string;
	detailsUrl?: string;
	workflowName?: string;
	/** StatusContext */
	context?: string;
	state?: string;
	targetUrl?: string;
}

/** The fields of `gh pr list --json` the observer reads. */
export interface GhPr {
	number: number;
	url: string;
	title?: string;
	state: string; // OPEN | CLOSED | MERGED
	isDraft?: boolean;
	headRefName?: string;
	headRefOid?: string;
	baseRefName?: string;
	baseRefOid?: string;
	mergeable?: string; // MERGEABLE | CONFLICTING | UNKNOWN
	mergeStateStatus?: string; // BEHIND | BLOCKED | CLEAN | DIRTY | DRAFT | HAS_HOOKS | UNKNOWN | UNSTABLE
	reviewDecision?: string;
	statusCheckRollup?: GhCheck[];
	updatedAt?: string;
	/** The head branch lives in a fork. */
	isCrossRepository?: boolean;
}

export const PR_FIELDS =
	"number,url,title,state,isDraft,headRefName,headRefOid,baseRefName,baseRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,updatedAt,isCrossRepository";

export type GhErrorKind = "missing" | "auth" | "rate_limit" | "no_repo" | "other";

export class GhError extends Error {
	readonly kind: GhErrorKind;
	constructor(kind: GhErrorKind, message: string) {
		super(message);
		this.kind = kind;
	}
}

export interface GhClient {
	/** Throws GhError("missing" | "auth") when gh cannot be used at all. */
	check(cwd: string): Promise<void>;
	/** PRs (any state) whose head is `branch`, newest first. */
	prsForBranch(cwd: string, branch: string): Promise<GhPr[]>;
	/** Last `lines` lines of a failed check's job log, or undefined when not available. */
	failedLogTail(cwd: string, check: FailedCheck, lines: number): Promise<string | undefined>;
	/** How many commits `head` is behind `base` (both shas), or undefined when unknown. */
	behindBy(cwd: string, baseSha: string, headSha: string): Promise<number | undefined>;
	/** Issue intake: open issues of `repo` ("[host/]owner/repo"), filtered by label / assignee. */
	listIssues?(cwd: string, repo: string, filter: IssueFilter): Promise<GhIssue[]>;
	/** Issue intake: open same-repository PRs of `repo`, with the issues they close. */
	openPrs?(cwd: string, repo: string): Promise<GhOpenPr[]>;
	/** Review threads and the latest review of each reviewer on an open PR. */
	reviewFeedback(cwd: string, pr: { number: number; url: string }): Promise<ReviewFeedback>;
	/** Merge PR `number` only if its head is still `headSha` (`gh pr merge --match-head-commit`). */
	mergePr(cwd: string, number: number, headSha: string, method: MergeMethod): Promise<void>;
}

export type MergeMethod = "squash" | "merge" | "rebase";

export interface GhReviewComment {
	id: string;
	author: string;
	/** Authored by a GitHub App / bot account. */
	isBot: boolean;
	body: string;
	url?: string;
}

export interface GhReviewThread {
	id: string;
	resolved: boolean;
	path?: string;
	line?: number;
	comments: GhReviewComment[];
}

export interface GhReview {
	id: string;
	author: string;
	isBot: boolean;
	/** APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | PENDING */
	state: string;
	body: string;
	url?: string;
	/** Commit the review was submitted on. */
	commit?: string;
}

export interface ReviewFeedback {
	threads: GhReviewThread[];
	/** The latest review of each reviewer (GitHub's latestReviews). */
	reviews: GhReview[];
}

/** The fields of `gh issue list --json` intake reads. */
export interface GhIssue {
	number: number;
	title: string;
	body?: string;
	url: string;
	state?: string;
	labels?: Array<{ name: string }>;
	assignees?: Array<{ login: string }>;
}

export interface GhOpenPr {
	number: number;
	url: string;
	body?: string;
	isCrossRepository?: boolean;
	closingIssuesReferences?: Array<{ number: number; url?: string }>;
}

export interface IssueFilter {
	/** Only issues with this label. */
	label?: string;
	/** A login or "@me" (passed to gh as --assignee). "*" and "none" are filtered by the caller. */
	assignee?: string;
	limit: number;
}

export const ISSUE_FIELDS = "number,title,body,url,state,labels,assignees";
export const OPEN_PR_FIELDS = "number,url,body,isCrossRepository,closingIssuesReferences";

// ---- mapping (pure) -------------------------------------------------------------------------

export type CheckStatus = "passed" | "failed" | "cancelled" | "pending" | "skipped" | "unknown";

export interface FailedCheck {
	name: string;
	status: "failed" | "cancelled";
	url?: string;
}

/** (status, conclusion) of one rollup node → check status; failure-class conclusions win (AO). */
export function checkStatus(c: GhCheck): CheckStatus {
	const up = (s?: string) => (s ?? "").trim().toUpperCase();
	if (c.__typename === "StatusContext" || (c.context !== undefined && c.name === undefined)) {
		switch (up(c.state)) {
			case "SUCCESS":
				return "passed";
			case "FAILURE":
			case "ERROR":
				return "failed";
			case "PENDING":
			case "EXPECTED":
				return "pending";
			default:
				return "unknown";
		}
	}
	switch (up(c.conclusion)) {
		case "SUCCESS":
		case "NEUTRAL":
			return "passed";
		case "FAILURE":
		case "TIMED_OUT":
		case "ACTION_REQUIRED":
		case "STARTUP_FAILURE":
			return "failed";
		case "CANCELLED":
			return "cancelled";
		case "SKIPPED":
		case "STALE":
			return "skipped";
	}
	switch (up(c.status)) {
		case "QUEUED":
		case "PENDING":
		case "REQUESTED":
		case "WAITING":
		case "IN_PROGRESS":
			return "pending";
		case "COMPLETED":
			return "passed";
	}
	return "unknown";
}

export function checkName(c: GhCheck): string {
	const n = (c.name ?? c.context ?? "").trim();
	return n || "unnamed check";
}

/** Roll-up of all checks: any failure → failing, else any pending → pending, else passing; none → "none". */
export function ciState(checks: GhCheck[] | undefined): CiState {
	if (!checks?.length) return "none";
	let pending = false;
	let passing = false;
	for (const c of checks) {
		const s = checkStatus(c);
		if (s === "failed" || s === "cancelled") return "failing";
		if (s === "pending") pending = true;
		if (s === "passed") passing = true;
	}
	if (pending) return "pending";
	return passing ? "passing" : "none";
}

export function failedChecks(checks: GhCheck[] | undefined): FailedCheck[] {
	const out: FailedCheck[] = [];
	for (const c of checks ?? []) {
		const s = checkStatus(c);
		if (s === "failed" || s === "cancelled") out.push({ name: checkName(c), status: s, url: c.detailsUrl || c.targetUrl || undefined });
	}
	return out;
}

/** DIRTY / CONFLICTING → conflicting; MERGEABLE → mergeable; anything else (UNKNOWN while GitHub recomputes) → unknown. */
export function mergeability(pr: Pick<GhPr, "mergeable" | "mergeStateStatus">): Mergeability {
	const state = (pr.mergeStateStatus ?? "").toUpperCase();
	const m = (pr.mergeable ?? "").toUpperCase();
	if (state === "DIRTY" || m === "CONFLICTING") return "conflicting";
	if (m === "MERGEABLE") return "mergeable";
	return "unknown";
}

export function reviewDecision(s: string | undefined): ReviewDecision {
	switch ((s ?? "").toUpperCase()) {
		case "APPROVED":
			return "approved";
		case "CHANGES_REQUESTED":
			return "changes_requested";
		case "REVIEW_REQUIRED":
			return "review_required";
		default:
			return "none";
	}
}

export function prState(pr: Pick<GhPr, "state">): PullRequestInfo["state"] {
	const s = pr.state.toUpperCase();
	return s === "MERGED" ? "merged" : s === "CLOSED" ? "closed" : "open";
}

/** The PR to track for a branch: an open one first, else the newest. */
export function pickPr(prs: GhPr[]): GhPr | undefined {
	return prs.find((p) => prState(p) === "open") ?? [...prs].sort((a, b) => b.number - a.number)[0];
}

/** Map a gh PR to the persisted record. `behindBy` comes from a separate comparison (may be unknown). */
export function toPrInfo(pr: GhPr, behindBy: number | undefined, now = Date.now()): PullRequestInfo {
	const merge = mergeability(pr);
	const behindState = (pr.mergeStateStatus ?? "").toUpperCase() === "BEHIND";
	return {
		number: pr.number,
		url: pr.url,
		title: pr.title,
		state: prState(pr),
		draft: !!pr.isDraft,
		headSha: pr.headRefOid ?? "",
		baseBranch: pr.baseRefName,
		ci: ciState(pr.statusCheckRollup),
		mergeable: merge,
		behindBase: merge !== "conflicting" && (behindState || (behindBy ?? 0) > 0),
		reviewDecision: reviewDecision(pr.reviewDecision),
		observedAt: now,
	};
}

/** Last n non-empty-trailing lines; gh's "job\tstep\ttimestamp text" prefixes are dropped. */
export function tailLines(log: string, n: number): string {
	const lines = log
		.replace(/\r\n/g, "\n")
		.trim()
		.split("\n")
		.map((l) => {
			const parts = l.split("\t");
			return parts.length >= 3 ? parts.slice(2).join("\t") : l;
		});
	return lines.slice(-n).join("\n");
}

/** Run and job ids from a GitHub Actions check URL (…/actions/runs/<run>/job/<job>). */
export function actionsIds(url: string | undefined): { run?: string; job?: string } {
	const m = /\/actions\/runs\/(\d+)(?:\/(?:job|jobs)\/(\d+))?/.exec(url ?? "");
	return m ? { run: m[1], job: m[2] } : {};
}

/** owner/name/number from a PR url (https://<host>/<owner>/<name>/pull/<n>). */
export function prRef(url: string): { owner: string; name: string; number: number } | undefined {
	const m = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
	return m ? { owner: m[1], name: m[2], number: Number(m[3]) } : undefined;
}

const COMMENT_FIELDS = "pageInfo{hasNextPage endCursor} nodes{id body url author{login __typename}}";

/** One page of review threads (with their first 100 comments) and each reviewer's latest review, as in AO's GitHub observer. */
export const REVIEW_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){
latestReviews(first:100){nodes{id state url body commit{oid} author{login __typename}}}
reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved path line comments(first:100){${COMMENT_FIELDS}}}}
}}}`;

/** The next page of one thread's comments. */
export const THREAD_COMMENTS_QUERY = `query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$after){${COMMENT_FIELDS}}}}}`;

/** Pages read per PR (threads) and per thread (comments) before giving up as incomplete. */
export const REVIEW_MAX_PAGES = 10;

// biome-ignore lint: untyped GraphQL JSON
type Json = any;

const isBot = (author: Json) => String(author?.__typename ?? "").toLowerCase() === "bot";

/** Map the REVIEW_QUERY response. */
export function parseReviewFeedback(json: Json): ReviewFeedback {
	const pr = json?.data?.repository?.pullRequest;
	if (!pr) throw new GhError("other", "gh api graphql: pull request not found");
	const nodes = (x: Json): Json[] => (Array.isArray(x?.nodes) ? x.nodes.filter(Boolean) : []);
	return {
		reviews: nodes(pr.latestReviews).map((r) => ({
			id: String(r.id ?? ""),
			author: String(r.author?.login ?? ""),
			isBot: isBot(r.author),
			state: String(r.state ?? "").toUpperCase(),
			body: String(r.body ?? ""),
			url: r.url || undefined,
			commit: r.commit?.oid || undefined,
		})),
		threads: nodes(pr.reviewThreads).map((t) => ({
			id: String(t.id ?? ""),
			resolved: !!t.isResolved,
			path: t.path || undefined,
			line: typeof t.line === "number" ? t.line : undefined,
			comments: parseComments(t.comments),
		})),
	};
}

function parseComments(x: Json): GhReviewComment[] {
	return (Array.isArray(x?.nodes) ? x.nodes.filter(Boolean) : []).map((c: Json) => ({
		id: String(c.id ?? ""),
		author: String(c.author?.login ?? ""),
		isBot: isBot(c.author),
		body: String(c.body ?? ""),
		url: c.url || undefined,
	}));
}

/** The next cursor of a GraphQL connection, or undefined on its last page. */
function nextCursor(conn: Json): string | undefined {
	return conn?.pageInfo?.hasNextPage && conn.pageInfo.endCursor ? String(conn.pageInfo.endCursor) : undefined;
}

// ---- the real client --------------------------------------------------------------------------

const TIMEOUT_MS = 30_000;

function classify(stderr: string, code: number | string | undefined): GhError {
	const text = stderr.trim() || `gh exited with ${code}`;
	if (code === "ENOENT") return new GhError("missing", "gh is not installed (not found on PATH)");
	if (/rate limit|secondary rate|abuse detection|HTTP 403.*limit|HTTP 429/i.test(text)) return new GhError("rate_limit", text);
	if (/gh auth login|not logged in|authentication|HTTP 401|GH_TOKEN/i.test(text)) return new GhError("auth", text);
	if (/known GitHub host|not a git repository|no git remotes/i.test(text)) return new GhError("no_repo", text);
	return new GhError("other", text);
}

export function runGh(cwd: string, args: string[]): Promise<string> {
	return new Promise((res, rej) => {
		execFile(
			"gh",
			args,
			{ cwd, timeout: TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" } },
			(err, stdout, stderr) => {
				if (err) rej(classify(String(stderr ?? ""), (err as NodeJS.ErrnoException).code ?? undefined));
				else res(String(stdout));
			},
		);
	});
}

export class CliGhClient implements GhClient {
	private readonly run: (cwd: string, args: string[]) => Promise<string>;

	constructor(run: (cwd: string, args: string[]) => Promise<string> = runGh) {
		this.run = run;
	}

	async check(cwd: string): Promise<void> {
		await this.run(cwd, ["--version"]);
		try {
			await this.run(cwd, ["auth", "status"]);
		} catch (err) {
			if (err instanceof GhError && err.kind !== "missing") throw new GhError("auth", `gh is not authenticated (run \`gh auth login\`): ${err.message}`);
			throw err;
		}
	}

	async prsForBranch(cwd: string, branch: string): Promise<GhPr[]> {
		const out = await this.run(cwd, ["pr", "list", "--head", branch, "--state", "all", "--limit", "10", "--json", PR_FIELDS]);
		const prs = JSON.parse(out || "[]") as GhPr[];
		// `--head` matches the branch name in any fork. Only a PR from this repository's own branch is the
		// worker's: a fork can open a PR with the same (predictable) head name, and its title and CI logs
		// must never reach the worker as orchestrator feedback.
		return prs.filter((p) => p.isCrossRepository === false && p.headRefName === branch);
	}

	async failedLogTail(cwd: string, check: FailedCheck, lines: number): Promise<string | undefined> {
		const { run, job } = actionsIds(check.url);
		if (!run && !job) return undefined;
		try {
			const out = await this.run(cwd, job ? ["run", "view", "--job", job, "--log-failed"] : ["run", "view", run!, "--log-failed"]);
			return tailLines(out, lines) || undefined;
		} catch (err) {
			if (err instanceof GhError && err.kind !== "other") throw err;
			return `<log fetch failed: ${(err as Error).message.split("\n")[0]}>`;
		}
	}

	async listIssues(cwd: string, repo: string, filter: IssueFilter): Promise<GhIssue[]> {
		// oldest first, so issues past the first `limit` are reached once older ones are taken
		const args = ["issue", "list", "-R", repo, "--state", "open", "--search=sort:created-asc", "--limit", String(filter.limit), "--json", ISSUE_FIELDS];
		if (filter.label) args.push(`--label=${filter.label}`);
		if (filter.assignee && filter.assignee !== "*" && filter.assignee.toLowerCase() !== "none") args.push(`--assignee=${filter.assignee}`);
		return JSON.parse((await this.run(cwd, args)) || "[]") as GhIssue[];
	}

	async openPrs(cwd: string, repo: string): Promise<GhOpenPr[]> {
		const out = await this.run(cwd, ["pr", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", OPEN_PR_FIELDS]);
		return (JSON.parse(out || "[]") as GhOpenPr[]).filter((p) => p.isCrossRepository === false);
	}

	async reviewFeedback(cwd: string, pr: { number: number; url: string }): Promise<ReviewFeedback> {
		const ref = prRef(pr.url);
		if (!ref) throw new GhError("other", `cannot read review threads: unexpected PR url ${pr.url}`);
		const graphql = async (query: string, vars: string[]) => JSON.parse((await this.run(cwd, ["api", "graphql", "-f", `query=${query}`, ...vars])) || "{}");
		const fb: ReviewFeedback = { threads: [], reviews: [] };
		/** Threads whose comments continue on a further page. */
		const more: Array<{ thread: GhReviewThread; after: string }> = [];
		let after: string | undefined;
		for (let page = 0; ; page++) {
			if (page === REVIEW_MAX_PAGES) throw new GhError("other", `more than ${REVIEW_MAX_PAGES * 100} review threads`);
			const vars = ["-f", `owner=${ref.owner}`, "-f", `name=${ref.name}`, "-F", `number=${ref.number}`, ...(after ? ["-f", `after=${after}`] : [])];
			const json = await graphql(REVIEW_QUERY, vars);
			const part = parseReviewFeedback(json);
			if (page === 0) fb.reviews = part.reviews;
			const raw = json.data.repository.pullRequest.reviewThreads;
			part.threads.forEach((t, i) => {
				const c = nextCursor(raw?.nodes?.filter(Boolean)[i]?.comments);
				if (c) more.push({ thread: t, after: c });
			});
			fb.threads.push(...part.threads);
			after = nextCursor(raw);
			if (!after) break;
		}
		for (const m of more) {
			let c: string | undefined = m.after;
			for (let page = 0; c; page++) {
				if (page === REVIEW_MAX_PAGES) throw new GhError("other", `more than ${(REVIEW_MAX_PAGES + 1) * 100} comments in review thread ${m.thread.id}`);
				const conn = (await graphql(THREAD_COMMENTS_QUERY, ["-f", `id=${m.thread.id}`, "-f", `after=${c}`]))?.data?.node?.comments;
				m.thread.comments.push(...parseComments(conn));
				c = nextCursor(conn);
			}
		}
		return fb;
	}

	async mergePr(cwd: string, number: number, headSha: string, method: MergeMethod): Promise<void> {
		if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(headSha)) throw new GhError("other", `refusing to merge: invalid head sha "${headSha}"`);
		await this.run(cwd, ["pr", "merge", String(number), `--${method}`, "--match-head-commit", headSha]);
	}

	async behindBy(cwd: string, baseSha: string, headSha: string): Promise<number | undefined> {
		try {
			const out = await this.run(cwd, ["api", `repos/{owner}/{repo}/compare/${baseSha}...${headSha}`, "--jq", ".behind_by"]);
			const n = Number(out.trim());
			return Number.isFinite(n) ? n : undefined;
		} catch (err) {
			if (err instanceof GhError && err.kind !== "other") throw err;
			return undefined;
		}
	}
}
