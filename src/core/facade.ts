/**
 * Stable Orchestrator handed to the UI at extension load. The real Manager only exists once a
 * session has started in a git repo (and is rebuilt on session replacement), so this delegates
 * to whichever Manager is attached and keeps UI listeners across re-attachment.
 */
import type { Orchestrator, OrchestratorChange, QueuedMessage, SessionRecord, TranscriptItem } from "../types.ts";
import type { Manager } from "./manager.ts";

export class OrchestratorFacade implements Orchestrator {
	private manager: Manager | undefined;
	private detach: (() => void) | undefined;
	private listeners = new Set<(e: OrchestratorChange) => void>();

	attach(manager: Manager | undefined): void {
		this.detach?.();
		this.manager = manager;
		this.detach = manager?.onChange((e) => this.emit(e));
		this.emit({ type: "sessions" });
	}

	get current(): Manager | undefined {
		return this.manager;
	}

	private must(): Manager {
		if (!this.manager) throw new Error("orchestrator is not available here (not a git repository?)");
		return this.manager;
	}

	private emit(e: OrchestratorChange): void {
		for (const l of this.listeners) l(e);
	}

	get active(): boolean {
		return this.manager?.active ?? false;
	}
	get rolloverAt(): number | undefined {
		return this.manager?.rolloverAt;
	}
	list(opts?: { includeTerminated?: boolean }): SessionRecord[] {
		return this.manager?.list(opts) ?? [];
	}
	get(id: string): SessionRecord | undefined {
		return this.manager?.get(id);
	}
	byIndex(n: number): SessionRecord | undefined {
		return this.manager?.byIndex(n);
	}
	transcript(id: string): readonly TranscriptItem[] {
		return this.manager?.transcript(id) ?? [];
	}
	queued(id: string): readonly QueuedMessage[] {
		return this.manager?.queued(id) ?? [];
	}
	onChange(listener: (e: OrchestratorChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	sendFromUser(id: string, text: string): Promise<void> {
		return this.must().sendFromUser(id, text);
	}
	takeQueued(id: string): readonly QueuedMessage[] {
		return this.manager?.takeQueued(id) ?? [];
	}
	abort(id: string): Promise<void> {
		return this.must().abort(id);
	}
	markViewed(id: string): void {
		this.manager?.markViewed(id);
	}
	kill(id: string): Promise<{ worktreePreserved: boolean }> {
		return this.must().kill(id);
	}
}
