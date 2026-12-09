/**
 * The orchestrator chat across context windows: mirror, rollover, latest chat.
 *
 * While the mode is on, every message of the orchestrator's pi session is mirrored into the chat store
 * (SQLite). When the chat fills up it is not compacted away: a handoff note is written with a dedicated
 * prompt and a new pi session ("chat") starts from it, linked to the old one, which stays as it was.
 *
 * Triggers:
 * - at the end of a turn, when context use reaches rolloverAt (the orchestrator's own threshold);
 * - pi's automatic (or manual) compaction: the note is returned as the compaction summary, so the old
 *   chat gets one compaction entry and loses nothing, and the rollover follows once pi is idle;
 * - `/orchestrator rollover` by hand.
 *
 * Only a command can switch sessions, so the rollover itself runs as `/orchestrator rollover`, sent
 * through pi.sendUserMessage once pi is idle. The note is in SQLite before that (`pending`), so a pi
 * killed in between finishes the rollover at its next start.
 */
import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Chat, ChatStore } from "./core/chats.ts";
import { CONTEXT_WARN_POINTS as WARN_POINTS } from "./types.ts";
import { rolloverThreshold } from "./core/durable-host.ts";
import { failed, failureNotice, mayRetry } from "./core/retry.ts";
import { handoffRequest, type Msg, ORCHESTRATOR_HANDOFF_SYSTEM, orchestratorHandoffMessage, serializeTranscript, textOf } from "./core/handoff.ts";

export const HANDOFF_MESSAGE = "orchestrator-handoff";
export const ROLLOVER_COMMAND = "/orchestrator rollover";
/** A dispatched rollover command runs at once (pi is idle); one that has not run by then never will. */
const DISPATCH_TTL_MS = 30_000;

export interface OrchestratorChatDeps {
	pi: Pick<ExtensionAPI, "sendUserMessage">;
	store: () => ChatStore | undefined;
	/** Is the mode on (and this process the owner)? */
	active: () => boolean;
	rolloverAt: () => number;
	/** Extra facts for the handoff note (the workers table). */
	facts: () => string;
	/** The mode entry the new chat starts with, so the mode comes back on in it. */
	modeEntry: () => { customType: string; data: unknown };
	notice: (text: string, level: "info" | "warning" | "error") => void;
	/**
	 * Called right before this controller replaces the pi session (true), and after a replacement that
	 * was cancelled (false): the shutdown that follows is the orchestrator's own chat switch, after which
	 * the workers come back whatever autoRestore says.
	 */
	ownSwitch?: (on: boolean) => void;
	/** How often the deferred rollover checks for idle (ms). */
	pollMs?: number;
	/** Clock for the rollover backoff (tests). */
	now?: () => number;
}

// biome-ignore lint: pi session entries are a wide union
type Entry = any;

/** Most of the later turns kept verbatim after a pending note (the newest part when there is more). */
const SINCE_MAX_CHARS = 60_000;

/** The conversation of a session branch as messages for the handoff transcript. */
export function branchMessages(entries: readonly Entry[]): Msg[] {
	const out: Msg[] = [];
	for (const e of entries) {
		if (e.type === "message" && e.message) out.push(e.message as Msg);
		else if (e.type === "custom_message") out.push({ role: "custom", content: e.content });
		else if (e.type === "compaction") out.push({ role: "custom", content: `[earlier part summarized]\n${e.summary}` });
	}
	return out;
}

export class OrchestratorChat {
	private d: OrchestratorChatDeps;
	private chat: Chat | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private warnedAt: number | undefined;
	private writing = false;
	/**
	 * When this controller dispatched `/orchestrator rollover` (not typed by the human). A dispatch that
	 * never reaches rollover() expires, so a later manual command is not mistaken for it.
	 */
	private dispatchedAt: number | undefined;

	constructor(deps: OrchestratorChatDeps) {
		this.d = deps;
	}

	get current(): Chat | undefined {
		return this.chat;
	}

	/** Session start / mode on: find this chat, and finish a rollover a crash interrupted. */
	attach(ctx: ExtensionContext): void {
		this.stopTimer();
		this.dispatchedAt = undefined;
		this.chat = undefined;
		this.warnedAt = undefined;
		const store = this.d.store();
		const file = ctx.sessionManager.getSessionFile();
		if (!store || !file || !this.d.active()) return;
		let chat = store.bySession(file);
		if (!chat) {
			// a session that is not a recorded chat (e.g. an orchestrator session from before chats were
			// recorded, opened with /resume) does not take over from the chain: it is recorded only when
			// there is no chat yet
			const latest = store.latest();
			if (latest) {
				this.d.notice(
					`orchestrator: this session is not a recorded orchestrator chat (the latest is #${latest.id}); it is not mirrored and does not roll over. /orchestrator on switches to the latest chat`,
					"warning",
				);
				return;
			}
			chat = store.ensure(file);
		}
		this.chat = chat;
		const next = store.successor(chat.id);
		if (chat.pending || (chat.closedAt && next && !existsSync(next.sessionFile))) {
			// the handoff was written (or the new chat was never saved) but the rollover did not finish;
			// one that keeps failing waits for its backoff (or a manual /orchestrator rollover)
			if (!mayRetry(chat.retry, this.now())) return;
			this.d.notice(`orchestrator: finishing the rollover of chat #${chat.id} that was interrupted`, "info");
			this.schedule(ctx);
			return;
		}
		// a chat that just started from a handoff (rollover or re-creation) says so: the command that
		// switched sessions ran in the previous session and cannot tell the human any more
		const fresh = !(ctx.sessionManager.getEntries?.() ?? []).some((e: Entry) => e.type === "message");
		if (fresh && chat.parentId !== undefined) {
			const parent = store.get(chat.parentId);
			this.d.notice(`orchestrator chat #${chat.id} started from the handoff note of chat #${chat.parentId}${parent ? ` (kept at ${parent.sessionFile})` : ""}`, "info");
		}
		const latest = store.latest();
		if (latest && latest.id !== chat.id)
			this.d.notice(`orchestrator: this is an older orchestrator chat (#${chat.id}); the latest is #${latest.id}. /orchestrator switches to it`, "warning");
	}

	detach(): void {
		this.stopTimer();
		this.dispatchedAt = undefined;
		this.chat = undefined;
	}

	/** message_end: mirror the message into the store. */
	mirror(message: Msg & { customType?: string }): void {
		const store = this.d.store();
		if (!store || !this.chat || !this.d.active()) return;
		const text = textOf(message.content);
		if (!text) return;
		const name = message.role === "toolResult" ? message.toolName : message.role === "custom" ? message.customType : undefined;
		try {
			store.append(this.chat.id, { role: message.role, name, text });
		} catch (err) {
			this.d.notice(`orchestrator: could not mirror a message: ${(err as Error).message}`, "warning");
		}
	}

	private now(): number {
		return (this.d.now ?? Date.now)();
	}

	/** A rollover attempt failed: back off; tell the human only when the state changes (unless `quiet`). */
	private recordFailure(error: string, quiet = false): void {
		const store = this.d.store();
		const chat = this.chat;
		if (!store || !chat) return;
		const fresh = store.get(chat.id) ?? chat;
		const next = failed(fresh.retry, error, this.now());
		store.setRetry(chat.id, next);
		this.chat = store.get(chat.id);
		const text = quiet ? undefined : failureNotice(next, `the rollover of orchestrator chat #${chat.id}`, "/orchestrator rollover", this.now());
		if (text) this.d.notice(text, "warning");
	}

	/** agent_settled: warn near the threshold; past it, write the handoff and roll over. */
	async settled(ctx: ExtensionContext): Promise<void> {
		if (!this.chat || !this.d.active() || this.writing) return;
		// a rollover that keeps failing is retried with a backoff, not at every settle
		const blocked = !mayRetry(this.chat.retry, this.now());
		if (this.chat.pending) {
			// a note is waiting (a rollover that failed, was cancelled or was not dispatched): try again
			if (!blocked) this.schedule(ctx);
			return;
		}
		const usage = ctx.getContextUsage();
		if (!usage || usage.tokens === null || !usage.contextWindow) return;
		const at = this.d.rolloverAt();
		const threshold = rolloverThreshold(usage.contextWindow, at, Number(process.env.PI_ORCHESTRATOR_ROLLOVER_TOKENS) || undefined);
		if (usage.tokens >= threshold) {
			if (blocked) return;
			try {
				await this.writeHandoff(ctx, ctx.sessionManager.getBranch());
				this.schedule(ctx);
			} catch (err) {
				this.recordFailure(`could not write the handoff note: ${(err as Error).message}`);
			}
			return;
		}
		const percent = Math.round((usage.tokens / usage.contextWindow) * 100);
		if (percent >= at - WARN_POINTS) {
			if (this.warnedAt === undefined)
				this.d.notice(`orchestrator: chat context at ${percent}%; it rolls over to a new chat with a handoff note at ${at}%`, "warning");
			this.warnedAt = percent;
		} else this.warnedAt = undefined;
	}

	/**
	 * session_before_compact: answer with the handoff note as the summary (the old chat keeps everything
	 * plus this one entry) and roll over once pi is idle. Returns undefined to let pi compact as usual.
	 */
	async beforeCompact(
		event: { branchEntries: readonly Entry[]; preparation: { firstKeptEntryId: string; tokensBefore: number }; signal?: AbortSignal },
		ctx: ExtensionContext,
	): Promise<{ compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number } } | undefined> {
		if (!this.chat || !this.d.active()) return undefined;
		const pending = this.chat.pending;
		let note: string;
		try {
			note = pending ? this.withSince(pending, this.chat.pendingUpTo, event.branchEntries) : await this.writeHandoff(ctx, event.branchEntries, event.signal);
		} catch (err) {
			this.d.notice(`orchestrator: could not write the handoff note (${(err as Error).message}); the chat is compacted by pi instead`, "warning");
			return undefined;
		}
		this.schedule(ctx);
		return {
			compaction: {
				summary: `${note}\n\n(This chat rolls over to a new orchestrator chat that starts from this note.)`,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
		};
	}

	/** Write the note for the current chat and keep it as pending (step 1). Throws when it cannot. */
	private async writeHandoff(ctx: ExtensionContext, entries: readonly Entry[], signal?: AbortSignal): Promise<string> {
		const store = this.d.store();
		const chat = this.chat;
		if (!store || !chat) throw new Error("no orchestrator chat");
		if (!ctx.model) throw new Error("no model selected");
		this.writing = true;
		try {
			// said once, not again on every retry of a failing rollover
			if (!chat.retry) this.d.notice(`orchestrator: chat #${chat.id} is full; writing a handoff note for a new chat`, "info");
			const transcript = serializeTranscript(branchMessages(entries));
			const msg = await ctx.modelRegistry.complete(
				ctx.model,
				{
					systemPrompt: ORCHESTRATOR_HANDOFF_SYSTEM,
					messages: [{ role: "user", content: handoffRequest(transcript, this.d.facts()), timestamp: Date.now() }],
					// biome-ignore lint: pi-ai Context
				} as any,
				// the compaction's signal: a cancelled /compact cancels the note too
				// biome-ignore lint: stream options
				(signal ? { signal } : undefined) as any,
			);
			const note = textOf(msg.content).trim();
			if (msg.stopReason === "error" || msg.stopReason === "aborted" || !note) throw new Error(msg.errorMessage || "empty handoff note");
			// what the note covers: later turns are added verbatim when the rollover happens
			const upTo = [...entries].reverse().find((e: Entry) => typeof e?.id === "string")?.id as string | undefined;
			store.setPending(chat.id, note, upTo);
			this.chat = store.get(chat.id);
			return note;
		} finally {
			this.writing = false;
		}
	}

	/**
	 * The handoff as of now: the note, the turns after the entry it covers (verbatim), and the workers
	 * table at this moment. Worker reports, decisions and instructions that arrived while the note was
	 * written (or after a crash) are not lost.
	 */
	private withSince(note: string, upTo: string | undefined, branch: readonly Entry[]): string {
		const parts = [note];
		if (upTo) {
			const i = branch.findIndex((e: Entry) => e?.id === upTo);
			if (i === -1)
				parts.push(
					`## Since this note was written\n\n(The end of the note could not be located in the chat; check its last turns with orch_history, chat #${this.chat?.id ?? "?"}.)`,
				);
			else {
				const later = branch.slice(i + 1).filter((e: Entry) => e.type !== "compaction" && !(e.type === "custom_message" && e.customType === HANDOFF_MESSAGE));
				const tail = serializeTranscript(branchMessages(later), SINCE_MAX_CHARS);
				if (tail) parts.push(`## Since this note was written (verbatim transcript of the later turns)\n\n${tail}`);
			}
		}
		const facts = this.d.facts();
		if (facts) parts.push(`## Workers now (at the rollover)\n\n${facts}`);
		return parts.join("\n\n");
	}

	/** Run `/orchestrator rollover` as soon as pi is idle (only a command can switch sessions). */
	private schedule(ctx: ExtensionContext): void {
		if (this.timer) return;
		const tick = () => {
			try {
				if (!ctx.isIdle()) return;
			} catch {
				this.stopTimer(); // stale context: the session changed meanwhile
				return;
			}
			this.stopTimer();
			try {
				this.dispatchedAt = this.now();
				this.d.pi.sendUserMessage(ROLLOVER_COMMAND, { expandPromptTemplates: true });
			} catch (err) {
				this.dispatchedAt = undefined;
				this.recordFailure(`it failed to start: ${(err as Error).message}`);
			}
		};
		this.timer = setInterval(tick, this.d.pollMs ?? 250);
		this.timer.unref?.();
	}

	private stopTimer(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/**
	 * `/orchestrator rollover`: start the new chat from the pending note (writing one first when called
	 * by hand), or re-seed a new chat whose session file never reached the disk.
	 *
	 * Typed by the human it is a manual retry: the backoff starts over and a failure is thrown. Dispatched
	 * by this controller, a failure only advances the backoff (one notice per change of state) and
	 * resolves to undefined, so a rollover that keeps failing is not reported at every turn.
	 */
	async rollover(ctx: ExtensionCommandContext): Promise<string | undefined> {
		const auto = this.dispatchedAt !== undefined && this.now() - this.dispatchedAt < DISPATCH_TTL_MS;
		this.dispatchedAt = undefined;
		const store = this.d.store();
		if (!store || !this.d.active()) throw new Error("orchestrator mode is off");
		const file = ctx.sessionManager.getSessionFile();
		if (!file) throw new Error("this pi session is not saved (--no-session): there is no chat to roll over");
		this.stopTimer();
		const chat = store.ensure(file);
		if (!auto && chat.retry) store.setRetry(chat.id, undefined);
		this.chat = store.get(chat.id) ?? chat;
		try {
			return await this.rollOverNow(ctx, store, this.chat);
		} catch (err) {
			// a manual retry reports its own error (thrown); its failure still starts a new backoff
			this.recordFailure((err as Error).message, !auto);
			if (auto) return undefined;
			throw err;
		}
	}

	private async rollOverNow(ctx: ExtensionCommandContext, store: ChatStore, chat: Chat): Promise<string> {
		const next = store.successor(chat.id);
		if (chat.closedAt && next) {
			if (existsSync(next.sessionFile)) {
				await this.replace(store, () => ctx.switchSession(next.sessionFile));
				return `switched to the latest orchestrator chat #${next.id}`;
			}
			// the new chat was created but never saved (no message reached it): seed it again
			await this.startChat(ctx, chat, next.handoff ?? "", (newFile) => store.moveSession(next.id, newFile), next.id);
			return `re-created orchestrator chat #${next.id} from its handoff note`;
		}
		const branch = ctx.sessionManager.getBranch();
		const written = chat.pending ?? (await this.writeHandoff(ctx, branch));
		const fresh = store.get(chat.id) ?? chat;
		const note = this.withSince(written, fresh.pendingUpTo, ctx.sessionManager.getBranch());
		let created: Chat | undefined;
		await this.startChat(ctx, chat, note, (newFile) => {
			created = store.rollOver(chat.id, newFile, note);
			return created.id;
		});
		return `rolled over to orchestrator chat #${created?.id ?? "?"}; chat #${chat.id} is kept at ${chat.sessionFile}`;
	}

	/** `/orchestrator` (on): continue in the latest chat when this session is not it. */
	async switchToLatest(ctx: ExtensionCommandContext): Promise<string | undefined> {
		const store = this.d.store();
		const file = ctx.sessionManager.getSessionFile();
		if (!store) return undefined;
		const latest = store.latest();
		if (!latest || latest.sessionFile === file) return undefined;
		if (existsSync(latest.sessionFile)) {
			// the mode comes on in it even if it was left off there
			store.setActivate(latest.id, true);
			await this.replace(store, () => ctx.switchSession(latest.sessionFile), () => store.setActivate(latest.id, false));
			return `continuing the latest orchestrator chat #${latest.id}`;
		}
		const parent = latest.parentId !== undefined ? store.get(latest.parentId) : undefined;
		if (!parent || !latest.handoff) return undefined; // a chat that was never saved and has no handoff: nothing to continue
		await this.startChat(ctx, parent, latest.handoff, (newFile) => store.moveSession(latest.id, newFile), latest.id);
		return `re-created the latest orchestrator chat #${latest.id} from its handoff note`;
	}

	/**
	 * Session start with the mode off: turn it on when /orchestrator switched here to continue this chat.
	 * Returns whether it should be turned on (the flag is consumed).
	 */
	takeActivation(ctx: ExtensionContext): boolean {
		const store = this.d.store();
		const file = ctx.sessionManager.getSessionFile();
		const chat = store && file ? store.bySession(file) : undefined;
		if (!store || !chat?.activate) return false;
		store.setActivate(chat.id, false);
		return true;
	}

	/** Mode off: a pending "turn on at the next start" request of this chat no longer applies. */
	clearActivation(): void {
		const store = this.d.store();
		if (store && this.chat) store.setActivate(this.chat.id, false);
	}

	/**
	 * Replace the pi session (our own switch): tell the manager first, so the shutdown that follows brings
	 * the workers back in the new session; then close this session's handle on the store, which the old
	 * session's shutdown may have closed and the setup reopened.
	 */
	private async replace(store: ChatStore, run: () => Promise<{ cancelled: boolean }>, onCancel?: () => void): Promise<void> {
		this.d.ownSwitch?.(true);
		let cancelled = true;
		try {
			cancelled = (await run()).cancelled;
		} finally {
			if (cancelled) {
				this.d.ownSwitch?.(false);
				onCancel?.();
			} else store.close();
		}
		if (cancelled) throw new Error("the session switch was cancelled");
	}

	/** New pi session linked to `from`, seeded with the handoff message and the mode entry. */
	private async startChat(
		ctx: ExtensionCommandContext,
		from: Chat,
		note: string,
		record: (newFile: string) => number | undefined | void,
		chatId?: number,
	): Promise<void> {
		const store = this.d.store()!;
		const mode = this.d.modeEntry();
		await this.replace(store, () =>
			ctx.newSession({
				parentSession: from.sessionFile,
			setup: async (sm) => {
				const newFile = sm.getSessionFile();
				if (!newFile) throw new Error("the new session has no file");
				// recorded before pi switches: a crash from here on finds the new chat in the store
				const id = record(newFile) ?? chatId;
				const text = orchestratorHandoffMessage(note, { chatId: from.id, sessionFile: from.sessionFile, storeFile: store.file }, id ?? 0);
				sm.appendCustomEntry(mode.customType, mode.data);
				sm.appendCustomMessageEntry(HANDOFF_MESSAGE, text, true);
				if (id !== undefined) store.append(id, { role: "handoff", name: HANDOFF_MESSAGE, text });
				},
			}),
		);
	}
}
