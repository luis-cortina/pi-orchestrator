import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import orchestratorExtension from "../src/index.ts";
import { FakeGh } from "./helpers/fake-gh.ts";
import { tempRepo } from "./helpers/fixtures.ts";

/** Just enough of pi's ExtensionAPI to load the extension and drive its events and commands. */
function fakePi() {
	const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	let active: string[] = ["read", "bash"];
	const entries: Array<{ customType: string; data: unknown }> = [];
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
					default:
						return () => undefined;
				}
			},
		},
	);
	const emit = async (ev: string, ctx: unknown) => {
		for (const fn of handlers.get(ev) ?? []) await fn({}, ctx);
	};
	return { api, emit, commands, entries, tools: () => active };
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

test("extension: /orchestrator config shows and changes autoRestore, runtime, rolloverAt, maxWorkers and stuckAfter", async () => {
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
		assert.equal(await run("config"), "autoRestore on\nruntime durable (new workers)\nrolloverAt 70%\nautoMerge off\nrequireCi off\nciGrace 120s\nmaxWorkers 4\nstuckAfter 10 min\nautoReview off\nreviewRounds 5");
		assert.equal(await run("config runtime classic"), "runtime classic for new workers (existing workers keep theirs)");
		assert.equal(await run("config rolloverAt 60%"), "rolloverAt 60%");
		assert.equal(await run("config"), "autoRestore on\nruntime classic (new workers)\nrolloverAt 60%\nautoMerge off\nrequireCi off\nciGrace 120s\nmaxWorkers 4\nstuckAfter 10 min\nautoReview off\nreviewRounds 5");
		assert.match(await run("config requireCi on"), /^requireCi on: a PR with no CI checks never passes/);
		assert.equal(await run("config ciGrace 30"), "ciGrace 30s");
		assert.match(await run("config"), /\nrequireCi on\nciGrace 30s\n/);
		assert.match(await run("config ciGrace -1"), /ciGrace must be/);
		assert.match(await run("config ciGrace"), /usage: \/orchestrator config/);
		assert.equal(await run("config requireCi off"), "requireCi off");
		assert.match(await run("config autoMerge on"), /^autoMerge on: PRs whose merge gate turns ready are merged/);
		assert.match(await run("config"), /\nautoMerge on\n/);
		assert.match(await run("config autoMerge maybe"), /usage: \/orchestrator config .*autoMerge on\|off/);
		assert.equal(await run("config autoMerge off"), "autoMerge off");
		assert.equal(await run("config autoReview on"), "autoReview on");
		assert.equal(await run("config reviewRounds 3"), "reviewRounds 3");
		assert.match(await run("config autoReview maybe"), /usage: \/orchestrator config .*autoReview on\|off/);
		assert.match(await run("config reviewRounds 0"), /reviewRounds must be/);
		assert.match(await run("config"), /autoReview on\nreviewRounds 3$/, "persisted settings, rejected values change nothing");
		assert.equal(await run("config maxWorkers 2"), "maxWorkers 2");
		assert.match(await run("config maxWorkers 0"), /maxWorkers must be a whole number/);
		assert.equal(await run("config stuckAfter 15"), "stuckAfter 15 min");
		assert.equal(await run("config stuckAfter off"), "stuckAfter off");
		assert.match(await run("config stuckAfter soon"), /stuckAfter must be/);
		assert.match(await run("rollover nope"), /unknown session nope/);
		assert.match(await run("config"), /\nmaxWorkers 2\nstuckAfter off\n/);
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

test("extension: the latest-chat activation flag is consumed at every start, cleared by off, and records the mode on", async () => {
	const t = tempRepo();
	const home = process.env.PI_ORCHESTRATOR_HOME;
	const log = console.log;
	process.env.PI_ORCHESTRATOR_HOME = t.home;
	console.log = () => {};
	try {
		const { Registry } = await import("../src/core/registry.ts");
		const { ChatStore } = await import("../src/core/chats.ts");
		const { mkdirSync, writeFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const dir = new Registry(t.repo).dir;
		mkdirSync(dir, { recursive: true });
		const file = join(t.home, "latest.jsonl");
		writeFileSync(file, "{}\n");
		const store = new ChatStore(dir);
		const chat = store.ensure(file);
		const flag = () => store.get(chat.id)?.activate === true;
		const on = (tools: string[]) => tools.includes("orch_spawn");
		// a session whose branch holds the mode entries written so far
		const start = async (modeEntries: unknown[]) => {
			const pi = fakePi();
			orchestratorExtension(pi.api as never, { gh: new FakeGh() });
			const ctx = {
				cwd: t.repo,
				hasUI: false,
				mode: "print",
				sessionManager: {
					getBranch: () => modeEntries.map((data) => ({ type: "custom", customType: "orchestrator-mode", data })),
					getEntries: () => [],
					getSessionFile: () => file,
				},
			};
			await pi.emit("session_start", ctx);
			return { pi, ctx };
		};

		// 1. /orchestrator switched into the chat while its mode was on: the flag is consumed anyway
		store.setActivate(chat.id, true);
		let s = await start([{ active: true }]);
		assert.ok(on(s.pi.tools()), "mode on from its own entry");
		assert.equal(flag(), false, "flag consumed although the mode was already on");
		// the user turns it off, then reopens the chat: it stays off
		await s.pi.commands.get("orchestrator")!.handler("off", s.ctx);
		await s.pi.emit("session_shutdown", s.ctx);
		s = await start([{ active: true }, { active: false }]);
		assert.ok(!on(s.pi.tools()), "mode stays off after reopening");
		await s.pi.emit("session_shutdown", s.ctx);

		// 2. off clears a flag that is still set
		s = await start([{ active: true }]);
		store.setActivate(chat.id, true);
		await s.pi.commands.get("orchestrator")!.handler("off", s.ctx);
		assert.equal(flag(), false, "off clears the flag");
		await s.pi.emit("session_shutdown", s.ctx);

		// 3. switched into a chat whose mode was off: turned on, and the on state is written to the session
		store.setActivate(chat.id, true);
		s = await start([{ active: false }]);
		assert.ok(on(s.pi.tools()), "mode turned on");
		assert.equal(flag(), false);
		assert.deepEqual(
			s.pi.entries.filter((e) => e.customType === "orchestrator-mode").map((e) => (e.data as { active: boolean }).active),
			[true],
			"mode entry written as on",
		);
		await s.pi.emit("session_shutdown", s.ctx);
		store.close();
	} finally {
		console.log = log;
		if (home === undefined) delete process.env.PI_ORCHESTRATOR_HOME;
		else process.env.PI_ORCHESTRATOR_HOME = home;
		t.cleanup();
	}
});

test("extension: config intake / notify, /orchestrator intake, and intake only polls while the mode is on", async () => {
	const t = tempRepo();
	const home = process.env.PI_ORCHESTRATOR_HOME;
	const log = console.log;
	const err = console.error;
	const said: string[] = [];
	process.env.PI_ORCHESTRATOR_HOME = t.home;
	console.log = (s: string) => said.push(String(s));
	console.error = (s: string) => said.push(String(s));
	const gh = new FakeGh();
	const pi = fakePi();
	try {
		execFileSync("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: t.repo });
		orchestratorExtension(pi.api as never, { gh });
		const ctx = { cwd: t.repo, hasUI: false, mode: "print", sessionManager: { getBranch: () => [], getSessionFile: () => undefined } };
		await pi.emit("session_start", ctx);
		const cmd = pi.commands.get("orchestrator")!;
		const run = async (args: string) => {
			await cmd.handler(args, ctx);
			return said.at(-1)!;
		};
		assert.equal(await run("config intake"), 'intake off (label "agent", assignee any, max 2 workers)');
		assert.equal(await run("config notify"), "notify on");
		assert.equal(await run("config intake assignee *"), 'intake off (label "agent", assignee *, max 2 workers)');
		assert.equal(await run("config intake label none"), "assignee * without a label would select every assigned issue: set a label too");
		assert.equal(await run("config intake assignee none"), 'intake off (label "agent", assignee none, max 2 workers)');
		assert.equal(await run("config intake label none"), "assignee none without a label would select every unassigned issue: set a label too");
		assert.equal(await run("config intake assignee @me"), 'intake off (label "agent", assignee @me, max 2 workers)');
		assert.equal(await run("config intake label none"), "intake off (label any, assignee @me, max 2 workers)");
		assert.equal(await run("config intake assignee any"), "intake needs a label or an assignee to select issues (both are unset)");
		assert.equal(await run("config intake label -x"), 'label and assignee must not start with "-"');
		assert.equal(await run("config intake label agent"), 'intake off (label "agent", assignee @me, max 2 workers)');
		assert.equal(await run("config intake assignee *"), 'intake off (label "agent", assignee *, max 2 workers)');
		assert.equal(await run("config intake max 0"), "intake max must be a whole number from 1 to 20");
		assert.equal(await run("config intake max 3"), 'intake off (label "agent", assignee *, max 3 workers)');
		assert.match(await run("config intake sideways"), /usage: \/orchestrator config intake/);
		assert.equal(await run("config notify command notify-send 'pi' \"$(cat)\""), `notify on (command: notify-send 'pi' "$(cat)")`);
		assert.equal(await run("config notify off"), `notify off (command: notify-send 'pi' "$(cat)")`);
		assert.equal(await run("config notify command off"), "notify off");
		assert.equal(await run("config intake on"), 'intake on (label "agent", assignee *, max 3 workers)');
		assert.match(await run("intake poll"), /turn orchestrator mode on first/);
		assert.match(await run("intake retry #12"), /issue #12: intake holds nothing for it/);
		assert.match(await run("intake sideways"), /usage: \/orchestrator intake \[poll \| retry <issue>\]/);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(gh.count("issues"), 0, "intake does not poll while the mode is off");

		gh.issues = [{ number: 3, title: "Do it", body: "b", url: "https://github.com/o/r/issues/3", labels: [{ name: "agent" }], assignees: [{ login: "x" }] }];
		await cmd.handler("on", ctx);
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(gh.issueFilters[0].repo, "o/r");
		// no model in this fake pi: the spawn fails, intake backs off and the issue is not held
		assert.match(await run("intake"), /issue intake on \(label "agent", assignee \*, max 3\); backing off 300s: no model.*\n#3 failed: no model/);
		assert.match(await run("status"), /issue intake on/);
		// settings persist in registry.json
		const reg = JSON.parse(readFileSync(join(t.home, readdirSync(t.home)[0], "registry.json"), "utf8"));
		assert.deepEqual(reg.settings.intake, { enabled: true, label: "agent", assignee: "*", max: 3 });
		assert.deepEqual(reg.settings.notify, { enabled: false });
		assert.equal(reg.sessions.length, 0);
		await pi.emit("session_shutdown", ctx);
	} finally {
		console.log = log;
		console.error = err;
		if (home === undefined) delete process.env.PI_ORCHESTRATOR_HOME;
		else process.env.PI_ORCHESTRATOR_HOME = home;
		t.cleanup();
	}
});
