import assert from "node:assert/strict";
import { test } from "node:test";
import { Transcript, TRANSCRIPT_MAX_ITEMS } from "../src/core/transcript.ts";

test("streams assistant text into one item and finalizes it", () => {
	const t = new Transcript();
	t.apply({ type: "user", text: "hi" });
	t.apply({ type: "assistant", text: "He", done: false });
	t.apply({ type: "assistant", text: "Hello", done: false });
	assert.equal(t.items.length, 2);
	assert.deepEqual([t.items[1].text, t.items[1].streaming], ["Hello", true]);
	t.apply({ type: "assistant", text: "Hello!", done: true });
	assert.deepEqual([t.items[1].text, t.items[1].streaming], ["Hello!", false]);
	t.apply({ type: "assistant", text: "Next", done: true });
	assert.equal(t.items.length, 3);
});

test("tool calls update in place, errors flagged, abort closes open items", () => {
	const t = new Transcript();
	t.apply({ type: "tool_start", id: "1", name: "bash", args: { command: "ls" } });
	assert.deepEqual([t.items[0].toolName, t.items[0].text, t.items[0].streaming], ["bash", "ls", true]);
	t.apply({ type: "tool_end", id: "1", name: "bash", text: "a\nb\n", isError: false });
	assert.deepEqual([t.items[0].text, t.items[0].streaming], ["ls\na\nb", false]);
	t.apply({ type: "tool_start", id: "2", name: "bash", args: { command: "false" } });
	t.apply({ type: "assistant", text: "partial", done: false });
	t.apply({ type: "settled", aborted: true });
	assert.ok(t.items.every((i) => !i.streaming));
	assert.equal(t.items.at(-1)?.text, "aborted");
	t.apply({ type: "error", message: "no key" });
	assert.deepEqual([t.items.at(-1)?.role, t.items.at(-1)?.isError], ["system", true]);
});

test("bounded", () => {
	const t = new Transcript();
	for (let i = 0; i < TRANSCRIPT_MAX_ITEMS + 10; i++) t.apply({ type: "user", text: `${i}` });
	assert.equal(t.items.length, TRANSCRIPT_MAX_ITEMS);
	assert.equal(t.items[0].text, "10");
});
