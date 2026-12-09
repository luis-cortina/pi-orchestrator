import type { FailedCheck, GhCheck, GhClient, GhIssue, GhOpenPr, GhPr, GhReviewThread, IssueFilter, MergeMethod, ReviewFeedback } from "../../src/core/gh.ts";
import { GhError } from "../../src/core/gh.ts";
import type { PrObserver } from "../../src/core/pr-observer.ts";

/** Scriptable GhClient: set `prs[branch]`, `logs[checkName]`, `behind[base..head]`, or an error. */
export class FakeGh implements GhClient {
	prs: Record<string, GhPr[]> = {};
	logs: Record<string, string> = {};
	behind: Record<string, number> = {};
	checkError: GhError | undefined;
	/** Thrown by every data call while set. */
	error: GhError | undefined;
	calls: string[] = [];
	/** Runs inside failedLogTail (e.g. to kill the worker mid-fetch). */
	onLog: (() => void | Promise<void>) | undefined;
	/** Thrown by failedLogTail only. */
	logError: GhError | undefined;
	/** Review threads and latest reviews per PR number. */
	reviews: Record<number, ReviewFeedback> = {};
	/** Thrown by reviewFeedback only (any error, e.g. a bad response). */
	reviewError: Error | undefined;
	/** Runs inside reviewFeedback (e.g. to write a record while the gh call is in flight). */
	onReviews: (() => void | Promise<void>) | undefined;
	/** Merges performed: [number, head, method]; a successful merge marks the PR merged in `prs`. */
	merges: Array<[number, string, MergeMethod]> = [];
	/** Thrown by mergePr (e.g. the head moved). */
	mergeError: GhError | undefined;

	async check(): Promise<void> {
		this.calls.push("check");
		if (this.checkError) throw this.checkError;
	}
	async prsForBranch(_cwd: string, branch: string): Promise<GhPr[]> {
		this.calls.push(`prs ${branch}`);
		if (this.error) throw this.error;
		return structuredClone(this.prs[branch] ?? []);
	}
	async failedLogTail(_cwd: string, check: FailedCheck): Promise<string | undefined> {
		this.calls.push(`log ${check.name}`);
		await this.onLog?.();
		if (this.error) throw this.error;
		if (this.logError) throw this.logError;
		return this.logs[check.name];
	}
	async behindBy(_cwd: string, base: string, head: string): Promise<number | undefined> {
		this.calls.push(`behind ${base}..${head}`);
		if (this.error) throw this.error;
		return this.behind[`${base}..${head}`] ?? 0;
	}
	/** Issue intake: open issues returned by listIssues (filtered by label like gh), open PRs by openPrs. */
	issues: GhIssue[] = [];
	openPrList: GhOpenPr[] = [];
	issueFilters: Array<{ repo: string } & IssueFilter> = [];
	async listIssues(_cwd: string, repo: string, filter: IssueFilter): Promise<GhIssue[]> {
		this.calls.push(`issues ${repo}`);
		this.issueFilters.push({ repo, ...filter });
		if (this.error) throw this.error;
		return structuredClone(this.issues.filter((i) => !filter.label || (i.labels ?? []).some((l) => l.name === filter.label)));
	}
	async openPrs(_cwd: string, repo: string): Promise<GhOpenPr[]> {
		this.calls.push(`openPrs ${repo}`);
		if (this.error) throw this.error;
		return structuredClone(this.openPrList);
	}
	async reviewFeedback(_cwd: string, pr: { number: number; url: string }): Promise<ReviewFeedback> {
		this.calls.push(`reviews ${pr.number}`);
		await this.onReviews?.();
		if (this.error) throw this.error;
		if (this.reviewError) throw this.reviewError;
		return structuredClone(this.reviews[pr.number] ?? { threads: [], reviews: [] });
	}
	async mergePr(_cwd: string, number: number, head: string, method: MergeMethod): Promise<void> {
		this.calls.push(`merge ${number} ${head} ${method}`);
		if (this.error) throw this.error;
		if (this.mergeError) throw this.mergeError;
		for (const list of Object.values(this.prs))
			for (const p of list) {
				if (p.number !== number) continue;
				if (p.headRefOid !== head) throw new GhError("other", "Head branch was modified. Review and try the merge again.");
				p.state = "MERGED";
			}
		this.merges.push([number, head, method]);
	}
	count(prefix: string): number {
		return this.calls.filter((c) => c.startsWith(prefix)).length;
	}
}

export const passing = (name = "test"): GhCheck => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS" });
export const pending = (name = "test"): GhCheck => ({ __typename: "CheckRun", name, status: "IN_PROGRESS", conclusion: "" });
export const failing = (name = "test", run = 100, job = 200): GhCheck => ({
	__typename: "CheckRun",
	name,
	status: "COMPLETED",
	conclusion: "FAILURE",
	detailsUrl: `https://github.com/o/r/actions/runs/${run}/job/${job}`,
});

export function ghPr(over: Partial<GhPr> = {}): GhPr {
	return {
		number: 7,
		url: "https://github.com/o/r/pull/7",
		title: "Add feature",
		state: "OPEN",
		isDraft: false,
		headRefName: "orch/my-project-1",
		headRefOid: "aaaaaaa1111",
		baseRefName: "main",
		baseRefOid: "bbbbbbb2222",
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		reviewDecision: "",
		statusCheckRollup: [pending()],
		isCrossRepository: false,
		...over,
	};
}

/** Manual timer: records scheduled callbacks; `next()` runs the oldest live one and waits for its poll. */
export class ManualClock {
	tasks: Array<{ fn: () => void; ms: number; cancelled: boolean; ran: boolean }> = [];
	schedule = (fn: () => void, ms: number) => {
		const t = { fn, ms, cancelled: false, ran: false };
		this.tasks.push(t);
		return () => {
			t.cancelled = true;
		};
	};
	pending() {
		return this.tasks.filter((t) => !t.cancelled && !t.ran);
	}
	async next(obs: PrObserver): Promise<number> {
		const t = this.pending()[0];
		if (!t) throw new Error("nothing scheduled");
		t.ran = true;
		t.fn();
		await obs.idle();
		return t.ms;
	}
}

/** A review thread with one comment (human unless isBot). */
export function thread(id: string, over: Partial<GhReviewThread> = {}, comment: { id?: string; author?: string; body?: string; isBot?: boolean } = {}): GhReviewThread {
	return {
		id: `T_${id}`,
		resolved: false,
		path: "src/a.ts",
		line: 12,
		comments: [
			{
				id: comment.id ?? `C_${id}`,
				author: comment.author ?? "alice",
				isBot: !!comment.isBot,
				body: comment.body ?? `fix ${id}`,
				url: `https://github.com/o/r/pull/7#discussion_${id}`,
			},
		],
		...over,
	};
}
