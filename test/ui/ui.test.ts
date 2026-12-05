import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Dashboard, EMPTY_TEXT, MAX_ROWS, PANEL_WIDTH, renderDashboard } from "../../src/ui/dashboard.ts";
import { agentCompletions, resolveTarget } from "../../src/ui/keys.ts";
import { SessionView } from "../../src/ui/session-view.ts";
import { FakeOrchestrator } from "./fake-orchestrator.ts";

/** A theme that emits real ANSI so width measurement is exercised. */
const theme = {
	fg: (_c: string, s: string) => `\x1b[36m${s}\x1b[39m`,
	bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
} as never;

const WIDTHS = [40, 80, 120, 200];
const COUNTS = [0, 1, 5, 12];
const LONG = "refactor the authentication middleware so that sessions survive restarts — 日本語テスト 🚀 ".repeat(2);
const STATUSES = ["working", "needs_input", "idle", "exited", "starting"] as const;
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b_[^\x07]*\x07/g, "");

function fake(count: number): FakeOrchestrator {
	const o = new FakeOrchestrator();
	for (let i = 0; i < count; i++) {
		const rec = o.add(i % 2 ? LONG : `w${i}`, STATUSES[i % STATUSES.length]);
		if (i % 3 === 0) o.report(rec.id, (["done", "needs_input", "checkpoint", "stuck"] as const)[i % 4], "note");
		o.push(rec.id, { role: "user", text: `task ${i}: ${LONG}` });
		o.push(rec.id, { role: "assistant", text: `${LONG}\n\tline two\nline three` });
		o.push(rec.id, { role: "tool", toolName: "bash", text: Array.from({ length: 20 }, (_, k) => `out ${k} ${LONG}`).join("\n") });
		o.push(rec.id, { role: "system", text: "[from orch-0] status?" });
		o.push(rec.id, { role: "assistant", text: "streaming", streaming: true });
		rec.unread = i % 2 ? i * 37 : 0;
	}
	return o;
}

function assertFits(lines: readonly string[], width: number, label: string): void {
	for (const [i, line] of lines.entries()) {
		assert.ok(visibleWidth(line) <= width, `${label}: line ${i} is ${visibleWidth(line)} > ${width}: ${JSON.stringify(strip(line))}`);
	}
}

function view(o: FakeOrchestrator, id = "demo-1", rows = 30) {
	const host = { rows: () => rows, renders: 0, closed: [] as Array<string | undefined>, requestRender() { this.renders++; }, close(m?: string) { this.closed.push(m); } };
	return { v: new SessionView(o, id, theme, host), host };
}

describe("dashboard render", () => {
	for (const width of [...WIDTHS, 1, 7, 12, 15, 16, 20, 23, 44, 45]) {
		for (const n of COUNTS) {
			it(`fits width ${width} with ${n} workers`, () => {
				const lines = renderDashboard(theme, fake(n).list(), width, 3);
				assertFits(lines, width, `dashboard w=${width} n=${n}`);
				if (n === 0 && width >= EMPTY_TEXT.length) assert.equal(strip(lines[0]!), EMPTY_TEXT);
				if (n === 0) assert.equal(lines.length, 1);
			});
		}
	}

	it("lists one worker per line, top to bottom, with slot, status, report and unread", () => {
		const o = fake(5);
		const lines = renderDashboard(theme, o.list(), 80).map(strip);
		assert.equal(lines.length, 5 + 2); // border + one row per worker + border
		assert.match(lines[0]!, /^╭ workers · 5 ─+╮$/);
		assert.match(lines[1]!, /^│ 1 ⠋ w0 +done │$/); // working spinner, frame 0
		assert.match(lines[2]!, /^│ 2 ▲ refactor the auth.*… ●37 │$/);
		assert.match(lines[3]!, /^│ 3 ● w2 +│$/);
		assert.match(lines[4]!, /^│ 4 ✕ refactor.*… stuck ●99\+ │$/);
		assert.match(lines[5]!, /^│ 5 ◌ w4 +│$/);
		assert.match(lines[6]!, /^╰─+╯$/);
		for (let i = 1; i <= 5; i++) assert.match(lines[i]!, new RegExp(`^│ ${i} `));
	});

	it("stays a fixed-width panel at the left edge on wide terminals", () => {
		for (const width of [80, 120, 200]) {
			const lines = renderDashboard(theme, fake(5).list(), width);
			for (const l of lines) assert.equal(visibleWidth(l), PANEL_WIDTH);
		}
		for (const l of renderDashboard(theme, fake(5).list(), 30)) assert.equal(visibleWidth(l), 30);
	});

	it("keeps the unread marker when the report does not fit", () => {
		const o = new FakeOrchestrator();
		const rec = o.add("migrate tests to node:test", "needs_input");
		o.report(rec.id, "needs_input", "base?");
		rec.unread = 3;
		assert.match(strip(renderDashboard(theme, o.list(), 30)[1]!), /^│ 1 ▲ migrate t.*… ●3 │$/);
		assert.match(strip(renderDashboard(theme, o.list(), 44)[1]!), /needs input ●3 │$/);
	});

	it("drops the border on very narrow terminals but keeps one line per worker", () => {
		const lines = renderDashboard(theme, fake(3).list(), 12).map(strip);
		assert.equal(lines.length, 3);
		assert.match(lines[0]!, /^1 . w0/);
		assert.match(lines[2]!, /^3 ● w2/);
	});

	it("caps at MAX_ROWS rows and summarises the rest", () => {
		for (const width of WIDTHS) {
			const lines = renderDashboard(theme, fake(12).list(), width).map(strip);
			assert.equal(lines.length, MAX_ROWS + 2, `w=${width}`);
			assert.match(lines.at(-2)!, /^│ \+5 more: 8 /);
			assert.match(lines.at(-3)!, /^│ 7 /);
		}
		assert.equal(renderDashboard(theme, fake(MAX_ROWS).list(), 80).length, MAX_ROWS + 2);
		assert.ok(!renderDashboard(theme, fake(MAX_ROWS).list(), 80).map(strip).join("\n").includes("more"));
	});

	it("excludes terminated workers and unsubscribes on dispose", () => {
		const o = fake(2);
		o.update("demo-1", { terminated: true, status: "terminated" });
		let renders = 0;
		const d = new Dashboard(o, theme, () => renders++);
		assert.equal(o.listenerCount, 1);
		assert.ok(!d.render(80).map(strip).join("\n").includes("w0"));
		o.emit({ type: "sessions" });
		assert.ok(renders > 0);
		d.dispose();
		assert.equal(o.listenerCount, 0);
	});
});

describe("session view render", () => {
	for (const width of WIDTHS) {
		for (const n of [1, 5, 12]) {
			it(`fits width ${width}, exactly terminal rows, with ${n} workers`, () => {
				const o = fake(n);
				const { v } = view(o, `demo-${n}`, 24);
				const lines = v.render(width);
				assertFits(lines, width, `view w=${width} n=${n}`);
				assert.equal(lines.length, 24);
			});
		}
	}

	it("shows header and follows the live stream", () => {
		const o = fake(2);
		const { v } = view(o, "demo-2");
		const text = v.render(80).map(strip);
		assert.match(text[0]!, /2 demo-2/);
		assert.match(text[1]!, /branch orch\/demo-2 · \/tmp\/orchestrator\/worktrees\/demo-2/);
		o.stream("demo-2", " MORE-TOKENS");
		assert.ok(v.render(80).map(strip).some((l) => l.includes("MORE-TOKENS ▍")));
	});

	it("marks viewed when opened and while open", () => {
		const o = fake(2);
		o.get("demo-1")!.unread = 3;
		const { v } = view(o);
		assert.equal(o.get("demo-1")!.unread, 0);
		o.push("demo-1", { role: "assistant", text: "new" });
		assert.equal(o.get("demo-1")!.unread, 0);
		o.push("demo-2", { role: "assistant", text: "other" });
		assert.ok(o.get("demo-2")!.unread > 0);
		v.dispose();
		assert.equal(o.listenerCount, 0);
	});
});

describe("session view input", () => {
	const type = (v: SessionView, s: string) => [...s].forEach((ch) => v.handleInput(ch));

	it("enter sends via sendFromUser and clears the input", async () => {
		const o = fake(1);
		const { v } = view(o);
		type(v, "hello worker");
		v.handleInput("\r");
		await Promise.resolve();
		assert.deepEqual(o.sent, [{ id: "demo-1", text: "hello worker" }]);
		assert.ok(!strip(v.render(80).at(-2)!).includes("hello worker"));
		v.handleInput("\r"); // empty input is not sent
		assert.equal(o.sent.length, 1);
	});

	it("shows an error when sending fails", async () => {
		const o = fake(1);
		const { v } = view(o);
		o.update("demo-1", { terminated: true });
		type(v, "x");
		v.handleInput("\r");
		await new Promise((r) => setImmediate(r));
		assert.match(strip(v.render(80).at(-1)!), /send failed: demo-1 is terminated/);
	});

	it("esc and ctrl+q close", () => {
		const o = fake(1);
		const a = view(o);
		a.v.handleInput("\x1b");
		const b = view(o);
		b.v.handleInput("\x11");
		assert.equal(a.host.closed.length + b.host.closed.length, 2);
	});

	it("alt+N and ctrl+N jump to another worker; empty slot flashes", () => {
		const o = fake(5);
		const { v } = view(o);
		v.handleInput("\x1b3");
		assert.equal(v.sessionId, "demo-3");
		v.handleInput("\x1b[52;5u"); // ctrl+4 (CSI-u)
		assert.equal(v.sessionId, "demo-4");
		assert.equal(o.get("demo-4")!.unread, 0);
		v.handleInput("\x1b9");
		assert.equal(v.sessionId, "demo-4");
		assert.match(strip(v.render(80).at(-1)!), /no worker in slot 9/);
	});

	it("scrolls with up/down/pageUp/pageDown and clamps", () => {
		const o = fake(1);
		for (let i = 0; i < 60; i++) o.push("demo-1", { role: "assistant", text: `line-${i}` });
		const { v } = view(o, "demo-1", 20);
		const bottom = v.render(80).map(strip);
		assert.ok(bottom.some((l) => l === "line-59"));
		v.handleInput("\x1b[5~"); // pageUp
		const up = v.render(80).map(strip);
		assert.ok(!up.some((l) => l === "line-59"));
		assert.match(up.at(-1)!, /scrolled/);
		for (let i = 0; i < 500; i++) v.handleInput("\x1b[A");
		assert.ok(v.render(80).map(strip).some((l) => l.startsWith("› task 0")));
		for (let i = 0; i < 500; i++) v.handleInput("\x1b[6~");
		assert.ok(v.render(80).map(strip).some((l) => l === "line-59"));
	});

	it("ctrl+c aborts; ctrl+x asks before killing", async () => {
		const o = fake(2);
		const { v, host } = view(o);
		v.handleInput("\x03");
		assert.deepEqual(o.aborted, ["demo-1"]);
		v.handleInput("\x18");
		assert.match(strip(v.render(80).at(-1)!), /kill demo-1\?/);
		v.handleInput("n");
		assert.deepEqual(o.killed, []);
		v.handleInput("\x18");
		v.handleInput("y");
		await new Promise((r) => setImmediate(r));
		assert.deepEqual(o.killed, ["demo-1"]);
		assert.match(host.closed[0]!, /demo-1 killed; worktree removed/);
	});
});

describe("/agent helpers", () => {
	it("resolves slot numbers and ids, ignoring terminated", () => {
		const o = fake(3);
		assert.equal(resolveTarget(o, "2")?.id, "demo-2");
		assert.equal(resolveTarget(o, "demo-3")?.id, "demo-3");
		o.update("demo-3", { terminated: true });
		assert.equal(resolveTarget(o, "demo-3"), undefined);
		assert.equal(resolveTarget(o, "7"), undefined);
	});

	it("completes ids and slots", () => {
		const o = fake(3);
		assert.deepEqual(agentCompletions(o, "")?.map((i) => i.value), ["demo-1", "demo-2", "demo-3"]);
		assert.deepEqual(agentCompletions(o, "2")?.map((i) => i.value), ["2"]);
		assert.equal(agentCompletions(o, "zzz"), null);
	});
});
