/** LLM tools: the orchestrator's set (registered on pi) and each worker's set (passed as customTools). */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import type { ReportKind, SessionRecord } from "../types.ts";
import type { Manager } from "./manager.ts";
import { gateSummary } from "./merge-gate.ts";

export const ORCHESTRATOR_TOOL_NAMES = [
	"orch_spawn",
	"orch_list",
	"orch_get",
	"orch_send",
	"orch_kill",
	"orch_restore",
	"orch_rename",
	"orch_cleanup",
	"orch_history",
	"orch_intake",
	"orch_review",
	"orch_merge",
] as const;

const REPORT_KINDS: ReportKind[] = ["checkpoint", "needs_input", "stuck", "done"];

// biome-ignore lint: heterogeneous tool definitions
type AnyTool = ToolDefinition<any, any>;

const ok = (text: string, details: unknown = undefined) => ({ content: [{ type: "text" as const, text }], details });

export function age(ms: number, now = Date.now()): string {
	const s = Math.max(0, Math.round((now - ms) / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86400) return `${Math.floor(s / 3600)}h`;
	return `${Math.floor(s / 86400)}d`;
}

/** Compact PR summary: "#12 ci:failing conflicting", "#12 merged", "-" when there is no PR. */
export function prSummary(pr: SessionRecord["pr"]): string {
	if (!pr) return "-";
	if (pr.state !== "open") return `#${pr.number} ${pr.state}`;
	const parts = [`#${pr.number}`];
	if (pr.draft) parts.push("draft");
	parts.push(`ci:${pr.ci}`);
	parts.push(pr.mergeable);
	if (pr.behindBase) parts.push("behind");
	if (pr.reviewDecision !== "none") parts.push(pr.reviewDecision);
	if (pr.autoReview?.head === pr.headSha) parts.push(`review:${pr.autoReview.verdict}`);
	if (pr.gate && pr.gate.head === pr.headSha) parts.push(pr.gate.ready ? "ready" : "blocked");
	return parts.join(" ");
}

/** Plain-text table: id, name, status, branch, PR, last report, age since last activity. */
export function formatTable(records: SessionRecord[], now = Date.now()): string {
	if (!records.length) return "no workers";
	const rows = records.map((r) => [
		r.index ? `${r.index}` : "-",
		r.id,
		r.name,
		r.status,
		r.branch,
		prSummary(r.pr),
		r.lastReport ? `${r.lastReport.kind}: ${r.lastReport.note.replace(/\s+/g, " ").slice(0, 60)}` : "-",
		age(r.lastActivityAt, now),
	]);
	const head = ["#", "id", "name", "status", "branch", "pr", "last report", "age"];
	const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
	const line = (cells: string[]) =>
		cells
			.map((c, i) => c.padEnd(widths[i]))
			.join("  ")
			.trimEnd();
	return [line(head), ...rows.map(line)].join("\n");
}

// biome-ignore lint: details are untyped
function tool<P extends TSchema>(t: ToolDefinition<P, any>): AnyTool {
	return t;
}

export function orchestratorTools(manager: () => Manager): AnyTool[] {
	// tools are registered at load time; the Manager appears later (session_start)
	const m = new Proxy({} as Manager, {
		get(_t, key) {
			const target = manager();
			const v = Reflect.get(target, key, target);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
	return [
		tool({
			name: "orch_spawn",
			label: "Spawn worker",
			description:
				"Spawn a worker agent session in its own git worktree and branch (orch/<id>), give it the task prompt, and return its id. name (<= 100 chars) is the dashboard label.",
			promptSnippet: "Spawn a worker session in a new git worktree with a task",
			parameters: Type.Object({
				name: Type.String({ description: "Short label, 100 characters or fewer" }),
				prompt: Type.String({ description: "Clear, self-contained task for the worker" }),
				model: Type.Optional(Type.String({ description: "provider/id; defaults to the orchestrator's model" })),
				branch: Type.Optional(Type.String({ description: "Branch name; default orch/<id>. An existing branch is checked out." })),
				base: Type.Optional(Type.String({ description: "Base ref for a new branch; default origin HEAD or the main checkout's branch" })),
				publish: Type.Optional(
					Type.Boolean({
						description:
							"When done, the worker pushes its branch and opens (or updates) a PR against the base with gh; CI and conflicts are then fed back to it. Default true when origin is GitHub and gh is authenticated; false = local commits only.",
					}),
				),
			}),
			async execute(_id, p) {
				const r = await m.spawn(p);
				return ok(
					`spawned ${r.id} "${r.name}" on ${r.branch} at ${r.worktreePath} (model ${r.model}; ${r.publish ? `publishes a PR against ${r.base ?? "the default branch"}` : "local commits only"})`,
					{ id: r.id },
				);
			},
		}),
		tool({
			name: "orch_list",
			label: "List workers",
			description: "List worker sessions: id, name, status, branch, PR (number, CI, mergeability), last report, age since last activity.",
			promptSnippet: "List worker sessions and their status",
			parameters: Type.Object({ includeTerminated: Type.Optional(Type.Boolean()) }),
			async execute(_id, p) {
				return ok(formatTable(m.list({ includeTerminated: p.includeTerminated })));
			},
		}),
		tool({
			name: "orch_get",
			label: "Get worker",
			description: "Full record of one session (including its PR: number, url, CI, mergeability), its recent transcript and `git status --short` of its worktree.",
			promptSnippet: "Inspect one worker: record, recent transcript, git status",
			parameters: Type.Object({ id: Type.String() }),
			async execute(_id, p) {
				const d = await m.describe(p.id);
				const transcript = d.transcript.map((t) => `${t.role}${t.toolName ? `(${t.toolName})` : ""}: ${t.text.slice(0, 400)}`).join("\n");
				const { prFeedback: _fb, ...record } = d.record;
				const gate = gateSummary(d.record.pr);
				const pr = d.record.pr ? `\n\npr: ${prSummary(d.record.pr)} ${d.record.pr.url}${gate ? `\n${gate}` : ""}` : "";
				return ok(
					`${JSON.stringify(record, null, 2)}${pr}\n\ngit status:\n${d.gitStatus}\n\nrecent transcript:\n${transcript || "(empty)"}`,
				);
			},
		}),
		tool({
			name: "orch_send",
			label: "Message worker",
			description:
				"Send a message to a worker. Starts a turn if it is idle, otherwise queues it as a follow-up (never interrupts). Fails for exited/terminated workers.",
			promptSnippet: "Send a message or instructions to a worker",
			parameters: Type.Object({ id: Type.String(), message: Type.String() }),
			async execute(_id, p) {
				await m.send(m.orchestratorId, p.id, p.message);
				return ok(`delivered to ${p.id}`);
			},
		}),
		tool({
			name: "orch_kill",
			label: "Kill worker",
			description:
				"Stop a worker and remove its worktree if clean (a dirty worktree is kept). The branch is never deleted. Marks it terminated.",
			parameters: Type.Object({ id: Type.String() }),
			async execute(_id, p) {
				const r = await m.kill(p.id);
				return ok(r.worktreePreserved ? `${p.id} terminated; worktree kept (${r.reason})` : `${p.id} terminated; worktree removed, branch kept`);
			},
		}),
		tool({
			name: "orch_restore",
			label: "Restore worker",
			description: "Bring back an exited or terminated worker: re-attach its worktree and resume its saved session (or restart its task).",
			parameters: Type.Object({ id: Type.String() }),
			async execute(_id, p) {
				const r = await m.restore(p.id);
				return ok(`restored ${r.id} "${r.name}" (${r.status})`);
			},
		}),
		tool({
			name: "orch_rename",
			label: "Rename worker",
			description: "Change a worker's display name (<= 100 chars).",
			parameters: Type.Object({ id: Type.String(), name: Type.String() }),
			async execute(_id, p) {
				const r = m.rename(p.id, p.name);
				return ok(`${r.id} is now "${r.name}"`);
			},
		}),
		tool({
			name: "orch_merge",
			label: "Merge worker PR",
			description:
				"Merge a worker's pull request once its merge gate is ready: CI passing on the current head, no changes requested, no unresolved review threads, mergeable, not a draft. " +
				"Re-checks the gate first and refuses with the reasons when it is not ready; merges pinned to the gated head (gh pr merge --match-head-commit). " +
				"Afterwards the worker is marked done and terminated, its worktree removed when clean and its merged local branch deleted.",
			promptSnippet: "Merge a worker's PR whose merge gate is ready",
			parameters: Type.Object({
				id: Type.String({ description: "Worker id" }),
				method: Type.Optional(Type.Unsafe<"squash" | "merge" | "rebase">({ type: "string", enum: ["squash", "merge", "rebase"], description: "Default squash" })),
			}),
			async execute(_id, p) {
				if (p.method !== undefined && !["squash", "merge", "rebase"].includes(p.method)) throw new Error("method must be squash, merge or rebase");
				const r = await m.merge(p.id, p.method);
				return ok(r.text, { id: r.id, number: r.number, head: r.head });
			},
		}),
		tool({
			name: "orch_cleanup",
			label: "Clean up worktrees",
			description: "Remove worktrees of terminated workers; dirty ones are skipped with a reason.",
			parameters: Type.Object({ dryRun: Type.Optional(Type.Boolean()) }),
			async execute(_id, p) {
				const r = await m.cleanup(p.dryRun);
				const verb = p.dryRun ? "would remove" : "removed";
				const lines = [`${verb}: ${r.removed.join(", ") || "none"}`, ...r.skipped.map((s) => `skipped ${s.id}: ${s.reason}`)];
				return ok(lines.join("\n"));
			},
		}),
	];
}

/** Tools given to one worker session; closures straight into the manager. */
export function workerTools(m: Manager, id: string): AnyTool[] {
	return [
		tool({
			name: "orch_report",
			label: "Report",
			description:
				"Report progress to the orchestrator. kind: checkpoint (milestone), needs_input (a decision blocks you), stuck (cannot proceed), done (task complete; does not end the session).",
			promptSnippet: "Report checkpoint / needs_input / stuck / done to the orchestrator",
			parameters: Type.Object({
				kind: Type.Unsafe<ReportKind>({ type: "string", enum: REPORT_KINDS }),
				note: Type.String({ description: "1000 characters or fewer" }),
			}),
			async execute(_id, p) {
				if (!REPORT_KINDS.includes(p.kind)) throw new Error(`kind must be one of ${REPORT_KINDS.join(", ")}`);
				m.report(id, p.kind, p.note);
				return ok(`reported ${p.kind}`);
			},
		}),
		tool({
			name: "orch_send",
			label: "Message session",
			description: `Message the orchestrator (${m.orchestratorId}) or a peer worker. Only for true blockers or cross-session coordination.`,
			parameters: Type.Object({ id: Type.String(), message: Type.String() }),
			async execute(_id, p) {
				await m.send(id, p.id, p.message);
				return ok(`delivered to ${p.id}`);
			},
		}),
		tool({
			name: "orch_list",
			label: "List sessions",
			description: "List the orchestrator's worker sessions.",
			parameters: Type.Object({}),
			async execute() {
				return ok(`orchestrator: ${m.orchestratorId}\n${formatTable(m.list())}`);
			},
		}),
	];
}
