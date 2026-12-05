/**
 * Delivery of worker reports and messages into the orchestrator session, batched like AO's
 * report coordinator: everything that arrives while the orchestrator is mid-turn goes out as one
 * "Reports since your previous turn:" envelope.
 *
 * - triggering entries (needs_input, stuck, done, messages, idle-after-orchestrator-work) start an
 *   orchestrator turn when it is idle, otherwise they wait until it settles;
 * - non-triggering entries (checkpoint, idle after a human-driven turn) ride along with the next turn.
 */
import type { ReportKind } from "../types.ts";

/** "notice": a note from the orchestrator machinery (e.g. workers restored after a reload); "pr": PR feedback-loop notices (PR seen, CI green, merged / closed). */
export type InboxKind = ReportKind | "message" | "idle" | "notice" | "pr";

export interface InboxEntry {
	kind: InboxKind;
	from: string;
	name: string;
	text: string;
	trigger: boolean;
	repeat?: number;
}

export interface InboxDelivery {
	/** Deliver an envelope now. trigger = start a turn. */
	deliver(text: string, entries: InboxEntry[], trigger: boolean): void;
	/** Is the orchestrator session idle (not running a turn)? */
	isIdle(): boolean;
}

export function renderEnvelope(entries: InboxEntry[]): string {
	let out = "Reports since your previous turn:";
	for (const e of coalesce(entries)) {
		const repeat = e.repeat && e.repeat > 1 ? ` (repeated ${e.repeat} times)` : "";
		if (e.kind === "message") out += `\n\n[from ${e.from}] ${e.text}`;
		else if (e.kind === "notice") out += `\n\n[orchestrator-system] ${e.text}`;
		else out += `\n\n[${e.kind}] ${e.from} "${e.name}"${repeat}${e.text ? `\n${e.text}` : ""}`;
	}
	return out;
}

/** Identical repeated stuck reports collapse into one with a repeat count (as AO does). */
function coalesce(entries: InboxEntry[]): InboxEntry[] {
	const out: InboxEntry[] = [];
	const seen = new Map<string, InboxEntry>();
	for (const e of entries) {
		const key = `${e.from}\0${e.kind}\0${e.text}`;
		const prev = e.kind === "stuck" ? seen.get(key) : undefined;
		if (prev) {
			prev.repeat = (prev.repeat ?? 1) + 1;
			continue;
		}
		const copy = { ...e };
		if (e.kind === "stuck") seen.set(key, copy);
		out.push(copy);
	}
	return out;
}

export class Inbox {
	private pending: InboxEntry[] = [];

	private readonly out: InboxDelivery;

	constructor(out: InboxDelivery) {
		this.out = out;
	}

	get size(): number {
		return this.pending.length;
	}

	add(entry: InboxEntry): void {
		this.pending.push(entry);
		if (entry.trigger && this.out.isIdle()) this.flush(true);
	}

	/** The orchestrator finished its turn: deliver what waited, triggering a turn if needed. */
	onSettled(): void {
		if (this.pending.some((e) => e.trigger)) this.flush(true);
	}

	/** The orchestrator is starting a turn: take everything pending to attach to it. */
	takeForTurn(): { text: string; entries: InboxEntry[] } | undefined {
		if (!this.pending.length) return undefined;
		const entries = this.pending;
		this.pending = [];
		return { text: renderEnvelope(entries), entries };
	}

	private flush(trigger: boolean): void {
		const batch = this.takeForTurn();
		if (batch) this.out.deliver(batch.text, batch.entries, trigger);
	}
}
