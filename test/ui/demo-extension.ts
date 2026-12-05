/**
 * Manual demo: mounts the orchestrator UI over the in-memory fake with scripted workers.
 *
 *   pi -e ./test/ui/demo-extension.ts
 *
 * /demo-toggle switches orchestrator mode on/off; /demo-add adds a worker.
 * The script starts in session_start and stops in session_shutdown.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mountUi } from "../../src/ui/index.ts";
import { FakeOrchestrator } from "./fake-orchestrator.ts";

const NAMES = [
	"fix login redirect loop",
	"write API docs for the billing service and its webhooks",
	"migrate tests to node:test",
	"bump deps",
	"investigate flaky e2e",
];
const WORDS = "inspecting the worktree then running the focused tests before committing the change".split(" ");

export default function demo(pi: ExtensionAPI): void {
	const o = new FakeOrchestrator();
	mountUi(pi, o);
	let timer: ReturnType<typeof setInterval> | undefined;

	// Echo replies to whatever the human types in a session view. A working worker queues the
	// message (shown above the input) and receives it when its current reply finishes.
	const send = o.sendFromUser.bind(o);
	o.sendFromUser = async (id, text) => {
		const busy = o.get(id)?.status === "working";
		await send(id, text);
		if (busy) return;
		o.update(id, { status: "working" });
		o.push(id, { role: "assistant", text: "", streaming: true });
	};

	const start = () => {
		if (o.sessions.length === 0) {
			NAMES.forEach((n, i) => o.add(n, (["working", "idle", "needs_input", "idle", "exited"] as const)[i]));
			o.report("demo-2", "done", "docs written");
			o.report("demo-3", "needs_input", "which base branch?");
			o.report("demo-4", "checkpoint", "half way");
			for (const s of o.sessions) {
				o.push(s.id, { role: "user", text: s.prompt });
				o.push(s.id, { role: "tool", toolName: "bash", text: "git status --short\n M src/a.ts\n?? src/b.ts" });
				o.push(s.id, { role: "assistant", text: `Working on: ${s.prompt}.` });
			}
			o.push("demo-1", { role: "assistant", text: "", streaming: true });
		}
		let tick = 0;
		timer = setInterval(() => {
			tick++;
			for (const s of o.list()) {
				const last = o.transcript(s.id).at(-1);
				if (!last?.streaming) continue;
				if (last.text.split(" ").length > 30) {
					o.stream(s.id, ".", true);
					if (o.deliverNext(s.id)) {
						o.push(s.id, { role: "assistant", text: "", streaming: true });
						continue;
					}
					o.update(s.id, { status: "idle", activity: "idle" });
					o.report(s.id, "checkpoint", "progress");
					if (s.id === "demo-1") setTimeout(() => o.push(s.id, { role: "assistant", text: "", streaming: true }), 2000);
				} else {
					o.stream(s.id, (last.text ? " " : "") + WORDS[tick % WORDS.length]);
					o.update(s.id, { status: "working", activity: "active" });
				}
			}
		}, 300);
	};

	pi.on("session_start", () => start());
	pi.on("session_shutdown", () => {
		if (timer) clearInterval(timer);
		timer = undefined;
	});

	pi.registerCommand("demo-toggle", {
		description: "Demo: toggle orchestrator mode",
		handler: async () => {
			o.active = !o.active;
			o.emit({ type: "sessions" });
		},
	});
	pi.registerCommand("demo-add", {
		description: "Demo: add a worker",
		handler: async (args) => {
			o.add(args.trim() || `worker ${o.sessions.length + 1}`, "starting");
		},
	});
}
