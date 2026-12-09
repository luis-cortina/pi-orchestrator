/**
 * PR feedback loop, after AO's SCM observer + lifecycle reactions (observe/scm/observer.go,
 * lifecycle/reactions.go). The extension never opens a PR: the worker does; this observes it and
 * feeds back.
 *
 * Every POLL_MS while the mode is on and this process owns the repo, for each live worker whose
 * branch has been pushed (or which already has a PR), find the PR by head branch with gh, persist
 * it on the session record, and:
 * - tell the orchestrator (inbox, kind "pr") when the PR is first seen, when CI turns green on the
 *   current head, and when it is merged or closed;
 * - CI failing on the current head: send the worker AO's CI message (deduped by check name + head +
 *   status + log tail);
 * - conflicting: AO's merge-conflict message, once, re-armed when the PR is mergeable again;
 * - review feedback: unresolved actionable review comments and changes-requested reviews are sent to
 *   the worker (who, where, url, the quoted text), each comment / review once;
 * - CI, conflict and review nudges share one repair budget per PR (REPAIR_BUDGET, reset when CI turns
 *   green on a new head); when it is spent, nudges stop and the orchestrator gets one [stuck] report;
 * - merge gate: pr.gate is computed for the current head (see merge-gate.ts); the orchestrator is told
 *   once per head when it turns ready, and target.autoMerge (the autoMerge setting) may merge it;
 * - behind base (GitHub's BEHIND merge state, or a compare when behindBaseCompare is on) and not
 *   conflicting: one "update your branch" message per base-branch head.
 *
 * Feedback goes to the worker only when it publishes; for a worker with publish off it is reported to
 * the orchestrator instead. A merged or closed PR is no longer polled unless new commits are pushed to
 * the branch. Only same-repository PRs are considered (never a fork's PR with the same branch name).
 *
 * Nudges are held (not recorded, so they fire later) while the worker is exited, terminated, still
 * starting, or waiting on input; the conflict nudge, like AO's urgent nudge, still reaches a worker
 * waiting on input. gh errors back the poll off (POLL_MS doubling to MAX_BACKOFF_MS); a missing or
 * unauthenticated gh disables the observer with one notice.
 */
import type { PrFeedbackState, PullRequestInfo, SessionRecord } from "../types.ts";
import { type FailedCheck, type GhClient, GhError, type GhPr, failedChecks, mergeability, pickPr, prState, type ReviewFeedback, toPrInfo } from "./gh.ts";
import type { InboxEntry } from "./inbox.ts";
import { type CiPolicy, computeGate, type Gate, newReviewItems, reviewMessage, sameGate } from "./merge-gate.ts";

export const POLL_MS = 30_000;
export const MAX_BACKOFF_MS = 10 * 60_000;
/** Repair nudges (CI, conflict, review) per PR before the loop stops and asks the orchestrator. */
export const REPAIR_BUDGET = 5;
/** @deprecated the CI budget is now the shared REPAIR_BUDGET */
export const CI_NUDGE_BUDGET = REPAIR_BUDGET;
/** Review comment / review ids remembered per PR for dedup. */
const REVIEW_SENT_MAX = 500;
export const LOG_TAIL_LINES = 20;

/** What the observer needs from the manager (the Manager implements it). */
export interface PrObserverTarget {
	readonly active: boolean;
	readonly repoRoot: string;
	isOwner(): boolean;
	/** Live (not terminated) worker records. */
	prWorkers(): SessionRecord[];
	/** May a nudge be delivered now? urgent = also while the worker waits on input. */
	canNudge(id: string, urgent?: boolean): boolean;
	/** Deliver as the orchestrator system: starts a turn when idle, queued as a follow-up when busy. */
	nudge(id: string, text: string): void;
	notifyOrchestrator(entry: InboxEntry): void;
	updatePr(id: string, patch: Pick<SessionRecord, "pr" | "prFeedback">): void;
	/** Sha of origin/<branch> per the local remote-tracking ref (a push from the worktree updates it). */
	remoteBranchSha(branch: string): Promise<string | undefined>;
	/** requireCi / ciGraceSec settings for the merge gate (default: not required, 120 s grace). */
	ciPolicy?(): Omit<CiPolicy, "headSeenAt">;
	/** The automatic-review part of the gate policy for this worker's PR (autoReview setting, round cap). */
	reviewPolicy?(r: SessionRecord): Pick<CiPolicy, "autoReview" | "reviewCapped">;
	/**
	 * After an observation that completed: merge the PR if autoMerge is on and `gate`, the gate this
	 * observation just computed, is ready (never throws).
	 */
	autoMerge?(id: string, gate: Gate): Promise<void>;
}

export interface PrObserverOptions {
	target: PrObserverTarget;
	gh: GhClient;
	/** One-off user-facing notice (disabled observer). */
	notice: (text: string, level: "info" | "warning") => void;
	intervalMs?: number;
	maxBackoffMs?: number;
	/**
	 * Opt-in: also compare base head vs PR head (`gh api .../compare`) to find PRs behind their base.
	 * Off by default: then only GitHub's BEHIND merge state (branch protection requires up-to-date
	 * branches) triggers the behind-base nudge.
	 */
	behindBaseCompare?: boolean;
	now?: () => number;
	/** Timer seam for tests; returns a cancel function. */
	schedule?: (fn: () => void, ms: number) => () => void;
}

const defaultSchedule = (fn: () => void, ms: number) => {
	const t = setTimeout(fn, ms);
	t.unref?.();
	return () => clearTimeout(t);
};

/** AO's prIdentity: `PR #12 "title" (branch → base)`. */
export function prIdentity(pr: Pick<PullRequestInfo, "number" | "title" | "baseBranch">, branch?: string): string {
	let id = `PR #${pr.number}`;
	if (pr.title) id += ` ${JSON.stringify(clean(pr.title))}`;
	if (branch && pr.baseBranch) id += ` (${clean(branch)} → ${clean(pr.baseBranch)})`;
	return id;
}

/** Strip control characters (keeps newlines and tabs) so CI output cannot drive a terminal. */
export function clean(s: string): string {
	// eslint-disable-next-line no-control-regex
	return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function fence(text: string): string {
	let f = "```";
	while (text.includes(f)) f += "`";
	return f;
}

export interface CheckWithLog extends FailedCheck {
	logTail?: string;
}

/** AO's formatCIFailureMessage, with "your PR" replaced by the PR identity and the PR url appended. */
export function ciFailureMessage(ident: string, checks: CheckWithLog[], url: string): string {
	let msg = `CI is failing on ${ident}.\n`;
	for (const ch of checks) {
		msg += `\nFailed: ${clean(ch.name).trim() || "unnamed check"} (${ch.status || "failed"})`;
		if (ch.url) msg += `\nFailure URL: ${clean(ch.url)}`;
		if (ch.logTail) {
			const tail = clean(ch.logTail);
			const n = tail.split("\n").length;
			const f = fence(tail);
			msg += `\n\nLog tail (last ${n} ${n === 1 ? "line" : "lines"}):\n${f}\n${tail}\n${f}`;
		}
		msg += "\n";
	}
	msg += "\nUse the included log tail and failure URL first; fetch full CI logs only if you need additional context. Fix the issues and push again.";
	if (url) msg += `\nPR: ${clean(url)}`;
	return msg;
}

export function conflictMessage(ident: string, url: string): string {
	return `There are merge conflicts on ${ident}. Rebase onto the base branch and resolve them.${url ? `\nPR: ${clean(url)}` : ""}`;
}

export function behindBaseMessage(ident: string, base: string, url: string): string {
	return (
		`${ident} is behind its base branch ${base}. Update your branch from ${base}: fetch origin, then merge origin/${base} into your branch ` +
		`(preferred: it avoids a force push) or rebase onto it, run the tests, and push again. ` +
		`Push without force unless you rebased your own branch.${url ? `\nPR: ${clean(url)}` : ""}`
	);
}

/** The one [stuck] report when the repair budget is spent; `what` = what still needs fixing. */
export function repairBudgetNote(ident: string, url: string, what: string): string {
	return (
		`Repair budget spent on ${ident} (${url}): ${REPAIR_BUDGET} automated fix requests (CI, conflict and review feedback) were sent ` +
		`and ${what}. Automatic nudges for this PR stopped; decide how to proceed.`
	);
}

const ciProbe = (checks: FailedCheck[], head: string) => checks.map((c) => [c.name, head, c.status, c.url ?? ""].join("\0")).join("\x01");
const ciSignature = (checks: CheckWithLog[], head: string) =>
	checks.map((c) => [c.name, head, c.status, c.url ?? "", c.logTail ?? ""].join("\0")).join("\x01");

/** Persisted PR info without the timestamp, for change detection. */
const prKey = (p: PullRequestInfo | undefined) => (p ? JSON.stringify({ ...p, observedAt: 0 }) : "");

export class PrObserver {
	private readonly o: Required<Omit<PrObserverOptions, "schedule" | "now">> & Pick<PrObserverOptions, "schedule" | "now">;
	private running = false;
	private gen = 0;
	private cancel: (() => void) | undefined;
	private checked = false;
	private disabled: string | undefined;
	private failures = 0;
	private lastError: string | undefined;
	private nextDelay = 0;
	/** In-flight tick, so tests (and stop) can await it. */
	private inflight: Promise<void> | undefined;
	/** Called with a worker id after each observation of its PR (the auto reviewer learns about new heads here). */
	private observers = new Set<(id: string) => void>();

	constructor(opts: PrObserverOptions) {
		this.o = { intervalMs: POLL_MS, maxBackoffMs: MAX_BACKOFF_MS, behindBaseCompare: false, ...opts };
	}

	get isRunning(): boolean {
		return this.running;
	}

	/** One-line state for /orchestrator status. */
	status(): string {
		if (this.disabled) return `PR tracking disabled: ${this.disabled}`;
		if (!this.running) return "PR tracking stopped";
		if (this.failures) return `PR tracking backing off (retry in ${Math.round(this.nextDelay / 1000)}s): ${this.lastError ?? "gh error"}`;
		return `PR tracking on (every ${Math.round(this.o.intervalMs / 1000)}s)`;
	}

	/** Start polling (first poll right away). Idempotent. */
	start(): void {
		if (this.running || this.disabled) return;
		this.running = true;
		this.failures = 0;
		const gen = ++this.gen;
		this.arm(gen, 0);
	}

	stop(): void {
		this.running = false;
		this.gen++;
		this.cancel?.();
		this.cancel = undefined;
	}

	/** Subscribe to PR observations: `fn(workerId)` runs after the worker's PR was observed and persisted. */
	subscribe(fn: (id: string) => void): () => void {
		this.observers.add(fn);
		return () => this.observers.delete(fn);
	}

	/** Wait for a poll in progress (tests). */
	async idle(): Promise<void> {
		await this.inflight;
	}

	private arm(gen: number, ms: number): void {
		const schedule = this.o.schedule ?? defaultSchedule;
		this.nextDelay = ms;
		this.cancel = schedule(() => {
			this.inflight = this.tick(gen);
		}, ms);
	}

	/** One poll plus rescheduling / back-off. */
	async tick(gen = this.gen): Promise<void> {
		if (!this.running || gen !== this.gen) return;
		this.cancel = undefined;
		let delay = this.o.intervalMs;
		try {
			if (!this.checked) {
				await this.o.gh.check(this.o.target.repoRoot);
				this.checked = true;
			}
			await this.poll();
			this.failures = 0;
			this.lastError = undefined;
		} catch (err) {
			const kind = err instanceof GhError ? err.kind : "other";
			if (kind === "missing" || kind === "auth" || kind === "no_repo") {
				this.disable(
					kind === "missing"
						? "gh is not installed; install the GitHub CLI to track worker PRs"
						: kind === "auth"
							? "gh is not authenticated; run `gh auth login` to track worker PRs"
							: "this repository has no GitHub remote gh can use",
				);
				return;
			}
			this.failures++;
			this.lastError = (err as Error).message.split("\n")[0].slice(0, 200);
			delay = Math.min(this.o.intervalMs * 2 ** this.failures, this.o.maxBackoffMs);
		}
		if (this.running && gen === this.gen) this.arm(gen, delay);
	}

	private disable(reason: string): void {
		this.stop();
		this.disabled = reason;
		this.o.notice(`PR tracking disabled: ${reason}. Restart pi after fixing it.`, "warning");
	}

	/**
	 * One pass over the workers. Throws on gh errors (the caller backs off); anything else (a delivery
	 * that failed because the worker just exited, say) is contained to that worker.
	 */
	async poll(): Promise<void> {
		const t = this.o.target;
		if (!t.active || !t.isOwner()) return;
		for (const r of t.prWorkers()) {
			const remoteSha = await t.remoteBranchSha(r.branch);
			if (!r.pr && !remoteSha) continue;
			// a merged or closed PR is done: poll again only if new commits were pushed to the branch
			if (r.pr && r.pr.state !== "open" && (!remoteSha || remoteSha === r.pr.headSha)) continue;
			const pr = pickPr(await this.o.gh.prsForBranch(t.repoRoot, r.branch));
			if (!pr) continue;
			let gate: Gate | undefined;
			try {
				gate = await this.observe(r, pr);
			} catch (err) {
				if (err instanceof GhError) throw err;
			} finally {
				for (const fn of this.observers) {
					try {
						fn(r.id);
					} catch {}
				}
			}
			// only after an observation that completed in this poll, with the gate it computed
			if (gate) await t.autoMerge?.(r.id, gate);
		}
	}

	/** Observe one PR; returns the gate it computed when the whole observation completed (open PRs). */
	private async observe(r: SessionRecord, gpr: GhPr): Promise<Gate | undefined> {
		const t = this.o.target;
		const now = this.o.now?.() ?? Date.now();
		const isNew = r.prFeedback?.url !== gpr.url;
		const fb: PrFeedbackState = isNew ? { url: gpr.url } : { ...r.prFeedback! };
		let pr: PullRequestInfo | undefined;
		// whatever happens below (a rate-limited log fetch, a failed delivery), keep what was already
		// done: notes sent and nudges delivered must not be repeated on the next poll
		try {
			// review threads and reviews of an open PR. Unreadable (a gh error, a bad response): the gate says
			// so and stays closed, while CI and conflict feedback go on without a back-off
			let review: ReviewFeedback | undefined;
			if (prState(gpr) === "open") review = await this.o.gh.reviewFeedback(t.repoRoot, gpr).catch(() => undefined);
			// behind base: GitHub's BEHIND merge state (repos that require up-to-date branches); with
			// behindBaseCompare also a compare of base head vs PR head (cached per sha pair)
			let behindBy: number | undefined;
			if (this.o.behindBaseCompare && prState(gpr) === "open" && mergeability(gpr) !== "conflicting" && gpr.baseRefOid && gpr.headRefOid) {
				const key = `${gpr.baseRefOid}..${gpr.headRefOid}`;
				if (fb.behindKey === key) behindBy = fb.behindBy;
				else {
					behindBy = await this.o.gh.behindBy(t.repoRoot, gpr.baseRefOid, gpr.headRefOid);
					if (behindBy !== undefined) {
						fb.behindKey = key;
						fb.behindBy = behindBy;
					}
				}
			}
			// built in full before it is recorded: an error part-way leaves the record as it was
			const next = toPrInfo(gpr, behindBy, now);
			// the automatic reviewer's verdict is written on the record by the reviewer: gate with it (the
			// write re-reads the record, so a verdict written meanwhile is not overwritten)
			if (r.pr?.url === next.url && r.pr.autoReview) next.autoReview = r.pr.autoReview;
			const headSeen = next.headSha && fb.headSeen?.sha !== next.headSha ? { sha: next.headSha, at: now } : fb.headSeen;
			if (next.state === "open") {
				const gate = computeGate(next, gpr, review, now, { ...t.ciPolicy?.(), ...t.reviewPolicy?.(r), headSeenAt: headSeen?.at });
				next.gate = sameGate(gate, r.pr?.gate) ? r.pr!.gate : gate;
			}
			pr = next;
			fb.headSeen = headSeen;
			const ident = prIdentity(pr, r.branch);

			// ---- tell the orchestrator ----------------------------------------------------------
			const notes: string[] = [];
			if (isNew) {
				const facts = pr.state === "open" ? ` (CI ${pr.ci}, ${pr.mergeable}${pr.draft ? ", draft" : ""})` : ` (${pr.state})`;
				notes.push(`${ident} opened: ${pr.url}${facts}`);
			} else if (fb.notifiedState !== pr.state) {
				if (pr.state === "merged") notes.push(`${ident} was merged: ${pr.url}`);
				else if (pr.state === "closed") notes.push(`${ident} was closed without merging: ${pr.url}`);
				else notes.push(`${ident} was reopened: ${pr.url}`);
			}
			fb.notifiedState = pr.state;
			if (pr.state === "open" && pr.ci === "passing" && pr.headSha && fb.greenSha !== pr.headSha) {
				notes.push(`CI is passing on ${ident} at ${pr.headSha.slice(0, 7)}: ${pr.url}`);
				fb.greenSha = pr.headSha;
				// green again: the repair budget starts over for the next failure
				fb.repairs = undefined;
				fb.repairBudgetReported = undefined;
			}
			if (pr.gate?.ready && fb.readySha !== pr.gate.head) {
				notes.push(`${ident} is ready to merge at ${pr.gate.head.slice(0, 7)} (merge gate passed): ${pr.url}`);
				fb.readySha = pr.gate.head;
			}
			if (notes.length) t.notifyOrchestrator({ kind: "pr", from: r.id, name: r.name, text: notes.join("\n"), trigger: true });

			// ---- feed back ------------------------------------------------------------------------
			if (pr.state !== "open") return undefined;
			if (pr.ci === "failing") await this.ciNudge(r, gpr, pr, ident, fb);

			if (pr.mergeable === "conflicting") {
				if (!fb.conflictSent && this.budgetLeft(r, fb, ident, pr.url, "the PR still has merge conflicts") && this.feedback(r, conflictMessage(ident, pr.url), true)) {
					fb.conflictSent = true;
					fb.repairs = (fb.repairs ?? 0) + 1;
				}
			} else if (pr.mergeable === "mergeable") {
				fb.conflictSent = undefined; // re-arm: only a computed "mergeable" proves the conflict is gone
			}

			const baseSha = gpr.baseRefOid;
			if (pr.behindBase && pr.mergeable !== "conflicting" && baseSha && fb.behindBaseSha !== baseSha) {
				if (this.feedback(r, behindBaseMessage(ident, pr.baseBranch ?? "the base branch", pr.url))) fb.behindBaseSha = baseSha;
			}

			if (review) this.reviewNudge(r, review, ident, pr.url, fb);
			return pr.gate;
		} finally {
			const patch: Pick<SessionRecord, "pr" | "prFeedback"> = {};
			if (pr && prKey(pr) !== prKey(r.pr)) patch.pr = pr;
			if (JSON.stringify(fb) !== JSON.stringify(r.prFeedback ?? null)) patch.prFeedback = fb;
			if (patch.pr || patch.prFeedback) t.updatePr(r.id, patch);
		}
	}

	/**
	 * Deliver one piece of PR feedback. A publishing worker gets it (if it can take work now); a worker
	 * with publish off was told not to push, so the orchestrator gets it instead. Returns true when
	 * delivered (and so may be recorded as sent); false = held, try again on a later poll.
	 */
	private feedback(r: SessionRecord, text: string, urgent = false): boolean {
		const t = this.o.target;
		if (!r.publish) {
			t.notifyOrchestrator({
				kind: "pr",
				from: r.id,
				name: r.name,
				text: `${r.id} has publish off, so this PR feedback was not sent to it:\n${text}`,
				trigger: true,
			});
			return true;
		}
		if (!t.canNudge(r.id, urgent)) return false;
		try {
			t.nudge(r.id, text);
			return true;
		} catch {
			return false; // the worker exited or was killed meanwhile: held, not a gh error
		}
	}

	private async ciNudge(r: SessionRecord, gpr: GhPr, pr: PullRequestInfo, ident: string, fb: PrFeedbackState): Promise<void> {
		const t = this.o.target;
		const checks = failedChecks(gpr.statusCheckRollup);
		if (!checks.length) return;
		const probe = ciProbe(checks, pr.headSha);
		if (probe === fb.ciProbe) return; // this exact failure was handled already
		if (!this.budgetLeft(r, fb, ident, pr.url, `CI still fails (${checks.map((c) => c.name).join(", ")})`)) {
			fb.ciProbe = probe;
			return;
		}
		if (r.publish && !t.canNudge(r.id)) return; // held: re-evaluated on a later poll
		const withLogs: CheckWithLog[] = [];
		for (const c of checks) withLogs.push({ ...c, logTail: await this.o.gh.failedLogTail(t.repoRoot, c, LOG_TAIL_LINES) });
		const sig = ciSignature(withLogs, pr.headSha);
		if (sig === fb.ciSig) {
			fb.ciProbe = probe;
			return;
		}
		// the log fetch can take a while: feedback() re-checks the worker can still take work
		if (!this.feedback(r, ciFailureMessage(ident, withLogs, pr.url))) return;
		fb.ciProbe = probe;
		fb.ciSig = sig;
		fb.repairs = (fb.repairs ?? 0) + 1;
	}

	/** Is the PR's repair budget left? When spent: false, and the orchestrator is told once. */
	private budgetLeft(r: SessionRecord, fb: PrFeedbackState, ident: string, url: string, what: string): boolean {
		if ((fb.repairs ?? 0) < REPAIR_BUDGET) return true;
		if (!fb.repairBudgetReported) {
			this.o.target.notifyOrchestrator({ kind: "stuck", from: r.id, name: r.name, text: repairBudgetNote(ident, url, what), trigger: true });
			fb.repairBudgetReported = true;
		}
		return false;
	}

	/** New unresolved review comments and changes-requested reviews: one message, each item sent once. */
	private reviewNudge(r: SessionRecord, review: ReviewFeedback, ident: string, url: string, fb: PrFeedbackState): void {
		const items = newReviewItems(review, fb.reviewSent ?? []);
		const ids = [...items.reviews.map((x) => x.id), ...items.comments.map((x) => x.comment.id)];
		if (!ids.length) return;
		const n = ids.length;
		if (!this.budgetLeft(r, fb, ident, url, `${n} review item${n === 1 ? "" : "s"} still need${n === 1 ? "s" : ""} addressing`)) return;
		if (!this.feedback(r, reviewMessage(ident, items, url))) return; // held: re-evaluated on a later poll
		fb.reviewSent = [...(fb.reviewSent ?? []), ...ids].slice(-REVIEW_SENT_MAX);
		fb.repairs = (fb.repairs ?? 0) + 1;
	}
}
