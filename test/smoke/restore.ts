/**
 * End-to-end smoke test of automatic worker restore on the classic runtime (pi session files): real
 * pi, real model (costs tokens). Durable workers have their own smoke test (durable.ts).
 *
 *   npm run smoke:restore
 *
 * 1. Reload. One worker gets a task of several separate steps, the first a long `sleep`. While it
 *    sits in that step (mid-turn) the extension runtime is reloaded with ctx.reload(), the same
 *    session.reload() pi's /reload runs. Without any further command, the mode must come back,
 *    the worker must be restored, receive the continuation message, finish and report done.
 * 2. Restart. The worker is now idle; pi is stopped (stdin closed: graceful quit) and started again
 *    with `-c` on the same session. The mode and the worker must come back, the worker idle, with no
 *    new message and no model call.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, gitEnv, inboxText, isInbox, MODEL, type Rec, Rpc, results, sh, TIMEOUT_MS, trySh } from "./rpc.ts";

const HELPER = resolve(dirname(fileURLToPath(import.meta.url)), "reload-helper.ts");
const CONTINUATION = "Your session was interrupted by a reload of the host";

async function until<T>(fn: () => T | undefined | false, ms: number, what: string, every = 500): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = fn();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
		await new Promise((r) => setTimeout(r, every));
	}
}

async function main(): Promise<number> {
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-restore-smoke-")));
	const repo = join(tmp, "smoke-repo");
	const home = join(tmp, "orch-home");
	const sessions = join(tmp, "pi-sessions");
	sh(tmp, `mkdir -p ${repo} ${sessions} && cd ${repo} && git init -q -b main && echo "# smoke" > README.md && git add . && git commit -qm init`);
	console.log(`restore smoke: model ${MODEL}\nrestore smoke: repo ${repo}\nrestore smoke: state ${home}`);

	const env = { ...process.env, ...gitEnv, PI_ORCHESTRATOR_HOME: home };
	const registry = (): { sessions: Rec[] } => {
		const keyDir = existsSync(home) ? readdirSync(home).find((d) => d.startsWith("smoke-repo-")) : undefined;
		const f = keyDir && join(home, keyDir, "registry.json");
		return f && existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { sessions: [] };
	};
	const worker = (): Rec | undefined => registry().sessions[0];
	const workerLog = (): string => {
		const f = worker()?.sessionFile;
		return f && existsSync(f) ? readFileSync(f, "utf8") : "";
	};
	const userMessages = () => workerLog().split("\n").filter((l) => l.includes('"role":"user"')).length;

	let rpc = new Rpc(repo, env, { sessionArgs: ["--session-dir", sessions], extraExtensions: [HELPER] });
	const started = Date.now();
	/** Orchestrator turns started and settled so far, from the rpc event stream. */
	const orchIdle = (r: Rpc) => r.log.filter((x) => x.type === "agent_start").length === r.log.filter((x) => x.type === "agent_settled").length;
	try {
		// ---- phase 1: reload while the worker is mid-turn ----------------------------------------
		await rpc.send({ type: "prompt", message: "/orchestrator on" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator mode on/.test(r.message ?? ""), 15_000, "mode-on notification");
		check("mode on", true);
		const cfg = await rpc.send({ type: "prompt", message: "/orchestrator config runtime classic" });
		check("runtime classic for new workers", cfg.success === true && /runtime classic for new workers/.test(String(rpc.notifications().at(-1))), rpc.notifications().at(-1));

		const task =
			'Spawn exactly one worker named "steps" with this task: "Work in three separate steps, one bash call per step; never combine steps into one call. ' +
			"Step 1: run `sleep 30 && echo one > ONE.txt`. Step 2: run `echo two > TWO.txt`. Step 3: run `git add ONE.txt TWO.txt && git commit -m 'add steps'`. " +
			'Then call orch_report with kind done and a one-line note." Do not do anything else, do not spawn more than one worker, and after spawning reply with one short sentence.';
		const p = await rpc.send({ type: "prompt", message: task });
		check("orchestrator prompt accepted", p.success === true, JSON.stringify(p));

		await until(() => /sleep 30/.test(workerLog()) && worker()?.status === "working", 4 * 60_000, "the worker to be inside step 1 (sleep 30)");
		await until(() => orchIdle(rpc), 2 * 60_000, "the orchestrator to settle (pi refuses to reload while it streams)");
		check("worker is mid-turn (running step 1) when the reload starts", worker()?.status === "working" && !existsSync(join(worker()!.worktreePath, "ONE.txt")));
		const before = worker()!;
		const reloadAt = rpc.log.length;

		const rl = await rpc.send({ type: "prompt", message: "/smoke-reload" });
		check("reload accepted", rl.success === true, JSON.stringify(rl));
		const notice = await rpc.waitFor(
			(r) => rpc.log.indexOf(r) >= reloadAt && r.type === "extension_ui_request" && /restored \d+ workers? after/.test(r.message ?? ""),
			60_000,
			"the auto-restore notice",
		);
		check("one notice: restored 1 worker after reload (1 continuing)", notice.message === "restored 1 worker after reload (1 continuing)", notice.message);
		const restoreNotices = rpc.log.filter((r) => r.type === "extension_ui_request" && /restored \d+ workers? after/.test(r.message ?? ""));
		check("exactly one restore notice", restoreNotices.length === 1, String(restoreNotices.length));

		const w = worker()!;
		check("same id, slot, name, branch, session file", w.id === before.id && w.index === before.index && w.name === before.name && w.branch === before.branch && w.sessionFile === before.sessionFile, JSON.stringify(w));
		check("worker running again, marker cleared", w.status !== "exited" && !w.terminated && !w.interrupted, JSON.stringify({ status: w.status, interrupted: w.interrupted }));
		await until(() => workerLog().includes(CONTINUATION), 30_000, "the continuation message in the worker session");
		check("worker received the continuation message", true);
		check("continuation delivered once", workerLog().split(CONTINUATION).length - 1 === 1);

		const st = await rpc.send({ type: "prompt", message: "/orchestrator status" });
		check("mode came back by itself after the reload", st.success === true && /orchestrator on/.test(String(rpc.notifications().at(-1))), rpc.notifications().at(-1));

		const done = await rpc.waitFor((r) => rpc.log.indexOf(r) >= reloadAt && isInbox(r) && /\[done\]/.test(inboxText(r)), TIMEOUT_MS, "a [done] report after the reload");
		check("worker finished and reported done after the reload", true);
		console.log(`      ${inboxText(done).replace(/\n/g, "\n      ")}`);
		const inboxSince = rpc.log.slice(reloadAt).filter(isInbox).map(inboxText).join("\n");
		check("orchestrator inbox got the restore line", /\[orchestrator-system\] restored 1 worker after reload \(1 continuing\)/.test(inboxSince), inboxSince.slice(0, 500));
		// the files' content is the model's wording: only check they were committed
		check("ONE.txt + TWO.txt committed on the worker branch", trySh(repo, `git cat-file -e ${w.branch}:ONE.txt && git cat-file -e ${w.branch}:TWO.txt && echo yes`) === "yes");
		await until(() => orchIdle(rpc) && worker()?.status === "idle", 3 * 60_000, "orchestrator and worker to settle");

		// ---- phase 2: quit and restart pi with the worker idle -----------------------------------
		const users = userMessages();
		await rpc.close();
		const quit = worker()!;
		check("quit marks the idle worker interrupted (idle)", quit.interrupted?.reason === "quit" && quit.interrupted?.midTurn === false && quit.status === "exited", JSON.stringify(quit.interrupted));

		rpc = new Rpc(repo, env, { sessionArgs: ["--session-dir", sessions, "-c"], extraExtensions: [HELPER] });
		const n2 = await rpc.waitFor((r) => r.type === "extension_ui_request" && /restored \d+ workers? after/.test(r.message ?? ""), 60_000, "the restore notice after restart");
		check("after restart: restored 1 worker after restart (1 idle)", n2.message === "restored 1 worker after restart (1 idle)", n2.message);
		const st2 = await rpc.send({ type: "prompt", message: "/orchestrator status" });
		check("mode came back after the restart (pi -c)", st2.success === true && /orchestrator on/.test(String(rpc.notifications().at(-1))), rpc.notifications().at(-1));
		await new Promise((r) => setTimeout(r, 5000));
		const w2 = worker()!;
		check("idle worker restored idle", w2.status === "idle" && !w2.interrupted, JSON.stringify({ status: w2.status, interrupted: w2.interrupted }));
		check("idle worker got no message (no model call)", userMessages() === users, `${users} -> ${userMessages()}`);
		check("no orchestrator turn started by a clean restore", rpc.log.filter((r) => r.type === "agent_start").length === 0);

		await rpc.send({ type: "prompt", message: `/orchestrator kill ${w2.id}` });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /terminated/.test(r.message ?? ""), 30_000, "kill notification");
		check("killed worker terminated", worker()?.terminated === true && !worker()?.interrupted);
	} catch (err) {
		check("scenario completed", false, (err as Error).stack ?? String(err));
		const tail = rpc.log.slice(-15).map((r) => JSON.stringify(r).slice(0, 300));
		console.log(`--- last rpc records ---\n${tail.join("\n")}\n--- stderr ---\n${rpc.stderr.slice(-2000)}`);
	} finally {
		await rpc.close();
		trySh(repo, "git worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2 | xargs -I{} git worktree remove --force {}");
		rmSync(tmp, { recursive: true, force: true });
	}

	const failed = results.filter((r) => !r.ok);
	console.log(`\nrestore smoke: ${results.length - failed.length}/${results.length} checks passed in ${Math.round((Date.now() - started) / 1000)}s`);
	return failed.length ? 1 : 0;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
