/**
 * End-to-end smoke test of durable workers (pi-durable over SQLite): real pi, real model (costs tokens).
 *
 *   npm run smoke:durable
 *
 * 1. Crash. One durable worker gets a task of separate steps, the first a long `sleep`. While it sits
 *    in that step, pi is SIGKILLed (no shutdown hook runs). pi is started again with `-c`: the worker
 *    must resume from SQLite by itself (no continuation message), the interrupted bash call must get
 *    an "interrupted" result instead of being run again by the runtime, the orphaned `sleep` must be
 *    killed, and the worker must finish and report done.
 * 2. Rollover. The restarted pi runs with PI_ORCHESTRATOR_ROLLOVER_TOKENS=1, so the worker rolls over
 *    to a handoff note when its run settles. The registry counts the rollover, the store keeps the old
 *    entries next to the reset, and the worker answers a new message in its fresh context.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, gitEnv, inboxText, isInbox, MODEL, type Rec, Rpc, results, sh, stateDir, storeText, TIMEOUT_MS, trySh } from "./rpc.ts";

const SLEEP = "sleep 47"; // unique enough to find the orphan with pgrep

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
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-durable-smoke-")));
	const repo = join(tmp, "smoke-repo");
	const home = join(tmp, "orch-home");
	const sessions = join(tmp, "pi-sessions");
	sh(tmp, `mkdir -p ${repo} ${sessions} && cd ${repo} && git init -q -b main && echo "# smoke" > README.md && git add . && git commit -qm init`);
	console.log(`durable smoke: model ${MODEL}\ndurable smoke: repo ${repo}\ndurable smoke: state ${home}`);

	const env = { ...process.env, ...gitEnv, PI_ORCHESTRATOR_HOME: home };
	const registry = (): { sessions: Rec[] } => {
		const d = stateDir(home, "smoke-repo");
		try {
			return d ? JSON.parse(readFileSync(join(d, "registry.json"), "utf8")) : { sessions: [] };
		} catch {
			return { sessions: [] };
		}
	};
	const worker = (): Rec | undefined => registry().sessions[0];
	const store = () => storeText(stateDir(home, "smoke-repo"));

	const children = () => {
		const d = stateDir(home, "smoke-repo");
		return (d && trySh("/", `cat '${join(d, "durable-children.json")}' 2>/dev/null`)) || "(none)";
	};
	// the step-1 sleep of THIS run: a `sleep 47` in a process group this run's pi recorded (a global pgrep
	// also finds other runs' sleeps, or the leftover of a previous run, and then pi is killed too early)
	const groups = new Set<number>();
	const recorded = (): number[] => {
		try {
			const pids = (JSON.parse(children()) as Array<{ pid: number }>).map((r) => r.pid).filter((p) => Number.isInteger(p) && p > 1);
			for (const p of pids) groups.add(p);
			return pids;
		} catch {
			return [];
		}
	};
	const sleepsIn = (pgids: Iterable<number>) =>
		[...pgids].flatMap((g) => (trySh("/", `pgrep -g ${g} -f '${SLEEP}' || true`) ?? "").split("\n").filter(Boolean).map(Number));
	const orphanPids = () => sleepsIn(recorded());
	const ps = (pids: number[]) => (pids.length ? trySh("/", `ps -o pid=,pgid=,etime=,command= -p ${pids.join(",")} 2>&1`) : "") || "(no such process)";
	let childrenAtKill = "";
	let psAtKill = "";
	let rpc = new Rpc(repo, env, { sessionArgs: ["--session-dir", sessions] });
	const started = Date.now();
	const orchIdle = (r: Rpc) => r.log.filter((x) => x.type === "agent_start").length === r.log.filter((x) => x.type === "agent_settled").length;
	try {
		// ---- phase 1: SIGKILL pi while the durable worker is mid-turn ------------------------------
		await rpc.send({ type: "prompt", message: "/orchestrator on" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator mode on/.test(r.message ?? ""), 15_000, "mode-on notification");
		const cfg = await rpc.send({ type: "prompt", message: "/orchestrator config" });
		check("config shows runtime durable by default", cfg.success === true && /runtime durable/.test(String(rpc.notifications().at(-1))), rpc.notifications().at(-1));

		const task =
			'Spawn exactly one worker named "steps" with this task: "Work in three separate steps, one bash call per step; never combine steps into one call. ' +
			`Step 1: run \`${SLEEP} && echo one > ONE.txt\`. Step 2: run \`echo two > TWO.txt\`. Step 3: run \`git add ONE.txt TWO.txt && git commit -m 'add steps'\`. ` +
			"If a step's tool call comes back as interrupted, run that step again yourself. " +
			'Then call orch_report with kind done and a one-line note." Do not do anything else, do not spawn more than one worker, and after spawning reply with one short sentence.';
		const p = await rpc.send({ type: "prompt", message: task });
		check("orchestrator prompt accepted", p.success === true, JSON.stringify(p));

		await until(() => store().includes(SLEEP) && orphanPids().length > 0 && worker()?.status === "working", 4 * 60_000, `the worker to be inside step 1 (${SLEEP})`);
		await until(() => orchIdle(rpc), 2 * 60_000, "the orchestrator to settle (so its session file is written)");
		const before = worker()!;
		check("worker runs on the durable runtime", before.runtime === "durable" && typeof before.durableConversationId === "number" && !before.sessionFile, JSON.stringify(before));
		check("mid-turn in step 1 when pi is killed", before.status === "working" && !trySh(repo, `test -e ${before.worktreePath}/ONE.txt && echo yes`));
		const orphans = orphanPids();
		childrenAtKill = children();
		psAtKill = ps(orphans);

		rpc.proc.kill("SIGKILL");
		await new Promise((r) => rpc.proc.on("exit", r));
		check("the bash child outlives the SIGKILLed pi (an orphan)", orphans.some((pid) => trySh("/", `kill -0 ${pid} 2>/dev/null && echo alive`) === "alive"), String(orphans));

		// ---- restart: resume from SQLite --------------------------------------------------------
		const env2 = { ...env, PI_ORCHESTRATOR_ROLLOVER_TOKENS: "1" };
		rpc = new Rpc(repo, env2, { sessionArgs: ["--session-dir", sessions, "-c"] });
		const notice = await rpc.waitFor((r) => r.type === "extension_ui_request" && /restored \d+ workers? after/.test(r.message ?? ""), 90_000, "the restore notice");
		check("restored 1 worker after restart (1 continuing)", notice.message === "restored 1 worker after restart (1 continuing)", notice.message);
		const reaped = await rpc.waitFor((r) => r.type === "extension_ui_request" && /killed \d+ bash process/.test(r.message ?? ""), 30_000, "the orphan notice");
		check("the orphaned bash process was killed and reported", orphans.every((pid) => trySh("/", `kill -0 ${pid} 2>/dev/null && echo alive`) !== "alive"), reaped.message);

		await until(() => /Tool bash was interrupted/.test(store()), 60_000, "the interrupted tool result in the store");
		check("the interrupted bash call got an 'interrupted' result (not re-run by the runtime)", true);
		const done = await rpc.waitFor((r) => isInbox(r) && /\[done\]/.test(inboxText(r)), TIMEOUT_MS, "a [done] report after the restart");
		check("worker finished and reported done after the crash", true);
		console.log(`      ${inboxText(done).replace(/\n/g, "\n      ")}`);
		check("no continuation message: the store resumed the run by itself", !/Your session was interrupted/.test(store()));
		const w = worker()!;
		check("same worker, same conversation", w.id === before.id && w.durableConversationId === before.durableConversationId, JSON.stringify(w));
		check("ONE.txt + TWO.txt committed on the worker branch", trySh(repo, `git cat-file -e ${w.branch}:ONE.txt && git cat-file -e ${w.branch}:TWO.txt && echo yes`) === "yes");

		// ---- phase 2: rollover keeps the old entries ---------------------------------------------
		await until(() => (worker()?.rollovers ?? 0) >= 1, 3 * 60_000, "the worker to roll over (PI_ORCHESTRATOR_ROLLOVER_TOKENS=1)");
		check("the worker rolled over once its run settled", true);
		const s = store();
		check("the store holds the reset with the handoff note", /pi\.reset/.test(s) && /handoff note written from it/.test(s));
		check("the old entries are still in the store (the original task)", s.includes("Work in three separate steps"));
		await until(() => orchIdle(rpc), 3 * 60_000, "the orchestrator to settle");
		const ask = await rpc.send({
			type: "prompt",
			message: `Send worker ${w.id} exactly this message: "Reply with the single word PONG-AFTER-ROLLOVER and do nothing else." Then reply with one short sentence.`,
		});
		check("follow-up prompt accepted", ask.success === true);
		await until(() => (store().match(/PONG-AFTER-ROLLOVER/g) ?? []).length >= 2, 3 * 60_000, "the worker's answer in its new context");
		check("the worker answers in its new context", true);
	} catch (err) {
		check("scenario completed", false, (err as Error).message);
		// enough to tell a flake (provider, timing) from a bug
		const tail = rpc.log.slice(-15).map((r) => JSON.stringify(r).slice(0, 300));
		console.log(
			[
				`--- error ---\n${(err as Error).stack ?? err}`,
				`--- elapsed ${Math.round((Date.now() - started) / 1000)}s; pi ${rpc.proc.exitCode === null ? "running" : `exited ${rpc.proc.exitCode}`} ---`,
				`--- notifications ---\n${rpc.notifications().join("\n")}`,
				`--- durable-children.json at the kill ---\n${childrenAtKill || "(not reached)"}\n--- ps of the orphans at the kill ---\n${psAtKill || "(not reached)"}`,
				`--- durable-children.json now ---\n${children()}\n--- ps of this run's '${SLEEP}' now ---\n${ps(orphanPids())}\n--- every '${SLEEP}' on the machine ---\n${trySh("/", `pgrep -lf '${SLEEP}' || true`) || "(none)"}`,
				`--- registry worker ---\n${JSON.stringify(worker())}`,
				`--- last rpc records ---\n${tail.join("\n")}`,
				`--- stderr ---\n${rpc.stderr.slice(-4000)}`,
			].join("\n"),
		);
	} finally {
		await rpc.close();
		recorded();
		for (const g of groups) trySh("/", `kill -9 -${g} 2>/dev/null`);
		trySh(repo, "git worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2 | xargs -I{} git worktree remove --force {}");
		rmSync(tmp, { recursive: true, force: true });
	}

	const failed = results.filter((r) => !r.ok);
	console.log(`\ndurable smoke: ${results.length - failed.length}/${results.length} checks passed in ${Math.round((Date.now() - started) / 1000)}s`);
	return failed.length ? 1 : 0;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
