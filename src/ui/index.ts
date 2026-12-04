/**
 * UI mount point: dashboard widget, status-line entry, session-view overlay and its entry points.
 *
 * Contract: src/index.ts calls mountUi(pi, orchestrator) once from the extension factory. Nothing is
 * started here: listeners and timers begin in session_start and end in session_shutdown.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Orchestrator } from "../types.ts";
import { Dashboard, liveWorkers } from "./dashboard.ts";
import { workerCount } from "./format.ts";
import { registerKeys } from "./keys.ts";
import { SessionView } from "./session-view.ts";

export const WIDGET_KEY = "orchestrator-dashboard";
export const STATUS_KEY = "orchestrator";

export function mountUi(pi: ExtensionAPI, orch: Orchestrator): void {
	let ctx: ExtensionContext | undefined;
	let unsubscribe: (() => void) | undefined;
	let widgetShown = false;
	let view: { component: SessionView; close: () => void } | undefined;

	/** Show/hide the dashboard and update the status line to match orchestrator state. */
	const sync = () => {
		if (!ctx?.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, orch.active ? `orchestrator · ${workerCount(liveWorkers(orch).length)}` : undefined);
		const want = ctx.mode === "tui" && orch.active;
		if (want && !widgetShown) {
			ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => new Dashboard(orch, theme, () => tui.requestRender()), {
				placement: "belowEditor",
			});
			widgetShown = true;
		} else if (!want && widgetShown) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			widgetShown = false;
		}
	};

	const cleanup = () => {
		view?.close();
		view = undefined;
		unsubscribe?.();
		unsubscribe = undefined;
		if (ctx?.hasUI) {
			if (widgetShown) ctx.ui.setWidget(WIDGET_KEY, undefined);
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}
		widgetShown = false;
		ctx = undefined;
	};

	/** Open the full-screen session view for worker `id` (no-op outside the TUI or if one is open). */
	const openView = async (c: ExtensionContext, id: string) => {
		if (c.mode !== "tui" || view) return;
		let notice: { text: string; level: "info" | "warning" | "error" } | undefined;
		await c.ui.custom<void>(
			(tui, theme, _keys, done) => {
				let closed = false;
				const close = () => {
					if (closed) return;
					closed = true;
					component.dispose();
					view = undefined;
					done();
				};
				const component = new SessionView(orch, id, theme, {
					rows: () => tui.terminal.rows,
					requestRender: () => tui.requestRender(),
					close: (text, level = "info") => {
						if (text) notice = { text, level };
						close();
					},
				});
				view = { component, close };
				return component;
			},
			{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" } },
		);
		if (notice && c.hasUI) c.ui.notify(notice.text, notice.level);
	};

	registerKeys(pi, orch, openView);

	pi.on("session_start", (_event, c) => {
		cleanup();
		if (!c.hasUI) return;
		ctx = c;
		unsubscribe = orch.onChange((e) => {
			if (e.type === "sessions") sync();
		});
		sync();
	});

	pi.on("session_shutdown", () => cleanup());
}
