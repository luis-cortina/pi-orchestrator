/** orch_history: the orchestrator looks things up in its old chats (the SQLite mirror). */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ChatEntry, ChatStore } from "./core/chats.ts";

const ok = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
const ENTRY_MAX = 2000;

function line(e: ChatEntry): string {
	const who = e.name ? `${e.role} ${e.name}` : e.role;
	const text = e.text.length > ENTRY_MAX ? `${e.text.slice(0, ENTRY_MAX)}… (${e.text.length - ENTRY_MAX} more chars)` : e.text;
	return `#${e.id} chat ${e.chatId} ${new Date(e.at).toISOString()} [${who}]\n${text}`;
}

// biome-ignore lint: tool details are untyped
export function historyTool(store: () => ChatStore | undefined): ToolDefinition<any, any> {
	return {
		name: "orch_history",
		label: "Orchestrator history",
		description:
			'Look things up in earlier orchestrator chats (kept unchanged when a chat rolls over to a new one). action "list": the chats, newest last. "search": entries containing `query` (case-insensitive), newest first, in every chat or in `chat`. "read": the entries of `chat` in order, after entry id `after`, `limit` at a time.',
		promptSnippet: "Search or read earlier orchestrator chats",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("list"), Type.Literal("search"), Type.Literal("read")]),
			chat: Type.Optional(Type.Number({ description: "Chat number (from list)" })),
			query: Type.Optional(Type.String({ description: "Text to find (search)" })),
			after: Type.Optional(Type.Number({ description: "read: start after this entry id (default: the beginning)" })),
			limit: Type.Optional(Type.Number({ description: "Entries to return (default 20 for search, 30 for read; max 100)" })),
		}),
		async execute(_id, p: { action: "list" | "search" | "read"; chat?: number; query?: string; after?: number; limit?: number }) {
			const s = store();
			if (!s) throw new Error("the orchestrator chat store is not open (is the mode on?)");
			const limit = Math.max(1, Math.min(100, Math.floor(p.limit ?? (p.action === "read" ? 30 : 20))));
			if (p.action === "list") {
				const chats = s.list();
				if (!chats.length) return ok("no orchestrator chats recorded yet");
				const latest = s.latest()?.id;
				return ok(
					chats
						.map(
							(c) =>
								`chat ${c.id}${c.id === latest ? " (latest)" : ""}${c.parentId !== undefined ? ` continues ${c.parentId}` : ""} · started ${new Date(c.createdAt).toISOString()}${c.closedAt ? ` · rolled over ${new Date(c.closedAt).toISOString()}` : ""} · ${s.count(c.id)} entries · ${c.sessionFile}`,
						)
						.join("\n"),
				);
			}
			if (p.action === "search") {
				if (!p.query?.trim()) throw new Error("search needs a query");
				const hits = s.search(p.query.trim(), { chatId: p.chat, limit });
				return ok(hits.length ? hits.map(line).join("\n\n") : `nothing matches "${p.query}"`);
			}
			if (p.chat === undefined) throw new Error("read needs a chat number (see action list)");
			if (!s.get(p.chat)) throw new Error(`no chat ${p.chat}`);
			const rows = s.entries(p.chat, { after: p.after, limit });
			if (!rows.length) return ok(`no entries in chat ${p.chat} after #${p.after ?? 0}`);
			const last = rows[rows.length - 1].id;
			return ok(`${rows.map(line).join("\n\n")}\n\n(next: after ${last})`);
		},
	};
}
