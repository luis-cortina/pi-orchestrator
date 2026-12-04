import assert from "node:assert/strict";
import { test } from "node:test";
import { Inbox, renderEnvelope } from "../src/core/inbox.ts";

function setup() {
	const out: Array<{ text: string; trigger: boolean }> = [];
	const state = { idle: true };
	const inbox = new Inbox({ isIdle: () => state.idle, deliver: (text, _e, trigger) => out.push({ text, trigger }) });
	return { out, state, inbox };
}

test("envelope format", () => {
	const text = renderEnvelope([
		{ kind: "done", from: "app-1", name: "Fix bug", text: "all green", trigger: true },
		{ kind: "message", from: "app-2", name: "x", text: "need the API key", trigger: true },
	]);
	assert.equal(text, 'Reports since your previous turn:\n\n[done] app-1 "Fix bug"\nall green\n\n[from app-2] need the API key');
});

test("repeated identical stuck reports are coalesced", () => {
	const e = { kind: "stuck" as const, from: "a-1", name: "n", text: "blocked", trigger: true };
	assert.match(renderEnvelope([e, e, e]), /\[stuck\] a-1 "n" \(repeated 3 times\)\nblocked$/);
});

test("triggering report while idle is delivered at once with triggerTurn", () => {
	const { out, inbox } = setup();
	inbox.add({ kind: "done", from: "a-1", name: "n", text: "ok", trigger: true });
	assert.equal(out.length, 1);
	assert.equal(out[0].trigger, true);
	assert.equal(inbox.size, 0);
});

test("checkpoint waits for the next turn and never triggers one", () => {
	const { out, inbox } = setup();
	inbox.add({ kind: "checkpoint", from: "a-1", name: "n", text: "halfway", trigger: false });
	assert.equal(out.length, 0);
	inbox.onSettled();
	assert.equal(out.length, 0);
	const batch = inbox.takeForTurn();
	assert.match(batch?.text ?? "", /\[checkpoint\] a-1 "n"\nhalfway/);
	assert.equal(inbox.takeForTurn(), undefined);
});

test("reports arriving mid-turn are batched into one envelope on settle", () => {
	const { out, state, inbox } = setup();
	state.idle = false;
	inbox.add({ kind: "checkpoint", from: "a-1", name: "n", text: "c", trigger: false });
	inbox.add({ kind: "done", from: "a-2", name: "m", text: "d", trigger: true });
	inbox.add({ kind: "needs_input", from: "a-1", name: "n", text: "q", trigger: true });
	assert.equal(out.length, 0);
	state.idle = true;
	inbox.onSettled();
	assert.equal(out.length, 1);
	assert.equal(out[0].trigger, true);
	assert.equal(out[0].text.match(/^\[/gm)?.length, 3);
});
