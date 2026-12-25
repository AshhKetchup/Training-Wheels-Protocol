import { describe, expect, test } from "bun:test";
import { validCommitMessage } from "../scripts/check-commits.js";

describe("release commit convention", () => {
  test("accepts scoped, breaking, non-release, and GitHub merge messages", () => {
    for (const message of [
      "fix: bug",
      "feat(auth): logout",
      "feat!: new API",
      "fix(auth)!: new API",
      "docs: guide",
      "ci: build",
      "chore(release): 1.2.3 [skip ci]",
      "Merge pull request #5 from owner/branch",
      "Merge branch 'main' into feature",
    ])
      expect(validCommitMessage(message)).toBe(true);
  });
  test("rejects messages that cannot determine a release type", () => {
    for (const message of [
      "",
      "add a feature",
      "feat:",
      "fix() : bug",
      "Merge unknown",
      "feat\n: surprise",
    ])
      expect(validCommitMessage(message)).toBe(false);
  });
});
