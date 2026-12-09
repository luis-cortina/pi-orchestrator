/**
 * SessionHost: how worker agent sessions are run. The manager only talks to this interface, so
 * tests use a scripted fake and a subprocess (`pi --mode rpc`) host could replace the SDK one.
 */
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RetryState } from "../types.ts";

/** Normalized worker session events (never transcript scraping). */
export type WorkerEvent =
	| { type: "run_start" }
	| { type: "settled"; aborted: boolean }
	| { type: "user"; text: string }
	/** Assistant text so far; `done` on the final message. */
	| { type: "assistant"; text: string; done: boolean; error?: string }
	| { type: "tool_start"; id: string; name: string; args: unknown }
	| { type: "tool_end"; id: string; name: string; text: string; isError: boolean }
	/** A prompt could not be delivered or the session failed. */
	| { type: "error"; message: string }
	/** The session's pending-message queue changed (pi's `queue_update`); texts in delivery order. */
	| { type: "queue"; steering: readonly string[]; followUp: readonly string[] }
	/** Something the session view should show as a system line (e.g. a compaction). */
	| { type: "notice"; text: string }
	/** The worker's context was rolled over to a handoff note (durable runtime); old entries are kept. */
	| { type: "rollover"; count: number; note: string }
	/** Context window use after the latest model answer. */
	| { type: "context"; tokens: number; window: number }
	/** Durable runtime: the rollover backoff changed (undefined = no failures); the manager persists it. */
	| { type: "rollover_retry"; state?: RetryState };

export interface StartOptions {
	id: string;
	cwd: string;
	/** "provider/id" */
	model: string;
	appendSystemPrompt: string;
	// biome-ignore lint: tool definitions are heterogeneous
	tools: ToolDefinition<any, any>[];
	sessionDir: string;
	/** Reopen this session file instead of creating a new one. */
	sessionFile?: string;
	/** Durable runtime: reattach this conversation instead of creating a new one. */
	conversationId?: number;
	/** Durable runtime: rollover backoff carried over from the previous handle (see core/retry.ts). */
	rolloverRetry?: RetryState;
	/** Allowlist of the session's tools (built-in and custom) by name; absent = pi's defaults plus `tools`. */
	toolNames?: string[];
	/**
	 * Load nothing from `cwd` or the agent dir into the session: no context files (AGENTS.md, CLAUDE.md),
	 * skills, prompt templates, themes, SYSTEM.md / APPEND_SYSTEM.md or settings; only appendSystemPrompt.
	 * For a reviewer, whose cwd is the code under review.
	 */
	isolated?: boolean;
}

/** DefaultResourceLoader options for a session (exported for tests). */
export function loaderOptions(opts: Pick<StartOptions, "cwd" | "appendSystemPrompt" | "isolated">, agentDir: string) {
	const base = { cwd: opts.cwd, agentDir, noExtensions: true }; // never load this extension (or any other) recursively
	if (!opts.isolated) return { ...base, appendSystemPromptOverride: (b: string[]) => [...b, opts.appendSystemPrompt] };
	return {
		...base,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPromptOverride: () => undefined,
		appendSystemPromptOverride: () => [opts.appendSystemPrompt],
	};
}

export interface WorkerHandle {
	readonly sessionFile: string | undefined;
	/**
	 * Durable runtime: the work lives in the store, not in this handle. dispose() only stops
	 * following it; a run in progress continues (or resumes when the store is next opened).
	 */
	readonly durable?: boolean;
	/** Durable runtime: the worker's conversation id in the store. */
	readonly conversationId?: number;
	/** Events replayed from a reopened session file (empty for new sessions). */
	readonly history: WorkerEvent[];
	isBusy(): boolean;
	/** Start a turn when idle, queue as a follow-up when busy. Never throws; failures arrive as "error" events. */
	send(text: string): void;
	abort(): Promise<void>;
	/** Remove every queued (not yet delivered) message and return the texts, steering first (pi's clearQueue). */
	clearQueue(): string[];
	/** Durable runtime: messages held in memory during a rollover (not in the store), taken out. */
	takeHeld?(): string[];
	/** Durable runtime: roll the context over now (manual retry; resets the backoff). Resolves to what happened. */
	rolloverNow?(): Promise<string>;
	dispose(): void;
	lastAssistantText(): string | undefined;
}

export interface SessionHost {
	/** Throw if the model cannot be used (checked before any worktree is created). */
	checkModel?(model: string): Promise<void>;
	start(opts: StartOptions, onEvent: (e: WorkerEvent) => void): Promise<WorkerHandle>;
}

// ---------------------------------------------------------------------------------------------
// In-process host: one AgentSession per worker inside the pi process.

type Pi = typeof import("@earendil-works/pi-coding-agent");

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: "text"; text: string } => c?.type === "text")
		.map((c) => c.text)
		.join("");
}

export class SdkSessionHost implements SessionHost {
	private pi: Promise<Pi> | undefined;
	private runtime: ReturnType<Pi["ModelRuntime"]["create"]> | undefined;
	private readonly ctx: () => ExtensionContext | undefined;

	constructor(ctx: () => ExtensionContext | undefined) {
		this.ctx = ctx;
	}

	private sdk(): Promise<Pi> {
		this.pi ??= import("@earendil-works/pi-coding-agent");
		return this.pi;
	}

	private async resolveModel(spec: string) {
		const sdk = await this.sdk();
		const slash = spec.indexOf("/");
		if (slash <= 0) throw new Error(`model must be "provider/id", got "${spec}"`);
		const provider = spec.slice(0, slash);
		const id = spec.slice(slash + 1);
		this.runtime ??= sdk.ModelRuntime.create();
		const runtime = await this.runtime;
		const model = this.ctx()?.modelRegistry.find(provider, id) ?? runtime.getModel(provider, id);
		if (!model) throw new Error(`unknown model "${spec}"`);
		return { model, runtime };
	}

	async checkModel(model: string): Promise<void> {
		await this.resolveModel(model);
	}

	async start(opts: StartOptions, onEvent: (e: WorkerEvent) => void): Promise<WorkerHandle> {
		const sdk = await this.sdk();
		const { model, runtime } = await this.resolveModel(opts.model);
		const loader = new sdk.DefaultResourceLoader(loaderOptions(opts, sdk.getAgentDir()));
		await loader.reload();
		const sessionManager = opts.sessionFile
			? sdk.SessionManager.open(opts.sessionFile, opts.sessionDir)
			: sdk.SessionManager.create(opts.cwd, opts.sessionDir);
		const { session } = await sdk.createAgentSession({
			cwd: opts.cwd,
			model,
			modelRuntime: runtime,
			thinkingLevel: this.ctx()?.thinkingLevel,
			resourceLoader: loader,
			sessionManager,
			customTools: opts.tools,
			...(opts.toolNames ? { tools: opts.toolNames } : {}),
			...(opts.isolated ? { settingsManager: sdk.SettingsManager.inMemory() } : {}),
		});

		const history: WorkerEvent[] = [];
		for (const m of session.messages as Array<{ role: string; content?: unknown; toolName?: string; isError?: boolean; toolCallId?: string }>) {
			if (m.role === "user") history.push({ type: "user", text: textOf(m.content) });
			else if (m.role === "assistant") {
				const text = textOf(m.content);
				if (text) history.push({ type: "assistant", text, done: true });
				if (Array.isArray(m.content))
					for (const c of m.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>)
						if (c?.type === "toolCall") history.push({ type: "tool_start", id: c.id ?? "", name: c.name ?? "tool", args: c.arguments });
			} else if (m.role === "toolResult")
				history.push({ type: "tool_end", id: m.toolCallId ?? "", name: m.toolName ?? "tool", text: textOf(m.content), isError: !!m.isError });
		}

		let busy = false;
		const emitContext = () => {
			try {
				const u = session.getContextUsage();
				if (u && u.tokens != null && u.contextWindow > 0) onEvent({ type: "context", tokens: u.tokens, window: u.contextWindow });
			} catch {}
		};
		// a reopened session: its usage is known from its last answer
		setTimeout(emitContext, 0);
		session.subscribe((e) => {
			switch (e.type) {
				case "agent_start":
					busy = true;
					onEvent({ type: "run_start" });
					break;
				case "agent_settled":
					busy = false;
					onEvent({ type: "settled", aborted: e.aborted });
					break;
				case "message_start":
					if (e.message.role === "user") onEvent({ type: "user", text: textOf(e.message.content) });
					break;
				case "message_update":
					if (e.message.role === "assistant") onEvent({ type: "assistant", text: textOf(e.message.content), done: false });
					break;
				case "message_end":
					if (e.message.role === "assistant") {
						onEvent({ type: "assistant", text: textOf(e.message.content), done: true, error: e.message.errorMessage });
						emitContext();
					}
					break;
				case "tool_execution_start":
					onEvent({ type: "tool_start", id: e.toolCallId, name: e.toolName, args: e.args });
					break;
				case "tool_execution_end":
					onEvent({ type: "tool_end", id: e.toolCallId, name: e.toolName, text: textOf(e.result?.content), isError: e.isError });
					break;
				case "queue_update":
					onEvent({ type: "queue", steering: [...e.steering], followUp: [...e.followUp] });
					break;
			}
		});

		return {
			sessionFile: session.sessionFile,
			history,
			isBusy: () => busy || session.isStreaming,
			send(text) {
				busy = true;
				session
					.prompt(text, { streamingBehavior: "followUp", expandPromptTemplates: false })
					.catch((err: unknown) => {
						busy = session.isStreaming;
						onEvent({ type: "error", message: err instanceof Error ? err.message : String(err) });
					});
			},
			abort: () => session.abort(),
			clearQueue() {
				const { steering, followUp } = session.clearQueue();
				return [...steering, ...followUp];
			},
			dispose: () => session.dispose(),
			lastAssistantText: () => session.getLastAssistantText(),
		};
	}
}
