/**
 * pi-orchestrator: an opt-in /orchestrator mode. The main pi session becomes a coordinator that
 * spawns worker sessions (in-process AgentSessions, each in its own git worktree).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { ChatStore } from "./core/chats.ts";
import { DurableSessionHost } from "./core/durable-host.ts";
import { OrchestratorFacade } from "./core/facade.ts";
import { SdkSessionHost } from "./core/host.ts";
import { CliGhClient, type GhClient } from "./core/gh.ts";
import { Inbox, type InboxEntry } from "./core/inbox.ts";
import { Manager } from "./core/manager.ts";
import { POLL_MS, PrObserver } from "./core/pr-observer.ts";
import { orchestratorPrompt } from "./core/prompts.ts";
import { Registry } from "./core/registry.ts";
import { formatTable, ORCHESTRATOR_TOOL_NAMES, orchestratorTools, workerTools } from "./core/tools.ts";
import type { WorkerRuntime } from "./types.ts";
import type { NotifySettings } from "./core/escalation.ts";
import type { IntakeSettings } from "./core/intake.ts";
import { hasGitHubOrigin, repoRoot } from "./core/worktree.ts";
import { HANDOFF_MESSAGE, OrchestratorChat } from "./orchestrator-chat.ts";
import { historyTool } from "./history-tool.ts";
import { DEFAULT_NOTIFY, Escalator } from "./core/escalation.ts";
import { DEFAULT_INTAKE, DEFAULT_INTAKE_MAX, IntakeObserver, INTAKE_MAX_LIMIT, INTAKE_POLL_MS, intakeTool, resolveOriginRepo } from "./core/intake.ts";
import { execFile } from "node:child_process";
import { git } from "./core/worktree.ts";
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
	/** Orchestrator chats and their mirror (SQLite); opened with the manager in session_start. */
	let chatStore: ChatStore | undefined;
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
	pi.registerTool({ ...historyTool(() => chatStore), defaultActive: false });
	/** Issue intake (opt-in) and human escalation; created in session_start like the PR observer. */
	let intake: IntakeObserver | undefined;
	let stopEscalation: (() => void) | undefined;
	pi.registerTool({ ...intakeTool(() => intake), defaultActive: false });

	const notify = (text: string, level: "info" | "warning" | "error") => {
		try {
			if (ctxRef?.hasUI) return ctxRef.ui.notify(text, level);
		} catch {}
		console.error(text);
	};
	const orchChat = new OrchestratorChat({
		pi,
		store: () => chatStore,
		active: () => !!facade.current?.active,
		rolloverAt: () => facade.current?.rolloverAt ?? 70,
		facts: () => {
			const m = facade.current;
			return m ? `Orchestrator id: ${m.orchestratorId}. Current workers (from the registry):\n${formatTable(m.list())}` : "";
		},
		modeEntry: () => ({ customType: MODE_ENTRY, data: { ...mode, active: true } }),
		notice: notify,
		ownSwitch: (on) => facade.current?.markOwnSwitch(on),
	});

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
		intake?.start();
		startAutoRestore(m);
		orchChat.attach(ctx);
		const chat = orchChat.current;
		return `orchestrator mode on (${m.orchestratorId}); ${m.list().length} worker(s)${chat ? `; chat #${chat.id}` : ""}`;
	};

	const deactivate = (): string => {
		const m = facade.current;
		if (mode.savedTools) pi.setActiveTools(mode.savedTools);
		mode = { active: false };
		prObserver?.stop();
		intake?.stop();
		orchChat.clearActivation();
		orchChat.detach();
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
		intake?.stop();
		intake = undefined;
		stopEscalation?.();
		stopEscalation = undefined;
		let m: Manager | undefined;
		try {
			let root: string;
			try {
				root = await repoRoot(ctx.cwd);
			} catch {
				throw new Error("orchestrator unavailable: pi is not running inside a git repository");
			}
			const registry = new Registry(root);
			chatStore = new ChatStore(registry.dir);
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
			// the configured URL (not `remote get-url`, which applies url.*.insteadOf rewrites)
			// an ssh host alias (Host work / HostName github.com) is resolved with `ssh -G <alias>`
			const sshHostname = (alias: string) =>
				new Promise<string | undefined>((res) =>
					execFile("ssh", ["-G", "--", alias], { timeout: 5000 }, (err, out) => res(err ? undefined : /^hostname (\S+)$/m.exec(String(out))?.[1])),
				);
			const originRepo = () =>
				git(root, ["config", "--get", "remote.origin.url"]).then(
					(url) => resolveOriginRepo(url, sshHostname),
					() => undefined,
				);
			intake = new IntakeObserver({
				gh,
				intervalMs: Number(process.env.PI_ORCHESTRATOR_INTAKE_POLL_MS) || INTAKE_POLL_MS,
				notice,
				target: {
					get active() {
						return mgr.active;
					},
					repoRoot: root,
					isOwner: () => mgr.isOwner(),
					settings: () => registry.settings.intake ?? DEFAULT_INTAKE,
					records: () => registry.all(),
					spawn: (o) => mgr.spawn(o),
					notifyOrchestrator: (e) => mgr.notifyOrchestrator(e),
					originRepo,
					unlinkIssue: (id) => {
						if (!mgr.isOwner()) mgr.claim();
						registry.update(id, { issue: undefined });
					},
				},
			});
			const esc = new Escalator({
				dir: registry.dir,
				repo: root,
				cwd: root,
				records: () => registry.all(),
				isOwner: () => registry.isOwner(),
				settings: () => registry.settings.notify ?? DEFAULT_NOTIFY,
				notice,
			});
			stopEscalation = registry.onChange(() => esc.schedule());
			esc.schedule();
		} catch (err) {
			m = undefined; // not a git repository, or an unreadable registry: the mode is unavailable
			chatStore?.close();
			chatStore = undefined;
			unavailable = (err as Error).message;
			if (!unavailable.startsWith("orchestrator unavailable")) unavailable = `orchestrator unavailable: ${unavailable}`;
		}
		facade.attach(m);

		// restore the mode recorded in this pi session (survives /reload and `pi -c`)
		mode = { active: false };
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === MODE_ENTRY) mode = { ...(entry.data as ModeState) };
		}
		// /orchestrator switched here to continue this chat: the mode comes on even if it was left off. The
		// flag is consumed on every start of the chat, so it never fires later (after an /orchestrator off)
		const switchedOn = orchChat.takeActivation(ctx) && !mode.active && !!m;
		if (switchedOn) mode.active = true;
		if (mode.active && m) {
			mode.active = false;
			try {
				const on = activate(ctx);
				// the session's own mode entry said off: record it on, so a reload keeps it on
				if (switchedOn) persistMode();
				if (ctx.hasUI) ctx.ui.notify(on, "info");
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
		intake?.stop();
		intake = undefined;
		stopEscalation?.();
		stopEscalation = undefined;
		const m = facade.current;
		if (m) {
			// marks running workers interrupted (on disk) before disposing them; restored on the next start
			await m.shutdown(event.reason);
			// running durable work stays pending in the store and resumes with the next owner
			await durableHost?.close().catch(() => {});
			m.registry.release();
		}
		durableHost = undefined;
		orchChat.detach();
		chatStore?.close();
		chatStore = undefined;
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
		// in the background: writing a handoff note is a model call
		orchChat.settled(ctx).catch((err: Error) => notify(`orchestrator: rollover check failed: ${err.message}`, "warning"));
	});

	// every orchestrator message goes to the chat mirror (SQLite) while the mode is on
	pi.on("message_end", async (event) => {
		orchChat.mirror(event.message as never);
	});

	// pi's compaction (automatic or /compact) becomes a rollover: the handoff note is the summary
	pi.on("session_before_compact", async (event, ctx) => {
		ctxRef = ctx;
		return orchChat.beforeCompact(event, ctx);
	});

	pi.registerCommand("orchestrator", {
		description:
			"Orchestrator mode: on | off | status | spawn <name> <prompt> | send <id> <msg> | kill | restore | rename | cleanup | config | rollover | intake [poll|retry <n>]",
		getArgumentCompletions: (prefix) => {
			const subs = ["on", "off", "status", "spawn", "send", "kill", "restore", "rename", "cleanup", "config", "rollover", "intake"];
			const items = subs.filter((s) => s.startsWith(prefix.trim())).map((s) => ({ value: s, label: s }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const say = (text: string, level: "info" | "warning" | "error" = "info") => {
				// after a session switch (rollover, latest chat) this context is stale: the new session's is in ctxRef
				const target = ctxRef && ctxRef !== ctx ? ctxRef : ctx;
				try {
					if (target.hasUI) return target.ui.notify(text, level);
				} catch {}
				console.log(text);
			};
			/** `/orchestrator` and `on`: continue in the latest orchestrator chat when this one is not it. */
			/** Set when this command replaced the session: the old pi / ctx are stale from then on. */
			let replaced = false;
			const toLatest = async (): Promise<boolean> => {
				// ownership first: a second pi process must not land on the session the owner is using
				manager().claim(ctx.sessionManager.getSessionFile());
				const moved = await orchChat.switchToLatest(ctx);
				if (moved) {
					replaced = true;
					say(moved);
				}
				return !!moved;
			};
			const [sub = "", ...rest] = splitArgs(args);
			try {
				const m = manager();
				switch (sub) {
					case "":
						if (m.active) say(deactivate());
						else if (!(await toLatest())) say(activate(ctx));
						break;
					case "on":
						if (!(await toLatest())) say(activate(ctx));
						break;
					case "rollover":
						replaced = true;
						say(await orchChat.rollover(ctx));
						break;
					case "off":
						say(m.active ? deactivate() : "orchestrator mode is already off");
						break;
					case "status":
					case "list":
						say(
							`orchestrator ${m.active ? "on" : "off"} · ${m.orchestratorId} · ${prObserver?.status() ?? "PR tracking stopped"} · ${intake?.status() ?? "issue intake off"}\n${formatTable(m.list({ includeTerminated: rest[0] === "all" }))}`,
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
					case "intake": {
						if (!intake) throw new Error("issue intake is not available");
						if (rest[0] === "retry") {
							say(intake.retry(Number(String(rest[1] ?? "").replace(/^#/, ""))));
							break;
						}
						if (rest[0] === "poll") {
							if (!m.active) throw new Error("turn orchestrator mode on first: intake runs only while it is on");
							await intake.pollOnce({ force: true });
						} else if (rest[0]) throw new Error("usage: /orchestrator intake [poll | retry <issue>]");
						say(intake.report());
						break;
					}
					case "config": {
						const [key, value] = rest;
						const st = m.registry.settings;
						if (key === "intake" || key === "notify") {
							if (!m.isOwner()) m.claim();
							say(key === "intake" ? configIntake(m, rest.slice(1)) : configNotify(m, firstArg(firstArg(args)[1])[1]));
							if (key === "intake" && m.active) intake?.pollOnce({ force: true }).catch(() => {});
							break;
						}
						const usage =
							"usage: /orchestrator config [autoRestore on|off | runtime durable|classic | rolloverAt <percent> | intake on|off|label <name|none>|assignee <login|*|none|any>|max <n> | notify on|off|command <cmd>|command off]";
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
				// the new session got its mode entry when it was created (or already has it)
				if (["", "on", "off"].includes(sub) && !replaced) persistMode();
			} catch (err) {
				say((err as Error).message, "error");
			}
		},
	});

	// ---- UI MOUNT POINT (src/ui is owned by the UI worker) ----
	mountUi(pi, facade);
}

// ---- issue intake / escalation settings (`/orchestrator config intake|notify ...`) ----

function intakeLine(s: IntakeSettings | undefined): string {
	const i = s ?? DEFAULT_INTAKE;
	return `intake ${i.enabled ? "on" : "off"} (label ${i.label ? JSON.stringify(i.label) : "any"}, assignee ${i.assignee ?? "any"}, max ${i.max ?? DEFAULT_INTAKE_MAX} workers)`;
}

function notifyLine(s: NotifySettings | undefined): string {
	const n = s ?? DEFAULT_NOTIFY;
	return `notify ${n.enabled ? "on" : "off"}${n.command ? ` (command: ${n.command})` : ""}`;
}

/** `config intake on|off | label <name|none> | assignee <login|*|none|any> | max <n>` */
export function configIntake(m: Pick<Manager, "registry">, args: string[]): string {
	const cur = { ...DEFAULT_INTAKE, ...m.registry.settings.intake };
	const [k, v] = args;
	const usage = `usage: /orchestrator config intake on|off | label <name|none> | assignee <login|*|none|any> | max <1-${INTAKE_MAX_LIMIT}>`;
	if (k === "on" || k === "off") cur.enabled = k === "on";
	else if (k === "label" && v) cur.label = v === "none" ? undefined : v;
	else if (k === "assignee" && v) cur.assignee = v === "any" ? undefined : v;
	else if (k === "max" && v) {
		const n = Number(v);
		if (!Number.isInteger(n) || n < 1 || n > INTAKE_MAX_LIMIT) throw new Error(`intake max must be a whole number from 1 to ${INTAKE_MAX_LIMIT}`);
		cur.max = n;
	}
	else if (!k) return intakeLine(cur);
	else throw new Error(usage);
	if (!cur.label && !cur.assignee) throw new Error("intake needs a label or an assignee to select issues (both are unset)");
	if (!cur.label && (cur.assignee === "*" || cur.assignee?.toLowerCase() === "none"))
		throw new Error(`assignee ${cur.assignee} without a label would select every ${cur.assignee === "*" ? "assigned" : "unassigned"} issue: set a label too`);
	if ((cur.label ?? "").startsWith("-") || (cur.assignee ?? "").startsWith("-")) throw new Error("label and assignee must not start with \"-\"");
	m.registry.setSettings({ intake: cur });
	return intakeLine(cur);
}

/** `config notify on|off | command <cmd> | command off`; `rawRest` is the text after "notify". */
export function configNotify(m: Pick<Manager, "registry">, rawRest: string): string {
	const cur = { ...DEFAULT_NOTIFY, ...m.registry.settings.notify };
	const [k, cmd] = firstArg(rawRest);
	if (k === "on" || k === "off") cur.enabled = k === "on";
	else if (k === "command" && cmd.trim()) cur.command = cmd.trim() === "off" ? undefined : cmd.trim();
	else if (!k) return notifyLine(cur);
	else throw new Error("usage: /orchestrator config notify on|off | command <shell command> | command off");
	m.registry.setSettings({ notify: cur });
	return notifyLine(cur);
}
