import assert from "node:assert/strict";
import { test } from "node:test";
import { firstArg, splitArgs } from "../src/index.ts";

test("command args: first arg honours quotes, the rest keeps its quotes and spacing", () => {
	assert.deepEqual(firstArg('"fix login" Use "OAuth"  here,\n  then test'), ["fix login", 'Use "OAuth"  here,\n  then test']);
	assert.deepEqual(firstArg("  name   rest  "), ["name", "rest  "]);
	assert.deepEqual(firstArg(""), ["", ""]);
	assert.deepEqual(splitArgs(`kill 'a b' c`), ["kill", "a b", "c"]);
});
