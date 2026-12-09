/**
 * Human escalation: tell the human (not the orchestrator) when something needs them.
 *
 * Events, derived from the worker records whenever the registry changes:
 * - needs_input: a worker's last report is needs_input;
 * - ready_to_merge: a worker's open PR has `pr.gate.ready` (the merge gate is computed elsewhere); with autoMerge
 *   on, only once the automatic merge of that head was tried and did not merge it (a PR merged automatically
 *   never notifies);
 * - stuck: a worker's last report is stuck, or its PR ran out of repair budget (prFeedback.repairBudgetReported),
 *   or stuck detection flagged it (stuck.flaggedAt, once per episode), or its automatic rollover gave up
 *   after its retry budget (rolloverRetry.gaveUp, once per give-up).
 *
 * Each event has a key (session + report time, PR url + head, ...). A key is acted on once: the keys are
 * persisted in escalations.json next to registry.json, so a /reload, a pi restart or an orchestrator chat
 * rollover does not repeat a notification. The first scan in a state dir without that file only records
 * what is already there (no burst of old events). Only the process that owns the repository notifies.
 *
 * Channels: a pi notification, a terminal bell plus an OSC 9 desktop notification (only when stdout is a
 * TTY), and an optional user command (`notify command <cmd>`), run with `sh -c <cmd>` and given the event
 * as JSON on stdin; event text is never put into the command line. `notify off` records events without
 * notifying (silenced, not deferred).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionRecord } from "../types.ts";
import { clean } from "./pr-observer.ts";

export interface NotifySettings {
	enabled: boolean;
	/** Shell command run per event, event JSON on stdin. */
	command?: string;
}

export const DEFAULT_NOTIFY: NotifySettings = { enabled: true };
export const KEYS_MAX = 2000;
export const COMMAND_TIMEOUT_MS = 15_000;

export type EscalationType = "needs_input" | "ready_to_merge" | "stuck";

export interface EscalationEvent {
	type: EscalationType;
	/** Dedup key (also in the JSON, so a command can dedupe too). */
	key: string;
	session: string;
	name: string;
	/** One line for humans. */
	text: string;
	/** The worker's note (needs_input / stuck reports). */
	note?: string;
	pr?: { number: number; url: string };
	issue?: { number: number; url: string };
	repo: string;
	at: number;
}

/**
 * The events the records show right now (deduplication is the caller's). `holdReady(r)`: the ready-to-merge
 * event of `r` is not due yet (autoMerge will merge it); it is left out, so it is not recorded either.
 */
export function escalationEvents(records: SessionRecord[], repo: string, holdReady?: (r: SessionRecord) => boolean): EscalationEvent[] {
	const out: EscalationEvent[] = [];
	for (const r of records) {
		if (r.terminated || r.kind !== "worker") continue;
		const who = `${r.id} "${clean(r.name)}"`;
		const base = {
			session: r.id,
			name: r.name,
			repo,
			...(r.pr ? { pr: { number: r.pr.number, url: r.pr.url } } : {}),
			...(r.issue ? { issue: { number: r.issue.number, url: r.issue.url } } : {}),
		};
		const rep = r.lastReport;
		if (rep?.kind === "needs_input")
			out.push({ ...base, type: "needs_input", key: `needs_input:${r.id}:${rep.at}`, text: `${who} needs input: ${oneLine(rep.note)}`, note: rep.note, at: rep.at });
		if (rep?.kind === "stuck")
			out.push({ ...base, type: "stuck", key: `stuck:${r.id}:${rep.at}`, text: `${who} is stuck: ${oneLine(rep.note)}`, note: rep.note, at: rep.at });
		// stuck detection (no progress / idle without a report after a nudge): one event per flagged episode
		if (r.stuck?.flaggedAt)
			out.push({
				...base,
				type: "stuck",
				key: `stuck_detected:${r.id}:${r.stuck.flaggedAt}`,
				text: `${who} looks stuck: ${r.stuck.reason === "no_progress" ? "no progress" : "idle without reporting done or needs_input"}, and no status report after a nudge`,
				at: r.stuck.flaggedAt,
			});
		// a rollover that ran out of retries: one event per give-up (a manual retry starts a new budget)
		const rr = r.rolloverRetry;
		if (rr?.gaveUp)
			out.push({
				...base,
				type: "stuck",
				key: `rollover_budget:${r.id}:${r.rollovers ?? 0}:${rr.failures}`,
				text: `${who}: its context rollover failed ${rr.failures} times (${oneLine(rr.error ?? "unknown error")}); automatic retries stopped. /orchestrator rollover ${r.id} retries it`,
				at: r.lastActivityAt,
			});
		const pr = r.pr;
		if (pr?.state === "open" && pr.gate?.ready && !holdReady?.(r))
			out.push({
				...base,
				type: "ready_to_merge",
				key: `ready:${r.id}:${pr.url}:${pr.gate.head}`,
				text: `${who}: PR #${pr.number} is ready to merge: ${pr.url}`,
				at: pr.gate.at,
			});
		const fb = r.prFeedback;
		// the budget starts over when CI turns green on a new head (greenSha): a later exhaustion is a new event
		if (pr?.state === "open" && fb?.repairBudgetReported && fb.url === pr.url)
			out.push({
				...base,
				type: "stuck",
				key: `repair_budget:${r.id}:${pr.url}:${fb.greenSha ?? ""}`,
				text: `${who} is out of repair budget on PR #${pr.number} (automated CI / conflict / review fixes did not converge): ${pr.url}`,
				at: pr.observedAt,
			});
	}
	return out;
}

/**
 * With autoMerge on, a ready PR is the machine's to merge: hold its ready-to-merge notification until the
 * automatic merge of that head was attempted (prFeedback.autoMergeSha) and is no longer running. Merged → the
 * PR is no longer open and nothing is sent; failed → the PR is still open and the human is told.
 */
export function holdReadyForAutoMerge(r: SessionRecord, autoMerge: boolean, merging: (id: string) => boolean): boolean {
	if (!autoMerge) return false;
	const head = r.pr?.gate?.head;
	return r.prFeedback?.autoMergeSha !== head || merging(r.id);
}

function oneLine(s: string, max = 200): string {
	const t = clean(s).replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Bell + OSC 9 notification (iTerm2, Ghostty, WezTerm, Windows Terminal...). Control characters stripped. */
export function terminalSequence(text: string): string {
	// clean() keeps \n and \t; an OSC payload must not carry any control character (BEL would end it)
	const safe = clean(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 240);
	return `\x07\x1b]9;pi-orchestrator: ${safe}\x07`;
}

/** Run `sh -c <command>` with the event JSON on stdin. Resolves with an error text, or undefined on success. */
export function runCommand(command: string, event: EscalationEvent, cwd: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<string | undefined> {
	return new Promise((resolve) => {
		let done = false;
		let stderr = "";
		const finish = (err?: string) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(err);
		};
		const child = spawn("/bin/sh", ["-c", command], { cwd, stdio: ["pipe", "ignore", "pipe"], env: process.env });
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(`timed out after ${Math.round(timeoutMs / 1000)}s`);
		}, timeoutMs);
		timer.unref?.();
		child.stderr?.on("data", (d) => {
			if (stderr.length < 2000) stderr += String(d);
		});
		child.on("error", (e) => finish(e.message));
		child.on("close", (code, signal) => finish(code === 0 ? undefined : `exited with ${code ?? signal}${stderr.trim() ? `: ${stderr.trim().split("\n")[0]}` : ""}`));
		child.stdin?.on("error", () => {}); // a command that does not read stdin
		child.stdin?.end(`${JSON.stringify(event)}\n`);
	});
}

export interface EscalatorOptions {
	/** State dir (escalations.json goes here). */
	dir: string;
	repo: string;
	cwd: string;
	records: () => SessionRecord[];
	isOwner: () => boolean;
	settings: () => NotifySettings;
	/** See escalationEvents: hold a ready-to-merge event while autoMerge is still to merge the PR. */
	holdReady?: (r: SessionRecord) => boolean;
	notice: (text: string, level: "info" | "warning") => void;
	/** Terminal output (default: process.stdout when it is a TTY). */
	terminal?: (seq: string) => void;
	run?: (command: string, event: EscalationEvent, cwd: string) => Promise<string | undefined>;
}

export class Escalator {
	private readonly o: EscalatorOptions;
	private readonly file: string;
	private keys: string[] | undefined;
	private scheduled = false;
	/** Commands in flight (tests await them). */
	private pending = new Set<Promise<unknown>>();

	constructor(opts: EscalatorOptions) {
		this.o = opts;
		this.file = join(opts.dir, "escalations.json");
	}

	/** Scan soon (coalesces a burst of registry changes). */
	schedule(): void {
		if (this.scheduled) return;
		this.scheduled = true;
		queueMicrotask(() => {
			this.scheduled = false;
			this.scan();
		});
	}

	async idle(): Promise<void> {
		while (this.pending.size) await Promise.all([...this.pending]);
	}

	private load(): { keys: string[]; fresh: boolean } {
		if (this.keys) return { keys: this.keys, fresh: false };
		if (!existsSync(this.file)) return { keys: (this.keys = []), fresh: true };
		try {
			const data = JSON.parse(readFileSync(this.file, "utf8")) as { keys?: unknown };
			this.keys = Array.isArray(data.keys) ? data.keys.filter((k): k is string => typeof k === "string") : [];
		} catch {
			this.keys = []; // unreadable: start over (at worst one repeat per current event)
		}
		return { keys: this.keys, fresh: false };
	}

	private save(keys: string[]): void {
		mkdirSync(this.o.dir, { recursive: true });
		const tmp = `${this.file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify({ version: 1, keys }, null, 2));
		renameSync(tmp, this.file);
	}

	/** Find new events, record them, and notify (unless silenced). Returns the new events. */
	scan(): EscalationEvent[] {
		if (!this.o.isOwner()) return [];
		this.keys = undefined; // another process may have owned the repo meanwhile: read the file again
		const { keys, fresh } = this.load();
		const known = new Set(keys);
		const events = escalationEvents(this.o.records(), this.o.repo, this.o.holdReady).filter((e) => !known.has(e.key));
		if (!events.length && !fresh) return [];
		for (const e of events) keys.push(e.key);
		if (keys.length > KEYS_MAX) keys.splice(0, keys.length - KEYS_MAX);
		this.save(keys);
		if (fresh) return []; // first run here: what is already there is the baseline
		const s = this.o.settings();
		if (!s.enabled) return events;
		for (const e of events) this.deliver(e, s);
		return events;
	}

	private deliver(e: EscalationEvent, s: NotifySettings): void {
		this.o.notice(`orchestrator: ${e.text}`, e.type === "ready_to_merge" ? "info" : "warning");
		const term = this.o.terminal ?? ((seq: string) => process.stdout.isTTY && process.stdout.write(seq));
		try {
			term(terminalSequence(e.text));
		} catch {}
		const cmd = s.command?.trim();
		if (!cmd) return;
		const p = (this.o.run ?? runCommand)(cmd, e, this.o.cwd).then(
			(err) => {
				if (err) this.o.notice(`orchestrator: notify command failed for ${e.type} ${e.session}: ${err}`, "warning");
			},
			() => {},
		);
		this.pending.add(p);
		p.finally(() => this.pending.delete(p));
	}
}
