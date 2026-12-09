/**
 * Orchestrator mode as pi's default: whether a pi start turns the mode on by itself.
 *
 * The persistent switch (`/orchestrator default on|off`) lives in the extension's own state
 * (`<orchestrator home>/config.json`), never in pi's settings. `PI_ORCHESTRATOR` overrides it for one
 * process: 0/off/false starts a plain pi, 1/on/true opts in (also in non-interactive modes: tests).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { orchestratorHome } from "./registry.ts";

interface GlobalConfig {
	/** Turn the mode on when pi starts (default true). */
	defaultMode?: boolean;
}

export function configFile(home = orchestratorHome()): string {
	return join(home, "config.json");
}

/** The persistent default (on when never set). Throws on an unreadable file. */
export function readDefaultMode(home = orchestratorHome()): boolean {
	const file = configFile(home);
	if (!existsSync(file)) return true;
	const data = JSON.parse(readFileSync(file, "utf8")) as GlobalConfig;
	return data.defaultMode !== false;
}

export function writeDefaultMode(on: boolean, home = orchestratorHome()): void {
	const file = configFile(home);
	let data: GlobalConfig = {};
	try {
		if (existsSync(file)) data = JSON.parse(readFileSync(file, "utf8")) as GlobalConfig;
	} catch {} // an unreadable file is replaced
	data.defaultMode = on;
	mkdirSync(home, { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
	renameSync(tmp, file);
}

/** PI_ORCHESTRATOR: "on" / "off" for this process, undefined when unset or unrecognised. */
export function envOverride(value = process.env.PI_ORCHESTRATOR): "on" | "off" | undefined {
	const v = value?.trim().toLowerCase();
	if (!v) return undefined;
	if (["0", "off", "false", "no"].includes(v)) return "off";
	if (["1", "on", "true", "yes"].includes(v)) return "on";
	return undefined;
}

/** Did pi's command line open a specific session (continue, resume, session file, fork)? */
export function explicitSessionArg(argv: readonly string[] = process.argv): boolean {
	return argv.some((a) => ["-c", "--continue", "-r", "--resume", "--session", "--fork"].includes(a) || /^--(session|fork)=/.test(a));
}

type ParseArgs = (args: string[]) => { messages?: string[]; fileArgs?: string[] };
let parser: Promise<ParseArgs | undefined> | undefined;

/** pi's own command-line parser (not in the package's exports: loaded by file). */
function piParseArgs(): Promise<ParseArgs | undefined> {
	parser ??= (async () => {
		try {
			const index = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
			const mod = (await import(pathToFileURL(join(dirname(index), "cli", "args.js")).href)) as { parseArgs?: ParseArgs };
			return typeof mod.parseArgs === "function" ? mod.parseArgs : undefined;
		} catch {
			return undefined;
		}
	})();
	return parser;
}

/**
 * Did pi start with a prompt of its own (`pi "<message>"`, `pi @file`)? pi submits it after
 * session_start, so the default must not run at all then. Without pi's parser, any argument that is
 * not a flag (or a known flag's value) counts as a prompt (the cautious answer: stay plain).
 */
export async function startupPromptArg(argv: readonly string[] = process.argv.slice(2), parse?: ParseArgs | null): Promise<boolean> {
	const p = parse === null ? undefined : (parse ?? (await piParseArgs()));
	if (p) {
		try {
			const r = p([...argv]);
			return (r.messages?.length ?? 0) > 0 || (r.fileArgs?.length ?? 0) > 0;
		} catch {}
	}
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--") return i + 1 < argv.length;
		if (VALUE_FLAGS.has(a)) i++;
		else if (!a.startsWith("-")) return true;
	}
	return false;
}

/** pi 1.8 flags that take a value (for the fallback parse). */
const VALUE_FLAGS = new Set(
	"--provider --model --api-key --system-prompt --append-system-prompt --name -n --session --session-id --fork --session-dir --models --tools -t --exclude-tools -xt --thinking --export --extension -e --skill --prompt-template --theme --mode --use-theme --tui-mode".split(
		" ",
	),
);

export interface StartupFacts {
	/** session_start's reason ("startup", "reload", "new", "resume", "fork"). */
	reason: string | undefined;
	/** pi's run mode ("tui", "rpc", "json", "print"). */
	uiMode: string | undefined;
	env: "on" | "off" | undefined;
	defaultOn: boolean;
	/** Why the mode cannot run here (not a git repository, ...), when it cannot. */
	unavailable?: string;
	/** The session recorded the mode itself (on, or turned off with /orchestrator off). */
	hasModeEntry: boolean;
	sessionFile: string | undefined;
	/** The user opened a specific, existing session (command-line flag, or it already has messages). */
	explicitSession: boolean;
	/** That session is a recorded orchestrator chat. */
	isChat: boolean;
	/** Pid of another live pi process that owns the repo's orchestrator. */
	otherOwner: number | undefined;
	/** pi started with a prompt (positional message or @file), submitted right after session start. */
	startupPrompt?: boolean;
}

export interface StartupDecision {
	activate: boolean;
	/** Why (shown by /orchestrator status). */
	why: string;
	/** Tell the human once (only when another pi process owns the repo). */
	notice?: string;
}

export function startupDecision(f: StartupFacts): StartupDecision {
	const no = (why: string, notice?: string): StartupDecision => ({ activate: false, why, notice });
	if (f.env === "off") return no("PI_ORCHESTRATOR is off for this pi process");
	if (!f.defaultOn && f.env !== "on") return no("the default is off (/orchestrator default on turns it back on)");
	if (f.unavailable) return no(f.unavailable);
	if (f.hasModeEntry) return no("turned off in this chat (/orchestrator off); /orchestrator turns it on");
	if (f.reason !== "startup") return no(`the default applies when pi starts, not on a session ${f.reason ?? "change"}`);
	if (f.uiMode !== "tui" && f.env !== "on") return no(`pi runs non-interactively (${f.uiMode ?? "unknown mode"}); PI_ORCHESTRATOR=1 opts in`);
	if (!f.sessionFile) return no("this pi session is not saved (--no-session)");
	if (f.explicitSession && !f.isChat) return no("pi opened a specific session that is not an orchestrator chat");
	if (f.startupPrompt) return no("pi started with a prompt of its own (pi \"<prompt>\" or @file)");
	if (f.otherOwner !== undefined) {
		const why = `another pi process (pid ${f.otherOwner}) runs the orchestrator for this repository`;
		return no(why, `orchestrator: ${why}; this pi stays plain`);
	}
	return { activate: true, why: "turned on by the default when pi started" };
}

/**
 * Run a command as soon as pi is idle (only a command can switch sessions). Returns a cancel function.
 */
export function deferCommand(
	pi: { sendUserMessage(text: string, opts?: { expandPromptTemplates?: boolean }): void },
	ctx: { isIdle(): boolean },
	command: string,
	onError: (err: Error) => void,
	pollMs = 50,
): () => void {
	const timer = setInterval(() => {
		try {
			if (!ctx.isIdle()) return;
		} catch {
			clearInterval(timer); // stale context: the session changed meanwhile
			return;
		}
		clearInterval(timer);
		try {
			pi.sendUserMessage(command, { expandPromptTemplates: true });
		} catch (err) {
			onError(err as Error);
		}
	}, pollMs);
	timer.unref?.();
	return () => clearInterval(timer);
}
