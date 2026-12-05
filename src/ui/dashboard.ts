/**
 * Dashboard: a belowEditor widget listing live workers top to bottom in a narrow panel at the
 * left edge, one line per worker, like a sidebar session list.
 *
 *   ╭ workers · 3 ─────────────────────────────╮
 *   │ 1 ⠋ fix login bug                done ●2 │
 *   │ 2 ▲ write docs               needs input │
 *   │ 3 ● bump deps                            │
 *   ╰──────────────────────────────────────────╯
 *
 * pi 1.7.0 has no supported way to put a column beside the chat (widgets, header, footer and editor
 * get the full width; overlays draw on top of the chat), so this is the left-aligned list, not a
 * true sidebar.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Orchestrator, SessionRecord } from "../types.ts";
import { reportText, sanitize, statusGlyph, type UiTheme } from "./format.ts";

/** Panel width on wide terminals; narrower terminals use their full width. */
export const PANEL_WIDTH = 44;
/** Below this width the border is dropped and rows use the whole width. */
const MIN_BOXED_WIDTH = 16;
/** Keep the widget from swallowing the screen: at most this many worker rows (incl. "+N more"). */
export const MAX_ROWS = 8;
/** Below this many name columns the report/unread column is dropped. */
const MIN_NAME = 8;
const SPIN_MS = 120;

export const EMPTY_TEXT = "no workers — ask the orchestrator to spawn one";

export function liveWorkers(orch: Orchestrator): SessionRecord[] {
	return orch.list().filter((s) => s.kind === "worker" && !s.terminated);
}

/** Pad/truncate `text` to exactly `width` visible columns. */
function fit(text: string, width: number): string {
	return truncateToWidth(text, Math.max(0, width), "…", true);
}

/** One worker as exactly `w` columns: "slot glyph name …… report ●unread". */
export function renderRow(theme: UiTheme, rec: SessionRecord, w: number, frame: number): string {
	const head = `${theme.bold(String(rec.index))} ${statusGlyph(theme, rec.status, frame)} `;
	const unread = rec.unread > 0 ? theme.fg("accent", `●${rec.unread > 99 ? "99+" : rec.unread}`) : "";
	const report = reportText(theme, rec);
	const name = sanitize(rec.name);
	// Widest tail that still leaves MIN_NAME columns for the name: report + unread, then unread alone.
	for (const tail of [[report, unread].filter(Boolean).join(" "), unread]) {
		if (!tail) continue;
		const nameW = w - visibleWidth(head) - visibleWidth(tail) - 1;
		if (nameW >= MIN_NAME) return head + fit(name, nameW) + " " + tail;
	}
	return fit(head + name, w);
}

/** Pure render: a left-aligned vertical list, capped at MAX_ROWS rows. */
export function renderDashboard(theme: UiTheme, workers: SessionRecord[], width: number, frame = 0): string[] {
	if (width <= 0) return [];
	if (workers.length === 0) return [truncateToWidth(theme.fg("dim", EMPTY_TEXT), width)];

	const shown = workers.length > MAX_ROWS ? workers.slice(0, MAX_ROWS - 1) : workers;
	const hidden = workers.slice(shown.length);
	const more = hidden.length
		? `+${hidden.length} more: ${hidden.map((w) => `${w.index} ${sanitize(w.name)}`).join(" · ")}`
		: "";

	if (width < MIN_BOXED_WIDTH) {
		const lines = shown.map((w) => renderRow(theme, w, width, frame));
		if (more) lines.push(fit(theme.fg("dim", more), width));
		return lines;
	}

	const w = Math.min(width, PANEL_WIDTH);
	const inner = w - 4; // "│ " + content + " │"
	const b = (s: string) => theme.fg("border", s);
	const title = truncateToWidth(` workers · ${workers.length} `, w - 3, "…");
	const lines = [b("╭") + theme.fg("muted", title) + b("─".repeat(Math.max(0, w - 2 - visibleWidth(title))) + "╮")];
	const row = (content: string) => b("│") + " " + content + " " + b("│");
	for (const rec of shown) lines.push(row(renderRow(theme, rec, inner, frame)));
	if (more) lines.push(row(fit(theme.fg("dim", more), inner)));
	lines.push(b("╰" + "─".repeat(w - 2) + "╯"));
	return lines;
}

/** The widget component: re-renders on orchestrator changes and animates the spinner. */
export class Dashboard {
	private frame = 0;
	private timer: ReturnType<typeof setInterval> | undefined;
	private readonly unsubscribe: () => void;
	private readonly orch: Orchestrator;
	private readonly theme: UiTheme;
	private readonly requestRender: () => void;

	constructor(orch: Orchestrator, theme: UiTheme, requestRender: () => void) {
		this.orch = orch;
		this.theme = theme;
		this.requestRender = requestRender;
		this.unsubscribe = orch.onChange((e) => {
			if (e.type !== "sessions") return;
			this.syncTimer();
			this.requestRender();
		});
		this.syncTimer();
	}

	/** Run the spinner timer only while some worker is working. */
	private syncTimer(): void {
		const working = liveWorkers(this.orch).some((w) => w.status === "working");
		if (working && !this.timer) {
			this.timer = setInterval(() => {
				this.frame++;
				this.requestRender();
			}, SPIN_MS);
			this.timer.unref?.();
		} else if (!working && this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	render(width: number): string[] {
		return renderDashboard(this.theme, liveWorkers(this.orch), width, this.frame);
	}

	invalidate(): void {}

	dispose(): void {
		this.unsubscribe();
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}
}
