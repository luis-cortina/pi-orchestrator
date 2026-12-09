/**
 * Orchestrator chats, in SQLite (`orchestrator.sqlite` in the repo's state directory).
 *
 * The orchestrator is one pi session at a time (a "chat"). When its context fills up it does not compact
 * in place: a handoff note is written and a new chat (a new pi session) starts from it, while the old
 * chat stays as it was. This store records the chain of chats (which one is the latest, which one it
 * continues, the handoff it started from) and a mirror of every message of every chat, so old chats can be
 * searched (orch_history) even when their session file is gone.
 *
 * A rollover is two steps that can be cut apart by a crash: the handoff is written (`pending` on the old
 * chat), then the new chat is created (`successor`). Both are kept here before pi does anything, so the
 * next start can finish a rollover that a crash interrupted.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RetryState } from "../types.ts";

export const CHATS_FILE = "orchestrator.sqlite";

export interface Chat {
	id: number;
	/** pi session file of this chat (pi writes it only after the chat's first message). */
	sessionFile: string;
	/** The chat this one continues (rollover), if any. */
	parentId?: number;
	createdAt: number;
	/** The handoff note this chat started from. */
	handoff?: string;
	/** A handoff written for this chat whose rollover has not happened yet. */
	pending?: string;
	/** Id of the newest pi session entry the pending note covers (later entries are added verbatim). */
	pendingUpTo?: string;
	/** Turn the mode on when this chat's session is next opened (set before /orchestrator switches to it). */
	activate?: boolean;
	/** Set once this chat rolled over to a newer one. */
	closedAt?: number;
	/** Its automatic rollover keeps failing: backoff state (core/retry.ts). */
	retry?: RetryState;
}

export interface ChatEntry {
	id: number;
	chatId: number;
	at: number;
	/** user | assistant | toolResult | custom | handoff */
	role: string;
	/** tool name (toolResult), custom type (custom) */
	name?: string;
	text: string;
}

interface ChatRow {
	id: number;
	session_file: string;
	parent_id: number | null;
	created_at: number;
	handoff: string | null;
	pending: string | null;
	pending_upto: string | null;
	activate: number | null;
	closed_at: number | null;
	retry?: string | null;
}

const toChat = (r: ChatRow): Chat => ({
	id: r.id,
	sessionFile: r.session_file,
	...(r.parent_id !== null ? { parentId: r.parent_id } : {}),
	createdAt: r.created_at,
	...(r.handoff !== null ? { handoff: r.handoff } : {}),
	...(r.pending !== null ? { pending: r.pending } : {}),
	...(r.pending_upto !== null ? { pendingUpTo: r.pending_upto } : {}),
	...(r.activate ? { activate: true } : {}),
	...(r.closed_at !== null ? { closedAt: r.closed_at } : {}),
	...(r.retry ? { retry: JSON.parse(r.retry) as RetryState } : {}),
});

export class ChatStore {
	readonly file: string;
	private conn: DatabaseSync | undefined;

	constructor(dir: string) {
		mkdirSync(dir, { recursive: true });
		this.file = join(dir, CHATS_FILE);
		this.init();
	}

	/**
	 * The connection, reopened after close(): pi shuts the old session down (and this store with it)
	 * before a rollover's setup records the new chat.
	 */
	private get db(): DatabaseSync {
		if (!this.conn) this.init();
		return this.conn!;
	}

	private init(): void {
		this.conn = new DatabaseSync(this.file);
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec("PRAGMA busy_timeout = 5000");
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS chats (
				id INTEGER PRIMARY KEY,
				session_file TEXT NOT NULL UNIQUE,
				parent_id INTEGER,
				created_at INTEGER NOT NULL,
				handoff TEXT,
				pending TEXT,
				closed_at INTEGER
			);
			CREATE TABLE IF NOT EXISTS chat_entries (
				id INTEGER PRIMARY KEY,
				chat_id INTEGER NOT NULL,
				at INTEGER NOT NULL,
				role TEXT NOT NULL,
				name TEXT,
				text TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS chat_entries_by_chat ON chat_entries (chat_id, id);
		`);
		const cols = new Set((this.conn!.prepare("PRAGMA table_info(chats)").all() as Array<{ name: string }>).map((c) => c.name));
		if (!cols.has("pending_upto")) this.conn!.exec("ALTER TABLE chats ADD COLUMN pending_upto TEXT");
		if (!cols.has("activate")) this.conn!.exec("ALTER TABLE chats ADD COLUMN activate INTEGER");
		if (!cols.has("retry")) this.conn!.exec("ALTER TABLE chats ADD COLUMN retry TEXT");
	}

	close(): void {
		const c = this.conn;
		this.conn = undefined;
		try {
			c?.close();
		} catch {}
	}

	get(id: number): Chat | undefined {
		const r = this.db.prepare("SELECT * FROM chats WHERE id = ?").get(id) as ChatRow | undefined;
		return r && toChat(r);
	}

	bySession(sessionFile: string): Chat | undefined {
		const r = this.db.prepare("SELECT * FROM chats WHERE session_file = ?").get(sessionFile) as ChatRow | undefined;
		return r && toChat(r);
	}

	/** The chat for this session, recorded as a new chain (no parent) if it is not known yet. */
	ensure(sessionFile: string, now = Date.now()): Chat {
		const known = this.bySession(sessionFile);
		if (known) return known;
		this.db.prepare("INSERT INTO chats (session_file, created_at) VALUES (?, ?)").run(sessionFile, now);
		return this.bySession(sessionFile)!;
	}

	/** The orchestrator's current chat: the newest one that has not rolled over. */
	latest(): Chat | undefined {
		const r = this.db.prepare("SELECT * FROM chats WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1").get() as ChatRow | undefined;
		return r && toChat(r);
	}

	list(): Chat[] {
		return (this.db.prepare("SELECT * FROM chats ORDER BY id").all() as unknown as ChatRow[]).map(toChat);
	}

	/** The chat that continues `id`, if its rollover got that far. */
	successor(id: number): Chat | undefined {
		const r = this.db.prepare("SELECT * FROM chats WHERE parent_id = ? ORDER BY id DESC LIMIT 1").get(id) as ChatRow | undefined;
		return r && toChat(r);
	}

	/** Step 1 of a rollover: the handoff for `id` is written. */
	setPending(id: number, handoff: string, upTo?: string): void {
		this.db.prepare("UPDATE chats SET pending = ?, pending_upto = ? WHERE id = ?").run(handoff, upTo ?? null, id);
	}

	/** The rollover backoff of this chat (undefined clears it). */
	setRetry(id: number, retry: RetryState | undefined): void {
		this.db.prepare("UPDATE chats SET retry = ? WHERE id = ?").run(retry ? JSON.stringify(retry) : null, id);
	}

	/** Ask the next opening of this chat's session to turn the mode on (or clear it). */
	setActivate(id: number, on: boolean): void {
		this.db.prepare("UPDATE chats SET activate = ? WHERE id = ?").run(on ? 1 : null, id);
	}

	/**
	 * Step 2: the new chat (session file chosen by pi) continues `parentId` from `handoff`; the parent is
	 * closed. One transaction, so the chain never has two open ends.
	 */
	rollOver(parentId: number, sessionFile: string, handoff: string, now = Date.now()): Chat {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.db.prepare("UPDATE chats SET pending = NULL, pending_upto = NULL, closed_at = ? WHERE id = ?").run(now, parentId);
			const existing = this.bySession(sessionFile);
			if (existing) this.db.prepare("UPDATE chats SET parent_id = ?, handoff = ?, closed_at = NULL WHERE id = ?").run(parentId, handoff, existing.id);
			else this.db.prepare("INSERT INTO chats (session_file, parent_id, created_at, handoff) VALUES (?, ?, ?, ?)").run(sessionFile, parentId, now, handoff);
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
		return this.bySession(sessionFile)!;
	}

	/** A re-seeded chat (its session file never reached the disk) gets the new session file. */
	moveSession(id: number, sessionFile: string): void {
		this.db.prepare("UPDATE chats SET session_file = ? WHERE id = ?").run(sessionFile, id);
	}

	append(chatId: number, e: { role: string; name?: string; text: string; at?: number }): void {
		this.db.prepare("INSERT INTO chat_entries (chat_id, at, role, name, text) VALUES (?, ?, ?, ?, ?)").run(chatId, e.at ?? Date.now(), e.role, e.name ?? null, e.text);
	}

	count(chatId: number): number {
		return Number((this.db.prepare("SELECT count(*) AS n FROM chat_entries WHERE chat_id = ?").get(chatId) as { n: number }).n);
	}

	/** Entries of one chat in order, from entry id `after` (exclusive). */
	entries(chatId: number, opts: { after?: number; limit?: number } = {}): ChatEntry[] {
		return (
			this.db
				.prepare("SELECT * FROM chat_entries WHERE chat_id = ? AND id > ? ORDER BY id LIMIT ?")
				.all(chatId, opts.after ?? 0, opts.limit ?? 50) as unknown as Array<ChatEntry & { chat_id: number }>
		).map(fromRow);
	}

	/** Case-insensitive substring search, newest first; all chats unless `chatId`. */
	search(query: string, opts: { chatId?: number; limit?: number } = {}): ChatEntry[] {
		const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
		const rows =
			opts.chatId === undefined
				? this.db.prepare("SELECT * FROM chat_entries WHERE text LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?").all(like, opts.limit ?? 20)
				: this.db.prepare("SELECT * FROM chat_entries WHERE chat_id = ? AND text LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?").all(opts.chatId, like, opts.limit ?? 20);
		return (rows as unknown as Array<ChatEntry & { chat_id: number }>).map(fromRow);
	}
}

function fromRow(r: ChatEntry & { chat_id?: number }): ChatEntry {
	return { id: r.id, chatId: r.chat_id ?? r.chatId, at: r.at, role: r.role, ...(r.name ? { name: r.name } : {}), text: r.text };
}
