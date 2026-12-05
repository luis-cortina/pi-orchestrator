/**
 * In-memory Orchestrator with no sessions behind it. Used by UI tests and fixtures, and as the
 * stub the UI can be built against before the real core is wired in.
 */
import type { Orchestrator, OrchestratorChange, SessionRecord, TranscriptItem } from "../types.ts";

export interface StaticOrchestrator extends Orchestrator {
	active: boolean;
	/** Replace or insert a record and emit "sessions". */
	upsert(record: SessionRecord): void;
	/** Append a transcript item and emit "transcript". */
	push(id: string, item: TranscriptItem): void;
	/** Calls received by the action methods, for assertions. */
	readonly calls: Array<{ method: "sendFromUser" | "abort" | "kill" | "markViewed"; id: string; text?: string }>;
}

export function createStaticOrchestrator(
	sessions: SessionRecord[] = [],
	transcripts: Record<string, TranscriptItem[]> = {},
): StaticOrchestrator {
	const records = new Map(sessions.map((s) => [s.id, { ...s }]));
	const items = new Map(Object.entries(transcripts).map(([k, v]) => [k, [...v]]));
	const listeners = new Set<(e: OrchestratorChange) => void>();
	const emit = (e: OrchestratorChange) => {
		for (const l of listeners) l(e);
	};
	const live = () => [...records.values()].filter((r) => !r.terminated).sort((a, b) => a.index - b.index);
	const calls: StaticOrchestrator["calls"] = [];

	return {
		active: true,
		calls,
		list: (opts) => (opts?.includeTerminated ? [...live(), ...[...records.values()].filter((r) => r.terminated)] : live()),
		get: (id) => records.get(id),
		byIndex: (n) => live().find((r) => r.index === n),
		transcript: (id) => items.get(id) ?? [],
		queued: () => [],
		takeQueued: () => [],
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async sendFromUser(id, text) {
			calls.push({ method: "sendFromUser", id, text });
			this.push(id, { role: "user", text, at: Date.now() });
		},
		async abort(id) {
			calls.push({ method: "abort", id });
		},
		markViewed(id) {
			calls.push({ method: "markViewed", id });
			const r = records.get(id);
			if (r && r.unread) {
				r.unread = 0;
				emit({ type: "sessions", id });
			}
		},
		async kill(id) {
			calls.push({ method: "kill", id });
			const r = records.get(id);
			if (r) {
				r.terminated = true;
				r.status = "terminated";
				r.index = 0;
				emit({ type: "sessions", id });
			}
			return { worktreePreserved: false };
		},
		upsert(record) {
			records.set(record.id, { ...record });
			emit({ type: "sessions", id: record.id });
		},
		push(id, item) {
			const list = items.get(id) ?? [];
			list.push(item);
			items.set(id, list);
			emit({ type: "transcript", id });
		},
	};
}
