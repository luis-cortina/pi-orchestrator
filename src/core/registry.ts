/**
 * Session records: id/slot allocation, status derivation, persistence and change events.
 * State lives in <stateDir>/registry.json, outside the repo.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { type Activity, CONTEXT_WARN_POINTS, type DisplayStatus, type SessionRecord, type WorkerRuntime } from "../types.ts";

export const NAME_MAX = 100;
const SAVE_DEBOUNCE_MS = 500;

/** Root of all orchestrator state. PI_ORCHESTRATOR_HOME overrides it (tests, smoke). */
export function orchestratorHome(): string {
	return process.env.PI_ORCHESTRATOR_HOME ?? join(homedir(), ".pi", "agent", "orchestrator");
}

/** "<repo basename>-<8 hex of sha1(abs repo root)>" */
export function projectKey(repoRoot: string): string {
	const abs = resolve(repoRoot);
	return `${basename(abs)}-${createHash("sha1").update(abs).digest("hex").slice(0, 8)}`;
}

/** Session id prefix: first 12 chars of the repo name, reduced to [a-z0-9-]. */
export function idPrefix(repoRoot: string): string {
	const clean = basename(resolve(repoRoot))
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return (clean || "repo").slice(0, 12).replace(/-+$/, "") || "repo";
}

export function deriveStatus(r: Pick<SessionRecord, "terminated" | "activity">): DisplayStatus {
	if (r.terminated) return "terminated";
	switch (r.activity) {
		case "waiting_input":
			return "needs_input";
		case "active":
			return "working";
		case "starting":
			return "starting";
		case "idle":
			return "idle";
		default:
			return "exited";
	}
}

export function validateName(name: string): string {
	const n = name.trim();
	if (!n) throw new Error("name is required");
	if (n.length > NAME_MAX) throw new Error(`name must be ${NAME_MAX} characters or fewer (got ${n.length})`);
	return n;
}

interface RegistryFile {
	version: 1;
	counter: number;
	/** The pi process currently running the orchestrator for this repo ("one orchestrator per repo"). */
	owner?: { pid: number; sessionFile?: string };
	/** Repo-wide orchestrator settings (absent = defaults). */
	settings?: Partial<OrchestratorSettings>;
	sessions: SessionRecord[];
}

export interface OrchestratorSettings {
	/** Bring back workers interrupted by a reload / restart automatically (default true). */
	autoRestore: boolean;
	/** Runtime of newly spawned workers (default "durable"); existing workers keep theirs. */
	runtime: WorkerRuntime;
	/** Context use (percent of the model's window) at which a chat rolls over to a handoff note (default 70). */
	rolloverAt: number;
	/** Issue intake (absent = DEFAULT_INTAKE: off, label "agent"). */
	intake?: import("./intake.ts").IntakeSettings;
	/** Human escalation (absent = DEFAULT_NOTIFY: on, no command). */
	notify?: import("./escalation.ts").NotifySettings;
	/** Review every new head of a worker's PR with the automatic reviewer (absent = off, like AO). */
	autoReview?: boolean;
	/** Automatic review rounds per PR before they stop (absent = 5). */
	reviewRounds?: number;
	/** Merge a worker's PR automatically when its merge gate turns ready (default false). */
	autoMerge?: boolean;
	/** A PR with no CI checks never passes the merge gate (default false: it passes after ciGraceSec). */
	requireCi?: boolean;
	/** Seconds after a new head during which a PR with no checks waits for them to register (default 120). */
	ciGraceSec?: number;
}

export const DEFAULT_SETTINGS: OrchestratorSettings = { autoRestore: true, runtime: "durable", rolloverAt: 70 };
/** rolloverAt bounds: below 20 rolls over constantly, above 90 leaves no room for the handoff request. */
export const ROLLOVER_MIN = 20;
export const ROLLOVER_MAX = 90;
/** The UI warns this many points before the rollover threshold. */
export const ROLLOVER_WARN_POINTS = CONTEXT_WARN_POINTS;

export class Registry {
	readonly dir: string;
	readonly prefix: string;
	private file: string;
	private counter = 0;
	private owner: RegistryFile["owner"];
	private settingsData: OrchestratorSettings = { ...DEFAULT_SETTINGS };
	private records = new Map<string, SessionRecord>();
	private listeners = new Set<(id?: string) => void>();
	private saveTimer: ReturnType<typeof setTimeout> | undefined;

	readonly repoRoot: string;

	/** This process's pid (overridable so tests can play a second pi process). */
	readonly pid: number;

	constructor(repoRoot: string, home = orchestratorHome(), opts?: { pid?: number }) {
		this.repoRoot = repoRoot;
		this.pid = opts?.pid ?? process.pid;
		this.dir = join(home, projectKey(repoRoot));
		this.file = join(this.dir, "registry.json");
		this.prefix = idPrefix(repoRoot);
		this.load();
	}

	get sessionsDir(): string {
		return join(this.dir, "sessions");
	}

	worktreePath(id: string): string {
		return join(this.dir, "worktrees", id);
	}

	get orchestratorId(): string {
		return `${this.prefix}-orchestrator`;
	}

	private readDisk(): RegistryFile | undefined {
		if (!existsSync(this.file)) return undefined;
		try {
			return JSON.parse(readFileSync(this.file, "utf8")) as RegistryFile;
		} catch (err) {
			throw new Error(`cannot read ${this.file}: ${(err as Error).message}. Fix or remove the file.`);
		}
	}

	/**
	 * (Re)load from disk, replacing what is in memory. Sessions recorded as live come back as exited:
	 * they are not running in this process (it only loads when it starts or takes ownership).
	 * If the process that ran them is gone without having shut them down (killed, crashed), they
	 * are marked interrupted so they are restored like after a clean shutdown.
	 */
	private load(data = this.readDisk()): void {
		this.records.clear();
		this.settingsData = { ...DEFAULT_SETTINGS, ...data?.settings };
		if (!data) return;
		this.counter = data.counter ?? 0;
		this.owner = data.owner;
		const o = data.owner;
		const ownerGone = !o || o.pid === this.pid || !pidAlive(o.pid);
		for (const r of data.sessions ?? []) {
			if (!r.terminated && r.activity !== "exited") {
				if (ownerGone && !r.interrupted)
					r.interrupted = {
						at: r.lastActivityAt,
						reason: "host_exited",
						midTurn: r.activity === "active",
						queued: [],
						waitingInput: r.activity === "waiting_input",
					};
				r.activity = "exited";
			}
			r.status = deriveStatus(r);
			this.records.set(r.id, r);
		}
	}

	/** Pid of another live pi process that owns this repo's orchestrator, read from disk. */
	private otherOwner(disk = this.readDisk()): number | undefined {
		const o = disk?.owner;
		return o && o.pid !== this.pid && pidAlive(o.pid) ? o.pid : undefined;
	}

	/**
	 * Persist. Only the process that owns the registry on disk writes: anyone else's in-memory view
	 * may be stale, so their changes stay in memory. Re-reads the file first so the id counter never
	 * goes backwards and records this process has not seen are kept.
	 */
	save(): void {
		const disk = this.readDisk();
		if (disk?.owner?.pid !== this.pid) return;
		this.write(disk, disk.owner);
	}

	private write(disk: RegistryFile | undefined, owner: RegistryFile["owner"]): void {
		if (disk) {
			this.counter = Math.max(this.counter, disk.counter ?? 0);
			for (const r of disk.sessions ?? []) if (!this.records.has(r.id)) this.records.set(r.id, r);
		}
		this.owner = owner;
		mkdirSync(this.dir, { recursive: true });
		const data: RegistryFile = { version: 1, counter: this.counter, owner, settings: this.settingsData, sessions: [...this.records.values()] };
		const tmp = `${this.file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(data, null, 2));
		renameSync(tmp, this.file);
	}

	/**
	 * Claim the orchestrator role for this repo, deciding on what is on disk now.
	 * Returns undefined on success, or the pid of another live pi process that holds it.
	 */
	claim(sessionFile?: string): number | undefined {
		const disk = this.readDisk();
		const other = this.otherOwner(disk);
		if (other !== undefined) return other;
		const takingOver = disk?.owner?.pid !== this.pid;
		// taking over: what is on disk is newer than anything this process loaded or changed meanwhile
		if (takingOver) this.load(disk);
		this.write(disk, { pid: this.pid, sessionFile });
		if (takingOver) for (const l of this.listeners) l();
		return undefined;
	}

	/** Does this process hold the claim (per the file on disk)? */
	isOwner(): boolean {
		return this.readDisk()?.owner?.pid === this.pid;
	}

	/** Pid of another live pi process that owns the repo's orchestrator (read-only check). */
	ownerElsewhere(): number | undefined {
		return this.otherOwner();
	}

	release(): void {
		const disk = this.readDisk();
		if (disk?.owner?.pid === this.pid) this.write(disk, undefined);
	}

	get settings(): Readonly<OrchestratorSettings> {
		return this.settingsData;
	}

	/** Change a setting; persisted like everything else (only by the owner). */
	setSettings(patch: Partial<OrchestratorSettings>): OrchestratorSettings {
		this.settingsData = { ...this.settingsData, ...patch };
		this.changed();
		return this.settingsData;
	}

	onChange(listener: (id?: string) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(id?: string): void {
		this.flush();
		for (const l of this.listeners) l(id);
	}

	nextId(): string {
		this.counter = Math.max(this.counter, this.readDisk()?.counter ?? 0) + 1;
		return `${this.prefix}-${this.counter}`;
	}

	/** Smallest free 1-based slot among live sessions. */
	nextIndex(): number {
		const used = new Set(this.live().map((r) => r.index));
		let i = 1;
		while (used.has(i)) i++;
		return i;
	}

	get(id: string): SessionRecord | undefined {
		return this.records.get(id);
	}

	all(): SessionRecord[] {
		return [...this.records.values()];
	}

	/** Not terminated (includes exited sessions: they keep their slot until killed). */
	live(): SessionRecord[] {
		return this.all()
			.filter((r) => !r.terminated)
			.sort((a, b) => a.index - b.index);
	}

	add(record: Omit<SessionRecord, "status">): SessionRecord {
		const r = { ...record, status: deriveStatus(record) } as SessionRecord;
		this.records.set(r.id, r);
		this.changed(r.id);
		return r;
	}

	/**
	 * Patch a record; status is re-derived. Returns the updated record.
	 * lazy: debounce the disk write (for chatty fields such as the unread counter).
	 */
	update(id: string, patch: Partial<SessionRecord>, opts?: { lazy?: boolean }): SessionRecord {
		const r = this.records.get(id);
		if (!r) throw new Error(`unknown session ${id}`);
		Object.assign(r, patch);
		r.status = deriveStatus(r);
		if (opts?.lazy) {
			this.saveTimer ??= setTimeout(() => this.flush(), SAVE_DEBOUNCE_MS);
			this.saveTimer.unref?.();
			for (const l of this.listeners) l(id);
		} else this.changed(id);
		return r;
	}

	/** Write any debounced change now. */
	flush(): void {
		if (this.saveTimer) clearTimeout(this.saveTimer);
		this.saveTimer = undefined;
		this.save();
	}

	setActivity(id: string, activity: Activity): SessionRecord {
		return this.update(id, { activity, lastActivityAt: Date.now() });
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}
