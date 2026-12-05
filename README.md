# pi-orchestrator

A [pi](https://github.com/earendil-works/pi) extension (pi 1.7.0) that adds an opt-in `/orchestrator`
mode. In that mode the main pi session becomes a coordinator: it spawns worker agent sessions, each in
its own git worktree and branch. Workers report back, message each other, and can be killed, restored
and cleaned up. It mirrors the core loop of Agent Orchestrator (AO), inside the pi process: no daemon
and no external executable.

Workers are in-process pi `AgentSession`s (`createAgentSession`, `cwd` = the worktree, own session file,
no extensions loaded, worker role prompt appended, worker tools passed as closures).

## Install

```bash
npm install                          # dev dependencies only (types, typebox, typescript)
pi -e /path/to/pi-orchestrator       # try it for one run
pi install /path/to/pi-orchestrator  # or install it
# or: ln -s /path/to/pi-orchestrator ~/.pi/agent/extensions/pi-orchestrator
```

`package.json` declares `"pi": {"extensions": ["./src/index.ts"]}`; pi loads the TypeScript directly.
Run pi inside a git repository; outside one, the mode is unavailable.

## Using it

| Command | |
|---|---|
| `/orchestrator` | toggle the mode for this pi session |
| `/orchestrator on` / `off` | switch it on / off (off restores the previous tool set; workers keep running) |
| `/orchestrator status [all]` | table of workers (`all` includes terminated ones) |
| `/orchestrator spawn "<name>" <prompt>` | spawn a worker yourself |
| `/orchestrator send <id> <message>` | type to a worker (delivered unframed, like the session view) |
| `/orchestrator kill <id>` / `restore <id>` / `rename <id> <name>` / `cleanup [--dry-run]` | |
| `/agent <slot\|id>` | open a worker's session view |

While the mode is on:

- the orchestrator role prompt (adapted from AO's) is added to the system prompt;
- the orchestrator's tools are restricted to `read`, `grep`, `find`, `ls` and the `orch_*` tools below;
- a dashboard of worker boxes shows under the editor and the footer shows `orchestrator · N workers`;
- worker reports and messages arrive in the main session as an "orchestrator inbox" message.

The mode is per pi session and survives `/reload` and `pi -c`. Workers that were running when pi exited
come back as `exited` and can be restored.

Only one pi process can be the orchestrator of a repository. Turning the mode on, or any command that
changes workers (spawn, send, kill, restore, rename, cleanup), claims the repository and fails with
`another pi process (pid N) is the orchestrator` while another live pi holds it. Ownership is decided on
`registry.json` as it is on disk, and a process that does not own the repository never writes it. The
claim is kept while this process still runs workers, even after `/orchestrator off`, and released on exit.

### Orchestrator tools

| Tool | |
|---|---|
| `orch_spawn {name, prompt, model?, branch?, base?}` | new worktree + branch `orch/<id>` (from origin HEAD, else the main checkout's branch), start the worker, deliver the prompt. Default model = the orchestrator's. |
| `orch_list {includeTerminated?}` | id, name, status, branch, last report, age |
| `orch_get {id}` | record, recent transcript, `git status` of the worktree |
| `orch_send {id, message}` | `[from <id>] message`; starts a turn if idle, queued as a follow-up if busy (shown in the worker's session view until delivered); refused for exited/terminated workers |
| `orch_kill {id}` | abort + dispose, remove the worktree if clean (a dirty one is kept), never delete the branch |
| `orch_restore {id}` | re-attach the worktree, resume the saved session file (or restart the saved task) |
| `orch_rename {id, name}` | change the display name |
| `orch_cleanup {dryRun?}` | remove worktrees of terminated workers, skipping dirty ones |

### Worker tools

`orch_report {kind, note}` (`checkpoint | needs_input | stuck | done`, note ≤ 1000 chars; `done` does not
end the session), `orch_send {id, message}` (to the orchestrator or a peer), `orch_list {}`.

Reports are batched like AO's: everything that arrives while the orchestrator is mid-turn goes out as one
`Reports since your previous turn:` envelope. `needs_input`, `stuck`, `done` and messages start an
orchestrator turn when it is idle; `checkpoint` rides along with the next turn. A worker that goes idle
after orchestrator-sent work without reporting produces a synthetic `[idle]` entry with its last reply.

### Keys

| Key | |
|---|---|
| `ctrl+1..9`, fallback `alt+1..9` | open the worker in that dashboard slot |
| in the session view: `enter` | send to the worker (queued as a follow-up if busy) |
| `esc` / `ctrl+q` | back to the orchestrator |
| `ctrl+c` | abort the worker's current turn; queued messages move back into the input first, as with pi's escape (unsent input is kept per worker across switches and close/reopen) |
| `ctrl+x` | kill the worker (asks to confirm) |
| mouse wheel / trackpad, `↑ ↓`, `shift+↑ ↓`, `pgup pgdn` | scroll; a scrolled-up view stays put while output arrives |
| `home` (empty input) / `ctrl+home` | top of the transcript |
| `end` / `ctrl+end`, or sending a message | back to the live bottom |

Messages sent to a busy worker (by you, the orchestrator or another worker) wait in pi's follow-up queue.
The session view lists them dim above the input line (`queued: …`, `queued from <id>: …`) until the
worker receives them; then they show in the transcript as usual. A message to an idle worker starts a
turn at once and is never listed as queued.

`ctrl+digit` only reaches pi on terminals with Kitty CSI-u / modifyOtherKeys (Ghostty, Kitty, WezTerm,
iTerm2 with CSI-u). Not Terminal.app; tmux usually not even with `extended-keys`. Use `alt+digit` or `/agent`.

### State

`~/.pi/agent/orchestrator/<repo>-<hash>/` holds `registry.json`, `sessions/` (worker session files) and
`worktrees/<id>/`. Nothing is written into the repository's working tree. `PI_ORCHESTRATOR_HOME` moves
the root (the tests use it).

## Development

```bash
npm test           # unit tests, no network: node --test with native TypeScript type stripping (Node >= 22.18)
npm run typecheck  # tsc --noEmit against pi 1.7.0's shipped types
npm run smoke      # end-to-end with real pi + a real model; costs tokens
```

`npm run smoke` creates a temp repo and state home, drives `pi --mode rpc -e src/index.ts`, turns the mode
on, asks for one worker that commits a file, waits for its `done` report in the orchestrator session,
checks worktree, branch, commit and registry, kills the worker and checks the worktree is gone and the
branch kept. Model: `SMOKE_MODEL` (default `openai-codex/gpt-6-luna`; any cheap tool-capable model works).

Layout: `src/types.ts` is the contract between core and UI; `src/core/` is UI-free (registry, worktree,
host, manager, inbox, prompts, tools, transcript); `src/ui/` is the dashboard, session view and keys.

## Deviations from the spec

- **Handoff.** `orch_handoff` was dropped by a scope change: handoff is orchestrator to worker only
  (spawn with the context, or `orch_send` it to an existing worker).
- **Orchestrator bash.** Read-only bash is not separable in pi, so the orchestrator loses `bash` while
  the mode is on (it keeps `read/grep/find/ls`; `orch_get` shows a worker's `git status`).
- **Mode persistence.** The mode is stored as a session entry. pi writes a session file only after the
  first assistant reply, so a mode switched on in a session that never had a turn is not remembered
  across a pi restart (it is across `/reload`).
- **Shutdown and /reload.** As specified, `session_shutdown` disposes every worker, so `/reload` also
  stops running workers; they show as `exited` and come back with `orch_restore` (native resume).
- **Synthetic idle reports** wake the orchestrator only when the orchestrator (or a peer) gave the
  worker its last work. After a turn the human drove from the session view, the idle note waits for the
  orchestrator's next turn instead of starting one.
- **Repeated identical `stuck` reports** are coalesced into one entry with a repeat count (AO behaviour).
- **Workers load no extensions** (this avoids loading the orchestrator recursively). Their model is
  looked up in the main session's model registry, then pi's catalogue; providers that only exist
  through an extension may not be usable by workers.
