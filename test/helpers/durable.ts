/** Durable runtime test kit: a faux model (pi-ai) and a DurableSessionHost over a temp SQLite store. */
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DurableSessionHost, type DurableHostDeps } from "../../src/core/durable-host.ts";
import type { StartOptions, WorkerEvent } from "../../src/core/host.ts";

export const FAUX_MODEL = "faux/faux-1";

// biome-ignore lint: heterogeneous tool definitions
export type AnyTool = ToolDefinition<any, any>;

/** Faux provider "faux" with one model "faux-1" (context window 100k). */
export function fauxModels(responses: FauxResponseStep[] = []) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 4096 }] });
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses(responses);
	return { faux, models };
}

/** A recording orch_report tool plus the template list the store registers. */
export function reportTools() {
	const reports: Array<{ id: string; kind: string; note: string }> = [];
	const make = (id: string): AnyTool[] => [
		{
			name: "orch_report",
			label: "Report",
			description: "Report progress.",
			parameters: Type.Object({ kind: Type.String(), note: Type.String() }),
			async execute(_id: string, p: { kind: string; note: string }) {
				reports.push({ id, kind: p.kind, note: p.note });
				return { content: [{ type: "text" as const, text: `reported ${p.kind}` }], details: undefined };
			},
		},
	];
	return { reports, make, templates: make("template") };
}

export function durableHost(
	dir: string,
	// biome-ignore lint: pi-ai Models
	models: any,
	workers: Map<number, string>,
	extra?: Partial<DurableHostDeps>,
) {
	const tools = reportTools();
	const notices: string[] = [];
	const held: import("../../src/core/durable-host.ts").HeldWork[] = [];
	const host = new DurableSessionHost({
		onHeld: (h) => held.push(...h),
		dir,
		models: async () => models,
		workerFor: (c) => workers.get(c),
		toolsFor: (id) => tools.make(id),
		toolTemplates: tools.templates,
		notice: (t) => notices.push(t),
		...extra,
	});
	return { host, reports: tools.reports, notices, held };
}

export function startOpts(id: string, cwd: string, extra?: Partial<StartOptions>): StartOptions {
	return { id, cwd, model: FAUX_MODEL, appendSystemPrompt: `You are worker ${id}.`, tools: [], sessionDir: cwd, ...extra };
}

/** Collects events and lets a test wait for one. */
export class EventLog {
	readonly events: WorkerEvent[] = [];
	private waiters: Array<{ pred: (e: WorkerEvent) => boolean; res: (e: WorkerEvent) => void }> = [];
	readonly on = (e: WorkerEvent) => {
		this.events.push(e);
		for (const w of [...this.waiters])
			if (w.pred(e)) {
				this.waiters.splice(this.waiters.indexOf(w), 1);
				w.res(e);
			}
	};
	wait(pred: (e: WorkerEvent) => boolean, ms = 10_000, what = "event"): Promise<WorkerEvent> {
		const seen = this.events.find(pred);
		if (seen) return Promise.resolve(seen);
		return new Promise((res, rej) => {
			const t = setTimeout(() => rej(new Error(`timed out waiting for ${what}: ${JSON.stringify(this.events.slice(-8))}`)), ms);
			this.waiters.push({ pred, res: (e) => (clearTimeout(t), res(e)) });
		});
	}
	/** Wait until `n` runs have settled in total. */
	async settled(n = 1, ms = 10_000): Promise<void> {
		const t0 = Date.now();
		while (this.events.filter((e) => e.type === "settled").length < n) {
			if (Date.now() - t0 > ms) throw new Error(`timed out waiting for settle #${n}: ${JSON.stringify(this.events.slice(-8))}`);
			await new Promise((r) => setTimeout(r, 20));
		}
	}
}
