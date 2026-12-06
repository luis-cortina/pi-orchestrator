/** In-memory Orchestrator for UI tests and the demo extension. */
import type {
	DisplayStatus,
	Orchestrator,
	OrchestratorChange,
	QueuedMessage,
	ReportKind,
	SessionRecord,
	TranscriptItem,
} from "../../src/types.ts";

export class FakeOrchestrator implements Orchestrator {
	active = true;
	rolloverAt: number | undefined = 70;
	readonly sessions: SessionRecord[] = [];
	readonly transcripts = new Map<string, TranscriptItem[]>();
	/** Per-worker queue; a busy ("working") worker queues what the user sends instead of receiving it. */
	readonly queues = new Map<string, QueuedMessage[]>();
	readonly sent: Array<{ id: string; text: string }> = [];
	readonly aborted: string[] = [];
	readonly killed: string[] = [];
	private listeners = new Set<(e: OrchestratorChange) => void>();

	get listenerCount(): number {
		return this.listeners.size;
	}

	add(name: string, status: DisplayStatus = "idle", extra: Partial<SessionRecord> = {}): SessionRecord {
		const n = this.sessions.length + 1;
		const rec: SessionRecord = {
			id: `demo-${n}`,
			index: n,
			name,
			kind: "worker",
			branch: `orch/demo-${n}`,
			worktreePath: `/tmp/orchestrator/worktrees/demo-${n}`,
			model: "anthropic/claude-haiku-4-5",
			prompt: name,
			activity: status === "working" ? "active" : "idle",
			terminated: false,
			status,
			lastActivityAt: Date.now(),
			createdAt: Date.now(),
			unread: 0,
			...extra,
		};
		this.sessions.push(rec);
		this.transcripts.set(rec.id, []);
		this.emit({ type: "sessions" });
		return rec;
	}

	update(id: string, patch: Partial<SessionRecord>): void {
		const rec = this.get(id);
		if (rec) Object.assign(rec, patch);
		this.emit({ type: "sessions" });
	}

	report(id: string, kind: ReportKind, note: string): void {
		this.update(id, { lastReport: { kind, note, at: Date.now() } });
	}

	push(id: string, item: Omit<TranscriptItem, "at">): TranscriptItem {
		const full = { at: Date.now(), ...item };
		this.transcripts.get(id)?.push(full);
		const rec = this.get(id);
		if (rec) rec.unread++;
		this.emit({ type: "transcript", id });
		this.emit({ type: "sessions" });
		return full;
	}

	/** Put a message in a worker's queue (as if sent while it was busy). */
	enqueue(id: string, text: string, from: QueuedMessage["from"] = "user", fromId?: string): void {
		const q = this.queues.get(id) ?? [];
		q.push({ text, from, fromId, at: Date.now() });
		this.queues.set(id, q);
		this.emit({ type: "transcript", id });
	}

	/** The worker receives its oldest queued message: it leaves the queue and enters the transcript. */
	deliverNext(id: string): QueuedMessage | undefined {
		const m = this.queues.get(id)?.shift();
		if (!m) return undefined;
		this.push(id, { role: "user", text: m.from === "user" ? m.text : `[from ${m.fromId}] ${m.text}` });
		return m;
	}

	/** Append text to the last (streaming) item. */
	stream(id: string, more: string, done = false): void {
		const items = this.transcripts.get(id) ?? [];
		const last = items[items.length - 1];
		if (!last) return;
		last.text += more;
		last.streaming = !done;
		this.emit({ type: "transcript", id });
	}

	emit(e: OrchestratorChange): void {
		for (const l of [...this.listeners]) l(e);
	}

	list(opts?: { includeTerminated?: boolean }): SessionRecord[] {
		const live = this.sessions.filter((s) => !s.terminated).sort((a, b) => a.index - b.index);
		return opts?.includeTerminated ? [...live, ...this.sessions.filter((s) => s.terminated)] : live;
	}
	get(id: string): SessionRecord | undefined {
		return this.sessions.find((s) => s.id === id);
	}
	byIndex(n: number): SessionRecord | undefined {
		return this.sessions.find((s) => s.index === n && !s.terminated);
	}
	transcript(id: string): readonly TranscriptItem[] {
		return this.transcripts.get(id) ?? [];
	}
	queued(id: string): readonly QueuedMessage[] {
		return this.queues.get(id) ?? [];
	}
	onChange(listener: (e: OrchestratorChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	async sendFromUser(id: string, text: string): Promise<void> {
		const rec = this.get(id);
		if (!rec || rec.terminated) throw new Error(`${id} is terminated; restore it first`);
		this.sent.push({ id, text });
		if (rec.status === "working") this.enqueue(id, text);
		else this.push(id, { role: "user", text });
	}
	takeQueued(id: string): readonly QueuedMessage[] {
		const q = this.queues.get(id) ?? [];
		this.queues.set(id, []);
		if (q.length) this.emit({ type: "transcript", id });
		return q;
	}
	/** Set to make abort() wait (a real abort waits for the running tool to stop). */
	abortGate: Promise<void> | undefined;
	async abort(id: string): Promise<void> {
		this.aborted.push(id);
		await this.abortGate;
	}
	markViewed(id: string): void {
		const rec = this.get(id);
		if (rec && rec.unread !== 0) {
			rec.unread = 0;
			this.emit({ type: "sessions" });
		}
	}
	async kill(id: string): Promise<{ worktreePreserved: boolean }> {
		this.killed.push(id);
		this.update(id, { terminated: true, status: "terminated", index: 0 });
		return { worktreePreserved: false };
	}
}
