/**
 * Backoff for an automatic action that keeps failing (a rollover): retried after 1, 2, 4 minutes, then
 * no more automatic attempts until a manual retry. The human is told once per change of state (first
 * failure, giving up), not on every attempt.
 */

import type { RetryState } from "../types.ts";

export type { RetryState };

export const RETRY_BASE_MS = 60_000;
/** Failed attempts after which automatic retries stop. */
export const RETRY_MAX_FAILURES = 4;

/** May an automatic attempt run now? */
export function mayRetry(s: RetryState | undefined, now: number): boolean {
	return !s || (!s.gaveUp && (s.retryAt ?? 0) <= now);
}

/** The state after one more failure. */
export function failed(s: RetryState | undefined, error: string, now: number): RetryState {
	const failures = (s?.failures ?? 0) + 1;
	if (failures >= RETRY_MAX_FAILURES) return { failures, gaveUp: true, error };
	return { failures, retryAt: now + RETRY_BASE_MS * 2 ** (failures - 1), error };
}

/**
 * The notice for a failure, only when the state changed: the first failure (retrying with backoff) and
 * the last one (retries stopped). `what` names the action ("rollover of w-1"), `manual` the retry command.
 */
export function failureNotice(next: RetryState, what: string, manual: string, now: number): string | undefined {
	if (next.gaveUp) return `orchestrator: ${what} failed ${next.failures} times (${next.error}); automatic retries stopped. ${manual} retries it`;
	if (next.failures === 1)
		return `orchestrator: ${what} failed (${next.error}); retrying in ${Math.round(((next.retryAt ?? now) - now) / 60_000)} min, at most ${RETRY_MAX_FAILURES - 1} more times`;
	return undefined;
}
