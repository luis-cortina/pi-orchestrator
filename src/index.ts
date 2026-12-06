/**
 * pi-orchestrator: an opt-in /orchestrator mode. The main pi session becomes a coordinator that
 * spawns worker sessions (in-process AgentSessions, each in its own git worktree).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { OrchestratorFacade } from "./core/facade.ts";
import { DurableSessionHost } from "./core/durable-host.ts";
import { SdkSessionHost } from "./core/host.ts";
import { CliGhClient, type GhClient } from "./core/gh.ts";
import { Inbox, type InboxEntry } from "./core/inbox.ts";
import { Manager } from "./core/manager.ts";
import { POLL_MS, PrObserver } from "./core/pr-observer.ts";
import { orchestratorPrompt } from "./core/prompts.ts";
import { Registry } from "./core/registry.ts";
import { formatTable, ORCHESTRATOR_TOOL_NAMES, orchestratorTools, workerTools } from "./core/tools.ts";
import type { WorkerRuntime } from "./types.ts";
import { hasGitHubOrigin, repoRoot } from "./core/worktree.ts";
import { mountUi } from "./ui/index.ts";

const MODE_ENTRY = "orchestrator-mode";
const INBOX_MESSAGE = "orchestrator-inbox";
/** Read-only built-ins the orchestrator keeps while the mode is on (bash is dropped: not separable). */
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

interface ModeState {
	active: boolean;
	savedTools?: string[];
}

/** Split off the first argument (honouring quotes) and return it with the untouched remainder. */
export function firstArg(input: string): [string, string] {
	const m = /^\s*(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(input);
	if (!m) return ["", ""];
	return [m[1] ?? m[2] ?? m[3], input.slice(m[0].length).replace(/^\s+/, "")];
}

/** Split command args, honouring "double" and 'single' quotes. */
export function splitArgs(input: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	for (let m = re.exec(input); m; m = re.exec(input)) out.push(m[1] ?? m[2] ?? m[3]);
	return out;
}

export interface ExtensionOptions {
	/** gh seam (tests); default: the gh CLI. */
	gh?: GhClient;
}

/** Does this look like a pi-ai Models collection (pi's ModelRuntime)? */
// biome-ignore lint: duck typing over an untyped private field
function isModels(m: any): boolean {
	return !!m && typeof m.getModel === "function" && typeof m.streamSimple === "function" && typeof m.completeSimple === "function";
}

/**
 * pi-ai Models for the durable runtime: pi's own ModelRuntime (same credentials, extension providers
 * and model selection as the main session), read from the model registry's private `runtime` field;
 * else a ModelRuntime of our own over the same agent dir. Rejects when neither works; spawns then
 * fall back to the classic runtime with a notice.
 */
let fallbackRuntime: Promise<unknown> | undefined;
async function durableModels(ctx: ExtensionContext | undefined): Promise<unknown> {
	// biome-ignore lint: private field of pi's ModelRegistry
	const live = (ctx?.modelRegistry as any)?.runtime;
	if (isModels(live)) return live;
	try {
		const sdk = await import("@earendil-works/pi-coding-agent");
		fallbackRuntime ??= sdk.ModelRuntime.create();
		const own = await fallbackRuntime;
		if (isModels(own)) return own;
	} catch (err) {
		fallbackRuntime = undefined;
		throw new Error(`no model runtime for durable workers: ${(err as Error).message}`);
	}
	throw new Error("no model runtime for durable workers");
}

export default function orchestratorExtension(pi: ExtensionAPI, opts: ExtensionOptions = {}): void {
	const facade = new OrchestratorFacade();
	let durableHost: DurableSessionHost | undefined;
	const gh = opts.gh ?? new CliGhClient();
	/** PR feedback loop; created in session_start, runs only while the mode is on (never in the factory). */
	let prObserver: PrObserver | undefined;
	let ctxRef: ExtensionContext | undefined;
	let mode: ModeState = { active: false };
	let orchestratorIdle = true;
	let unavailable = "orchestrator unavailable: pi is not running inside a git repository";

	const manager = () => {
		const m = facade.current;
		if (!m) throw new Error(unavailable);
		return m;
	};

	for (const t of orchestratorTools(manager)) pi.registerTool({ ...t, defaultActive: false });

	pi.registerMessageRenderer<{ entries: InboxEntry[] }>(INBOX_MESSAGE, (message, _opts, theme) => {
		const body = typeof message.content === "string" ? message.content : "";
		return new Text(`${theme.fg("accent", "⧉ orchestrator inbox")}\n${body.replace(/^Reports since your previous turn:\n\n/, "")}`, 1, 0);
	});

	const persistMode = () => pi.appendEntry(MODE_ENTRY, mode);

	/**
	 * Bring back workers interrupted by a reload / restart (in the background: session start and the
	 * command return at once). One notice for the whole pass, to the human here and to the
	 * orchestrator through its inbox (the manager adds that entry).
	 */
	const startAutoRestore = (m: Manager) => {
		m.autoRestore().then(
			(summary) => {
				if (!summary || facade.current !== m) return;
				const ctx = ctxRef;
				if (ctx?.hasUI) ctx.ui.notify(summary.text, summary.failed.length ? "warning" : "info");
			},
			(err: unknown) => {
				if (facade.current === m && ctxRef?.hasUI) ctxRef.ui.notify(`orchestrator: auto-restore failed: ${(err as Error).message}`, "error");
			},
		);
	};

	const activate = (ctx: ExtensionContext): string => {
		const m = manager();
		if (m.active) return "orchestrator mode is already on";
		m.claim(ctx.sessionManager.getSessionFile());
		const available = new Set(pi.getAllTools().map((t) => t.name));
		if (!mode.savedTools) mode.savedTools = pi.getActiveTools().filter((t) => !(ORCHESTRATOR_TOOL_NAMES as readonly string[]).includes(t));
		pi.setActiveTools([...READ_ONLY_TOOLS.filter((t) => available.has(t)), ...ORCHESTRATOR_TOOL_NAMES]);
		mode.active = true;
		m.setActive(true);
		prObserver?.start();
		startAutoRestore(m);
		return `orchestrator mode on (${m.orchestratorId}); ${m.list().length} worker(s)`;
	};

	const deactivate = (): string => {
		const m = facade.current;
		if (mode.savedTools) pi.setActiveTools(mode.savedTools);
		mode = { active: false };
		prObserver?.stop();
		m?.setActive(false);
		// keep the claim while workers still run here, so no other pi process can take them over
		if (m && !m.hasRunningWorkers()) m.registry.release();
		return "orchestrator mode off; previous tools restored (workers keep running)";
	};

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		orchestratorIdle = true;
		prObserver?.stop();
		prObserver = undefined;
		let m: Manager | undefined;
		try {
			let root: string;
			try {
				root = await repoRoot(ctx.cwd);
			} catch {
				throw new Error("orchestrator unavailable: pi is not running inside a git repository");
			}
			const registry = new Registry(root);
			const inbox = new Inbox({
				isIdle: () => orchestratorIdle,
				deliver: (text, entries, trigger) =>
					pi.sendMessage({ customType: INBOX_MESSAGE, content: text, display: true, details: { entries } }, { triggerTurn: trigger, deliverAs: "followUp" }),
			});
			const host = new SdkSessionHost(() => ctxRef);
			const notice = (text: string, level: "info" | "warning" | "error") => {
				if (ctxRef?.hasUI) ctxRef.ui.notify(text, level);
				else console.error(text);
			};
			const durable = new DurableSessionHost({
				dir: registry.dir,
				models: () => durableModels(ctxRef),
				workerFor: (conversationId) =>
					registry.all().find((r) => r.runtime === "durable" && r.durableConversationId === conversationId && !r.terminated)?.id,
				// whether a worker's unfinished durable work resumes is the manager's decision
				admit: (conversationId) => mgr.admitDurable(conversationId),
				onHeld: (held) => mgr.heldDurable(held),
				toolsFor: (id) => workerTools(mgr, id),
				// shapes only (name, description, schema): execute goes through toolsFor
				toolTemplates: workerTools({ orchestratorId: registry.orchestratorId } as unknown as Manager, "template"),
				thinkingLevel: () => ctxRef?.thinkingLevel,
				rolloverAt: () => registry.settings.rolloverAt,
				notice,
				onReport: (text) => notice(`orchestrator (durable): ${text}`, "warning"),
			});
			durableHost = durable;
			let publishDefault: Promise<boolean> | undefined;
			const mgr: Manager = new Manager({
				registry,
				host,
				durableHost: durable,
				notice,
				inbox,
				workerTools: (id) => workerTools(mgr, id),
				defaultModel: () => (ctxRef?.model ? `${ctxRef.model.provider}/${ctxRef.model.id}` : undefined),
				// publish by default when origin is GitHub and gh is authenticated (decided once per session)
				publishDefault: () =>
					(publishDefault ??= (async () => (await hasGitHubOrigin(root)) && (await gh.check(root).then(() => true, () => false)))()),
			});
			m = mgr;
			prObserver = new PrObserver({
				target: mgr,
				gh,
				intervalMs: Number(process.env.PI_ORCHESTRATOR_PR_POLL_MS) || POLL_MS,
				behindBaseCompare: process.env.PI_ORCHESTRATOR_BEHIND_BASE === "compare",
				notice: (text, level) => {
					if (ctxRef?.hasUI) ctxRef.ui.notify(text, level);
					else console.error(text);
				},
			});
		} catch (err) {
			m = undefined; // not a git repository, or an unreadable registry: the mode is unavailable
			unavailable = (err as Error).message;
			if (!unavailable.startsWith("orchestrator unavailable")) unavailable = `orchestrator unavailable: ${unavailable}`;
		}
		facade.attach(m);

		// restore the mode recorded in this pi session (survives /reload and `pi -c`)
		mode = { active: false };
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === MODE_ENTRY) mode = { ...(entry.data as ModeState) };
		}
		if (mode.active && m) {
			mode.active = false;
			try {
				activate(ctx);
			} catch (err) {
				if (mode.savedTools) pi.setActiveTools(mode.savedTools);
				mode = { active: false };
				if (ctx.hasUI) ctx.ui.notify((err as Error).message, "warning");
			}
		}
	});

	pi.on("session_shutdown", async (event) => {
		prObserver?.stop();
		prObserver = undefined;
		const m = facade.current;
		if (m) {
			// marks running workers interrupted (on disk) before disposing them; restored on the next start
			await m.shutdown(event.reason);
			// running durable work stays pending in the store and resumes with the next owner
			await durableHost?.close().catch(() => {});
			m.registry.release();
		}
		durableHost = undefined;
		facade.attach(undefined);
		ctxRef = undefined;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		ctxRef = ctx;
		const m = facade.current;
		if (!m) return;
		if (m.active) {
			event.systemPromptOptions.sections ??= {};
			event.systemPromptOptions.sections.orchestrator_role = orchestratorPrompt({ orchestratorId: m.orchestratorId, repoRoot: m.registry.repoRoot });
		} else if (event.systemPromptOptions.sections) {
			delete event.systemPromptOptions.sections.orchestrator_role;
		}
		// reports that waited (checkpoints, idle notes) ride along with this turn
		const batch = m.takeInbox();
		if (batch) return { message: { customType: INBOX_MESSAGE, content: batch.text, display: true, details: { entries: batch.entries } } };
	});

	pi.on("agent_start", async () => {
		orchestratorIdle = false;
	});
	pi.on("agent_settled", async (_event, ctx) => {
		ctxRef = ctx;
		orchestratorIdle = true;
		facade.current?.inboxSettled();
	});

	pi.registerCommand("orchestrator", {
		description: "Orchestrator mode: on | off | status | spawn <name> <prompt> | send <id> <msg> | kill | restore | rename | cleanup | config",
		getArgumentCompletions: (prefix) => {
			const subs = ["on", "off", "status", "spawn", "send", "kill", "restore", "rename", "cleanup", "config"];
			const items = subs.filter((s) => s.startsWith(prefix.trim())).map((s) => ({ value: s, label: s }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const say = (text: string, level: "info" | "warning" | "error" = "info") => {
				if (ctx.hasUI) ctx.ui.notify(text, level);
				else console.log(text);
			};
			const [sub = "", ...rest] = splitArgs(args);
			try {
				const m = manager();
				switch (sub) {
					case "":
						say(m.active ? deactivate() : activate(ctx));
						break;
					case "on":
						say(activate(ctx));
						break;
					case "off":
						say(m.active ? deactivate() : "orchestrator mode is already off");
						break;
					case "status":
					case "list":
						say(
							`orchestrator ${m.active ? "on" : "off"} · ${m.orchestratorId} · ${prObserver?.status() ?? "PR tracking stopped"}\n${formatTable(m.list({ includeTerminated: rest[0] === "all" }))}`,
						);
						break;
					case "spawn": {
						const [name, prompt] = firstArg(firstArg(args)[1]);
						if (!name || !prompt.trim()) throw new Error('usage: /orchestrator spawn "<name>" <prompt>');
						const r = await m.spawn({ name, prompt });
						say(`spawned ${r.id} "${r.name}" on ${r.branch}`);
						break;
					}
					case "send": {
						const [id, msg] = firstArg(firstArg(args)[1]);
						if (!id || !msg.trim()) throw new Error("usage: /orchestrator send <id> <message>");
						await m.sendFromUser(id, msg);
						say(`sent to ${id}`);
						break;
					}
					case "kill": {
						if (!rest[0]) throw new Error("usage: /orchestrator kill <id>");
						const r = await m.kill(rest[0]);
						say(r.worktreePreserved ? `${rest[0]} terminated; worktree kept (${r.reason})` : `${rest[0]} terminated; worktree removed, branch kept`);
						break;
					}
					case "restore": {
						if (!rest[0]) throw new Error("usage: /orchestrator restore <id>");
						const r = await m.restore(rest[0]);
						say(`restored ${r.id} (${r.status})`);
						break;
					}
					case "rename": {
						const [id, ...name] = rest;
						if (!id || !name.length) throw new Error("usage: /orchestrator rename <id> <name>");
						const r = m.rename(id, name.join(" "));
						say(`${r.id} is now "${r.name}"`);
						break;
					}
					case "cleanup": {
						const dryRun = rest.includes("--dry-run") || rest.includes("dry-run");
						const r = await m.cleanup(dryRun);
						say(
							[`${dryRun ? "would remove" : "removed"}: ${r.removed.join(", ") || "none"}`, ...r.skipped.map((s) => `skipped ${s.id}: ${s.reason}`)].join(
								"\n",
							),
						);
						break;
					}
					case "config": {
						const [key, value] = rest;
						const st = m.registry.settings;
						const usage = "usage: /orchestrator config [autoRestore on|off | runtime durable|classic | rolloverAt <percent>]";
						if (!key) {
							say(`autoRestore ${st.autoRestore ? "on" : "off"}\nruntime ${st.runtime} (new workers)\nrolloverAt ${st.rolloverAt}%`);
							break;
						}
						if (key === "autoRestore") {
							if (value !== "on" && value !== "off") throw new Error(usage);
							m.setAutoRestore(value === "on");
							say(`autoRestore ${value}`);
							if (value === "on" && m.active) startAutoRestore(m);
						} else if (key === "runtime") {
							if (value !== "durable" && value !== "classic") throw new Error(usage);
							m.setRuntime(value as WorkerRuntime);
							say(`runtime ${value} for new workers (existing workers keep theirs)`);
						} else if (key === "rolloverAt") {
							const n = Number(String(value ?? "").replace(/%$/, ""));
							m.setRolloverAt(n);
							say(`rolloverAt ${n}%`);
						} else throw new Error(usage);
						break;
					}
					default:
						throw new Error(`unknown sub-command "${sub}"`);
				}
				if (["", "on", "off"].includes(sub)) persistMode();
			} catch (err) {
				say((err as Error).message, "error");
			}
		},
	});

	// ---- UI MOUNT POINT (src/ui is owned by the UI worker) ----
	mountUi(pi, facade);
}
