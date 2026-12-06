/**
 * Session view: a full-screen overlay showing one worker — header, scrollable live transcript, input line.
 *
 * Registered shortcuts do not fire while this has focus, so every key is handled in handleInput.
 */
import {
	Input,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Focusable,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { Orchestrator, OrchestratorChange, QueuedMessage, TranscriptItem } from "../types.ts";
import { contextText, sanitize, statusText, type UiTheme } from "./format.ts";

const HEADER_LINES = 3; // title, branch/worktree, rule
const FOOTER_LINES = 3; // rule, input, help/message
const TOOL_MAX_LINES = 6;

export const HELP =
	"enter send · esc back · ↑↓ pgup/pgdn wheel scroll · end bottom · ctrl+c abort turn · ctrl+x kill · alt/ctrl+1-9 switch";

/** Who a queued message is from, as shown in its label. */
function senderLabel(m: QueuedMessage): string {
	if (m.from === "user") return "";
	return ` from ${m.fromId ?? m.from}`;
}

/**
 * The queued-messages block shown above the input line, one line per message (oldest first), like pi's
 * "Follow-up: …" lines. At most `max` lines: when there are more messages the last line counts the rest.
 */
export function renderQueued(theme: UiTheme, queued: readonly QueuedMessage[], width: number, max: number): string[] {
	if (!queued.length || max < 1) return [];
	const line = (m: QueuedMessage) => {
		const label = `queued${senderLabel(m)}: `;
		const body = sanitize(m.text).replace(/\s*\n\s*/g, " ⏎ ").trim();
		return truncateToWidth(theme.fg("dim", `${label}${body}`), width);
	};
	if (queued.length <= max) return queued.map(line);
	const shown = queued.slice(0, max - 1).map(line);
	shown.push(truncateToWidth(theme.fg("dim", `… ${queued.length - (max - 1)} more queued`), width));
	return shown;
}

export interface SessionViewHost {
	/** Terminal height in rows. */
	rows(): number;
	requestRender(): void;
	/** Close the view; `message` is shown as a notification afterwards. */
	close(message?: string, level?: "info" | "warning" | "error"): void;
}

/** Wrap one transcript item into display lines (no trailing blank line). */
export function renderItem(theme: UiTheme, item: TranscriptItem, width: number): string[] {
	const text = sanitize(item.text ?? "") + (item.streaming ? " ▍" : "");
	const wrap = (s: string, w: number) => s.split("\n").flatMap((l) => (l ? wrapTextWithAnsi(l, Math.max(1, w)) : [""]));
	switch (item.role) {
		case "user": {
			const body = wrap(text, width - 2);
			return body.map((l, i) => (i === 0 ? theme.fg("accent", "› ") : "  ") + theme.fg("text", l));
		}
		case "tool": {
			const head = theme.fg(item.isError ? "error" : "toolTitle", `⚙ ${item.toolName ?? "tool"}`);
			const body = text.trim() ? wrap(text, width - 2) : [];
			const shown = body.slice(0, TOOL_MAX_LINES).map((l) => "  " + theme.fg(item.isError ? "error" : "dim", l));
			if (body.length > TOOL_MAX_LINES) shown.push("  " + theme.fg("dim", `… ${body.length - TOOL_MAX_LINES} more lines`));
			return [head, ...shown];
		}
		case "system":
			return wrap(text, width).map((l) => theme.fg("muted", l));
		default:
			return wrap(text, width);
	}
}

/**
 * Unsent input per worker, kept across view switches and close/reopen (a new SessionView is built each time
 * the view opens), so text typed for a worker, or queued messages ctrl+c moved back, are never sent to
 * another worker or lost when the view closes. Keyed by orchestrator so separate instances never mix.
 */
const drafts = new WeakMap<Orchestrator, Map<string, string>>();
function draftsOf(orch: Orchestrator): Map<string, string> {
	let m = drafts.get(orch);
	if (!m) drafts.set(orch, (m = new Map()));
	return m;
}

export class SessionView implements Focusable {
	private readonly input = new Input({ prompt: "> " });
	/** Lines scrolled up from the bottom; 0 = follow live output. */
	private scroll = 0;
	/** Transcript length at the last render, to keep a scrolled-up view still while output grows. */
	private lastTotal: number | undefined;
	private message: { text: string; color: "error" | "warning" | "muted" } | undefined;
	private confirmKill = false;
	private cache: { width: number; lines: string[] } | undefined;
	private lastBodyHeight = 10;
	private unsubscribe: (() => void) | undefined;
	private _focused = false;
	private readonly orch: Orchestrator;
	private id: string;
	private readonly theme: UiTheme;
	private readonly host: SessionViewHost;

	constructor(orch: Orchestrator, id: string, theme: UiTheme, host: SessionViewHost) {
		this.orch = orch;
		this.id = id;
		this.theme = theme;
		this.host = host;
		this.input.onSubmit = (value) => this.submit(value);
		this.unsubscribe = orch.onChange((e) => this.onChange(e));
		this.orch.markViewed(id);
		this.loadDraft();
	}

	private saveDraft(): void {
		const value = this.input.getValue();
		if (value.trim()) draftsOf(this.orch).set(this.id, value);
		else draftsOf(this.orch).delete(this.id);
	}

	private loadDraft(): void {
		this.input.setValue(draftsOf(this.orch).get(this.id) ?? "");
	}

	get focused(): boolean {
		return this._focused;
	}
	set focused(v: boolean) {
		this._focused = v;
		this.input.focused = v;
	}

	get sessionId(): string {
		return this.id;
	}

	private onChange(e: OrchestratorChange): void {
		if (e.id !== undefined && e.id !== this.id) return;
		if (e.type === "transcript") this.cache = undefined;
		// Keep the open session marked as viewed (guarded so markViewed's own event does not loop).
		if ((this.orch.get(this.id)?.unread ?? 0) > 0) this.orch.markViewed(this.id);
		this.host.requestRender();
	}

	/** Switch the view to another worker (ctrl/alt+N inside the view). */
	switchTo(n: number): void {
		const rec = this.orch.byIndex(n);
		if (!rec) {
			this.flash(`no worker in slot ${n}`, "warning");
			return;
		}
		this.saveDraft();
		this.id = rec.id;
		this.loadDraft();
		this.scroll = 0;
		this.lastTotal = undefined;
		this.cache = undefined;
		this.confirmKill = false;
		this.message = undefined;
		this.orch.markViewed(rec.id);
	}

	private flash(text: string, color: "error" | "warning" | "muted" = "muted"): void {
		this.message = { text, color };
		this.host.requestRender();
	}

	private submit(value: string): void {
		const text = value.trim();
		if (!text) return;
		this.input.setValue("");
		this.scroll = 0;
		const id = this.id;
		this.orch.sendFromUser(id, text).catch((err: unknown) => {
			this.flash(`send failed: ${err instanceof Error ? err.message : String(err)}`, "error");
		});
	}

	/**
	 * ctrl+c: like pi's escape, take the queued messages back into the input line, then abort the turn.
	 * The queue is taken synchronously, before the abort is awaited, so the messages are in the input
	 * whatever the view does next (switch, close) and nothing queued runs after the abort unseen.
	 */
	private abortTurn(): void {
		const id = this.id;
		const restored = this.orch.takeQueued(id);
		const note = restored.length
			? ` · ${restored.length} queued message${restored.length === 1 ? "" : "s"} moved back to the input`
			: "";
		if (restored.length) {
			const text = restored
				.map((m) => (m.from === "user" ? m.text : `[from ${m.fromId ?? m.from}] ${m.text}`))
				.join(" ")
				.replace(/\s*\n\s*/g, " ");
			const current = this.input.getValue().trim();
			this.input.setValue(current ? `${text} ${current}` : text);
			this.flash(`aborting${note}`);
		}
		this.orch.abort(id).then(
			() => {
				if (this.id === id) this.flash(`abort requested${note}`);
			},
			(err: unknown) => this.flash(`abort failed: ${err instanceof Error ? err.message : String(err)}`, "error"),
		);
	}

	/** Mouse wheel / trackpad scrolls the transcript (pi routes wheel events to the overlay under the pointer). */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		this.scrollBy(-event.wheelDelta);
		this.host.requestRender();
		return { handled: true, render: true };
	}

	/** Positive = towards older output. */
	private scrollBy(lines: number): void {
		this.scroll = Math.max(0, this.scroll + lines);
	}

	handleInput(data: string): void {
		if (this.confirmKill) {
			this.confirmKill = false;
			if (data === "y" || data === "Y") {
				const id = this.id;
				this.message = { text: `killing ${id}…`, color: "warning" };
				this.orch.kill(id).then(
					(r) =>
						this.host.close(
							`${id} killed; worktree ${r.worktreePreserved ? "kept (uncommitted changes)" : "removed"}, branch kept`,
						),
					(err: unknown) => this.flash(`kill failed: ${err instanceof Error ? err.message : String(err)}`, "error"),
				);
			} else {
				this.message = { text: "kill cancelled", color: "muted" };
			}
			this.host.requestRender();
			return;
		}

		for (let n = 1; n <= 9; n++) {
			if (matchesKey(data, `ctrl+${n}` as "ctrl+1") || matchesKey(data, `alt+${n}` as "alt+1")) {
				this.switchTo(n);
				this.host.requestRender();
				return;
			}
		}

		const page = Math.max(1, this.lastBodyHeight - 1);
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+q")) {
			this.host.close();
			return;
		} else if (matchesKey(data, "ctrl+c")) {
			this.abortTurn();
		} else if (matchesKey(data, "ctrl+x")) {
			this.confirmKill = true;
		} else if (matchesKey(data, "up") || matchesKey(data, "shift+up")) {
			this.scrollBy(1);
		} else if (matchesKey(data, "down") || matchesKey(data, "shift+down")) {
			this.scrollBy(-1);
		} else if (matchesKey(data, "pageUp") || matchesKey(data, "shift+pageUp")) {
			this.scrollBy(page);
		} else if (matchesKey(data, "pageDown") || matchesKey(data, "shift+pageDown")) {
			this.scrollBy(-page);
		} else if (matchesKey(data, "ctrl+home")) {
			this.scroll = Number.MAX_SAFE_INTEGER; // clamped to the top in render
		} else if (matchesKey(data, "ctrl+end")) {
			this.scroll = 0;
		} else if (matchesKey(data, "home") && !this.input.getValue()) {
			this.scroll = Number.MAX_SAFE_INTEGER;
		} else if (matchesKey(data, "end")) {
			// back to the live bottom; the input still moves its cursor to the end
			this.scroll = 0;
			this.input.handleInput(data);
		} else {
			this.message = undefined;
			this.input.handleInput(data);
		}
		this.host.requestRender();
	}

	private transcriptLines(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const lines: string[] = [];
		for (const item of this.orch.transcript(this.id)) {
			if (lines.length) lines.push("");
			lines.push(...renderItem(this.theme, item, width));
		}
		this.cache = { width, lines };
		return lines;
	}

	render(width: number): string[] {
		const t = this.theme;
		const rows = Math.max(HEADER_LINES + FOOTER_LINES + 1, this.host.rows());
		const rec = this.orch.get(this.id);
		const rule = t.fg("border", "─".repeat(width));

		const header = rec
			? [
					`${t.fg("accent", t.bold(`${rec.index || "-"} ${rec.id}`))}  ${t.bold(sanitize(rec.name))}  ${statusText(t, rec.status)}`,
					// context use first: the path may be cut at narrow widths, the percentage should not
					(rec.context ? `${contextText(t, rec, this.orch.rolloverAt)}${t.fg("muted", `${rec.rollovers ? ` · rolled over ${rec.rollovers}×` : ""} · `)}` : "") +
						t.fg("muted", `branch ${rec.branch} · ${rec.worktreePath}`),
				]
			: [t.fg("error", `session ${this.id} no longer exists`), ""];

		const room = rows - HEADER_LINES - FOOTER_LINES;
		// queued messages sit above the input; they never take more than a third of the screen
		const queued = renderQueued(t, this.orch.queued(this.id), width, Math.max(1, Math.floor(room / 3)));
		const bodyHeight = room - queued.length;
		this.lastBodyHeight = bodyHeight;
		const all = this.transcriptLines(width);
		// scrolled up: stay on the same lines while new output arrives below
		if (this.scroll > 0 && this.lastTotal !== undefined && all.length > this.lastTotal) this.scroll += all.length - this.lastTotal;
		this.lastTotal = all.length;
		const maxScroll = Math.max(0, all.length - bodyHeight);
		this.scroll = Math.min(this.scroll, maxScroll);
		const end = all.length - this.scroll;
		const body = all.slice(Math.max(0, end - bodyHeight), end);
		if (body.length === 0) body.push(t.fg("dim", "(no transcript yet)"));
		while (body.length < bodyHeight) body.push("");

		let below = rule;
		if (this.scroll > 0) {
			const label = ` ↓ ${this.scroll} more line${this.scroll === 1 ? "" : "s"} · end jumps to bottom `;
			const fill = Math.max(0, width - 2 - visibleWidth(label));
			below = t.fg("border", "──") + t.fg("warning", label) + t.fg("border", "─".repeat(fill));
		}

		let bottom: string;
		if (this.confirmKill) bottom = t.fg("warning", `kill ${this.id}? worktree removed if clean, branch kept. y = kill, any other key cancels`);
		else if (this.message) bottom = t.fg(this.message.color, this.message.text);
		else bottom = t.fg("dim", HELP);

		const lines = [...header, rule, ...body, below, ...queued, this.input.render(width)[0] ?? "", bottom];
		return lines.map((l) => truncateToWidth(l, width));
	}

	invalidate(): void {
		this.cache = undefined;
		this.input.invalidate?.();
	}

	dispose(): void {
		this.saveDraft();
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}
}
