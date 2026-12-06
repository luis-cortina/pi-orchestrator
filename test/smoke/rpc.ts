/** Shared bits of the smoke tests: a tiny JSONL client for `pi --mode rpc`, checks, git helpers. */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const MODEL = process.env.SMOKE_MODEL ?? "openai-codex/gpt-6-luna";
export const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 6 * 60_000);
export const EXT = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/index.ts");
const PI = process.env.PI_BIN ?? "pi";

export const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
export function check(name: string, ok: boolean, detail?: string): void {
	results.push({ name, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail && !ok ? `\n      ${detail}` : ""}`);
}

export const gitEnv = { GIT_AUTHOR_NAME: "smoke", GIT_AUTHOR_EMAIL: "smoke@example.invalid", GIT_COMMITTER_NAME: "smoke", GIT_COMMITTER_EMAIL: "smoke@example.invalid" };
export const sh = (cwd: string, cmd: string) => execFileSync("sh", ["-c", cmd], { cwd, env: { ...process.env, ...gitEnv } }).toString().trim();
export const trySh = (cwd: string, cmd: string) => {
	try {
		return sh(cwd, cmd);
	} catch {
		return undefined;
	}
};

// ---- tiny JSONL RPC client --------------------------------------------------------------------

export type Rec = Record<string, any>;
export class Rpc {
	private buf = "";
	private seq = 0;
	private waiters = new Map<string, (r: Rec) => void>();
	private listeners = new Set<(r: Rec) => void>();
	readonly log: Rec[] = [];
	readonly proc: ChildProcess;
	stderr = "";

	/** sessionArgs: how pi keeps its session (default --no-session); extraExtensions: more -e paths. */
	constructor(cwd: string, env: NodeJS.ProcessEnv, opts?: { sessionArgs?: string[]; extraExtensions?: string[] }) {
		const ext = [EXT, ...(opts?.extraExtensions ?? [])].flatMap((e) => ["-e", e]);
		const session = opts?.sessionArgs ?? ["--no-session"];
		this.proc = spawn(PI, ["--mode", "rpc", ...session, "--no-extensions", ...ext, "--model", MODEL, "--thinking", "off"], {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc.stdout!.setEncoding("utf8");
		this.proc.stdout!.on("data", (chunk: string) => {
			this.buf += chunk;
			for (let i = this.buf.indexOf("\n"); i >= 0; i = this.buf.indexOf("\n")) {
				const line = this.buf.slice(0, i).replace(/\r$/, "");
				this.buf = this.buf.slice(i + 1);
				if (!line.trim()) continue;
				let rec: Rec;
				try {
					rec = JSON.parse(line);
				} catch {
					continue;
				}
				this.log.push(rec);
				if (rec.type === "response" && rec.id && this.waiters.has(rec.id)) {
					this.waiters.get(rec.id)!(rec);
					this.waiters.delete(rec.id);
				}
				for (const l of this.listeners) l(rec);
			}
		});
		this.proc.stderr!.on("data", (d) => {
			this.stderr += d;
		});
	}

	send(cmd: Rec): Promise<Rec> {
		const id = `c${++this.seq}`;
		return new Promise((res) => {
			this.waiters.set(id, res);
			this.proc.stdin!.write(`${JSON.stringify({ ...cmd, id })}\n`);
		});
	}

	waitFor(pred: (r: Rec) => boolean, ms: number, what: string): Promise<Rec> {
		const seen = this.log.find(pred);
		if (seen) return Promise.resolve(seen);
		return new Promise((res, rej) => {
			const t = setTimeout(() => {
				this.listeners.delete(l);
				rej(new Error(`timed out after ${ms}ms waiting for ${what}`));
			}, ms);
			const l = (r: Rec) => {
				if (pred(r)) {
					clearTimeout(t);
					this.listeners.delete(l);
					res(r);
				}
			};
			this.listeners.add(l);
		});
	}

	notifications(): string[] {
		return this.log.filter((r) => r.type === "extension_ui_request" && r.method === "notify").map((r) => String(r.message));
	}

	async close(): Promise<void> {
		if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
		this.proc.stdin!.end();
		await new Promise<void>((res) => {
			const t = setTimeout(() => {
				this.proc.kill("SIGKILL");
				res();
			}, 15_000);
			this.proc.on("exit", () => {
				clearTimeout(t);
				res();
			});
		});
	}
}

export const isInbox = (r: Rec) => r.type === "message_end" && r.message?.role === "custom" && r.message?.customType === "orchestrator-inbox";
export const inboxText = (r: Rec) => (typeof r.message?.content === "string" ? r.message.content : JSON.stringify(r.message?.content));

// ---- durable store (read-only, while or after pi runs) -------------------------------------

/** The repo's state dir under `home` (`<home>/<repo>-<hash>`), if it exists. */
export function stateDir(home: string, repoName: string): string | undefined {
	if (!existsSync(home)) return undefined;
	const d = readdirSync(home).find((x) => x.startsWith(`${repoName}-`));
	return d ? `${home}/${d}` : undefined;
}

/** Every row of the durable SQLite store as text (for substring checks), "" when absent. */
export function storeText(dir: string | undefined): string {
	const file = dir && `${dir}/durable.sqlite`;
	if (!file || !existsSync(file)) return "";
	// pi may be creating the store right now (locked, or not a database yet): read it again next time
	let db: DatabaseSync;
	try {
		db = new DatabaseSync(file, { readOnly: true });
	} catch {
		return "";
	}
	try {
		const tables = db.prepare("select name from sqlite_master where type='table'").all() as Array<{ name: string }>;
		let all = "";
		for (const t of tables)
			for (const r of db.prepare(`select * from "${t.name}"`).all())
				// raw column values (JSON documents stay single-escaped, as in a pi session file)
				all += `${Object.values(r as Record<string, unknown>)
					.map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : String(v)))
					.join("\t")}\n`;
		return all;
	} catch {
		return "";
	} finally {
		db.close();
	}
}
