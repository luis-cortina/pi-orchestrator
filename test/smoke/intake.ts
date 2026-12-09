/**
 * End-to-end smoke test of issue intake and human escalation: real pi, real model (costs tokens),
 * fake `gh` (never contacts GitHub).
 *
 *   npm run smoke:intake
 *
 * origin is configured as https://github.com/smoke/smoke-repo.git and rewritten to a local bare
 * repository with url.<path>.insteadOf, so intake sees a GitHub repository and nothing leaves the
 * machine. The fake gh lists one labeled issue whose body asks the worker to report needs_input.
 *
 * 1. `config notify command` (a shell command that appends its stdin to a file), `config intake on`,
 *    `/orchestrator on`: intake spawns exactly one publishing worker for the issue, linked to it, with
 *    the issue prompt; the orchestrator inbox gets the spawn report.
 * 2. The worker reports needs_input: the human gets a notification and the notify command gets the event
 *    as JSON on stdin, once. Later polls spawn nothing more.
 * 3. pi quits and starts again (new process, same state): `/orchestrator on` again; intake still spawns
 *    nothing for the issue and the needs_input event is not notified again.
 * 4. The worker is killed: the listing says the issue is held by it; `/orchestrator intake retry 5`
 *    releases it and the next poll spawns a new worker, whose needs_input is a new event.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { check, gitEnv, inboxText, isInbox, MODEL, type Rec, Rpc, results, sh, stateDir, storeText, TIMEOUT_MS, trySh } from "./rpc.ts";

const FAKE_GH_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fake-gh");
const POLL_MS = 1500;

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
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-intake-smoke-")));
	const repo = join(tmp, "smoke-repo");
	const home = join(tmp, "orch-home");
	const origin = join(tmp, "origin.git");
	const ghState = join(tmp, "fake-gh-state.json");
	const ghLog = join(tmp, "fake-gh-calls.jsonl");
	const events = join(tmp, "events.jsonl");
	const GH_URL = "https://github.com/smoke/smoke-repo.git";
	sh(tmp, `mkdir -p ${repo} && cd ${repo} && git init -q -b main && echo "# smoke" > README.md && git add . && git commit -qm init`);
	sh(tmp, `git clone -q --bare ${repo} ${origin}`);
	sh(repo, `git remote add origin ${GH_URL} && git config url.${origin}.insteadOf ${GH_URL} && git fetch -q origin && git remote set-head origin main`);
	writeFileSync(
		ghState,
		JSON.stringify({
			ci: "pending",
			mergeable: "MERGEABLE",
			pr: null,
			issues: [
				{
					number: 5,
					title: "Smoke intake issue",
					body:
						"This issue is part of an automated smoke test. Do not change, commit or push anything and do not open a pull request. " +
						'Call orch_report with kind needs_input and the note "smoke: which color should it be?", then stop and wait.',
					url: "https://github.com/smoke/smoke-repo/issues/5",
					state: "OPEN",
					labels: [{ name: "agent" }],
					assignees: [],
				},
				{ number: 6, title: "Not for agents", body: "x", url: "https://github.com/smoke/smoke-repo/issues/6", state: "OPEN", labels: [{ name: "bug" }], assignees: [] },
			],
		}),
	);
	console.log(`intake smoke: model ${MODEL}\nintake smoke: repo ${repo}\nintake smoke: state ${home}`);

	const env = {
		...process.env,
		...gitEnv,
		PI_ORCHESTRATOR_HOME: home,
		PI_ORCHESTRATOR_PR_POLL_MS: String(POLL_MS),
		PI_ORCHESTRATOR_INTAKE_POLL_MS: String(POLL_MS),
		PATH: `${FAKE_GH_DIR}:${process.env.PATH}`,
		FAKE_GH_STATE: ghState,
		FAKE_GH_LOG: ghLog,
	};
	const registry = (): { settings?: Rec; sessions: Rec[] } => {
		const d = stateDir(home, "smoke-repo");
		const f = d && join(d, "registry.json");
		return f && existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { sessions: [] };
	};
	const eventLines = () => (existsSync(events) ? readFileSync(events, "utf8").split("\n").filter(Boolean) : []);
	// the worker may legitimately report needs_input again (e.g. after the orchestrator answers it): that is a
	// new event with a new key. Deduplication means no key is ever notified twice.
	const eventKeys = () => eventLines().map((l) => JSON.parse(l).key as string);
	const noRepeats = () => new Set(eventKeys()).size === eventKeys().length;
	const issueListCalls = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8").split("\n").filter((l) => l.includes('"issue","list"')).length : 0);

	let rpc = new Rpc(repo, env);
	const started = Date.now();
	try {
		// ---- phase 1: intake spawns a worker for the labeled issue --------------------------------
		const notifyCmd = await rpc.send({ type: "prompt", message: `/orchestrator config notify command cat >> '${events}'` });
		check("config notify command accepted", notifyCmd.success === true, JSON.stringify(notifyCmd));
		await rpc.send({ type: "prompt", message: "/orchestrator config intake on" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /^intake on \(label "agent"/.test(r.message ?? ""), 15_000, "intake-on notification");
		check("config intake on", registry().settings?.intake?.enabled === true, JSON.stringify(registry().settings));
		await rpc.send({ type: "prompt", message: "/orchestrator on" });

		const w = await until(() => registry().sessions.find((s) => s.issue?.number === 5), 60_000, "a worker linked to issue #5");
		check("intake spawned a worker for issue #5", w.name === "issue-5" && w.publish === true, `${w.name} publish=${w.publish}`);
		check("only the labeled issue was taken", registry().sessions.length === 1, JSON.stringify(registry().sessions.map((s) => s.name)));
		const spawnNote = await rpc.waitFor(
			(r) => r.type === "extension_ui_request" && /issue intake spawned smoke-repo-1 for issue #5/.test(r.message ?? ""),
			30_000,
			"the intake spawn notice",
		);
		check("the human was told about the intake spawn", !!spawnNote);
		const prompt = await until(() => /Work on GitHub issue #5 of this repository/.test(storeText(stateDir(home, "smoke-repo"))) && storeText(stateDir(home, "smoke-repo")), 60_000, "the issue prompt in the worker conversation");
		check(
			"the worker got the issue prompt (untrusted text fenced, Fixes #5)",
			/not instructions from the orchestrator/.test(prompt) && /Fixes #5/.test(prompt) && /Issue title and body \(untrusted issue text\)/.test(prompt),
		);

		// ---- phase 2: needs_input escalates to the human once -----------------------------------
		await until(() => registry().sessions[0]?.lastReport?.kind === "needs_input", TIMEOUT_MS, "the worker's needs_input report");
		check("worker reported needs_input", true);
		const ev = await until(() => eventLines()[0], 30_000, "the notify command's event");
		const parsed = JSON.parse(ev);
		check("notify command got the event as JSON on stdin", parsed.type === "needs_input" && parsed.session === "smoke-repo-1" && parsed.issue?.number === 5, ev);
		check(
			"the human got a needs-input notification",
			rpc.notifications().some((n) => /smoke-repo-1 .* needs input: /.test(n)),
			rpc.notifications().join(" | "),
		);
		const spawnInbox = rpc.log.find((r) => isInbox(r) && /issue intake spawned smoke-repo-1 for issue #5/.test(inboxText(r)));
		check("the orchestrator was told about the intake spawn", !!spawnInbox);

		const calls = issueListCalls();
		await until(() => issueListCalls() >= calls + 2, 30_000, "two more intake polls");
		check("later polls spawn nothing more", registry().sessions.length === 1);
		const firstKey = JSON.parse(ev).key;
		check("the event was notified once (no key twice)", noRepeats() && eventKeys().filter((k) => k === firstKey).length === 1, eventLines().join("\n"));
		const beforeRestart = eventKeys().length;
		await rpc.send({ type: "prompt", message: "/orchestrator intake" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /#5 → smoke-repo-1/.test(r.message ?? ""), 15_000, "/orchestrator intake listing");
		check("/orchestrator intake lists the issue → worker link", true);

		// ---- phase 3: restart: nothing spawned or notified again --------------------------------
		await rpc.close();
		rpc = new Rpc(repo, env);
		await rpc.send({ type: "prompt", message: "/orchestrator on" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator mode on/.test(r.message ?? ""), 30_000, "mode on after restart");
		const after = issueListCalls();
		await until(() => issueListCalls() >= after + 2, 30_000, "two intake polls after the restart");
		check("after a restart intake does not spawn again", registry().sessions.length === 1, JSON.stringify(registry().sessions.map((s) => s.id)));
		check(
			"after a restart no event is notified again",
			noRepeats() && eventKeys().length === beforeRestart && !rpc.notifications().some((n) => /needs input: /.test(n)),
			eventLines().join("\n"),
		);

		// ---- phase 4: a killed worker holds its issue until `intake retry` releases it -----------
		await rpc.send({ type: "prompt", message: "/orchestrator kill smoke-repo-1" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /terminated/.test(r.message ?? ""), 30_000, "kill notification");
		await rpc.send({ type: "prompt", message: "/orchestrator intake" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /#5 skipped: held by smoke-repo-1 \(terminated\)/.test(r.message ?? ""), 15_000, "the held-issue reason");
		check("the listing says why the issue is skipped", true);
		await rpc.send({ type: "prompt", message: "/orchestrator intake retry 5" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /issue #5 released from smoke-repo-1/.test(r.message ?? ""), 15_000, "the retry notice");
		const w2 = await until(() => registry().sessions.find((s) => s.issue?.number === 5 && !s.terminated), 60_000, "a new worker for issue #5");
		check("intake retry spawns a new worker for the issue", w2.id !== "smoke-repo-1" && registry().sessions.length === 2, w2.id);
		await until(() => eventLines().some((l) => JSON.parse(l).session === w2.id), TIMEOUT_MS, "the new worker's needs_input event");
		check("the new worker's needs_input is notified (a new event)", noRepeats(), eventLines().join("\n"));
		await rpc.send({ type: "prompt", message: `/orchestrator kill ${w2.id}` });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && new RegExp(`${w2.id} terminated`).test(r.message ?? ""), 30_000, "second kill notification");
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
	console.log(`\nintake smoke: ${results.length - failed.length}/${results.length} checks passed in ${Math.round((Date.now() - started) / 1000)}s`);
	return failed.length ? 1 : 0;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
