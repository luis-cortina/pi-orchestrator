/** Entry points into a worker's session view from the main editor: ctrl+1..9, alt+1..9 and /agent. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, KeyId } from "@earendil-works/pi-tui";
import type { Orchestrator, SessionRecord } from "../types.ts";
import { liveWorkers } from "./dashboard.ts";

export type OpenView = (ctx: ExtensionContext, id: string) => Promise<void>;

/** Resolve "/agent" argument: a slot number or a session id. */
export function resolveTarget(orch: Orchestrator, arg: string): SessionRecord | undefined {
	const a = arg.trim();
	if (/^\d+$/.test(a)) return orch.byIndex(Number(a));
	const rec = orch.get(a);
	return rec && !rec.terminated ? rec : undefined;
}

export function agentCompletions(orch: Orchestrator, prefix: string): AutocompleteItem[] | null {
	const p = prefix.trim();
	const items = liveWorkers(orch)
		.filter((w) => String(w.index).startsWith(p) || w.id.startsWith(p))
		.map((w) => ({ value: /^\d+$/.test(p) ? String(w.index) : w.id, label: `${w.index}  ${w.id}`, description: w.name }));
	return items.length ? items : null;
}

export function registerKeys(pi: ExtensionAPI, orch: Orchestrator, openView: OpenView): void {
	const openSlot = async (ctx: ExtensionContext, n: number) => {
		if (ctx.mode !== "tui") return;
		const rec = orch.byIndex(n);
		if (!rec) {
			ctx.ui.notify(orch.active ? `No worker in slot ${n}` : "Orchestrator mode is off (/orchestrator)", "info");
			return;
		}
		await openView(ctx, rec.id);
	};

	for (let n = 1; n <= 9; n++) {
		for (const mod of ["ctrl", "alt"] as const) {
			pi.registerShortcut(`${mod}+${n}` as KeyId, {
				description: `Open orchestrator worker in slot ${n}`,
				handler: (ctx) => openSlot(ctx, n),
			});
		}
	}

	pi.registerCommand("agent", {
		description: "Open a worker's session view: /agent <slot|id>",
		getArgumentCompletions: (prefix) => agentCompletions(orch, prefix),
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/agent needs the interactive terminal UI", "warning");
				return;
			}
			const arg = args.trim();
			if (!arg) {
				ctx.ui.notify("Usage: /agent <slot|id>", "info");
				return;
			}
			const rec = resolveTarget(orch, arg);
			if (!rec) {
				ctx.ui.notify(`No live worker "${arg}"`, "info");
				return;
			}
			await openView(ctx, rec.id);
		},
	});
}
