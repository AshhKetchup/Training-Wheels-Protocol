# CI/CD

Workflow: `.github/workflows/ci-cd.yml` (**CI and Release**).

## Continuous integration

Runs on pull requests targeting `main`, direct pushes to `main`, and manual runs:

1. Install locked dependencies and Neovim for real headless editor tests.
2. Check Conventional Commit PR titles/new push commits.
3. Run Biome linting and formatting checks, then TypeScript typechecking.
4. Run the complete Bun test suite.
5. Pack the npm artifact and test a clean production install and server/TUI/RPC imports.

Biome is pinned to 2.6.12. It checks TypeScript/TSX, scripts, JSON configuration, and the browser demo JS. YAML workflow structure is covered by tests and GitHub's workflow parser. Formatting uses two spaces and a 100-column line width. Explicit `any` and non-null assertions remain allowed for the existing plugin SDK/mocks; typechecking still runs. The existing Pages workflow is unrelated and unchanged.

```sh
bun run lint
bun run format:check
bun run format        # fix formatting locally
bun run check         # lint + format check together
bun run typecheck
bun test
bun run test:package
```

## Automatic versioning

Only successful `main` push/manual runs can release; pull requests and forks cannot publish.

| Commit | Release | Example from 1.2.3 |
| --- | --- | --- |
| `fix: ...` | patch | 1.2.4 |
| `feat: ...` | minor | 1.3.0 |
| `feat!: ...` or a Conventional Commit with `BREAKING CHANGE: ...` | major | 2.0.0 |
| `perf: ...`, `revert: ...` | patch | 1.2.4 |
| `docs: ...`, `ci: ...`, `chore: ...`, `style: ...`, `test: ...` | none | no release |

Scopes work (`fix(auth): ...`). The highest change type across commits since the latest reachable published GitHub release wins. Minor releases reset the patch number; major releases reset minor and patch numbers. The initial `0.1.0-beta.1` baseline is normalized first: a fix becomes `0.1.1`, a feature `0.2.0`, and a breaking change `1.0.0`.

Use Conventional Commit PR titles and squash-merge using that title. Direct pushes must use conventional messages as well. Ordinary GitHub merge commits are allowed, but the individual changes still need meaningful commit types for release classification.

## Release sequence

After CI passes:

1. Ignore superseded runs if `main` already advanced; the newer run covers outstanding changes.
2. Compute a stable version, reject registry conflicts/downgrades, update `package.json` and `CHANGELOG.md`, and recheck the generated version.
3. Commit `chore(release): VERSION [skip ci]`, create its annotated tag, and atomically push the version commit and tag. No force-pushes; a racing main update rejects both before publication.
4. Create a draft GitHub release and pack the exact tagged source.
5. Publish to npm's `latest` channel using OIDC and verify the registry tarball checksum.
6. Attach the npm tarball, then expose the GitHub release.

Release-bot commits do not recurse: they use `GITHUB_TOKEN`, whose pushes do not trigger another push workflow, plus `[skip ci]`. Main CI/release runs are serialized; stale PR checks can be canceled. A failed publication keeps an unfinished tag/draft for explicit recovery rather than silently skipping or overwriting it.

## One-time activation

1. Commit and push the workflow. A classic GitHub token needs the `workflow` scope to update workflow files. If needed, run `gh auth refresh --hostname github.com --scopes workflow` in your own terminal and approve it yourself.
2. On npmjs.com, open **opencode-training-wheels → Settings → Trusted publishing** and add GitHub Actions:
   - Owner: `AshhKetchup`
   - Repository: `Training-Wheels-Protocol`
   - Workflow filename: `ci-cd.yml` (filename only, not a path)
   - Allow direct **npm publish**, not only staged publishing.
3. Allow the Actions release job to write repository contents, and ensure main-branch rules permit the release bot's fast-forward version commit. Otherwise the atomic push fails safely. Do not disable protections broadly; grant only the required bot exception or use a suitably scoped GitHub App.
4. Optionally make **Lint, format, types, and tests** a required branch check.

No `NPM_TOKEN` secret is needed. The workflow uses GitHub-hosted runners, Node 24, npm 11, and job-scoped `id-token: write`. npm automatically creates provenance for this public package/repository. Newly configured npm trusted publishers must complete their first successful publication within two days; configure it when ready to release.

The old `release/publish.yml` template has been removed to prevent duplicate publishing. If you previously configured npm to trust `publish.yml`, replace that configuration with `ci-cd.yml`.

## Recover a partial release

In **Actions → CI and Release → Run workflow**, select `main` and enter an existing stable tag in `retry_tag`, for example `v0.1.1`.

The release job checks out that immutable tag, verifies tag/package versions, reruns checks, and resumes publishing. An already-published npm version is reused only when its checksum matches; an existing GitHub asset is retained only when its digest matches. Conflicts fail rather than overwrite public artifacts. An unfinished tag must be recovered before a new version can be created.

For a read-only plan of committed history locally:

```sh
git fetch origin --tags
bun run release:plan
```

`release:ci` deliberately refuses to publish outside trusted GitHub Actions runs on the upstream `main` branch.

Sources:
- https://docs.npmjs.com/trusted-publishers/
- https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow
- https://biomejs.dev/guides/getting-started/
