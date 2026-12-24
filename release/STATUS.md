# Distribution status

## Available

- **GitHub:** https://github.com/AshhKetchup/Training-Wheels-Protocol/releases/tag/v0.1.0-beta.1
- Release tag: `v0.1.0-beta.1`, targeting commit `c57e2b5382a4019f942cdbaa43bae28b19223d08`.
- Tested npm-format tarball attached to the GitHub release.
- MIT license and concise README published on `main`.

## Pending

- **npm:** `opencode-training-wheels@beta` is not yet publicly verified. Publishing was rejected with E403: npm requires 2FA-approved publishing credentials. An npm login alone did not satisfy this requirement. Complete the first publish locally using your npm account's approved publishing flow; do not share OTPs or tokens in chat. Verify success with `npm view opencode-training-wheels@beta version`.
- **opencode.cafe:** submission text is ready in `release/COMMUNITY.md`. The page was opened in Chrome, but JavaScript-from-Apple-Events and native accessibility access were denied, so no form was submitted. Complete browser sign-in and grant the required automation permission, or submit the prepared text manually at https://opencode.cafe/submit. Moderator approval is required.
- **awesome-opencode:** the YAML draft is ready, but the repository had 0 stars and was younger than 30 days at preparation time. Wait until the directory's 25-star and 30-day requirements are satisfied; no ineligible PR was submitted.
- **Automated npm releases:** `release/publish.yml` is a template, not an active workflow. Configure npm trusted publishing and authorize GitHub workflow-file updates before placing it at `.github/workflows/publish.yml`. The existing unrelated `pages.yml` was not modified or committed.

## Verification

- TypeScript typecheck passed.
- All 90 tests passed.
- Actual tarball file allowlist, license, exports, and TSX configuration checked.
- Clean production npm install and packed server/TUI/RPC imports passed.
- Full interactive cmux operation was not tested as part of the package smoke check.
