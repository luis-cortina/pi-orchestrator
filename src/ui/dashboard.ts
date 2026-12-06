/**
 * Dashboard: a belowEditor widget with one small bordered box per live worker.
 *
 *   ╭ 1 ●2 ──────────────╮ ╭ 2 ─────────────────╮
 *   │ fix login bug  #7✓ │ │ write docs         │
 *   │ ⠋ Working     done │ │ ▲ Input needed     │
 *   ╰────────────────────╯ ╰────────────────────╯
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Orchestrator, SessionRecord } from "../types.ts";
import { contextText, prText, reportText, sanitize, statusText, type UiTheme } from "./format.ts";

export const BOX_WIDTH = 24;
const MIN_BOX_WIDTH = 16;
/** Keep the widget from swallowing the screen: at most this many rows of boxes. */
export const MAX_ROWS = 3;
const GAP = " ";
const SPIN_MS = 120;

export const EMPTY_TEXT = "no workers — ask the orchestrator to spawn one";

export function liveWorkers(orch: Orchestrator): SessionRecord[] {
	return orch.list().filter((s) => s.kind === "worker" && !s.terminated);
}

/** Pad/truncate `text` to exactly `width` visible columns. */
function fit(text: string, width: number): string {
	return truncateToWidth(text, Math.max(0, width), "…", true);
}

/** Render one box as 4 lines of exactly `w` columns. `rolloverAt` colours the context percentage. */
export function renderBox(theme: UiTheme, rec: SessionRecord, w: number, frame: number, rolloverAt?: number): string[] {
	const b = (s: string) => theme.fg("border", s);
	const inner = w - 4; // "│ " + content + " │"
	const unread = rec.unread > 0 ? " " + theme.fg("accent", `●${rec.unread > 99 ? "99+" : rec.unread}`) : "";
	const title = ` ${theme.bold(String(rec.index))}${unread} `;
	const shownTitle = truncateToWidth(title, w - 2, "…");
	// context use sits in the top border, right-aligned, when there is room: ╭ 1 ───── ctx 42% ╮
	const ctx = contextText(theme, rec, rolloverAt);
	const ctxPart = ctx && w - 2 - visibleWidth(shownTitle) - visibleWidth(ctx) - 2 >= 1 ? ` ${ctx} ` : "";
	const dashes = Math.max(0, w - 2 - visibleWidth(shownTitle) - visibleWidth(ctxPart));
	const top = b("╭") + shownTitle + b("─".repeat(dashes)) + ctxPart + b("╮");

	const pr = prText(theme, rec);
	const prW = visibleWidth(pr);
	const name = pr && inner - prW >= 6 ? fit(sanitize(rec.name), inner - prW - 1) + " " + pr : fit(sanitize(rec.name), inner);

	const status = statusText(theme, rec.status, frame);
	const report = reportText(theme, rec);
	const gap = inner - visibleWidth(status) - visibleWidth(report);
	const statusLine = report && gap >= 1 ? status + " ".repeat(gap) + report : fit(status, inner);

	return [
		top,
		b("│") + " " + name + " " + b("│"),
		b("│") + " " + fit(statusLine, inner) + " " + b("│"),
		b("╰" + "─".repeat(w - 2) + "╯"),
	];
}

/** Pure render: boxes laid out left-to-right, wrapping to as many rows as needed. */
export function renderDashboard(theme: UiTheme, workers: SessionRecord[], width: number, frame = 0, rolloverAt?: number): string[] {
	if (width <= 0) return [];
	if (workers.length === 0) return [truncateToWidth(theme.fg("dim", EMPTY_TEXT), width)];
	if (width < 8) {
		// Too narrow for boxes: one compact line per worker.
		return workers.map((w) => truncateToWidth(`${w.index} ${w.name}`, width));
	}
	// Shrink boxes (down to MIN_BOX_WIDTH) so narrow terminals still fit two per row.
	const boxW = Math.min(width, Math.max(MIN_BOX_WIDTH, Math.min(BOX_WIDTH, Math.floor((width - GAP.length) / 2))));
	const perRow = Math.max(1, Math.floor((width + GAP.length) / (boxW + GAP.length)));
	const shown = workers.length > perRow * MAX_ROWS ? workers.slice(0, perRow * MAX_ROWS - 1) : workers;
	const lines: string[] = [];
	for (let i = 0; i < shown.length; i += perRow) {
		const boxes = shown.slice(i, i + perRow).map((w) => renderBox(theme, w, boxW, frame, rolloverAt));
		for (let row = 0; row < 4; row++) lines.push(boxes.map((box) => box[row]).join(GAP));
	}
	const hidden = workers.slice(shown.length);
	if (hidden.length) {
		const more = `+${hidden.length} more: ${hidden.map((w) => `${w.index} ${w.name}`).join(" · ")}  (/agent <n>)`;
		lines.push(truncateToWidth(theme.fg("dim", sanitize(more)), width));
	}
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
		return renderDashboard(this.theme, liveWorkers(this.orch), width, this.frame, this.orch.rolloverAt);
	}

	invalidate(): void {}

	dispose(): void {
		this.unsubscribe();
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}
}
