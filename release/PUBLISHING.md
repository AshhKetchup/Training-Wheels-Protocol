# Publishing and distribution

## Verify the package

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run test:package
```

The package check builds the actual npm tarball, verifies its file allowlist and TSX configuration, and imports server/TUI/RPC exports after a clean production dependency install outside this repository. It does not simulate a full interactive cmux session.

## First npm beta

The npm package name is `opencode-training-wheels`. A registry lookup found no existing package at preparation time; npm makes the final availability decision when publishing.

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

After npm publication succeeds, users can install with:

```sh
opencode plugin add opencode-training-wheels@beta
```

OpenCode treats a non-`latest` npm tag as a manually updated target; users can run `opencode plugin update opencode-training-wheels@beta`. A GitHub `#main` target follows the branch automatically; a release tag is pinned.

## GitHub release

Commit the release files, tag the matching package version, and publish a prerelease with the npm tarball attached. The tag and package version must agree. `release/NOTES.md` is the release-note source.

## Trusted publishing for subsequent releases

After the first npm package exists, configure its trusted publisher on npmjs.com:

- GitHub owner: `AshhKetchup`
- Repository: `Training-Wheels-Protocol`
- Workflow filename: `publish.yml`
- Allow direct `npm publish` (new configurations may default to stage-only permissions)

Place the supplied workflow in `.github/workflows/publish.yml`. Updating workflow files through a classic GitHub token requires the `workflow` scope; the currently observed GitHub token did not include that scope. The existing `pages.yml` is unrelated and should not be overwritten.

The workflow uses GitHub-hosted runners, Node 24, npm >=11.5.1, and `id-token: write` for OIDC. No long-lived npm publishing token is required. npm generates provenance automatically for this public repository/package. A new trusted-publisher configuration must complete its first successful publish within two days; create it when ready to release.

Trusted publishing setup: https://docs.npmjs.com/trusted-publishers/

## Community discovery

See `release/COMMUNITY.md` for opencode.cafe submission text and awesome-opencode eligibility requirements. Creating a submission does not guarantee approval. Neither is an official OpenCode V2 package registry.

Official packaging and installation documentation:

- https://opencode.ai/docs/build/plugins
- https://opencode.ai/docs/plugins
