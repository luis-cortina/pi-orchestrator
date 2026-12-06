/**
 * Rollover ("handoff") prompts and helpers. When a context fills up, the conversation is not
 * compacted in place: a handoff note is written with one of these prompts and a new context starts
 * from it, while the old entries stay where they are (SQLite for workers, the old pi session file
 * for the orchestrator).
 */

/** Minimal shape of a pi-ai message we read (user / assistant / toolResult). */
export interface Msg {
	role: string;
	content?: unknown;
	toolName?: string;
	isError?: boolean;
}

const TOOL_RESULT_MAX = 1500;

/** Plain text of a message's content (text blocks, tool calls as `[tool call name(args)]`). */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c) => {
			if (c?.type === "text") return c.text as string;
			if (c?.type === "toolCall") return `[tool call ${c.name}(${safeJson(c.arguments)})]`;
			if (c?.type === "image") return "[image]";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function safeJson(v: unknown): string {
	try {
		const s = JSON.stringify(v);
		return s.length > 600 ? `${s.slice(0, 600)}…` : s;
	} catch {
		return "?";
	}
}

/**
 * Plain-text transcript for the summarizer (no tool schemas needed, so any provider accepts it).
 * Keeps the newest `maxChars`: the oldest part is dropped first.
 */
export function serializeTranscript(messages: readonly Msg[], maxChars = 400_000): string {
	const parts: string[] = [];
	for (const m of messages) {
		if (m.role === "user") parts.push(`USER:\n${textOf(m.content)}`);
		else if (m.role === "assistant") parts.push(`ASSISTANT:\n${textOf(m.content)}`);
		else if (m.role === "toolResult") {
			let t = textOf(m.content);
			if (t.length > TOOL_RESULT_MAX) t = `${t.slice(0, TOOL_RESULT_MAX)}… (${t.length - TOOL_RESULT_MAX} more chars)`;
			parts.push(`TOOL RESULT (${m.toolName ?? "tool"}${m.isError ? ", error" : ""}):\n${t}`);
		} else if (m.role === "custom") parts.push(`NOTE:\n${textOf(m.content)}`);
	}
	let out = parts.join("\n\n");
	if (out.length > maxChars) out = `[… earlier part omitted …]\n${out.slice(out.length - maxChars)}`;
	return out;
}

export const WORKER_HANDOFF_SYSTEM = `You write the handoff note for a coding agent whose context window is full. A fresh copy of the same agent continues from your note alone, in the same git worktree, with the same tools; it cannot see the transcript. Be specific and complete; prefer facts over prose. Never invent anything.

Write these sections, in Markdown:

## Task
The assigned task and its expected outcome, as the orchestrator or user stated it (quote exact requirements and constraints).

## Standing instructions
Rules the agent was given and must keep following (git/PR rules, what not to touch, reporting duties).

## Done so far
What was changed and verified: files, commits (hashes when known), commands run with their outcome, PR URL and state.

## Current state
What the agent was in the middle of, uncommitted changes, failing tests or errors with their exact messages.

## Decisions and findings
Choices made and why, non-obvious facts learned about the code base.

## Open questions
Anything waiting for an answer, and who was asked.

## Next steps
The concrete next actions, in order.`;

export const ORCHESTRATOR_HANDOFF_SYSTEM = `You write the handoff note for the orchestrator of a multi-agent coding session whose chat is full. A fresh orchestrator chat continues from your note alone; it cannot see the old chat unless it looks it up. Be specific and complete; prefer facts over prose. Never invent anything.

Write these sections, in Markdown:

## Goal
What the human wants overall, in their words where possible.

## Decisions and standing instructions
Every decision, preference and standing instruction the human gave (publishing rules, merge policy, priorities, things never to do), quoted where possible.

## Workers
One entry per worker that is not terminated (and terminated ones whose outcome still matters): id, name, task, branch, PR (number, URL, CI and review state), status, the last report, and any queued or pending messages to or from it. Say what each one is waiting for.

## Open questions
Questions waiting for the human or for a worker, and who asked.

## Next steps
What the orchestrator should do next, in order.`;

/** The user message that asks for the note (the transcript goes in it as text). */
export function handoffRequest(transcript: string, extra?: string): string {
	return `${extra ? `${extra}\n\n` : ""}<transcript>\n${transcript}\n</transcript>\n\nWrite the handoff note now.`;
}

/** First message of a worker's new context. */
export function workerHandoffMessage(note: string, rollover: number): string {
	return `[from orchestrator system] Your context window filled up, so your conversation was rolled over (rollover ${rollover}). The previous context is kept in the orchestrator's store and is not visible to you. Here is the handoff note written from it; continue the task from here (check \`git status\` and \`git log\` first):\n\n${note}`;
}

/**
 * First message of a new orchestrator chat: where the old chat lives and how to look things up in it,
 * then the handoff note.
 */
export function orchestratorHandoffMessage(note: string, old: { chatId: number; sessionFile: string; storeFile: string }, newChatId: number): string {
	return [
		`[orchestrator system] This is orchestrator chat #${newChatId}. It continues chat #${old.chatId}, whose context window filled up. Chat #${old.chatId} is kept unchanged, nothing was deleted:`,
		`- pi session file: ${old.sessionFile} (open it with /resume to read it)`,
		`- every message of it is mirrored in ${old.storeFile} (chat #${old.chatId})`,
		`Use the orch_history tool to look things up in old chats: action "list" lists the chats, "search" finds text (e.g. a worker id, a PR number, a decision), "read" reads a chat's messages in order.`,
		"Workers, their branches and PRs are unchanged; orch_list shows their current state.",
		"",
		"Handoff note written from the previous chat:",
		"",
		note,
	].join("\n");
}
