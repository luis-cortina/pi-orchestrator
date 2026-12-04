import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { branchExists, createWorktree, defaultBase, isDirty, removeWorktree, repoRoot, statusShort, worktreeExists } from "../src/core/worktree.ts";
import { sh, tempRepo } from "./helpers/fixtures.ts";

test("worktree create / dirty / remove keeps the branch", async () => {
	const t = tempRepo();
	try {
		assert.equal(await defaultBase(t.repo), "main");
		const wt = join(t.home, "wt", "w1");
		await createWorktree(t.repo, wt, "orch/w1");
		assert.ok(worktreeExists(wt));
		assert.equal(await repoRoot(wt), t.repo, "repoRoot from inside a worktree is the main checkout");
		assert.equal(sh(wt, "git rev-parse --abbrev-ref HEAD"), "orch/w1");
		assert.equal(await isDirty(wt), false);
		writeFileSync(join(wt, "new.txt"), "x");
		assert.equal(await isDirty(wt), true, "untracked files count as dirty");
		assert.match(await statusShort(wt), /new\.txt/);
		await assert.rejects(removeWorktree(t.repo, wt), "git refuses to remove a dirty worktree");
		sh(wt, "git add . && git commit -qm add");
		await removeWorktree(t.repo, wt);
		assert.equal(worktreeExists(wt), false);
		assert.ok(await branchExists(t.repo, "orch/w1"), "branch is kept");
		// re-attach to the existing branch
		await createWorktree(t.repo, wt, "orch/w1");
		assert.equal(sh(wt, "git log --oneline -1 --format=%s"), "add");
	} finally {
		t.cleanup();
	}
});

test("defaultBase prefers origin/HEAD", async () => {
	const t = tempRepo();
	try {
		sh(t.repo, "git branch develop && git update-ref refs/remotes/origin/develop develop && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/develop");
		assert.equal(await defaultBase(t.repo), "origin/develop");
	} finally {
		t.cleanup();
	}
});
