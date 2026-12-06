import assert from "node:assert/strict";
import { test } from "node:test";
import orchestratorExtension from "../src/index.ts";
import { FakeGh } from "./helpers/fake-gh.ts";
import { tempRepo } from "./helpers/fixtures.ts";

/** Just enough of pi's ExtensionAPI to load the extension and drive its events and commands. */
function fakePi() {
	const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	let active: string[] = ["read", "bash"];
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
					case "getActiveTools":
						return () => active;
					case "setActiveTools":
						return (t: string[]) => {
							active = t;
						};
					default:
						return () => undefined;
				}
			},
		},
	);
	const emit = async (ev: string, ctx: unknown) => {
		for (const fn of handlers.get(ev) ?? []) await fn({}, ctx);
	};
	return { api, emit, commands };
}

test("extension: the PR observer runs only while the mode is on, and stops at shutdown", async () => {
	const t = tempRepo();
	const home = process.env.PI_ORCHESTRATOR_HOME;
	const log = console.log;
	const said: string[] = [];
	process.env.PI_ORCHESTRATOR_HOME = t.home;
	console.log = (s: string) => said.push(String(s));
	const gh = new FakeGh();
	const pi = fakePi();
	try {
		orchestratorExtension(pi.api as never, { gh });
		const ctx = {
			cwd: t.repo,
			hasUI: false,
			mode: "print",
			sessionManager: { getBranch: () => [], getSessionFile: () => undefined },
		};
		await pi.emit("session_start", ctx);
		const cmd = pi.commands.get("orchestrator")!;
		const status = async () => {
			await cmd.handler("status", ctx);
			return said.at(-1)!;
		};
		assert.match(await status(), /orchestrator off .* PR tracking stopped/);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(gh.count("check"), 0, "nothing runs before the mode is on (no timers in the factory or session_start)");

		await cmd.handler("on", ctx);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(gh.count("check"), 1, "first poll right after the mode goes on");
		assert.match(await status(), /orchestrator on .* PR tracking on \(every 30s\)/);

		await cmd.handler("off", ctx);
		assert.match(await status(), /PR tracking stopped/);

		await cmd.handler("on", ctx);
		assert.match(await status(), /PR tracking on/);
		await pi.emit("session_shutdown", ctx);
		await cmd.handler("status", ctx);
		assert.match(said.at(-1)!, /orchestrator unavailable|not available/, "detached after shutdown");
	} finally {
		console.log = log;
		if (home === undefined) delete process.env.PI_ORCHESTRATOR_HOME;
		else process.env.PI_ORCHESTRATOR_HOME = home;
		t.cleanup();
	}
});

test("extension: /orchestrator config shows and changes autoRestore, runtime and rolloverAt", async () => {
	const t = tempRepo();
	const home = process.env.PI_ORCHESTRATOR_HOME;
	const log = console.log;
	const err = console.error;
	const said: string[] = [];
	process.env.PI_ORCHESTRATOR_HOME = t.home;
	console.log = (s: string) => said.push(String(s));
	console.error = (s: string) => said.push(String(s));
	const pi = fakePi();
	try {
		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const ctx = { cwd: t.repo, hasUI: false, mode: "print", sessionManager: { getBranch: () => [], getSessionFile: () => undefined } };
		await pi.emit("session_start", ctx);
		const cmd = pi.commands.get("orchestrator")!;
		const run = async (args: string) => {
			await cmd.handler(args, ctx);
			return said.at(-1)!;
		};
		assert.equal(await run("config"), "autoRestore on\nruntime durable (new workers)\nrolloverAt 70%");
		assert.equal(await run("config runtime classic"), "runtime classic for new workers (existing workers keep theirs)");
		assert.equal(await run("config rolloverAt 60%"), "rolloverAt 60%");
		assert.equal(await run("config"), "autoRestore on\nruntime classic (new workers)\nrolloverAt 60%");
		assert.match(await run("config runtime fast"), /usage: \/orchestrator config/);
		assert.match(await run("config rolloverAt 99"), /rolloverAt must be/);
		assert.match(await run("config"), /rolloverAt 60%/, "a rejected value changes nothing");
		await pi.emit("session_shutdown", ctx);
	} finally {
		console.log = log;
		console.error = err;
		if (home === undefined) delete process.env.PI_ORCHESTRATOR_HOME;
		else process.env.PI_ORCHESTRATOR_HOME = home;
		t.cleanup();
	}
});

test("extension: /orchestrator in a second pi process stays put when another live process owns the repo", async () => {
	const t = tempRepo();
	const home = process.env.PI_ORCHESTRATOR_HOME;
	const log = console.log;
	const said: string[] = [];
	process.env.PI_ORCHESTRATOR_HOME = t.home;
	console.log = (s: string) => said.push(String(s));
	const pi = fakePi();
	try {
		const { Registry } = await import("../src/core/registry.ts");
		const { ChatStore } = await import("../src/core/chats.ts");
		const { mkdirSync, writeFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const dir = new Registry(t.repo).dir;
		mkdirSync(dir, { recursive: true });
		// the owner (a live process that is not this one) has the latest chat open
		const latest = join(t.home, "latest.jsonl");
		writeFileSync(latest, "{}\n");
		const store = new ChatStore(dir);
		store.ensure(latest);
		store.close();
		writeFileSync(join(dir, "registry.json"), JSON.stringify({ version: 1, counter: 0, owner: { pid: process.ppid }, settings: {}, sessions: [] }));

		orchestratorExtension(pi.api as never, { gh: new FakeGh() });
		const switched: string[] = [];
		const ctx = {
			cwd: t.repo,
			hasUI: false,
			mode: "print",
			sessionManager: { getBranch: () => [], getEntries: () => [], getSessionFile: () => join(t.home, "mine.jsonl") },
			switchSession: async (p: string) => {
				switched.push(p);
				return { cancelled: false };
			},
		};
		await pi.emit("session_start", ctx);
		const cmd = pi.commands.get("orchestrator")!;
		for (const sub of ["", "on"]) {
			await cmd.handler(sub, ctx);
			assert.match(said.at(-1)!, new RegExp(`another pi process \\(pid ${process.ppid}\\) is the orchestrator`), `/orchestrator ${sub}`);
		}
		assert.deepEqual(switched, [], "never switched to the owner's session");
		await pi.emit("session_shutdown", ctx);
	} finally {
		console.log = log;
		if (home === undefined) delete process.env.PI_ORCHESTRATOR_HOME;
		else process.env.PI_ORCHESTRATOR_HOME = home;
		t.cleanup();
	}
});
