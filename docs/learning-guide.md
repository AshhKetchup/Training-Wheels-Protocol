# Detailed Learning Guide

An OpenCode V2 plugin that turns feature development into an interactive, notebook-style learning workflow in a shared `cmux` workspace.

- **Left pane (OpenCode):** focused challenges, live progress, progressive hints, scored feedback, learning checkpoints, and step controls.
- **Right pane (`cmux` terminal + Neovim):** every file open, cursor move, code update, and rollback happens visibly in the same editor you type in.

## Prerequisites

- OpenCode V2 (`>= 2.2.7`)
- [`cmux`](https://cmux.dev) running in your terminal workspace
- Neovim (`nvim`) installed for live RPC buffer control (`brew install neovim` on macOS)

## Install

This is an **OpenCode V2-only public beta**. The shared-editor workflow requires cmux and Neovim; publishing on npm/GitHub does not add Linux/Windows support to cmux.

### GitHub

```sh
opencode plugin add 'github:AshhKetchup/Training-Wheels-Protocol#v0.1.0-beta.1'
```

For the development branch instead, use `github:AshhKetchup/Training-Wheels-Protocol#main`.

### npm

After the first npm publication, install the beta with:

```sh
opencode plugin add opencode-training-wheels@beta
```

### Local development

Add this plugin directory to `opencode.jsonc` in the project you want to practice on (or globally in `~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/absolute/path/to/opencode-training-wheels"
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
3. **Review (after trying yourself):** Press `[r] Review my implementation`. The plugin captures your live Neovim buffer (**State B**, including unsaved work), preserves it in history, and asks the agent for scored feedback. **Your code is not replaced.**
4. **Respond to feedback:** Choose `[r] Retry my implementation`, `[k] Keep my implementation`, or `[2] Show agent solution`. Only the last choice permits a rewrite. Earlier attempts and their scores remain unchanged.
5. **Decide:**
    - `[a] Accept` — saves the exact accepted learner buffer (without replacing it), keeps the cell, and moves to the next cell. Finish typing / press `<Esc>` before accepting.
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
- `1` Try it yourself · `2` Let agent do this / Show agent solution
- `r` Review my implementation / Retry · `k` Keep my implementation
- `h` Next hint · `p` Predict · `v` Run checks
- `e` Explain it back · `d` Transfer exercise · `n` Learning notebook
- `a` Accept · `x` Reject (rollback) · `t` Take control · `g` Give control back
- `Enter` Action menu · `f` Fullscreen · `q` Close panel · `s` Stop protocol

### Live agent progress

While the agent has control, the panel mirrors its public response as it streams, recent tool activity, and protocol updates. A working indicator and elapsed timer keep long model requests visible even before text arrives. Choice/review prompts, permission requests, errors, and idle sessions are labeled explicitly; `[t] Take control` remains available while the agent works. Private reasoning and raw tool output are not mirrored.

## Learning Features

Cells use challenge-style structure, but focus on real project work rather than unrelated algorithm puzzles. Each newly planned cell includes:

- One learning objective, concepts, difficulty, and an estimated duration (usually 5–15 minutes).
- A small implementation challenge with explicit acceptance criteria and a test/typecheck/lint command when available.
- Codebase context: caller → current code → dependency, grounded in inspected files.
- Three progressive hints: concept, code location, then pseudocode. `[h]` reveals one at a time; no automatic full solution.
- Up to two optional HTTPS references with a relevant section, reason to read it, and an agent-checked excerpt. The agent must read sources first; the plugin does not independently fetch or attest to them.
- Prediction, explain-back, and a related transfer challenge. These are optional, not gates on accepting a cell.

### Scored implementation feedback

The agent assesses only the captured learner attempt, never its replacement solution:

| Criterion | Maximum |
| --- | ---: |
| Correctness | 40 |
| Edge cases | 20 |
| Readability | 20 |
| Testing | 20 |

Every criterion requires concrete evidence. Unknown criteria are `null`, not fabricated scores: `58/80 (provisional)` means 20 points of the rubric were not assessed, **not** 58/100. Feedback includes strengths, improvements, and the smallest suggested next correction. Hints and whether a solution was viewed are tracked separately; requesting help does not automatically deduct points.

### Practice and verification

- `[p]` submits a prediction before checks. `[v]` offers prediction first or lets you skip it.
- Checks run in a visible Neovim terminal split without saving or replacing source buffers. **They test saved disk content, not unsaved Neovim changes.** Save your attempt yourself before testing it. Unsupported/disconnected editors fail safely; commands are never typed into a potentially open source buffer.
- Only the declared check is permitted during verification. A passing/failing report must match an observed completed exit status; an incomplete command is `not_run`. Interpretation and feedback remain model-reported. Taking control cancels the review/check phase but does not kill a running terminal job.
- `[e]` submits a short explanation and `[d]` submits your own code/pseudocode for a related exercise. Each gets evidence-based 0–10 feedback. You can practice on accepted cells without changing their implementation.
- Accepting code or watching a solution does not imply mastery. Suggested support (worked example, guided, independent) uses relevant prior attempt/transfer feedback and remains a recommendation.

### Local learning notebook

`[n]` browses persisted scores, feedback, hints, check summaries, and learner reflections. Files are stored per session in `.training-wheels/learning/`, with restricted permissions. Source snapshots are kept in active cell history, not automatically copied into the notebook; your explicitly submitted reflection/code snippet and model feedback are saved. The panel loads the latest 500 project entries, with up to 500 entries retained per session. Malformed existing notebooks are not overwritten, and storage errors are shown in the panel.

Add `.training-wheels/` to **the practice project's** `.gitignore` to avoid committing personal learning data (this plugin repository already ignores it).

## Development

```bash
bun install
bun run typecheck
bun test
bun run test:package
```

## Publishing and Community Listings

See [the publishing guide](../release/PUBLISHING.md) for npm authentication, packed-install verification, GitHub releases, and token-free OIDC publishing. [Community submission drafts](../release/COMMUNITY.md) include opencode.cafe and awesome-opencode instructions; listing approval and eligibility are external requirements.

## License

[MIT](../LICENSE).

## Architecture

- `src/index.ts` — server plugin entrypoint, RPC handlers, and write-gate hooks (`edit`/`write`/`patch` and mutating shell commands are blocked while active so edits stay visible and rollback-safe).
- `src/tui.tsx` — TUI plugin entrypoint, `/training-wheels-protocol` command, RPC event sync, and footer badge.
- `src/rpc.ts` — shared typed RPC contract (`training-wheels`).
- `src/server/protocol.ts` — cell state machine, State A/B/C snapshots, rollback, and control handoff.
- `src/server/tools.ts` — planning/editor tools plus `training_record_assessment`, `training_record_learning_feedback`, and `training_record_verification`.
- `src/shared/learning.ts` — learning metadata, schemas, validated rubric scoring, and support recommendations.
- `src/server/learning-notebook.ts` — atomic, local feedback/reflection persistence without source snapshots.
- `src/server/commands.ts` — active session instruction builder and sync helper.
- `src/server/adapters/cmux.ts` — caller-scoped, non-focus-stealing `cmux` right-pane controller.
- `src/server/adapters/msgpack.ts` & `src/server/adapters/neovim.ts` — zero-dependency MessagePack-RPC client and live Neovim buffer/mode adapter.
- `src/server/adapters/helix.ts` — placeholder Helix adapter (disk-level fallback; live remote buffer RPC not yet supported).
- `src/ui/review-panel.tsx` — OpenTUI/SolidJS notebook review panel.
- `src/ui/cell-learning.tsx` — challenge, hints, references, score breakdown, and checkpoint feedback.
