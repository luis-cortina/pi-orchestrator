/**
 * Session view: a full-screen overlay showing one worker — header, scrollable live transcript, input line.
 *
 * Registered shortcuts do not fire while this has focus, so every key is handled in handleInput.
 */
import { Input, matchesKey, truncateToWidth, wrapTextWithAnsi, type Focusable } from "@earendil-works/pi-tui";
import type { Orchestrator, OrchestratorChange, TranscriptItem } from "../types.ts";
import { sanitize, statusText, type UiTheme } from "./format.ts";

const HEADER_LINES = 3; // title, branch/worktree, rule
const FOOTER_LINES = 3; // rule, input, help/message
const TOOL_MAX_LINES = 6;

export const HELP =
	"enter send · esc back · ↑↓ pgup/pgdn scroll · ctrl+c abort turn · ctrl+x kill · alt/ctrl+1-9 switch";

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

export class SessionView implements Focusable {
	private readonly input = new Input({ prompt: "> " });
	/** Lines scrolled up from the bottom; 0 = follow live output. */
	private scroll = 0;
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
		this.id = rec.id;
		this.scroll = 0;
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
			this.orch.abort(this.id).then(
				() => this.flash("abort requested"),
				(err: unknown) => this.flash(`abort failed: ${err instanceof Error ? err.message : String(err)}`, "error"),
			);
		} else if (matchesKey(data, "ctrl+x")) {
			this.confirmKill = true;
		} else if (matchesKey(data, "up")) {
			this.scroll += 1;
		} else if (matchesKey(data, "down")) {
			this.scroll = Math.max(0, this.scroll - 1);
		} else if (matchesKey(data, "pageUp")) {
			this.scroll += page;
		} else if (matchesKey(data, "pageDown")) {
			this.scroll = Math.max(0, this.scroll - page);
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
					t.fg("muted", `branch ${rec.branch} · ${rec.worktreePath}`),
				]
			: [t.fg("error", `session ${this.id} no longer exists`), ""];

		const bodyHeight = rows - HEADER_LINES - FOOTER_LINES;
		this.lastBodyHeight = bodyHeight;
		const all = this.transcriptLines(width);
		const maxScroll = Math.max(0, all.length - bodyHeight);
		this.scroll = Math.min(this.scroll, maxScroll);
		const end = all.length - this.scroll;
		const body = all.slice(Math.max(0, end - bodyHeight), end);
		if (body.length === 0) body.push(t.fg("dim", "(no transcript yet)"));
		while (body.length < bodyHeight) body.push("");

		let bottom: string;
		if (this.confirmKill) bottom = t.fg("warning", `kill ${this.id}? worktree removed if clean, branch kept. y = kill, any other key cancels`);
		else if (this.message) bottom = t.fg(this.message.color, this.message.text);
		else bottom = t.fg("dim", this.scroll > 0 ? `↑ scrolled ${this.scroll} lines · ${HELP}` : HELP);

		const lines = [...header, rule, ...body, rule, this.input.render(width)[0] ?? "", bottom];
		return lines.map((l) => truncateToWidth(l, width));
	}

	invalidate(): void {
		this.cache = undefined;
		this.input.invalidate?.();
	}

	dispose(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}
}
