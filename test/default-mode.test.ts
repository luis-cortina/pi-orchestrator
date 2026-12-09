import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ChatStore } from "../src/core/chats.ts";
import {
	configFile,
	deferCommand,
	envOverride,
	explicitSessionArg,
	readDefaultMode,
	type StartupFacts,
	startupDecision,
	startupPromptArg,
	writeDefaultMode,
} from "../src/core/default-mode.ts";
import { Registry } from "../src/core/registry.ts";
import orchestratorExtension from "../src/index.ts";
import { FakeGh } from "./helpers/fake-gh.ts";
import { tempRepo } from "./helpers/fixtures.ts";

// ---- pure decision -------------------------------------------------------------------------------

const fresh: StartupFacts = {
	reason: "startup",
	uiMode: "tui",
	env: undefined,
	defaultOn: true,
	hasModeEntry: false,
	sessionFile: "/s/new.jsonl",
	explicitSession: false,
	isChat: false,
	otherOwner: undefined,
};

test("default mode: a fresh interactive pi start in a git repo turns the mode on", () => {
	assert.deepEqual(startupDecision(fresh), { activate: true, why: "turned on by the default when pi started" });
	assert.equal(startupDecision({ ...fresh, explicitSession: true, isChat: true }).activate, true, "pi -c into an orchestrator chat");
	assert.equal(startupDecision({ ...fresh, uiMode: "rpc", env: "on" }).activate, true, "PI_ORCHESTRATOR=1 opts in non-interactively");
	assert.equal(startupDecision({ ...fresh, defaultOn: false, env: "on" }).activate, true, "PI_ORCHESTRATOR=1 beats a default that is off");
});

test("default mode: every case that stays a plain pi says why", () => {
	const cases: Array<[Partial<StartupFacts>, RegExp]> = [
		[{ env: "off" }, /PI_ORCHESTRATOR is off/],
		[{ defaultOn: false }, /default is off/],
		[{ unavailable: "orchestrator unavailable: pi is not running inside a git repository" }, /not running inside a git repository/],
		[{ hasModeEntry: true }, /turned off in this chat/],
		[{ reason: "reload" }, /not on a session reload/],
		[{ reason: "new" }, /not on a session new/],
		[{ reason: "resume" }, /not on a session resume/],
		[{ uiMode: "print" }, /non-interactively \(print\)/],
		[{ uiMode: "rpc" }, /non-interactively \(rpc\)/],
		[{ uiMode: "json" }, /non-interactively \(json\)/],
		[{ sessionFile: undefined }, /not saved/],
		[{ explicitSession: true }, /specific session that is not an orchestrator chat/],
		[{ otherOwner: 4242 }, /another pi process \(pid 4242\)/],
		[{ startupPrompt: true }, /started with a prompt of its own/],
	];
	for (const [facts, why] of cases) {
		const d = startupDecision({ ...fresh, ...facts });
		assert.equal(d.activate, false, JSON.stringify(facts));
		assert.match(d.why, why, JSON.stringify(facts));
		// only another owner earns a notice: the rest stay silent
		assert.equal(!!d.notice, facts.otherOwner !== undefined, JSON.stringify(facts));
	}
	assert.match(startupDecision({ ...fresh, otherOwner: 4242 }).notice!, /this pi stays plain/);
});

test("default mode: PI_ORCHESTRATOR values and session flags", () => {
	for (const v of ["0", "off", "OFF", "false", "no"]) assert.equal(envOverride(v), "off", v);
	for (const v of ["1", "on", "true", "yes"]) assert.equal(envOverride(v), "on", v);
	for (const v of [undefined, "", " ", "maybe"]) assert.equal(envOverride(v), undefined, String(v));
	for (const a of ["-c", "--continue", "-r", "--resume", "--session", "--fork"]) assert.equal(explicitSessionArg(["node", "pi", a, "x"]), true, a);
	assert.equal(explicitSessionArg(["node", "pi", "--session=/s/x.jsonl"]), true);
	assert.equal(explicitSessionArg(["node", "pi", "--fork=/s/x.jsonl"]), true);
	assert.equal(explicitSessionArg(["node", "pi", "--session-dir", "/s", "--model", "m"]), false);
	assert.equal(explicitSessionArg(["node", "pi", "--session-dir=/s"]), false);
});

test("default mode: a startup prompt is found with pi's own argument parser", async () => {
	assert.equal(await startupPromptArg([]), false);
	assert.equal(await startupPromptArg(["fix the bug"]), true);
	assert.equal(await startupPromptArg(["@notes.md"]), true);
	assert.equal(await startupPromptArg(["-e", "/ext", "--model", "m/x", "--thinking", "off", "--session-dir", "/s"]), false, "flag values are not prompts");
	assert.equal(await startupPromptArg(["--model", "m/x", "do it"]), true);
	assert.equal(await startupPromptArg(["--", "-dashes are a prompt"]), true);
	// without pi's parser: any non-flag argument counts (cautious: stay plain)
	assert.equal(await startupPromptArg(["--no-session"], null), false);
	assert.equal(await startupPromptArg(["fix"], null), true);
	assert.equal(await startupPromptArg(["-e", "/ext", "--model", "m/x", "--session-dir", "/s"], null), false, "known flag values are skipped");
	assert.equal(await startupPromptArg(["-e", "/ext", "do it"], null), true);
	assert.equal(await startupPromptArg(["--", "x"], null), true);
	assert.equal(await startupPromptArg(["fix"], () => {
		throw new Error("parser broke");
	}), true);
});

test("default mode: the persistent switch lives in the orchestrator home, on when never set", () => {
	const t = tempRepo();
	try {
		assert.equal(readDefaultMode(t.home), true, "no file: on");
		writeDefaultMode(false, t.home);
		assert.equal(configFile(t.home), join(t.home, "config.json"));
		assert.equal(readDefaultMode(t.home), false);
		writeDefaultMode(true, t.home);
		assert.equal(readDefaultMode(t.home), true);
		writeFileSync(configFile(t.home), "{not json");
		assert.throws(() => readDefaultMode(t.home), "an unreadable file is an error (the caller falls back to plain pi)");
		writeDefaultMode(false, t.home);
		assert.equal(readDefaultMode(t.home), false, "an unreadable file is replaced by the next write");
	} finally {
		t.cleanup();
	}
});

test("default mode: deferCommand waits for idle, sends once, and can be cancelled", async () => {
	const sent: string[] = [];
	let idle = false;
	const pi = { sendUserMessage: (text: string) => void sent.push(text) };
	deferCommand(pi, { isIdle: () => idle }, "/x", () => {}, 5);
	await new Promise((r) => setTimeout(r, 25));
	assert.deepEqual(sent, [], "not while busy");
	idle = true;
	await new Promise((r) => setTimeout(r, 25));
	assert.deepEqual(sent, ["/x"], "once idle, exactly once");
	const cancel = deferCommand(pi, { isIdle: () => true }, "/y", () => {}, 5);
	cancel();
	await new Promise((r) => setTimeout(r, 25));
	assert.deepEqual(sent, ["/x"], "cancelled");
	const errs: string[] = [];
	deferCommand({ sendUserMessage: () => { throw new Error("boom"); } }, { isIdle: () => true }, "/z", (e) => errs.push(e.message), 5);
	await new Promise((r) => setTimeout(r, 25));
	assert.deepEqual(errs, ["boom"]);
	deferCommand(pi, { isIdle: () => { throw new Error("stale"); } }, "/w", () => {}, 5);
	await new Promise((r) => setTimeout(r, 25));
	assert.deepEqual(sent, ["/x"], "a stale context stops it");
});

// ---- through the extension ---------------------------------------------------------------------

function fakePi() {
	const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	let active: string[] = ["read", "bash"];
	const entries: Array<{ customType: string; data: unknown }> = [];
	const sent: string[] = [];
	const api = new Proxy(
		{},
		{
			get(_t, key) {
				switch (key) {
					case "on":
						return (ev: string, fn: (e: unknown, ctx: unknown) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
					case "registerCommand":
						return (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, def);
					case "getAllTools":
						return () => [{ name: "read" }, { name: "bash" }];
					case "appendEntry":
						return (customType: string, data: unknown) => entries.push({ customType, data });
					case "getActiveTools":
						return () => active;
					case "setActiveTools":
						return (t: string[]) => {
							active = t;
						};
					case "sendUserMessage":
						return (text: string) => sent.push(text);
					default:
						return () => undefined;
				}
			},
		},
	);
	const emit = async (ev: string, ctx: unknown, event: unknown = {}) => {
		for (const fn of handlers.get(ev) ?? []) await fn(event, ctx);
	};
	return { api, emit, commands, entries, sent, tools: () => active, cmd: (args: string, ctx: unknown) => commands.get("orchestrator")!.handler(args, ctx) };
}

interface Opts {
	cwd: string;
	mode?: string;
	file?: string | undefined;
	branch?: unknown[];
	messages?: boolean;
	switchSession?: (p: string) => Promise<{ cancelled: boolean }>;
}
function makeCtx(o: Opts) {
	const notes: Array<{ text: string; level: string }> = [];
	const ctx = {
		cwd: o.cwd,
		hasUI: true,
		mode: o.mode ?? "tui",
		isIdle: () => true,
		ui: { notify: (text: string, level: string) => notes.push({ text, level }), setWidget: () => {}, setStatus: () => {} },
		sessionManager: {
			getBranch: () => o.branch ?? [],
			getEntries: () => (o.messages ? [{ type: "message" }] : []),
			getSessionFile: () => ("file" in o ? o.file : join(o.cwd, "..", "new.jsonl")),
		},
		switchSession: o.switchSession ?? (async () => ({ cancelled: false })),
	};
	return { ctx, notes };
}

const tick = () => new Promise((r) => setTimeout(r, 120));

/** Run with PI_ORCHESTRATOR_HOME at the temp home and PI_ORCHESTRATOR as given; restore both after. */
async function withEnv(t: { home: string }, env: string | undefined, fn: () => Promise<void>): Promise<void> {
	const saved = { home: process.env.PI_ORCHESTRATOR_HOME, env: process.env.PI_ORCHESTRATOR, log: console.log, err: console.error };
	process.env.PI_ORCHESTRATOR_HOME = t.home;
	if (env === undefined) delete process.env.PI_ORCHESTRATOR;
	else process.env.PI_ORCHESTRATOR = env;
	console.log = () => {};
	console.error = () => {};
	try {
		await fn();
	} finally {
		console.log = saved.log;
		console.error = saved.err;
		for (const [k, v] of [
			["PI_ORCHESTRATOR_HOME", saved.home],
			["PI_ORCHESTRATOR", saved.env],
		] as const)
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
	}
}

const isOn = (tools: string[]) => tools.includes("orch_spawn");

test("extension: a fresh TUI start turns the mode on by itself (as /orchestrator on), and a reload keeps it", async () => {
	const t = tempRepo();
	await withEnv(t, undefined, async () => {
		const gh = new FakeGh();
		const pi = fakePi();
		orchestratorExtension(pi.api as never, { gh });
		const { ctx, notes } = makeCtx({ cwd: t.repo });
		await pi.emit("session_start", ctx, { reason: "startup" });
		assert.ok(!isOn(pi.tools()), "nothing turned on synchronously (startup is not held up)");
		await tick();
		assert.deepEqual(pi.sent, ["/orchestrator auto"], "the deferred command, once pi is idle");
		await pi.cmd("auto", ctx);
		assert.ok(isOn(pi.tools()), "mode on");
		assert.ok(notes.some((n) => /orchestrator mode on/.test(n.text)));
		assert.deepEqual(
			pi.entries.filter((e) => e.customType === "orchestrator-mode").map((e) => (e.data as { active: boolean }).active),
			[true],
			"recorded on in the session",
		);
		await pi.cmd("status", ctx);
		assert.match(notes.at(-1)!.text, /default mode on · on in this chat/);
		await pi.emit("session_shutdown", ctx, { reason: "reload" });

		// /reload: restored from the session's own entry, no second auto command
		const pi2 = fakePi();
		orchestratorExtension(pi2.api as never, { gh });
		const r = makeCtx({ cwd: t.repo, branch: [{ type: "custom", customType: "orchestrator-mode", data: { active: true } }] });
		await pi2.emit("session_start", r.ctx, { reason: "reload" });
		await tick();
		assert.ok(isOn(pi2.tools()));
		assert.deepEqual(pi2.sent, []);
		await pi2.emit("session_shutdown", r.ctx, { reason: "quit" });
	});
	t.cleanup();
});

test("extension: a session used as a plain pi before the deferred command (pi \"<prompt>\") is left alone", async () => {
	const t = tempRepo();
	await withEnv(t, undefined, async () => {
		const pi = fakePi();
		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const o: Opts = { cwd: t.repo };
		const { ctx, notes } = makeCtx(o);
		await pi.emit("session_start", ctx, { reason: "startup" });
		await tick();
		assert.deepEqual(pi.sent, ["/orchestrator auto"]);
		o.messages = true; // the initial prompt ran first
		await pi.cmd("auto", ctx);
		assert.ok(!isOn(pi.tools()));
		assert.deepEqual(pi.entries, []);
		await pi.cmd("status", ctx);
		assert.match(notes.at(-1)!.text, /already in use as a plain pi/);
		await pi.emit("session_shutdown", ctx, { reason: "quit" });
	});
	t.cleanup();
});

test("extension: pi started with a prompt never defers the command, even when pi is idle before submitting it", async () => {
	const t = tempRepo();
	const argv = process.argv;
	await withEnv(t, undefined, async () => {
		for (const args of [["fix the bug"], ["@notes.md"], ["--model", "m/x", "do it"]]) {
			process.argv = [argv[0], "/usr/bin/pi", ...args];
			try {
				const pi = fakePi();
				orchestratorExtension(pi.api as never, { gh: new FakeGh() });
				// idle and no messages yet: exactly the window before pi submits its startup prompt
				const { ctx, notes } = makeCtx({ cwd: t.repo });
				await pi.emit("session_start", ctx, { reason: "startup" });
				await tick();
				assert.deepEqual(pi.sent, [], args.join(" "));
				assert.ok(!isOn(pi.tools()));
				await pi.cmd("status", ctx);
				assert.match(notes.at(-1)!.text, /started with a prompt of its own/);
				await pi.emit("session_shutdown", ctx, { reason: "quit" });
			} finally {
				process.argv = argv;
			}
		}
	});
	t.cleanup();
});

test("extension: a failed auto-activation releases the claim it took, and keeps one it already had", async () => {
	const t = tempRepo();
	await withEnv(t, undefined, async () => {
		const dir = new Registry(t.repo).dir;
		mkdirSync(dir, { recursive: true });
		const latest = join(t.home, "latest.jsonl");
		writeFileSync(latest, "{}\n");
		const store = new ChatStore(dir);
		store.ensure(latest);
		store.close();
		const other = () => new Registry(t.repo, t.home, { pid: 1 }).ownerElsewhere();
		const pi = fakePi();
		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const { ctx, notes } = makeCtx({ cwd: t.repo, switchSession: async () => ({ cancelled: true }) });
		await pi.emit("session_start", ctx, { reason: "startup" });
		await tick();
		await pi.cmd("auto", ctx);
		assert.ok(!isOn(pi.tools()));
		assert.equal(notes.at(-1)!.level, "info");
		assert.match(notes.at(-1)!.text, /switch was cancelled; this pi stays plain/);
		assert.equal(other(), undefined, "no claim left behind: another pi can take the repo");

		// this pi owned the repo before (e.g. workers of its own): the claim stays
		new Registry(t.repo).claim();
		await pi.cmd("auto", ctx);
		assert.equal(other(), process.pid, "a claim held before the attempt is kept");
		await pi.emit("session_shutdown", ctx, { reason: "quit" });
	});
	t.cleanup();
});

test("extension: /orchestrator auto with the mode already on records nothing", async () => {
	const t = tempRepo();
	await withEnv(t, undefined, async () => {
		const pi = fakePi();
		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const { ctx } = makeCtx({ cwd: t.repo, branch: [{ type: "custom", customType: "orchestrator-mode", data: { active: true } }] });
		await pi.emit("session_start", ctx, { reason: "startup" });
		assert.ok(isOn(pi.tools()));
		await pi.cmd("auto", ctx);
		assert.deepEqual(pi.entries, []);
		await pi.emit("session_shutdown", ctx, { reason: "quit" });
	});
	t.cleanup();
});

test("extension: status says so when the chat's own mode could not come back on", async () => {
	const t = tempRepo();
	await withEnv(t, undefined, async () => {
		const dir = new Registry(t.repo).dir;
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "registry.json"), JSON.stringify({ version: 1, counter: 0, owner: { pid: process.ppid }, settings: {}, sessions: [] }));
		const pi = fakePi();
		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const { ctx, notes } = makeCtx({ cwd: t.repo, branch: [{ type: "custom", customType: "orchestrator-mode", data: { active: true } }] });
		await pi.emit("session_start", ctx, { reason: "reload" });
		assert.ok(!isOn(pi.tools()));
		await pi.cmd("status", ctx);
		assert.match(notes.at(-1)!.text, /default mode on · the mode recorded in this chat could not come back on: another pi process/);
		assert.doesNotMatch(notes.at(-1)!.text, /turned off in this chat/);
		await pi.emit("session_shutdown", ctx, { reason: "quit" });
	});
	t.cleanup();
});

test("extension: PI_ORCHESTRATOR=0 does not read the stored default (no warning about a corrupt one)", async () => {
	const t = tempRepo();
	await withEnv(t, "0", async () => {
		mkdirSync(t.home, { recursive: true });
		writeFileSync(configFile(t.home), "{not json");
		const pi = fakePi();
		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const { ctx, notes } = makeCtx({ cwd: t.repo });
		await pi.emit("session_start", ctx, { reason: "startup" });
		await tick();
		assert.equal(notes.length, 0);
		assert.deepEqual(pi.sent, []);
		await pi.emit("session_shutdown", ctx, { reason: "quit" });
	});
	t.cleanup();
});

test("extension: the default continues the latest orchestrator chat", async () => {
	const t = tempRepo();
	await withEnv(t, undefined, async () => {
		const dir = new Registry(t.repo).dir;
		mkdirSync(dir, { recursive: true });
		const latest = join(t.home, "latest.jsonl");
		writeFileSync(latest, "{}\n");
		const store = new ChatStore(dir);
		const chat = store.ensure(latest);
		store.close();
		const switched: string[] = [];
		const pi = fakePi();
		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const { ctx } = makeCtx({
			cwd: t.repo,
			switchSession: async (p) => {
				switched.push(p);
				return { cancelled: false };
			},
		});
		await pi.emit("session_start", ctx, { reason: "startup" });
		await tick();
		await pi.cmd("auto", ctx);
		assert.deepEqual(switched, [latest], "switched to the latest chat");
		const check = new ChatStore(dir);
		assert.equal(check.get(chat.id)?.activate, true, "the mode comes on in it (activation flag)");
		check.close();
		assert.deepEqual(pi.entries, [], "nothing written into the replaced session");
		await pi.emit("session_shutdown", ctx, { reason: "quit" });
	});
	t.cleanup();
});

test("extension: no auto-activation where the default does not apply; the plain pi stays plain", async () => {
	const t = tempRepo();
	const outside = join(t.dir, "not-a-repo");
	mkdirSync(outside);
	const off = [{ type: "custom", customType: "orchestrator-mode", data: { active: false } }];
	const cases: Array<{ name: string; env?: string; reason: string; opts: Partial<Opts>; why: RegExp }> = [
		{ name: "rpc mode", reason: "startup", opts: { mode: "rpc" }, why: /non-interactively \(rpc\)/ },
		{ name: "print mode", reason: "startup", opts: { mode: "print" }, why: /non-interactively \(print\)/ },
		{ name: "PI_ORCHESTRATOR=0", env: "0", reason: "startup", opts: {}, why: /PI_ORCHESTRATOR is off/ },
		{ name: "PI_ORCHESTRATOR=off", env: "off", reason: "startup", opts: {}, why: /PI_ORCHESTRATOR is off/ },
		{ name: "outside a git repo", reason: "startup", opts: { cwd: outside }, why: /not running inside a git repository/ },
		{ name: "pi -c into a plain session", reason: "startup", opts: { messages: true }, why: /not an orchestrator chat/ },
		{ name: "turned off in this chat, then /reload", reason: "reload", opts: { branch: off }, why: /turned off in this chat/ },
		{ name: "turned off in this chat, then pi -c", reason: "startup", opts: { branch: off, messages: true }, why: /turned off in this chat/ },
		{ name: "/new", reason: "new", opts: {}, why: /not on a session new/ },
		{ name: "/reload of a plain session", reason: "reload", opts: {}, why: /not on a session reload/ },
		{ name: "--no-session", reason: "startup", opts: { file: undefined }, why: /not saved/ },
	];
	for (const c of cases)
		await withEnv(t, c.env, async () => {
			const gh = new FakeGh();
			const pi = fakePi();
			orchestratorExtension(pi.api as never, { gh });
			const { ctx, notes } = makeCtx({ cwd: t.repo, ...c.opts });
			await pi.emit("session_start", ctx, { reason: c.reason });
			await tick();
			assert.deepEqual(pi.sent, [], c.name);
			assert.ok(!isOn(pi.tools()), `${c.name}: no orchestrator tools`);
			assert.deepEqual(pi.tools(), ["read", "bash"], `${c.name}: the user's tools untouched`);
			assert.equal(gh.count("check"), 0, `${c.name}: no PR polling`);
			assert.equal(notes.length, 0, `${c.name}: silent`);
			await pi.cmd("status", ctx);
			assert.match(notes.at(-1)!.text, c.why, c.name);
			await pi.emit("session_shutdown", ctx, { reason: "quit" });
		});
	t.cleanup();
});

test("extension: /orchestrator default off|on is persistent and global, and off in this chat survives /reload", async () => {
	const t = tempRepo();
	await withEnv(t, undefined, async () => {
		const pi = fakePi();
		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const { ctx, notes } = makeCtx({ cwd: t.repo });
		await pi.cmd("default off", ctx);
		assert.match(notes.at(-1)!.text, /no longer turns on when pi starts/);
		assert.equal(readDefaultMode(t.home), false);
		await pi.cmd("default", ctx);
		assert.match(notes.at(-1)!.text, new RegExp(`default mode off .*\\nstored in ${configFile(t.home)}`));
		await pi.cmd("default maybe", ctx);
		assert.match(notes.at(-1)!.text, /usage: \/orchestrator default/);
		assert.equal(notes.at(-1)!.level, "error");

		await pi.emit("session_start", ctx, { reason: "startup" });
		await tick();
		assert.deepEqual(pi.sent, [], "default off: plain");
		await pi.cmd("status", ctx);
		assert.match(notes.at(-1)!.text, /default mode off · the default is off/);
		await pi.emit("session_shutdown", ctx, { reason: "quit" });

		// PI_ORCHESTRATOR=1 still opts this one pi in
		process.env.PI_ORCHESTRATOR = "1";
		const pi1 = fakePi();
		orchestratorExtension(pi1.api as never, { gh: new FakeGh() });
		const c1 = makeCtx({ cwd: t.repo, mode: "rpc" });
		await pi1.emit("session_start", c1.ctx, { reason: "startup" });
		await tick();
		assert.deepEqual(pi1.sent, ["/orchestrator auto"]);
		await pi1.cmd("status", c1.ctx);
		assert.match(c1.notes.at(-1)!.text, /PI_ORCHESTRATOR=on for this pi/);
		await pi1.emit("session_shutdown", c1.ctx, { reason: "quit" });
		delete process.env.PI_ORCHESTRATOR;

		await pi.cmd("default on", ctx);
		assert.equal(readDefaultMode(t.home), true);
		// works outside a git repo too (global)
		const outside = join(t.dir, "elsewhere");
		mkdirSync(outside);
		const pi2 = fakePi();
		orchestratorExtension(pi2.api as never, { gh: new FakeGh() });
		const o = makeCtx({ cwd: outside });
		await pi2.emit("session_start", o.ctx, { reason: "startup" });
		await pi2.cmd("default off", o.ctx);
		assert.equal(readDefaultMode(t.home), false);
		await pi2.cmd("status", o.ctx);
		assert.match(o.notes.at(-1)!.text, /orchestrator unavailable.*\ndefault mode off/s);
		await pi2.cmd("default on", o.ctx);
		await pi2.emit("session_shutdown", o.ctx, { reason: "quit" });

		// on by default, then /orchestrator off here: a pending auto is cancelled and the entry says off
		const pi3 = fakePi();
		orchestratorExtension(pi3.api as never, { gh: new FakeGh() });
		const s = makeCtx({ cwd: t.repo });
		await pi3.emit("session_start", s.ctx, { reason: "startup" });
		await pi3.cmd("off", s.ctx);
		await tick();
		assert.deepEqual(pi3.sent, [], "off cancelled the pending auto-activation");
		assert.deepEqual(
			pi3.entries.map((e) => (e.data as { active: boolean }).active),
			[false],
		);
		await pi3.emit("session_shutdown", s.ctx, { reason: "reload" });
	});
	t.cleanup();
});

test("extension: another pi process owning the repo leaves a plain pi with one quiet notice", async () => {
	const t = tempRepo();
	await withEnv(t, undefined, async () => {
		const dir = new Registry(t.repo).dir;
		mkdirSync(dir, { recursive: true });
		const own = (pid: number | undefined) =>
			writeFileSync(join(dir, "registry.json"), JSON.stringify({ version: 1, counter: 0, owner: pid ? { pid } : undefined, settings: {}, sessions: [] }));
		own(process.ppid);
		const pi = fakePi();
		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const { ctx, notes } = makeCtx({ cwd: t.repo });
		await pi.emit("session_start", ctx, { reason: "startup" });
		await tick();
		assert.deepEqual(pi.sent, []);
		assert.equal(notes.length, 1);
		assert.equal(notes[0].level, "info");
		assert.match(notes[0].text, new RegExp(`another pi process \\(pid ${process.ppid}\\) runs the orchestrator for this repository; this pi stays plain`));
		await pi.emit("session_shutdown", ctx, { reason: "quit" });

		// the owner shows up between the decision and the deferred command: still quiet, still plain
		own(undefined);
		const pi2 = fakePi();
		orchestratorExtension(pi2.api as never, { gh: new FakeGh() });
		const c = makeCtx({ cwd: t.repo });
		await pi2.emit("session_start", c.ctx, { reason: "startup" });
		await tick();
		assert.deepEqual(pi2.sent, ["/orchestrator auto"]);
		own(process.ppid);
		await pi2.cmd("auto", c.ctx);
		assert.ok(!isOn(pi2.tools()));
		assert.equal(c.notes.at(-1)!.level, "info");
		assert.match(c.notes.at(-1)!.text, /another pi process .* this pi stays plain/);
		assert.deepEqual(pi2.entries, [], "no mode entry: the next start decides again");
		await pi2.emit("session_shutdown", c.ctx, { reason: "quit" });
	});
	t.cleanup();
});

test("extension: an unreadable default falls back to plain pi with a notice", async () => {
	const t = tempRepo();
	await withEnv(t, undefined, async () => {
		mkdirSync(t.home, { recursive: true });
		writeFileSync(configFile(t.home), "{not json");
		const pi = fakePi();
		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const { ctx, notes } = makeCtx({ cwd: t.repo });
		await pi.emit("session_start", ctx, { reason: "startup" });
		await tick();
		assert.deepEqual(pi.sent, []);
		assert.equal(notes.length, 1);
		assert.match(notes[0].text, /not turned on by default .*this pi stays plain/);
		await pi.cmd("status", ctx);
		assert.match(notes.at(-1)!.text, /default mode unreadable/);
		await pi.cmd("on", ctx);
		assert.ok(isOn(pi.tools()), "/orchestrator still works by hand");
		await pi.emit("session_shutdown", ctx, { reason: "quit" });
	});
	t.cleanup();
});
