# OpenCode Training Wheels 0.1.0-beta.1

First public beta for **OpenCode V2**, tested with the 2.2.7 plugin SDK. Requires cmux and Neovim for the shared-editor workflow; this is not a claim of Linux/Windows editor support.

**Distribution status:** the GitHub release and attached package are available. npm registry publication is pending 2FA-approved publishing credentials; use the GitHub installation below for now.

## Highlights

- Small real-project challenges with learning objectives, acceptance criteria, and architecture context.
- Live public agent responses and tool activity, with working/waiting indicators.
- Concept → code-location → pseudocode hints.
- Evidence-based implementation scores and feedback before any rewrite.
- Explicit retry, keep-your-code, or agent-solution choices; learner attempts stay preserved.
- Optional predictions, explain-back questions, and transfer exercises.
- Local learning notebooks and safe verification in a Neovim terminal split.

## Install from GitHub

```sh
opencode plugin add 'github:AshhKetchup/Training-Wheels-Protocol#v0.1.0-beta.1'
```

Inside a cmux workspace:

```text
/training-wheels-protocol implement auth login and logout
```

## Beta limitations

- Scores are AI feedback, not a mastery certificate.
- Checks test saved disk content, not unsaved Neovim changes.
- Reference excerpts are agent-checked, not independently attested by the plugin.
- Helix is a disk-level fallback; full live control requires Neovim.
- Personal feedback/reflections are stored in `.training-wheels/learning/`; ignore that directory in your practice project's Git configuration.
