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
import { handoffRequest, type Msg, ORCHESTRATOR_HANDOFF_SYSTEM, orchestratorHandoffMessage, serializeTranscript, textOf } from "./core/handoff.ts";

export const HANDOFF_MESSAGE = "orchestrator-handoff";
export const ROLLOVER_COMMAND = "/orchestrator rollover";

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
	/** How often the deferred rollover checks for idle (ms). */
	pollMs?: number;
}

// biome-ignore lint: pi session entries are a wide union
type Entry = any;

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

	constructor(deps: OrchestratorChatDeps) {
		this.d = deps;
	}

	get current(): Chat | undefined {
		return this.chat;
	}

	/** Session start / mode on: find this chat, and finish a rollover a crash interrupted. */
	attach(ctx: ExtensionContext): void {
		this.stopTimer();
		this.chat = undefined;
		this.warnedAt = undefined;
		const store = this.d.store();
		const file = ctx.sessionManager.getSessionFile();
		if (!store || !file || !this.d.active()) return;
		const chat = store.ensure(file);
		this.chat = chat;
		const next = store.successor(chat.id);
		if (chat.pending || (chat.closedAt && next && !existsSync(next.sessionFile))) {
			// the handoff was written (or the new chat was never saved) but the rollover did not finish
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

	/** agent_settled: warn near the threshold; past it, write the handoff and roll over. */
	async settled(ctx: ExtensionContext): Promise<void> {
		if (!this.chat || !this.d.active() || this.writing || this.chat.pending) return;
		const usage = ctx.getContextUsage();
		if (!usage || usage.tokens === null || !usage.contextWindow) return;
		const at = this.d.rolloverAt();
		const threshold = rolloverThreshold(usage.contextWindow, at, Number(process.env.PI_ORCHESTRATOR_ROLLOVER_TOKENS) || undefined);
		if (usage.tokens >= threshold) {
			const note = await this.writeHandoff(ctx, ctx.sessionManager.getBranch());
			if (note) this.schedule(ctx);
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
		const note = this.chat.pending ?? (await this.writeHandoff(ctx, event.branchEntries, event.signal));
		if (!note) return undefined;
		this.schedule(ctx);
		return {
			compaction: {
				summary: `${note}\n\n(This chat rolls over to a new orchestrator chat that starts from this note.)`,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
		};
	}

	/** Write the note for the current chat and keep it as pending (step 1). */
	private async writeHandoff(ctx: ExtensionContext, entries: readonly Entry[], signal?: AbortSignal): Promise<string | undefined> {
		const store = this.d.store();
		const chat = this.chat;
		if (!store || !chat || !ctx.model) return undefined;
		this.writing = true;
		try {
			this.d.notice(`orchestrator: chat #${chat.id} is full; writing a handoff note for a new chat`, "info");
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
			store.setPending(chat.id, note);
			this.chat = store.get(chat.id);
			return note;
		} catch (err) {
			this.d.notice(`orchestrator: could not write the handoff note (${(err as Error).message}); the chat is compacted by pi instead`, "warning");
			return undefined;
		} finally {
			this.writing = false;
		}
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
				this.d.pi.sendUserMessage(ROLLOVER_COMMAND, { expandPromptTemplates: true });
			} catch (err) {
				this.d.notice(`orchestrator: rollover failed to start: ${(err as Error).message}`, "error");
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
	 */
	async rollover(ctx: ExtensionCommandContext): Promise<string> {
		const store = this.d.store();
		if (!store || !this.d.active()) throw new Error("orchestrator mode is off");
		const file = ctx.sessionManager.getSessionFile();
		if (!file) throw new Error("this pi session is not saved (--no-session): there is no chat to roll over");
		this.stopTimer();
		const chat = store.ensure(file);
		this.chat = chat;
		const next = store.successor(chat.id);
		if (chat.closedAt && next) {
			if (existsSync(next.sessionFile)) {
				await ctx.switchSession(next.sessionFile);
				return `switched to the latest orchestrator chat #${next.id}`;
			}
			// the new chat was created but never saved (no message reached it): seed it again
			await this.startChat(ctx, chat, next.handoff ?? "", (newFile) => store.moveSession(next.id, newFile), next.id);
			return `re-created orchestrator chat #${next.id} from its handoff note`;
		}
		const note = chat.pending ?? (await this.writeHandoff(ctx, ctx.sessionManager.getBranch()));
		if (!note) throw new Error("no handoff note: rollover cancelled");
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
			await ctx.switchSession(latest.sessionFile);
			return `continuing the latest orchestrator chat #${latest.id}`;
		}
		const parent = latest.parentId !== undefined ? store.get(latest.parentId) : undefined;
		if (!parent || !latest.handoff) return undefined; // a chat that was never saved and has no handoff: nothing to continue
		await this.startChat(ctx, parent, latest.handoff, (newFile) => store.moveSession(latest.id, newFile), latest.id);
		return `re-created the latest orchestrator chat #${latest.id} from its handoff note`;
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
		const r = await ctx.newSession({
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
		});
		if (r.cancelled) throw new Error("the new chat was cancelled");
	}
}
