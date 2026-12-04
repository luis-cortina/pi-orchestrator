/**
 * Session records: id/slot allocation, status derivation, persistence and change events.
 * State lives in <stateDir>/registry.json, outside the repo.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Activity, DisplayStatus, SessionRecord } from "../types.ts";

export const NAME_MAX = 100;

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
	sessions: SessionRecord[];
}

export class Registry {
	readonly dir: string;
	readonly prefix: string;
	private file: string;
	private counter = 0;
	private owner: RegistryFile["owner"];
	private records = new Map<string, SessionRecord>();
	private listeners = new Set<(id?: string) => void>();

	readonly repoRoot: string;

	constructor(repoRoot: string, home = orchestratorHome()) {
		this.repoRoot = repoRoot;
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

	/** Load from disk. Sessions that were live when the previous process ended come back as exited. */
	private load(): void {
		if (!existsSync(this.file)) return;
		const data = JSON.parse(readFileSync(this.file, "utf8")) as RegistryFile;
		this.counter = data.counter ?? 0;
		this.owner = data.owner;
		for (const r of data.sessions ?? []) {
			if (!r.terminated && r.activity !== "exited") r.activity = "exited";
			r.status = deriveStatus(r);
			this.records.set(r.id, r);
		}
	}

	save(): void {
		mkdirSync(this.dir, { recursive: true });
		const data: RegistryFile = { version: 1, counter: this.counter, owner: this.owner, sessions: [...this.records.values()] };
		const tmp = `${this.file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(data, null, 2));
		renameSync(tmp, this.file);
	}

	/**
	 * Claim the orchestrator role for this repo. Fails if another live pi process holds it.
	 * Returns undefined on success, or the pid of the other owner.
	 */
	claim(sessionFile?: string): number | undefined {
		const other = this.owner;
		if (other && other.pid !== process.pid && pidAlive(other.pid) && other.sessionFile !== sessionFile) return other.pid;
		this.owner = { pid: process.pid, sessionFile };
		this.save();
		return undefined;
	}

	release(): void {
		if (this.owner?.pid === process.pid) {
			this.owner = undefined;
			this.save();
		}
	}

	onChange(listener: (id?: string) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(id?: string): void {
		this.save();
		for (const l of this.listeners) l(id);
	}

	nextId(): string {
		this.counter += 1;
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

	/** Patch a record; status is re-derived. Returns the updated record. */
	update(id: string, patch: Partial<SessionRecord>): SessionRecord {
		const r = this.records.get(id);
		if (!r) throw new Error(`unknown session ${id}`);
		Object.assign(r, patch);
		r.status = deriveStatus(r);
		this.changed(id);
		return r;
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
