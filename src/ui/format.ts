/** Shared presentation helpers for the dashboard and the session view. */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CONTEXT_WARN_POINTS, type DisplayStatus, type ReportKind, type SessionRecord } from "../types.ts";

export { CONTEXT_WARN_POINTS };

/** The slice of pi's Theme the UI uses (lets tests pass a tiny fake). */
export type UiTheme = Pick<Theme, "fg" | "bold">;
type Color = Parameters<Theme["fg"]>[0];

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Labels follow AO's status names (frontend i18n "status.*"). */
const STATUS: Record<DisplayStatus, { label: string; glyph: string; color: Color }> = {
	starting: { label: "Starting", glyph: "◌", color: "muted" },
	working: { label: "Working", glyph: "", color: "accent" },
	needs_input: { label: "Input needed", glyph: "▲", color: "warning" },
	idle: { label: "Idle", glyph: "●", color: "success" },
	stuck: { label: "Stuck", glyph: "!", color: "error" },
	exited: { label: "Exited", glyph: "✕", color: "error" },
	terminated: { label: "Terminated", glyph: "✕", color: "dim" },
};

const REPORT: Record<ReportKind, string> = {
	checkpoint: "checkpoint",
	needs_input: "needs input",
	stuck: "stuck",
	done: "done",
};

export function statusLabel(status: DisplayStatus): string {
	return STATUS[status]?.label ?? status;
}

/** Coloured "glyph Label"; `frame` animates the working spinner. */
export function statusText(theme: UiTheme, status: DisplayStatus, frame = 0): string {
	const s = STATUS[status] ?? { label: status, glyph: "?", color: "muted" as Color };
	const glyph = status === "working" ? SPINNER[frame % SPINNER.length] : s.glyph;
	return theme.fg(s.color, `${glyph} ${s.label}`);
}

export function reportText(theme: UiTheme, rec: SessionRecord): string {
	const r = rec.lastReport;
	if (!r) return "";
	const color: Color = r.kind === "done" ? "success" : r.kind === "checkpoint" ? "muted" : "warning";
	return theme.fg(color, REPORT[r.kind] ?? r.kind);
}

/** Compact PR + CI marker, e.g. "#12✓", "#12✗", "#12…", "#12⚠" (conflict), "#12 merged"; "" without a PR. */
export function prText(theme: UiTheme, rec: SessionRecord): string {
	const pr = rec.pr;
	if (!pr) return "";
	if (pr.state === "merged") return theme.fg("success", `#${pr.number} merged`);
	if (pr.state === "closed") return theme.fg("dim", `#${pr.number} closed`);
	const ci =
		pr.ci === "passing" ? theme.fg("success", "✓") : pr.ci === "failing" ? theme.fg("error", "✗") : pr.ci === "pending" ? theme.fg("muted", "…") : "";
	const conflict = pr.mergeable === "conflicting" ? theme.fg("warning", "⚠") : "";
	const ready = pr.gate?.ready && pr.gate.head === pr.headSha ? theme.fg("success", " ready") : "";
	return theme.fg("accent", `#${pr.number}`) + ci + conflict + reviewMark(theme, pr.autoReview, pr.headSha) + ready;
}

/** Automatic review of the current head: " R…" running, " R✓" approved, " R✗" changes requested, " R!" failed; "" otherwise. */
export function reviewMark(theme: UiTheme, ar: NonNullable<SessionRecord["pr"]>["autoReview"], head: string): string {
	if (!ar || ar.head !== head) return "";
	if (ar.verdict === "approved") return theme.fg("success", " R✓");
	if (ar.verdict === "changes_requested") return theme.fg("warning", " R✗");
	if (ar.verdict === "failed") return theme.fg("error", " R!");
	return theme.fg("muted", " R…");
}

/**
 * "ctx 42%": context window use. Muted normally, warning within CONTEXT_WARN_POINTS of the rollover
 * point, error at or past it. "" when unknown.
 */
export function contextText(theme: UiTheme, rec: Pick<SessionRecord, "context">, rolloverAt?: number): string {
	const c = rec.context;
	if (!c || !(c.window > 0)) return "";
	const text = `ctx ${c.percent}%`;
	if (rolloverAt === undefined) return theme.fg("muted", text);
	if (c.percent >= rolloverAt) return theme.fg("error", text);
	if (c.percent >= rolloverAt - CONTEXT_WARN_POINTS) return theme.fg("warning", text);
	return theme.fg("muted", text);
}

export function workerCount(n: number): string {
	return `${n} worker${n === 1 ? "" : "s"}`;
}

/** Make arbitrary text safe for a single terminal line (no tabs / control chars). */
export function sanitize(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/\t/g, "  ").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}
