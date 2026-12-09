/** Git worktree helpers (plain `git` via child_process, no shell). */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export async function git(cwd: string, args: string[]): Promise<string> {
	return new Promise((res, rej) => {
		execFile("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) rej(new Error(`git ${args.join(" ")} failed: ${(stderr || err.message).trim()}`));
			else res(stdout.trimEnd());
		});
	});
}

async function tryGit(cwd: string, args: string[]): Promise<string | undefined> {
	try {
		return await git(cwd, args);
	} catch {
		return undefined;
	}
}

/** Root of the main working tree for `cwd` (also when cwd is inside a linked worktree). */
export async function repoRoot(cwd: string): Promise<string> {
	const list = await git(cwd, ["worktree", "list", "--porcelain"]);
	const first = list.split("\n").find((l) => l.startsWith("worktree "));
	return resolve(first ? first.slice("worktree ".length) : await git(cwd, ["rev-parse", "--show-toplevel"]));
}

/** origin/HEAD's branch if present, else the branch checked out in the main repo. */
export async function defaultBase(root: string): Promise<string> {
	const origin = await tryGit(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
	if (origin) return origin;
	const head = await tryGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	return head || "HEAD";
}

export async function branchExists(root: string, branch: string): Promise<boolean> {
	return (await tryGit(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) !== undefined;
}

/** Create a worktree at `path` on `branch`; the branch is created from `base` if it does not exist. */
export async function createWorktree(root: string, path: string, branch: string, base?: string): Promise<void> {
	mkdirSync(dirname(path), { recursive: true });
	if (await branchExists(root, branch)) {
		await git(root, ["worktree", "add", path, branch]);
	} else {
		await git(root, ["worktree", "add", "-b", branch, path, base ?? (await defaultBase(root))]);
	}
}

export function worktreeExists(path: string): boolean {
	return existsSync(resolve(path, ".git"));
}

/** Uncommitted changes, including untracked files. A missing worktree is not dirty. */
export async function isDirty(path: string): Promise<boolean> {
	if (!worktreeExists(path)) return false;
	return (await git(path, ["status", "--porcelain"])).length > 0;
}

export async function statusShort(path: string): Promise<string> {
	if (!worktreeExists(path)) return "(worktree missing)";
	return (await git(path, ["status", "--short", "--branch"])) || "(clean)";
}

/** Remove a clean worktree (never --force, never deletes the branch). */
export async function removeWorktree(root: string, path: string): Promise<void> {
	if (worktreeExists(path)) await git(root, ["worktree", "remove", path]);
	await tryGit(root, ["worktree", "prune"]);
}

/**
 * Force-delete a local branch: to roll back a branch this extension just created, and after a merge
 * when the branch points at the merged head (nothing unmerged on it).
 */
export async function deleteBranch(root: string, branch: string): Promise<void> {
	await git(root, ["branch", "-D", "--", branch]);
}

/** Sha of origin/<branch> per the remote-tracking ref a push updates, or undefined when not pushed. */
export async function remoteBranchSha(root: string, branch: string): Promise<string | undefined> {
	return (await tryGit(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`])) || undefined;
}

/**
 * The branch a PR should target for a worker started from `startPoint`: origin/<x> → x; a local branch
 * or one origin has → that name; anything else (a sha, a tag, another remote's branch, HEAD) → the
 * repository's default branch (origin HEAD, else the main checkout's branch), or undefined if unknown.
 */
export async function prBaseFor(root: string, startPoint: string): Promise<string | undefined> {
	if (startPoint.startsWith("origin/") && startPoint !== "origin/HEAD") return startPoint.slice("origin/".length);
	if (startPoint !== "HEAD") {
		if (await tryGit(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${startPoint}`])) return startPoint;
		if (await branchExists(root, startPoint)) return startPoint;
	}
	const def = await defaultBase(root);
	if (def === "HEAD") return undefined;
	return def.startsWith("origin/") ? def.slice("origin/".length) : def;
}

/** Does origin point at GitHub? */
export async function hasGitHubOrigin(root: string): Promise<boolean> {
	const url = await tryGit(root, ["remote", "get-url", "origin"]);
	return !!url && /(^|[@/.])github\.com[:/]/i.test(url);
}
