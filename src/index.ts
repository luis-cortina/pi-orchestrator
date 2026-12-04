/**
 * pi-orchestrator extension entry point.
 * (Skeleton: the real core is wired in next; the UI mount point below is stable.)
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createStaticOrchestrator } from "./core/static-orchestrator.ts";
import { mountUi } from "./ui/index.ts";

export default function orchestratorExtension(pi: ExtensionAPI): void {
	const orchestrator = createStaticOrchestrator();
	orchestrator.active = false;

	// ---- UI MOUNT POINT (src/ui is owned by the UI worker) ----
	mountUi(pi, orchestrator);
}
