# UI notes (pi 1.7.0)

Where the spec and pi 1.7.0 differ, or the spec left a choice open:

- **Session view keys.** Registered shortcuts do not fire while the overlay has focus, so the view
  handles every key itself: `enter` send, `esc`/`ctrl+q` back, `↑ ↓ pgup pgdn` scroll (0 = follow
  live output), `ctrl+c` abort the current turn, `ctrl+x` kill (asks `y` to confirm inline),
  `ctrl+1..9` / `alt+1..9` switch worker. Kill closes the view and shows a notification.
- **ctrl+1..9 under tmux.** Not received by pi in tmux 3.8 here, even with `extended-keys always`.
  `alt+1..9` and `/agent <n|id>` work there. ctrl+digits are covered by unit tests (CSI-u input)
  only; they need a terminal with Kitty CSI-u / modifyOtherKeys.
- **Dashboard layout.** A vertical, left-aligned list in the belowEditor widget (one line per worker,
  panel 44 cols or full width if narrower, no border under 16 cols), at most 8 rows with a dim
  `+N more: …` row, so many workers cannot push the editor off-screen. A real left sidebar is not
  possible in pi 1.7.0: the transcript is rendered by a private container at full width, widgets /
  header / footer / editor all get the full width, and overlays (`ctx.ui.custom` with `overlay`) paint
  over the chat. `setLayoutRoot` exists only on the viewport TUI and would mean rebuilding pi's private
  containers, i.e. patching pi.
- **Status labels** follow AO's names: Starting, Working, Input needed, Idle, Exited, Terminated.
- **Full-screen overlay.** `ctx.ui.custom` overlay with `width/maxHeight: 100%`; the view renders
  exactly `tui.terminal.rows` lines.
- **Demo.** `pi -e ./test/ui/demo-extension.ts` mounts the UI over an in-memory fake with scripted
  workers (`/demo-toggle`, `/demo-add`).
