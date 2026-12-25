# Publishing and distribution

## Verify the package

```sh
bun install --frozen-lockfile
bun run check
bun run typecheck
bun test
bun run test:package
```

The package check builds the actual npm tarball, verifies its file allowlist and TSX configuration, and imports server/TUI/RPC exports after a clean production dependency install outside this repository. It does not simulate a full interactive cmux session.

## First npm beta

The npm package `opencode-training-wheels@0.1.0-beta.1` is published, with `beta` and `latest` tags. Subsequent stable releases are handled by [CI/CD](CI-CD.md).

Authenticate in your own terminal (complete npm's browser/2FA flow; do not paste tokens into chat):

```sh
npm login
npm whoami
npm publish --dry-run
npm publish --access public --tag beta
```

Confirm the public result:

```sh
npm view opencode-training-wheels@beta version
```

Users can install the beta with:

```sh
opencode plugin add opencode-training-wheels@beta
```

OpenCode treats a non-`latest` npm tag as a manually updated target; users can run `opencode plugin update opencode-training-wheels@beta`. A GitHub `#main` target follows the branch automatically; a release tag is pinned.

## GitHub release

Commit the release files, tag the matching package version, and publish a prerelease with the npm tarball attached. The tag and package version must agree. `release/NOTES.md` is the release-note source.

## Trusted publishing for subsequent releases

Use `.github/workflows/ci-cd.yml`, not the retired `publish.yml` template. See [CI/CD activation, version rules, and recovery](CI-CD.md). Configure npm to trust GitHub owner `AshhKetchup`, repository `Training-Wheels-Protocol`, workflow filename `ci-cd.yml`, with direct npm publication allowed. No long-lived npm publishing token is required.

## Community discovery

See `release/COMMUNITY.md` for opencode.cafe submission text and awesome-opencode eligibility requirements. Creating a submission does not guarantee approval. Neither is an official OpenCode V2 package registry.

Official packaging and installation documentation:

- https://opencode.ai/docs/build/plugins
- https://opencode.ai/docs/plugins
