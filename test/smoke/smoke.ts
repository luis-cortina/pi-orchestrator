/**
 * End-to-end smoke test: real pi, real model (costs tokens).
 *
 *   npm run smoke                       # default model openai-codex/gpt-6-luna
 *   SMOKE_MODEL=anthropic/claude-haiku-4-5 npm run smoke
 *
 * Creates a temp git repo and a temp orchestrator state home, drives `pi --mode rpc -e src/index.ts`,
 * turns on /orchestrator, asks for one worker that creates + commits a file, waits for its `done`
 * report to reach the orchestrator, checks worktree/branch/commit/registry, kills the worker and
 * checks the clean worktree is gone and the branch kept. Exits non-zero on failure.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, gitEnv, inboxText, isInbox, MODEL, type Rec, Rpc, results, sh, TIMEOUT_MS, trySh } from "./rpc.ts";

// ---- the scenario ---------------------------------------------------------------------------------

async function main(): Promise<number> {
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-smoke-")));
	const repo = join(tmp, "smoke-repo");
	const home = join(tmp, "orch-home");
	sh(tmp, `mkdir -p ${repo} && cd ${repo} && git init -q -b main && echo "# smoke" > README.md && git add . && git commit -qm init`);
	console.log(`smoke: model ${MODEL}\nsmoke: repo ${repo}\nsmoke: state ${home}`);

	const rpc = new Rpc(repo, { ...process.env, ...gitEnv, PI_ORCHESTRATOR_HOME: home });
	const started = Date.now();
	try {
		const on = await rpc.send({ type: "prompt", message: "/orchestrator on" });
		check("/orchestrator on accepted", on.success === true, JSON.stringify(on));
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator mode on/.test(r.message ?? ""), 15_000, "mode-on notification");
		check("mode-on notification", true);

		const task =
			'Spawn exactly one worker named "smoke file" with this task: "Create a file named SMOKE.txt whose only line is smoke ok (two words, no punctuation). ' +
			'Commit it on your current branch with the message: add smoke file. Then call orch_report with kind done and a one-line note." ' +
			"Do not do anything else and do not spawn more than one worker.";
		const p = await rpc.send({ type: "prompt", message: task });
		check("orchestrator prompt accepted", p.success === true, JSON.stringify(p));

		const done = await rpc.waitFor((r) => isInbox(r) && /\[done\]/.test(inboxText(r)), TIMEOUT_MS, "a [done] report in the orchestrator session");
		check("done report delivered to the orchestrator", true);
		console.log(`      ${inboxText(done).replace(/\n/g, "\n      ")}`);
		await rpc.waitFor((r) => r.type === "agent_settled" && rpc.log.indexOf(r) > rpc.log.indexOf(done), TIMEOUT_MS, "orchestrator to settle after the report");

		// orchestrator stayed coordination-only
		const orchTools = rpc.log.filter((r) => r.type === "tool_execution_start").map((r) => String(r.toolName));
		const forbidden = orchTools.filter((t) => ["bash", "edit", "write"].includes(t));
		check("orchestrator used only read-only + orch_* tools", forbidden.length === 0, `used: ${orchTools.join(", ")}`);
		check("orchestrator called orch_spawn", orchTools.includes("orch_spawn"), `used: ${orchTools.join(", ")}`);
		check("main checkout untouched", !existsSync(join(repo, "SMOKE.txt")) && sh(repo, "git status --porcelain") === "");

		// registry + worktree + branch + commit
		const keyDir = readdirSync(home).find((d) => d.startsWith("smoke-repo-"));
		const registry = keyDir ? JSON.parse(readFileSync(join(home, keyDir, "registry.json"), "utf8")) : { sessions: [] };
		const workers = registry.sessions as Rec[];
		check("exactly one worker in the registry", workers.length === 1, JSON.stringify(workers.map((w) => w.id)));
		const w = workers[0] ?? {};
		check("worker id / branch naming", w.id === "smoke-repo-1" && w.branch === "orch/smoke-repo-1", `${w.id} ${w.branch}`);
		check("registry records the done report", w.lastReport?.kind === "done", JSON.stringify(w.lastReport));
		check("worker session file exists", !!w.sessionFile && existsSync(w.sessionFile), w.sessionFile);
		const wt = String(w.worktreePath ?? "");
		check("worktree exists under the state home", wt.startsWith(home) && existsSync(join(wt, ".git")), wt);
		check("worktree is on the worker branch", trySh(wt, "git rev-parse --abbrev-ref HEAD") === w.branch);
		check("SMOKE.txt committed on the branch", trySh(repo, `git show ${w.branch}:SMOKE.txt`)?.trim() === "smoke ok", trySh(repo, `git show ${w.branch}:SMOKE.txt`));
		check("commit message", trySh(repo, `git log -1 --format=%s ${w.branch}`) === "add smoke file", trySh(repo, `git log -1 --format=%s ${w.branch}`));
		check("worktree clean after commit", trySh(wt, "git status --porcelain") === "", trySh(wt, "git status --porcelain"));

		const status = await rpc.send({ type: "prompt", message: "/orchestrator status" });
		check("/orchestrator status", status.success === true && rpc.notifications().some((n) => n.includes("smoke-repo-1")), rpc.notifications().at(-1));

		// kill: clean worktree removed, branch kept
		await rpc.send({ type: "prompt", message: `/orchestrator kill ${w.id}` });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /terminated/.test(r.message ?? ""), 30_000, "kill notification");
		const after = JSON.parse(readFileSync(join(home, keyDir!, "registry.json"), "utf8")).sessions[0];
		check("worker marked terminated", after?.terminated === true && after?.status === "terminated", JSON.stringify(after?.status));
		check("clean worktree removed", !existsSync(wt));
		check("branch kept", trySh(repo, `git rev-parse --verify --quiet refs/heads/${w.branch}`) !== undefined);
		check("git worktree list no longer has it", !sh(repo, "git worktree list").includes(wt));
	} catch (err) {
		check("scenario completed", false, (err as Error).message);
		const tail = rpc.log.slice(-15).map((r) => JSON.stringify(r).slice(0, 300));
		console.log(`--- last rpc records ---\n${tail.join("\n")}\n--- stderr ---\n${rpc.stderr.slice(-2000)}`);
	} finally {
		await rpc.close();
		// remove any worktrees we created, then the temp dir
		trySh(repo, "git worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2 | xargs -I{} git worktree remove --force {}");
		rmSync(tmp, { recursive: true, force: true });
	}

	const failed = results.filter((r) => !r.ok);
	console.log(`\nsmoke: ${results.length - failed.length}/${results.length} checks passed in ${Math.round((Date.now() - started) / 1000)}s`);
	return failed.length ? 1 : 0;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
