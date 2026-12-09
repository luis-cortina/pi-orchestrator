/**
 * Orchestrator mode as pi's default: whether a pi start turns the mode on by itself.
 *
 * The persistent switch (`/orchestrator default on|off`) lives in the extension's own state
 * (`<orchestrator home>/config.json`), never in pi's settings. `PI_ORCHESTRATOR` overrides it for one
 * process: 0/off/false starts a plain pi, 1/on/true opts in (also in non-interactive modes: tests).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
	return argv.some((a) => ["-c", "--continue", "-r", "--resume", "--session", "--fork"].includes(a));
}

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
