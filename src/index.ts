/**
 * pi-orchestrator: an opt-in /orchestrator mode. The main pi session becomes a coordinator that
 * spawns worker sessions (in-process AgentSessions, each in its own git worktree).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { OrchestratorFacade } from "./core/facade.ts";
import { SdkSessionHost } from "./core/host.ts";
import { Inbox, type InboxEntry } from "./core/inbox.ts";
import { Manager } from "./core/manager.ts";
import { orchestratorPrompt } from "./core/prompts.ts";
import { Registry } from "./core/registry.ts";
import { formatTable, ORCHESTRATOR_TOOL_NAMES, orchestratorTools, workerTools } from "./core/tools.ts";
import { repoRoot } from "./core/worktree.ts";
import { mountUi } from "./ui/index.ts";

const MODE_ENTRY = "orchestrator-mode";
const INBOX_MESSAGE = "orchestrator-inbox";
const STATUS_KEY = "orchestrator";
/** Read-only built-ins the orchestrator keeps while the mode is on (bash is dropped: not separable). */
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

interface ModeState {
	active: boolean;
	savedTools?: string[];
}

/** Split command args, honouring "double" and 'single' quotes. */
export function splitArgs(input: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	for (let m = re.exec(input); m; m = re.exec(input)) out.push(m[1] ?? m[2] ?? m[3]);
	return out;
}

export default function orchestratorExtension(pi: ExtensionAPI): void {
	const facade = new OrchestratorFacade();
	let ctxRef: ExtensionContext | undefined;
	let mode: ModeState = { active: false };
	let orchestratorIdle = true;
	let unsubscribeStatus: (() => void) | undefined;

	const manager = () => {
		const m = facade.current;
		if (!m) throw new Error("orchestrator unavailable: pi is not running inside a git repository");
		return m;
	};

	for (const t of orchestratorTools(manager)) pi.registerTool({ ...t, defaultActive: false });

	pi.registerMessageRenderer<{ entries: InboxEntry[] }>(INBOX_MESSAGE, (message, _opts, theme) => {
		const body = typeof message.content === "string" ? message.content : "";
		return new Text(`${theme.fg("accent", "⧉ orchestrator inbox")}\n${body.replace(/^Reports since your previous turn:\n\n/, "")}`, 1, 0);
	});

	const updateStatus = () => {
		const ctx = ctxRef;
		if (!ctx?.hasUI) return;
		const m = facade.current;
		if (!m?.active) ctx.ui.setStatus(STATUS_KEY, undefined);
		else {
			const n = m.list().length;
			ctx.ui.setStatus(STATUS_KEY, `orchestrator · ${n} worker${n === 1 ? "" : "s"}`);
		}
	};

	const persistMode = () => pi.appendEntry(MODE_ENTRY, mode);

	const activate = (ctx: ExtensionContext): string => {
		const m = manager();
		if (m.active) return "orchestrator mode is already on";
		const other = m.registry.claim(ctx.sessionManager.getSessionFile());
		if (other) throw new Error(`another pi process (pid ${other}) is already the orchestrator for this repository`);
		const available = new Set(pi.getAllTools().map((t) => t.name));
		if (!mode.savedTools) mode.savedTools = pi.getActiveTools().filter((t) => !(ORCHESTRATOR_TOOL_NAMES as readonly string[]).includes(t));
		pi.setActiveTools([...READ_ONLY_TOOLS.filter((t) => available.has(t)), ...ORCHESTRATOR_TOOL_NAMES]);
		mode.active = true;
		m.setActive(true);
		return `orchestrator mode on (${m.orchestratorId}); ${m.list().length} worker(s)`;
	};

	const deactivate = (): string => {
		const m = facade.current;
		if (mode.savedTools) pi.setActiveTools(mode.savedTools);
		mode = { active: false };
		m?.setActive(false);
		m?.registry.release();
		return "orchestrator mode off; previous tools restored (workers keep running)";
	};

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		orchestratorIdle = true;
		let m: Manager | undefined;
		try {
			const root = await repoRoot(ctx.cwd);
			const registry = new Registry(root);
			const inbox = new Inbox({
				isIdle: () => orchestratorIdle,
				deliver: (text, entries, trigger) =>
					pi.sendMessage({ customType: INBOX_MESSAGE, content: text, display: true, details: { entries } }, { triggerTurn: trigger, deliverAs: "followUp" }),
			});
			const host = new SdkSessionHost(() => ctxRef);
			const mgr: Manager = new Manager({
				registry,
				host,
				inbox,
				workerTools: (id) => workerTools(mgr, id),
				defaultModel: () => (ctxRef?.model ? `${ctxRef.model.provider}/${ctxRef.model.id}` : undefined),
			});
			m = mgr;
		} catch {
			m = undefined; // not a git repository: the mode is unavailable
		}
		facade.attach(m);
		unsubscribeStatus?.();
		unsubscribeStatus = facade.onChange((e) => e.type === "sessions" && updateStatus());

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
		updateStatus();
	});

	pi.on("session_shutdown", async () => {
		const m = facade.current;
		unsubscribeStatus?.();
		unsubscribeStatus = undefined;
		if (m) {
			await m.shutdown();
			if (m.active) m.registry.release();
		}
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
		description: "Orchestrator mode: on | off | status | spawn <name> <prompt> | send <id> <msg> | kill | restore | rename | cleanup",
		getArgumentCompletions: (prefix) => {
			const subs = ["on", "off", "status", "spawn", "send", "kill", "restore", "rename", "cleanup"];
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
						say(`orchestrator ${m.active ? "on" : "off"} · ${m.orchestratorId}\n${formatTable(m.list({ includeTerminated: rest[0] === "all" }))}`);
						break;
					case "spawn": {
						const [name, ...prompt] = rest;
						if (!name || !prompt.length) throw new Error('usage: /orchestrator spawn "<name>" <prompt>');
						const r = await m.spawn({ name, prompt: prompt.join(" ") });
						say(`spawned ${r.id} "${r.name}" on ${r.branch}`);
						break;
					}
					case "send": {
						const [id, ...msg] = rest;
						if (!id || !msg.length) throw new Error("usage: /orchestrator send <id> <message>");
						await m.sendFromUser(id, msg.join(" "));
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
