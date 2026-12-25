import { describe, expect, test } from "bun:test";
import {
  commitBump,
  parseGitLog,
  planRelease,
  prependChangelog,
  stableRetryTag,
} from "../scripts/release-plan.js";

const commit = (message: string) => ({ hash: "a".repeat(40), message });

describe("Conventional Commit versioning", () => {
  test.each([
    ["fix: repair validation", "patch"],
    ["fix(auth): handle null", "patch"],
    ["perf: reduce allocations", "patch"],
    ["revert: undo regression", "patch"],
    ["feat: add hints", "minor"],
    ["feat(auth): add logout", "minor"],
    ["feat!: change tool API", "major"],
    ["fix(auth)!: remove compatibility", "major"],
    ["chore!: replace public API", "major"],
    ["feat: migrate\n\nBREAKING CHANGE: old API removed", "major"],
    ["fix: migrate\n\nBREAKING-CHANGE: old API removed", "major"],
    ["docs: improve guide", null],
    ["chore(release): 0.1.1 [skip ci]", null],
    ["ci: add workflow", null],
    ["Merge pull request #5", null],
    ["ordinary message", null],
  ] as const)("classifies %s", (message, expected) => {
    expect(commitBump(message)).toBe(expected);
  });

  test.each([
    ["1.2.3", "fix: bug", "1.2.4"],
    ["1.2.3", "feat: feature", "1.3.0"],
    ["1.2.3", "feat!: breaking API", "2.0.0"],
    ["0.1.0-beta.1", "fix: bug", "0.1.1"],
    ["0.1.0-beta.1", "feat: feature", "0.2.0"],
    ["0.1.0-beta.1", "feat!: breaking API", "1.0.0"],
  ])("bumps %s for %s", (base, message, version) => {
    const plan = planRelease(base, [commit(message)], "owner/repo")!;
    expect(plan.version).toBe(version);
    expect(plan.tag).toBe(`v${version}`);
    expect(plan.notes).toContain("https://github.com/owner/repo/commit/");
  });

  test("uses the highest bump across all unreleased commits", () => {
    const plan = planRelease(
      "1.2.3",
      [commit("fix: bug"), commit("feat: feature"), commit("feat!: API")],
      "owner/repo",
    )!;
    expect(plan.version).toBe("2.0.0");
    expect(plan.notes).toContain("Breaking changes");
    expect(plan.notes).toContain("Features");
    expect(plan.notes).toContain("Fixes and improvements");
  });
  test("skips non-release commits rather than publishing gratuitous versions", () => {
    expect(
      planRelease("0.1.0", [commit("docs: guide"), commit("ci: build")], "owner/repo"),
    ).toBeNull();
    expect(planRelease("0.1.0", [], "owner/repo")).toBeNull();
    expect(() => planRelease("invalid", [commit("fix: bug")], "owner/repo")).toThrow();
  });
  test("parses multiline git commit messages without losing breaking footers", () => {
    const raw = `${"a".repeat(40)}\0feat: API\n\nBREAKING CHANGE: old API removed\n\0\n${"b".repeat(40)}\0fix: error\n\0\n`;
    const commits = parseGitLog(raw);
    expect(commits).toHaveLength(2);
    expect(commitBump(commits[0]!.message)).toBe("major");
    expect(parseGitLog("")).toEqual([]);
    expect(() => parseGitLog("not-a-sha\0fix: error\0")).toThrow();
  });
  test("only accepts exact stable tags for release recovery", () => {
    expect(stableRetryTag("v1.2.3")).toBe("v1.2.3");
    for (const tag of ["main", "v1.2.3; rm file", "v1.2.3-beta.1", "v01.2.3", "../tag"])
      expect(() => stableRetryTag(tag)).toThrow();
  });
  test("changelog generation is idempotent and preserves older entries", () => {
    const plan = planRelease("0.1.0", [commit("fix: error")], "owner/repo")!;
    const content = prependChangelog("# Changelog\n\n## v0.1.0\n\nOld notes\n", plan);
    expect(content).toContain("Old notes");
    expect(content.indexOf("v0.1.1")).toBeLessThan(content.indexOf("v0.1.0"));
    expect(prependChangelog(content, plan)).toBe(content);
  });
});
