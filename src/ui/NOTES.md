# UI notes (pi 1.7.0)

Where the spec and pi 1.7.0 differ, or the spec left a choice open:

- **Session view keys.** Registered shortcuts do not fire while the overlay has focus, so the view
  handles every key itself: `enter` send, `esc`/`ctrl+q` back, `↑ ↓ pgup pgdn` scroll (0 = follow
  live output), `ctrl+c` abort the current turn, `ctrl+x` kill (asks `y` to confirm inline),
  `ctrl+1..9` / `alt+1..9` switch worker. Kill closes the view and shows a notification.
- **ctrl+1..9 under tmux.** Not received by pi in tmux 3.8 here, even with `extended-keys always`.
  `alt+1..9` and `/agent <n|id>` work there. ctrl+digits are covered by unit tests (CSI-u input)
  only; they need a terminal with Kitty CSI-u / modifyOtherKeys.
- **Dashboard height.** On narrow terminals boxes shrink (down to 16 cols) to keep two per row, and
  the widget shows at most 3 rows of boxes; the remaining workers go on one dim `+N more: …` line,
  so many workers cannot push the editor off-screen.
- **Status labels** follow AO's names: Starting, Working, Input needed, Idle, Exited, Terminated.
- **Full-screen overlay.** `ctx.ui.custom` overlay with `width/maxHeight: 100%`; the view renders
  exactly `tui.terminal.rows` lines.
- **Demo.** `pi -e ./test/ui/demo-extension.ts` mounts the UI over an in-memory fake with scripted
  workers (`/demo-toggle`, `/demo-add`).
