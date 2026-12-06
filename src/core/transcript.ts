/** Per-worker bounded transcript built from WorkerEvents (what the session view renders). */
import type { TranscriptItem } from "../types.ts";
import type { WorkerEvent } from "./host.ts";

export const TRANSCRIPT_MAX_ITEMS = 500;
const TOOL_TEXT_MAX = 2000;

export function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function argsSummary(name: string, args: unknown): string {
	if (args && typeof args === "object") {
		const a = args as Record<string, unknown>;
		const main = a.command ?? a.path ?? a.pattern ?? a.message ?? a.note;
		if (typeof main === "string") return main;
	}
	try {
		return truncate(JSON.stringify(args) ?? "", 200);
	} catch {
		return name;
	}
}

export class Transcript {
	private list: TranscriptItem[] = [];
	private tools = new Map<string, TranscriptItem>();
	private streamingAssistant: TranscriptItem | undefined;

	get items(): readonly TranscriptItem[] {
		return this.list;
	}

	push(item: TranscriptItem): void {
		this.list.push(item);
		if (this.list.length > TRANSCRIPT_MAX_ITEMS) this.list.splice(0, this.list.length - TRANSCRIPT_MAX_ITEMS);
	}

	/** Apply an event; returns true when the transcript changed. */
	apply(e: WorkerEvent, at = Date.now()): boolean {
		switch (e.type) {
			case "user":
				this.push({ role: "user", text: e.text, at });
				return true;
			case "assistant": {
				if (!e.text && !e.error && !this.streamingAssistant) return false;
				let item = this.streamingAssistant;
				if (!item) {
					item = { role: "assistant", text: "", at, streaming: true };
					this.push(item);
				}
				item.text = e.text || (e.error ? `error: ${e.error}` : item.text);
				if (e.error) item.isError = true;
				item.streaming = !e.done;
				this.streamingAssistant = e.done ? undefined : item;
				return true;
			}
			case "tool_start": {
				const item: TranscriptItem = { role: "tool", toolName: e.name, text: argsSummary(e.name, e.args), at, streaming: true };
				this.tools.set(e.id, item);
				this.push(item);
				return true;
			}
			case "tool_end": {
				let item = this.tools.get(e.id);
				if (!item) {
					item = { role: "tool", toolName: e.name, text: "", at };
					this.push(item);
				}
				this.tools.delete(e.id);
				const out = truncate(e.text.trim(), TOOL_TEXT_MAX);
				item.text = item.text && out ? `${item.text}\n${out}` : item.text || out;
				item.streaming = false;
				item.isError = e.isError || undefined;
				return true;
			}
			case "error":
				this.push({ role: "system", text: e.message, isError: true, at });
				return true;
			case "notice":
				this.push({ role: "system", text: e.text, at });
				return true;
			case "rollover":
				this.push({ role: "system", text: `context rolled over (${e.count}); the previous context is kept in the store`, at });
				return true;
			case "settled":
				// close anything left open (e.g. after an abort)
				if (this.streamingAssistant) this.streamingAssistant.streaming = false;
				this.streamingAssistant = undefined;
				for (const t of this.tools.values()) t.streaming = false;
				this.tools.clear();
				if (e.aborted) this.push({ role: "system", text: "aborted", at });
				return true;
			default:
				return false;
		}
	}
}
