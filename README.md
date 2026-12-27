# OpenCode Training Wheels

> AI should help you become a better developer—not just produce more code.
> Try first, ask for hints, understand the feedback, and stay in control.

An **OpenCode V2** plugin for learning by building real features: small challenges, live agent progress, scored feedback, and a shared Neovim editor.

## Prerequisites

- OpenCode V2, tested with the **2.2.7** plugin SDK.
- macOS with [cmux](https://cmux.dev) running.
- Neovim (`brew install neovim`).

## Install

```sh
opencode plugin add opencode-training-wheels@latest
```

The first beta is also available as `opencode-training-wheels@beta` or the GitHub tag `v0.1.0-beta.1`.

## How to Use

Open OpenCode inside cmux and describe a task:

```text
/training-wheels-protocol implement auth login and logout
```

For each cell, try the challenge or watch the agent. Reviewing your attempt gives feedback **without replacing your code**; you decide whether to retry, keep it, or request a solution.

| Keys | Action |
| --- | --- |
| `1` / `2` | Try yourself / Let agent do it |
| `h` / `r` / `k` | Hint / Review or retry / Keep your implementation |
| `p` / `v` | Predict / Run checks |
| `e` / `d` / `n` | Explain back / Transfer exercise / Learning notebook |
| `a` / `x` | Accept / Reject and roll back |
| `t` / `g` / `s` | Take control / Give back / Stop |

**Keep in mind:** scores are AI feedback, not proof of mastery. Checks use saved files, not unsaved editor buffers. Add `.training-wheels/` to your practice project's `.gitignore` to keep personal learning notes out of Git.

## How to Contribute

Clone this repository, then run:

```sh
bun install
bun run check
bun run typecheck
bun test
```

Keep changes focused, add regression tests, and open a pull request. For packaging changes, also run `bun run test:package`. Configure your clone's absolute path under `plugins` in a test project's `opencode.jsonc` to try local changes.

Use `fix:` for bugs, `feat:` for features, and `feat!:` / `BREAKING CHANGE:` for incompatible updates. CI checks PR titles and push commits; use the PR title when squash-merging. Run `bun run format` to fix formatting.

Good contributions: clearer learning feedback, safer editor integration, better tests, and documentation. [Report bugs](https://github.com/AshhKetchup/Training-Wheels-Protocol/issues) with your OpenCode/editor versions and reproduction steps.

## More

- [Learning guide and scoring rubric](https://github.com/AshhKetchup/Training-Wheels-Protocol/blob/main/docs/learning-guide.md)
- [Publishing and releases](https://github.com/AshhKetchup/Training-Wheels-Protocol/blob/main/release/PUBLISHING.md)
- [CI/CD setup and versioning](https://github.com/AshhKetchup/Training-Wheels-Protocol/blob/main/release/CI-CD.md)
- [Community listings](https://github.com/AshhKetchup/Training-Wheels-Protocol/blob/main/release/COMMUNITY.md)
- [MIT license](LICENSE)
