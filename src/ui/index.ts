/**
 * PLACEHOLDER — owned by the UI worker, who replaces this file.
 *
 * Contract: src/index.ts calls mountUi(pi, orchestrator) once from the extension factory.
 * The UI registers its own shortcuts/commands and session_start/session_shutdown handlers, and
 * shows the dashboard only when `ctx.mode === "tui"` and `orchestrator.active`
 * (listen to orchestrator.onChange: a "sessions" event also fires when the mode toggles).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Orchestrator } from "../types.ts";

export function mountUi(_pi: ExtensionAPI, _orchestrator: Orchestrator): void {}
