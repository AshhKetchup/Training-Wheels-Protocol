# Community listing submissions

These are submission drafts, not evidence that a listing has been accepted.

## opencode.cafe

Submit through https://opencode.cafe/submit. Read https://opencode.cafe/guidelines first. The form requires browser access/sign-in as applicable, and publication requires moderator approval.

- **Name:** OpenCode Training Wheels
- **Product ID:** opencode-training-wheels
- **Type:** Plugin
- **Repository:** https://github.com/AshhKetchup/Training-Wheels-Protocol
- **Documentation:** https://github.com/AshhKetchup/Training-Wheels-Protocol#readme
- **License:** MIT
- **Version:** 0.1.0-beta.1
- **Tags:** opencode, learning, mentoring, cmux, neovim
- **Summary:** Guided coding with small challenges, progressive hints, scored feedback, and a shared Neovim editor.

### Description

OpenCode Training Wheels is an OpenCode V2-only plugin for helping junior developers learn while building real features. The agent plans small challenges, shows live progress, and preserves learner implementations before giving evidence-based feedback. Developers can request progressive hints, retry their code, keep their implementation, or explicitly ask for an agent solution. Optional prediction, explain-back, and transfer exercises support active learning, with feedback saved in a local notebook.

The shared-editor workflow requires cmux and Neovim. Scores are AI feedback, not proof of mastery. Checks use saved disk content; reference excerpts are agent-checked rather than independently verified.

### Installation

Install OpenCode V2 (tested with the 2.2.7 plugin SDK), cmux, and Neovim. Then run:

```sh
opencode plugin add 'github:AshhKetchup/Training-Wheels-Protocol#v0.1.0-beta.1'
```

Start OpenCode inside cmux and run:

```text
/training-wheels-protocol implement auth login and logout
```

## awesome-opencode

Contribution instructions: https://github.com/awesome-opencode/awesome-opencode/blob/main/contributing.md

When the repository meets the directory's eligibility requirements, copy `release/awesome-opencode.yaml` into `data/plugins/opencode-training-wheels.yaml` in a fork and open a PR. Do not edit the generated README.

Current requirements include a public, working, maintained repository; at least 25 stars; at least 30 days of repository age; and a commit in the last 90 days. The project did not meet the stars/age requirements at preparation time. Do not submit a knowingly ineligible PR.
