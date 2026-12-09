/**
 * End-to-end smoke test of the orchestrator chat rollover: real pi, real model (costs tokens).
 *
 *   npm run smoke:chat
 *
 * 1. Threshold. With PI_ORCHESTRATOR_ROLLOVER_TOKENS=1 the orchestrator rolls over after its first turn:
 *    a handoff note is written, a new chat (pi session) starts from it, linked to the old one, which is
 *    kept unchanged.
 * 2. Restart. A plain `pi` (a new, empty session) and `/orchestrator`: it continues in the latest chat
 *    (re-created from its handoff if pi never saved it) and the model still knows what the old chat said.
 * 3. Compaction. `/compact` (pi's compaction, as when it triggers by itself) becomes a rollover too: the
 *    old chat gets one compaction entry with the note, and a third chat starts.
 * 4. Restart again: `/orchestrator` switches to the saved latest chat file.
 * 5. Default mode: a plain pi start with no command (PI_ORCHESTRATOR=1, as rpc mode is non-interactive)
 *    turns the mode on by itself in the latest chat; without the opt-in, rpc mode stays plain and
 *    `/orchestrator status` says why.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, gitEnv, MODEL, type Rec, Rpc, results, sh, stateDir, TIMEOUT_MS } from "./rpc.ts";

const CODEWORD = "PLUM-4242";

async function until<T>(fn: () => T | undefined | false, ms: number, what: string, every = 300): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = fn();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
		await new Promise((r) => setTimeout(r, every));
	}
}

interface ChatRow {
	id: number;
	session_file: string;
	parent_id: number | null;
	handoff: string | null;
	pending: string | null;
	closed_at: number | null;
}

async function main(): Promise<number> {
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-orch-chat-smoke-")));
	const repo = join(tmp, "smoke-repo");
	const home = join(tmp, "orch-home");
	const sessions = join(tmp, "pi-sessions");
	sh(tmp, `mkdir -p ${repo} ${sessions} && cd ${repo} && git init -q -b main && echo "# smoke" > README.md && git add . && git commit -qm init`);
	console.log(`chat smoke: model ${MODEL}\nchat smoke: repo ${repo}\nchat smoke: state ${home}`);

	const env = { ...process.env, ...gitEnv, PI_ORCHESTRATOR_HOME: home };
	const chats = (): ChatRow[] => {
		const d = stateDir(home, "smoke-repo");
		const f = d && join(d, "orchestrator.sqlite");
		if (!f || !existsSync(f)) return [];
		const db = new DatabaseSync(f, { readOnly: true });
		try {
			return db.prepare("SELECT * FROM chats ORDER BY id").all() as unknown as ChatRow[];
		} finally {
			db.close();
		}
	};
	const mirrored = (chat: number): string => {
		const d = stateDir(home, "smoke-repo")!;
		const db = new DatabaseSync(join(d, "orchestrator.sqlite"), { readOnly: true });
		try {
			return (db.prepare("SELECT text FROM chat_entries WHERE chat_id = ?").all(chat) as Array<{ text: string }>).map((r) => r.text).join("\n");
		} finally {
			db.close();
		}
	};
	const sessionFile = async (r: Rpc): Promise<string | undefined> => ((await r.send({ type: "get_state" })) as Rec).data?.sessionFile;
	const idle = (r: Rpc) => r.log.filter((x) => x.type === "agent_start").length === r.log.filter((x) => x.type === "agent_settled").length;
	const lastAnswer = (r: Rpc, from: number) =>
		r.log
			.slice(from)
			.filter((x) => x.type === "message_end" && x.message?.role === "assistant")
			.map((x) => JSON.stringify(x.message.content))
			.join("\n");

	let rpc = new Rpc(repo, { ...env, PI_ORCHESTRATOR_ROLLOVER_TOKENS: "1" }, { sessionArgs: ["--session-dir", sessions] });
	const started = Date.now();
	try {
		// ---- 1: the threshold rolls the orchestrator over -----------------------------------------
		await rpc.send({ type: "prompt", message: "/orchestrator on" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator mode on/.test(r.message ?? ""), 15_000, "mode-on notification");
		const first = await sessionFile(rpc);
		const p = await rpc.send({ type: "prompt", message: `Remember this codeword for later: ${CODEWORD}. The human also decided: never merge a PR without asking. Reply with just OK.` });
		check("prompt accepted", p.success === true, JSON.stringify(p));
		const rolled = await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator chat #2 started from the handoff note of chat #1/.test(r.message ?? ""), TIMEOUT_MS, "the rollover notice");
		check("the orchestrator rolled over to chat #2 after its turn", true);
		console.log(`      ${rolled.message}`);
		const second = await sessionFile(rpc);
		check("pi switched to a new session", !!second && second !== first, `${first} -> ${second}`);
		const c1 = chats();
		check("chat #1 closed, chat #2 continues it from a handoff", c1.length === 2 && !!c1[0].closed_at && c1[1].parent_id === 1 && !!c1[1].handoff && !c1[0].pending, JSON.stringify(c1.map((c) => ({ ...c, handoff: c.handoff?.slice(0, 40) }))));
		check("the handoff note carries the codeword and the decision", c1[1]?.handoff?.includes(CODEWORD) === true && /merge/i.test(c1[1]?.handoff ?? ""), c1[1]?.handoff ?? "");
		check("the old chat's session file is intact", !!first && existsSync(first) && readFileSync(first, "utf8").includes(CODEWORD));
		check("the old chat is mirrored in SQLite", mirrored(1).includes(CODEWORD));
		await rpc.close();

		// ---- 2: restart (plain pi, new session): /orchestrator continues the latest chat ----------
		rpc = new Rpc(repo, env, { sessionArgs: ["--session-dir", sessions] });
		await rpc.send({ type: "prompt", message: "/orchestrator" });
		const moved = await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator mode on .*; chat #2$/.test(r.message ?? ""), 30_000, "mode on in chat #2");
		check("/orchestrator continues the latest chat (#2) after a restart", true);
		console.log(`      ${moved.message}`);
		const at = rpc.log.length;
		const q = await rpc.send({ type: "prompt", message: "What is the codeword I gave you earlier? Reply with just the codeword." });
		check("question accepted", q.success === true);
		await until(() => idle(rpc) && lastAnswer(rpc, at), TIMEOUT_MS, "the answer");
		check("the latest chat knows the codeword (from the handoff)", lastAnswer(rpc, at).includes(CODEWORD), lastAnswer(rpc, at));
		const now2 = await sessionFile(rpc);
		const latest2 = chats().at(-1)!;
		check("the session is the latest chat's", latest2.id === 2 && latest2.session_file === now2, `${now2} vs ${JSON.stringify(latest2)}`);

		// ---- 3: pi's compaction becomes a rollover ------------------------------------------------
		// pi only compacts a session bigger than what it keeps verbatim (~20k tokens): add a long log
		const filler = Array.from({ length: 3000 }, (_, i) => `log line ${i}: worker heartbeat ok, nothing to do`).join("\n");
		const atF = rpc.log.length;
		await rpc.send({ type: "prompt", message: `Here is a status log to keep for reference; do not call any tool, reply with just OK.\n\n${filler}` });
		await until(() => idle(rpc) && lastAnswer(rpc, atF), TIMEOUT_MS, "the answer to the log");
		const compact = await rpc.send({ type: "compact" });
		check("compact accepted", compact.success === true, JSON.stringify(compact).slice(0, 300));
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator chat #3 started from the handoff note of chat #2/.test(r.message ?? ""), TIMEOUT_MS, "the rollover after /compact");
		check("/compact rolled the orchestrator over to chat #3 (no user action after it)", true);
		const c3 = chats();
		check("chat #2 closed, chat #3 continues it", c3.length === 3 && !!c3[1].closed_at && c3[2].parent_id === 2, JSON.stringify(c3.map((c) => c.id)));
		const chat2 = readFileSync(now2!, "utf8");
		check("chat #2 keeps its messages plus one compaction entry", chat2.includes(CODEWORD) && (chat2.match(/"type":"compaction"/g) ?? []).length === 1);
		const at3 = rpc.log.length;
		await rpc.send({ type: "prompt", message: "Use orch_history to search the old chats for the word merge, then reply with one short sentence about what the human decided." });
		await until(() => idle(rpc) && lastAnswer(rpc, at3), TIMEOUT_MS, "the orch_history answer");
		const usedHistory = rpc.log.slice(at3).some((r) => r.type === "tool_execution_start" && r.toolName === "orch_history");
		check("the new chat can look things up in the old ones (orch_history)", usedHistory, rpc.log.slice(at3).filter((r) => r.type === "tool_execution_start").map((r) => r.toolName).join(","));
		const third = await sessionFile(rpc);
		await rpc.close();

		// ---- 4: restart: the saved latest chat is reopened ----------------------------------------
		rpc = new Rpc(repo, env, { sessionArgs: ["--session-dir", sessions] });
		await rpc.send({ type: "prompt", message: "/orchestrator on" });
		await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator mode on .*; chat #3$/.test(r.message ?? ""), 30_000, "mode on in chat #3");
		check("after another restart /orchestrator on reopens chat #3", (await sessionFile(rpc)) === third);
		await rpc.close();

		// ---- 5: orchestrator as the default mode -------------------------------------------------
		rpc = new Rpc(repo, { ...env, PI_ORCHESTRATOR: "1" }, { sessionArgs: ["--session-dir", sessions] });
		const auto = await rpc.waitFor((r) => r.type === "extension_ui_request" && /orchestrator mode on .*; chat #3$/.test(r.message ?? ""), 30_000, "mode on by default in chat #3");
		check("a pi start with the default (no command) turns the mode on in the latest chat", (await sessionFile(rpc)) === third, `${auto.message}`);
		await rpc.close();
		rpc = new Rpc(repo, { ...env, PI_ORCHESTRATOR: "" }, { sessionArgs: ["--session-dir", sessions] });
		await rpc.send({ type: "prompt", message: "/orchestrator status" });
		const st = await rpc.waitFor((r) => r.type === "extension_ui_request" && /default mode/.test(r.message ?? ""), 30_000, "the status");
		check(
			"rpc mode without the opt-in stays plain and says why",
			/^orchestrator off/.test(st.message) && /default mode on · pi runs non-interactively \(rpc\)/.test(st.message) && !rpc.notifications().some((n) => /orchestrator mode on/.test(n)),
			st.message,
		);
	} catch (err) {
		check("scenario completed", false, (err as Error).stack ?? String(err));
		const tail = rpc.log.slice(-15).map((r) => JSON.stringify(r).slice(0, 300));
		console.log(`--- last rpc records ---\n${tail.join("\n")}\n--- stderr ---\n${rpc.stderr.slice(-2000)}`);
	} finally {
		await rpc.close();
		rmSync(tmp, { recursive: true, force: true });
	}

	const failed = results.filter((r) => !r.ok);
	console.log(`\nchat smoke: ${results.length - failed.length}/${results.length} checks passed in ${Math.round((Date.now() - started) / 1000)}s`);
	return failed.length ? 1 : 0;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
