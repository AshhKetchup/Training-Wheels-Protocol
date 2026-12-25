# Distribution status

## Available

- **GitHub:** https://github.com/AshhKetchup/Training-Wheels-Protocol/releases/tag/v0.1.0-beta.1
- Release tag: `v0.1.0-beta.1`, targeting commit `c57e2b5382a4019f942cdbaa43bae28b19223d08`.
- Tested npm-format tarball attached to the GitHub release.
- MIT license and concise README published on `main`.
- **npm:** `opencode-training-wheels@0.1.0-beta.1` is publicly verified with `beta` and `latest` dist-tags.

## Pending

- **opencode.cafe:** submission text is ready in `release/COMMUNITY.md`. The page was opened in Chrome, but JavaScript-from-Apple-Events and native accessibility access were denied, so no form was submitted. Complete browser sign-in and grant the required automation permission, or submit the prepared text manually at https://opencode.cafe/submit. Moderator approval is required.
- **awesome-opencode:** the YAML draft is ready, but the repository had 0 stars and was younger than 30 days at preparation time. Wait until the directory's 25-star and 30-day requirements are satisfied; no ineligible PR was submitted.
- **Automated npm releases:** `.github/workflows/ci-cd.yml` implements main PR/push CI and stable releases after successful main CI. Configure npm trusted publishing for `ci-cd.yml` before the first release-producing change. See `release/CI-CD.md`. The existing unrelated `pages.yml` was not modified.

## Verification

- TypeScript typecheck passed.
- Biome checks, typechecking, all 129 tests, release planning, and the packed production-install smoke check passed locally for the CI/CD setup.
- Actual tarball file allowlist, license, exports, and TSX configuration checked.
- Clean production npm install and packed server/TUI/RPC imports passed.
- Full interactive cmux operation was not tested as part of the package smoke check.
