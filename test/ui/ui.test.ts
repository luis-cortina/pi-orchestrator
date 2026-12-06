import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Dashboard, EMPTY_TEXT, MAX_ROWS, renderDashboard } from "../../src/ui/dashboard.ts";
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
	for (const width of [...WIDTHS, 7, 20, 23]) {
		for (const n of COUNTS) {
			it(`fits width ${width} with ${n} workers`, () => {
				const lines = renderDashboard(theme, fake(n).list(), width, 3);
				assertFits(lines, width, `dashboard w=${width} n=${n}`);
				if (n === 0 && width >= EMPTY_TEXT.length) assert.equal(strip(lines[0]!), EMPTY_TEXT);
				if (n === 0) assert.equal(lines.length, 1);
			});
		}
	}

	it("wraps boxes into rows and shows slot, status, report and unread", () => {
		const o = fake(5);
		const lines = renderDashboard(theme, o.list(), 80).map(strip);
		assert.equal(lines.length, 8); // 3 boxes per row at 80 cols -> 2 rows of 4 lines
		assert.match(lines[0]!, /╭ 1 /);
		assert.match(lines[0]!, /╭ 2 ●37 /);
		assert.match(lines[2]!, /Working\s+done/);
		assert.match(lines[2]!, /Input needed/);
		assert.equal(renderDashboard(theme, o.list(), 200).length, 4);
		assert.equal(renderDashboard(theme, o.list(), 40).length, 12); // narrow: 2 boxes per row
	});

	it("caps at MAX_ROWS rows of boxes and summarises the rest", () => {
		const lines = renderDashboard(theme, fake(12).list(), 40).map(strip);
		assert.equal(lines.length, MAX_ROWS * 4 + 1);
		assert.match(lines.at(-1)!, /^\+7 more: 6 /);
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
		assert.match(up.at(-3)!, /^── ↓ \d+ more lines · end jumps to bottom ─+$/);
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

describe("session view queued messages", () => {
	const type = (v: SessionView, s: string) => [...s].forEach((ch) => v.handleInput(ch));
	const MULTI = "first line of a long queued message\nsecond line\n\nthird ".repeat(4) + LONG;

	for (const width of [40, 80, 120]) {
		it(`fits width ${width} with long and multi-line queued messages from every sender`, () => {
			const o = fake(2);
			o.enqueue("demo-1", MULTI);
			o.enqueue("demo-1", LONG, "orchestrator", "my-project-orchestrator");
			o.enqueue("demo-1", "short", "worker", "demo-2");
			const { v } = view(o, "demo-1", 24);
			const lines = v.render(width);
			assertFits(lines, width, `queued w=${width}`);
			assert.equal(lines.length, 24);
			const plain = lines.map(strip);
			const at = plain.findIndex((l) => l.startsWith("queued: first line"));
			assert.ok(at > 0, plain.join("\n"));
			assert.ok(plain[at + 1]!.startsWith("queued from my-project-orchestrator: ".slice(0, width)));
			if (width >= 40) assert.ok(plain[at + 2]!.startsWith("queued from demo-2: short"));
			assert.ok(plain[at + 3]!.startsWith("> "), "the queue sits right above the input line");
			assert.ok(plain[at - 1]!.startsWith("────"), "below the transcript rule");
			assert.ok(!plain[at]!.includes("\n"));
		});
	}

	it("caps the block at a third of the screen and counts the rest", () => {
		const o = fake(1);
		for (let i = 0; i < 20; i++) o.enqueue("demo-1", `msg ${i}`);
		const { v } = view(o, "demo-1", 24);
		const plain = v.render(80).map(strip);
		assert.equal(plain.length, 24);
		const q = plain.filter((l) => l.startsWith("queued") || l.startsWith("…"));
		assert.equal(q.length, 6); // floor((24 - 6) / 3)
		assert.equal(q.at(-1), "… 15 more queued");
	});

	it("appears when typed to a busy worker, updates live, and moves into the transcript on delivery", () => {
		const o = fake(1); // demo-1 is working
		const { v, host } = view(o);
		type(v, "do this next");
		v.handleInput("\r");
		const before = host.renders;
		let plain = v.render(80).map(strip);
		assert.ok(plain.some((l) => l === "queued: do this next"));
		assert.ok(!plain.some((l) => l === "› do this next"));
		o.enqueue("demo-1", "status?", "orchestrator", "orch-0");
		assert.ok(host.renders > before, "queue changes re-render the view");
		plain = v.render(80).map(strip);
		assert.deepEqual(plain.filter((l) => l.startsWith("queued")), ["queued: do this next", "queued from orch-0: status?"]);
		o.deliverNext("demo-1");
		plain = v.render(80).map(strip);
		assert.deepEqual(plain.filter((l) => l.startsWith("queued")), ["queued from orch-0: status?"]);
		assert.ok(plain.some((l) => l === "› do this next"), "delivered message is in the transcript");
		o.deliverNext("demo-1");
		assert.ok(!v.render(80).map(strip).some((l) => l.startsWith("queued")));
	});

	it("an idle worker gets the message directly: nothing is shown as queued", () => {
		const o = fake(2); // demo-2 is idle
		const { v } = view(o, "demo-2");
		type(v, "hi");
		v.handleInput("\r");
		const plain = v.render(80).map(strip);
		assert.ok(!plain.some((l) => l.startsWith("queued")));
		assert.ok(plain.some((l) => l === "› hi"));
	});

	it("ctrl+c aborts and puts the queued messages back in the input", async () => {
		const o = fake(1);
		o.enqueue("demo-1", "mine\nsecond");
		o.enqueue("demo-1", "theirs", "orchestrator", "orch-0");
		const { v } = view(o);
		type(v, "draft");
		v.handleInput("\x03");
		const now = v.render(80).map(strip); // synchronously, before the abort resolves
		assert.ok(!now.some((l) => l.startsWith("queued")));
		assert.match(now.at(-2)!, /^> mine second \[from orch-0\] theirs draft/);
		assert.match(now.at(-1)!, /aborting · 2 queued messages moved back to the input/);
		await new Promise((r) => setImmediate(r));
		assert.match(v.render(80).map(strip).at(-1)!, /abort requested · 2 queued messages moved back/);
		assert.deepEqual(o.aborted, ["demo-1"]);
	});

	it("ctrl+c then a switch before the abort resolves: the messages stay with their worker", async () => {
		const o = fake(3);
		let release!: () => void;
		o.abortGate = new Promise((r) => (release = r));
		o.enqueue("demo-1", "keep me", "orchestrator", "orch-0");
		const { v } = view(o);
		v.handleInput("\x03");
		v.handleInput("\x1b2"); // alt+2 while the abort is still running
		assert.equal(v.sessionId, "demo-2");
		assert.equal(strip(v.render(80).at(-2)!).trim(), ">", "not carried over to demo-2's input");
		release();
		await new Promise((r) => setImmediate(r));
		assert.deepEqual(o.queued("demo-1"), []);
		v.handleInput("\x1b1");
		assert.match(strip(v.render(80).at(-2)!), /^> \[from orch-0\] keep me/, "back on demo-1, the text is in its input");
	});

	it("ctrl+c then esc: the restored messages are waiting in the input when the view reopens", async () => {
		const o = fake(1);
		let release!: () => void;
		o.abortGate = new Promise((r) => (release = r));
		o.enqueue("demo-1", "do not lose me");
		const a = view(o);
		a.v.handleInput("\x03");
		a.v.handleInput("\x1b");
		a.v.dispose(); // what openView's close does
		release();
		await new Promise((r) => setImmediate(r));
		const b = view(o);
		assert.match(strip(b.v.render(80).at(-2)!), /^> do not lose me/);
		b.v.handleInput("\r");
		await Promise.resolve();
		assert.deepEqual(o.sent.at(-1), { id: "demo-1", text: "do not lose me" });
		b.v.dispose();
		assert.equal(strip(view(o).v.render(80).at(-2)!).trim(), ">", "a sent draft is not restored again");
	});

	it("unsent input is kept per worker across switches", () => {
		const o = fake(2);
		const { v } = view(o);
		type(v, "for one");
		v.handleInput("\x1b2");
		type(v, "for two");
		v.handleInput("\x1b1");
		assert.match(strip(v.render(80).at(-2)!), /^> for one/);
		v.handleInput("\x1b2");
		assert.match(strip(v.render(80).at(-2)!), /^> for two/);
	});
});

describe("session view scrolling", () => {
	const wheel = (delta: number) => ({ type: "wheel" as const, button: "none" as const, x: 5, y: 5, screenX: 5, screenY: 5, width: 80, height: 20, shift: false, alt: false, ctrl: false, wheelDelta: delta });
	function long(rows = 20) {
		const o = fake(1);
		for (let i = 0; i < 60; i++) o.push("demo-1", { role: "assistant", text: `line-${i}` });
		const r = view(o, "demo-1", rows);
		return { o, ...r };
	}
	const atBottom = (v: SessionView) => v.render(80).map(strip).some((l) => l === "line-59");
	const top = (v: SessionView) => v.render(80).map(strip).some((l) => l.startsWith("› task 0"));

	it("mouse wheel / trackpad scrolls and is consumed", () => {
		const { v } = long();
		assert.ok(atBottom(v));
		assert.deepEqual(v.handleMouse(wheel(-3)), { handled: true, render: true });
		assert.ok(!atBottom(v));
		assert.match(v.render(80).map(strip).at(-3)!, /↓ 3 more lines/);
		v.handleMouse(wheel(3));
		assert.ok(atBottom(v));
		v.handleMouse(wheel(50)); // past the bottom clamps
		assert.ok(atBottom(v));
		assert.equal(v.handleMouse({ ...wheel(0), type: "click" }), undefined, "clicks are left to pi");
	});

	it("shift+up/down scroll by a line and do not reach the input", () => {
		const { v } = long();
		v.handleInput("\x1b[1;2A"); // shift+up
		v.handleInput("\x1b[1;2A");
		const plain = v.render(80).map(strip);
		assert.match(plain.at(-3)!, /↓ 2 more lines/);
		assert.equal(plain.at(-2)!.trim(), ">");
		v.handleInput("\x1b[1;2B"); // shift+down
		assert.match(v.render(80).map(strip).at(-3)!, /↓ 1 more line /);
	});

	it("home goes to the top when the input is empty; end and ctrl+end go back to the bottom", () => {
		const { v } = long();
		v.handleInput("\x1b[H"); // home
		assert.ok(top(v));
		v.handleInput("\x1b[F"); // end
		assert.ok(atBottom(v));
		v.handleInput("\x1b[1;5H"); // ctrl+home
		assert.ok(top(v));
		v.handleInput("\x1b[1;5F"); // ctrl+end
		assert.ok(atBottom(v));
		[..."abc"].forEach((c) => v.handleInput(c));
		v.handleInput("\x1b[H"); // home with text: moves the cursor, does not scroll
		assert.ok(atBottom(v));
		v.handleInput("X");
		assert.match(v.render(80).map(strip).at(-2)!, /^> Xabc/);
	});

	it("stays put while output streams in when scrolled up; follows it at the bottom", () => {
		const { o, v } = long();
		v.handleInput("\x1b[5~"); // pageUp
		const before = v.render(80).map(strip).slice(3, 10);
		for (let i = 0; i < 5; i++) o.push("demo-1", { role: "assistant", text: `new-${i}` });
		assert.deepEqual(v.render(80).map(strip).slice(3, 10), before, "scrolled view does not move");
		v.handleInput("\x1b[F");
		assert.ok(v.render(80).map(strip).some((l) => l === "new-4"));
		o.push("demo-1", { role: "assistant", text: "newest" });
		assert.ok(v.render(80).map(strip).some((l) => l === "newest"), "at the bottom it follows");
	});

	it("sending a message jumps back to the bottom", () => {
		const { v } = long();
		v.handleInput("\x1b[5~");
		assert.ok(!atBottom(v));
		[..."hey"].forEach((c) => v.handleInput(c));
		v.handleInput("\r");
		const plain = v.render(80).map(strip);
		assert.ok(!plain.some((l) => l.includes("more line")));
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

describe("context percentage", () => {
	const colors = { fg: (c: string, s: string) => `<${c}>${s}</${c}>`, bold: (s: string) => s } as never;
	const ctx = (percent: number) => ({ tokens: percent * 1000, window: 100_000, percent, at: 0 });

	it("contextText: muted, warning within 10 points of rolloverAt, error at or past it, empty when unknown", async () => {
		const { contextText } = await import("../../src/ui/format.ts");
		assert.equal(contextText(colors, {}, 70), "");
		assert.equal(contextText(colors, { context: ctx(42) }, 70), "<muted>ctx 42%</muted>");
		assert.equal(contextText(colors, { context: ctx(60) }, 70), "<warning>ctx 60%</warning>");
		assert.equal(contextText(colors, { context: ctx(70) }, 70), "<error>ctx 70%</error>");
		assert.equal(contextText(colors, { context: ctx(65) }), "<muted>ctx 65%</muted>");
	});

	it("dashboard box shows ctx NN% in its top border and still fits", () => {
		const o = fake(3);
		o.get("demo-1")!.context = ctx(63);
		for (const width of [40, 80, 120]) {
			const lines = renderDashboard(theme, o.list(), width, 0, 70);
			assertFits(lines, width, `width ${width}`);
			assert.match(strip(lines[0]!), /╭ 1 ─+ ctx 63% ╮/);
		}
		// no context known: a plain border
		assert.doesNotMatch(strip(renderDashboard(theme, o.list(), 80)[0]!).split("╮")[1] ?? "", /ctx/);
	});

	it("session view header shows ctx NN% and the rollover count", () => {
		const o = fake(2);
		const rec = o.get("demo-2")!;
		rec.context = ctx(55);
		rec.rollovers = 2;
		const { v } = view(o, "demo-2");
		const head = strip(v.render(120)[1]!);
		assert.match(head, /^ctx 55% · rolled over 2× · branch orch\/demo-2/);
		assertFits(v.render(40), 40, "narrow header");
	});
});
