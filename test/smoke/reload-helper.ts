/**
 * Smoke-test helper extension: `/smoke-reload` runs `ctx.reload()`, the same `session.reload()`
 * pi's interactive `/reload` runs (rpc mode has no built-in /reload). Never shipped.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function reloadHelper(pi: ExtensionAPI): void {
	pi.registerCommand("smoke-reload", {
		description: "smoke test: reload extensions like /reload",
		handler: async (_args, ctx) => {
			await ctx.reload();
		},
	});
}
