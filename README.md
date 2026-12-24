# OpenCode Training Wheels

An OpenCode V2 plugin that turns feature development into an interactive, notebook-style learning workflow in a shared `cmux` workspace.

- **Left pane (OpenCode):** planned cells, model reasoning, learner-attempt review, and step controls.
- **Right pane (`cmux` terminal + Neovim):** every file open, cursor move, code update, and rollback happens visibly in the same editor you type in.

## Prerequisites

- OpenCode V2 (`>= 2.2.7`)
- [`cmux`](https://cmux.dev) running in your terminal workspace
- Neovim (`nvim`) installed for live RPC buffer control (`brew install neovim` on macOS)

## Load in a Test Project

Add this plugin directory to `opencode.jsonc` in the project you want to practice on (or globally in `~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/Users/I764547/projects/personal/opencode-training-wheels"
  ]
}
```

OpenCode watches config files and reloads plugins automatically (or run `/reload`).

## Notebook Workflow

Start a session inside a `cmux` workspace:

```text
/training-wheels-protocol implement auth login and logout
```

For each planned cell:

1. **Open:** The agent opens the exact file in the right-side Neovim pane and snapshots its clean pre-cell state (**State A**).
2. **Choose:** In the Training Wheels panel on the left, pick:
   - `[1] Try it yourself` — agent input pauses; write real code, partial code, or pseudocode directly in the open Neovim buffer.
   - `[2] Let agent do this` — watch the agent write the cell visibly with an explanation.
3. **Review (after trying yourself):** Press `[r] Review and update the code`. The plugin reads your live Neovim buffer (**State B**), preserves it in cell history, explains what worked and what was missing, and writes the clean implementation visibly.
4. **Decide:**
   - `[a] Accept` — keeps the cell and moves to the next cell.
   - `[x] Reject` — rolls the entire cell back cleanly to **State A** (preserving your attempt in history) and asks what changes you want.

## Subcommands & Shortcuts

```text
/training-wheels-protocol <task>            # Start protocol
/training-wheels-protocol --editor nvim <t> # Explicit editor (neovim | helix)
/training-wheels-protocol panel             # Open review panel
/training-wheels-protocol status            # Show current cell and driver
/training-wheels-protocol take-control      # Pause agent and drive right pane
/training-wheels-protocol give-back [note]  # Resync live buffer and return control
/training-wheels-protocol stop              # Exit training mode
```

Panel shortcuts (active while panel is focused):
- `1` Try it yourself · `2` Let agent do this · `r` Review and update
- `a` Accept · `x` Reject (rollback) · `t` Take control · `g` Give control back
- `Enter` Action menu · `f` Fullscreen · `q` Close panel · `s` Stop protocol

### Live agent progress

While the agent has control, the panel mirrors its public response as it streams, recent tool activity, and protocol updates. A working indicator and elapsed timer keep long model requests visible even before text arrives. Choice/review prompts, permission requests, errors, and idle sessions are labeled explicitly; `[t] Take control` remains available while the agent works. Private reasoning and raw tool output are not mirrored.

## Development

```bash
bun install
bun run typecheck
bun test
```

## Architecture

- `src/index.ts` — server plugin entrypoint, RPC handlers, and write-gate hooks (`edit`/`write`/`patch` and mutating shell commands are blocked while active so edits stay visible and rollback-safe).
- `src/tui.tsx` — TUI plugin entrypoint, `/training-wheels-protocol` command, RPC event sync, and footer badge.
- `src/rpc.ts` — shared typed RPC contract (`training-wheels`).
- `src/server/protocol.ts` — cell state machine, State A/B/C snapshots, rollback, and control handoff.
- `src/server/tools.ts` — model tools (`training_plan_cells`, `training_open_cell`, `training_write_cell_code`, `training_run_visible_command`, `training_get_state`).
- `src/server/commands.ts` — active session instruction builder and sync helper.
- `src/server/adapters/cmux.ts` — caller-scoped, non-focus-stealing `cmux` right-pane controller.
- `src/server/adapters/msgpack.ts` & `src/server/adapters/neovim.ts` — zero-dependency MessagePack-RPC client and live Neovim buffer/mode adapter.
- `src/server/adapters/helix.ts` — placeholder Helix adapter (disk-level fallback; live remote buffer RPC not yet supported).
- `src/ui/review-panel.tsx` — OpenTUI/SolidJS notebook review panel.
