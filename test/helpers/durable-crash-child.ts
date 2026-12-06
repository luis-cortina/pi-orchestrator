/**
 * Child process for the crash test: opens a durable worker whose (faux) model calls bash with a
 * command that appends to count.txt and then sleeps. Prints READY <conversationId> once the
 * conversation exists; the parent SIGKILLs it while the command runs.
 *   node durable-crash-child.ts <stateDir> <cwd>
 */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { durableHost, fauxModels, startOpts } from "./durable.ts";

const [dir, cwd] = process.argv.slice(2);
const { models } = fauxModels([fauxAssistantMessage(fauxToolCall("bash", { command: "echo run >> count.txt; sleep 60" }, { id: "call-1" }), { stopReason: "toolUse" })]);
const workers = new Map<number, string>();
const { host } = durableHost(dir, models, workers);
const handle = await host.start(startOpts("w-1", cwd), () => {});
workers.set(handle.conversationId!, "w-1");
console.log(`READY ${handle.conversationId}`);
handle.send("run the command");
setInterval(() => {}, 1000);
