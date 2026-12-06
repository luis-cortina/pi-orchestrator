/**
 * Execution environments for durable workers, one per worktree, with crash cleanup of bash children.
 *
 * pi-durable's NodeExecutionEnv starts each command in its own process group (detached) and kills
 * the groups it still tracks on cleanup(). A pi process that is SIGKILLed never runs cleanup(), so
 * its children keep running. We record every child pid (with its start time) in a small JSON file
 * next to the store while it runs; the next process that opens the store kills the groups that are
 * still alive and were started by us (same pid, same process group, matching age).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

export interface ChildRecord {
	pid: number;
	/** ms epoch when we saw the child start. */
	startedAt: number;
	cwd: string;
}

export interface OrphanReport {
	killed: ChildRecord[];
}

/** Tracks the bash children of every environment in a JSON file (atomic rewrite on each change). */
export class ChildTracker {
	readonly file: string;
	private children = new Map<number, ChildRecord>();

	constructor(file: string) {
		this.file = file;
	}

	add(rec: ChildRecord): void {
		this.children.set(rec.pid, rec);
		this.write();
	}

	delete(pid: number): void {
		if (this.children.delete(pid)) this.write();
	}

	private write(): void {
		try {
			mkdirSync(dirname(this.file), { recursive: true });
			const tmp = `${this.file}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify([...this.children.values()]));
			renameSync(tmp, this.file);
		} catch {
			// best effort: losing the record only means an orphan is not cleaned up
		}
	}

	/**
	 * Kill the process groups a previous (crashed) process left behind, then forget them.
	 * Only call while holding the store: no live process of ours may have children in the file.
	 */
	reapOrphans(now = Date.now()): OrphanReport {
		const killed: ChildRecord[] = [];
		let recs: ChildRecord[] = [];
		try {
			if (existsSync(this.file)) recs = JSON.parse(readFileSync(this.file, "utf8")) as ChildRecord[];
		} catch {
			recs = [];
		}
		for (const r of recs) {
			if (!Number.isInteger(r?.pid) || r.pid <= 1) continue;
			if (!isOurChild(r, now)) continue;
			try {
				process.kill(-r.pid, "SIGKILL");
				killed.push(r);
			} catch {
				try {
					process.kill(r.pid, "SIGKILL");
					killed.push(r);
				} catch {}
			}
		}
		this.children.clear();
		this.write();
		return { killed };
	}
}

/** Alive, leads its own process group, and is about as old as our record says (guards pid reuse). */
function isOurChild(r: ChildRecord, now: number): boolean {
	try {
		process.kill(r.pid, 0);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	let out: string;
	try {
		out = execFileSync("ps", ["-o", "pgid=,etime=", "-p", String(r.pid)], { encoding: "utf8" }).trim();
	} catch {
		return false;
	}
	const [pgid, etime] = out.split(/\s+/);
	if (Number(pgid) !== r.pid) return false;
	const age = parseEtime(etime ?? "");
	if (age === undefined) return false;
	const expected = (now - r.startedAt) / 1000;
	return Math.abs(age - expected) <= 30;
}

/** ps etime: [[dd-]hh:]mm:ss → seconds. */
export function parseEtime(s: string): number | undefined {
	const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim());
	if (!m) return undefined;
	const [, d, h, mi, se] = m;
	return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(mi) * 60 + Number(se);
}

/**
 * One NodeExecutionEnv per working directory. Its child-pid set is wrapped so that every child it
 * starts or forgets is mirrored into the tracker. If pi-durable changes that internal field, the
 * environment still works; only the orphan cleanup is lost.
 */
export class EnvPool {
	private envs = new Map<string, NodeExecutionEnv>();
	private readonly tracker: ChildTracker | undefined;

	constructor(tracker?: ChildTracker) {
		this.tracker = tracker;
	}

	get(cwd: string): NodeExecutionEnv {
		let env = this.envs.get(cwd);
		if (!env) {
			env = new NodeExecutionEnv({ cwd });
			this.instrument(env, cwd);
			this.envs.set(cwd, env);
		}
		return env;
	}

	private instrument(env: NodeExecutionEnv, cwd: string): void {
		const tracker = this.tracker;
		const holder = env as unknown as { activeChildPids?: Set<number> };
		if (!tracker || !(holder.activeChildPids instanceof Set)) return;
		const inner = holder.activeChildPids;
		const tracked = new (class extends Set<number> {
			override add(pid: number) {
				tracker.add({ pid, startedAt: Date.now(), cwd });
				return super.add(pid);
			}
			override delete(pid: number) {
				tracker.delete(pid);
				return super.delete(pid);
			}
		})(inner);
		holder.activeChildPids = tracked;
	}

	/** Kill every child still running (clean shutdown). */
	async cleanup(): Promise<void> {
		for (const env of this.envs.values()) {
			try {
				await env.cleanup(BACKGROUND_CONTEXT);
			} catch {}
		}
		this.envs.clear();
	}
}
