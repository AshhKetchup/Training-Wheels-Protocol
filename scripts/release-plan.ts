import semver from "semver";

export type Bump = "patch" | "minor" | "major";
export interface ReleaseCommit {
  hash: string;
  message: string;
}
export interface ReleasePlan {
  version: string;
  tag: string;
  bump: Bump;
  notes: string;
}

const priority: Record<Bump, number> = { patch: 1, minor: 2, major: 3 };

export function commitBump(message: string): Bump | null {
  const [subject = ""] = message.split("\n");
  const match = /^([a-z][a-z0-9-]*)(?:\([^\r\n()]+\))?(!)?:\s+\S/.exec(subject);
  if (!match) return null;
  if (match[2] || /^BREAKING[ -]CHANGE:\s*\S/m.test(message)) return "major";
  if (match[1] === "feat") return "minor";
  if (match[1] === "fix" || match[1] === "perf" || match[1] === "revert") return "patch";
  return null;
}

export function parseGitLog(output: string): ReleaseCommit[] {
  const fields = output.split("\0");
  const commits: ReleaseCommit[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const hash = fields[index]!.trim();
    if (!/^[a-f0-9]{40,64}$/.test(hash)) throw new Error("Invalid commit hash in git history.");
    commits.push({ hash, message: fields[index + 1]!.trim() });
  }
  return commits;
}

export function planRelease(
  baseVersion: string,
  commits: readonly ReleaseCommit[],
  repository: string,
): ReleasePlan | null {
  const base = semver.parse(baseVersion.replace(/^v/, ""));
  if (!base) throw new Error(`Invalid release baseline: ${baseVersion}`);
  const changes = commits
    .map((commit) => ({ ...commit, bump: commitBump(commit.message) }))
    .filter((commit) => commit.bump !== null);
  if (!changes.length) return null;
  const bump = changes.reduce<Bump>(
    (highest, change) => (priority[change.bump!] > priority[highest] ? change.bump! : highest),
    "patch",
  );
  // A beta baseline is normalized before incrementing, so a fix to 0.1.0-beta.1 becomes 0.1.1.
  const version = semver.inc(`${base.major}.${base.minor}.${base.patch}`, bump)!;
  const tag = `v${version}`;
  const groups: string[] = [];
  for (const [kind, heading] of [
    ["major", "Breaking changes"],
    ["minor", "Features"],
    ["patch", "Fixes and improvements"],
  ] as const) {
    const items = changes
      .filter((change) => change.bump === kind)
      .map((change) => {
        const subject = change.message.split("\n")[0]!.replace(/[\r\n]/g, " ");
        return `- ${subject} ([${change.hash.slice(0, 7)}](https://github.com/${repository}/commit/${change.hash}))`;
      });
    if (items.length) groups.push(`### ${heading}\n\n${items.join("\n")}`);
  }
  return { version, tag, bump, notes: `## ${tag}\n\n${groups.join("\n\n")}\n` };
}

export function stableRetryTag(value: string): string {
  if (!/^v\d+\.\d+\.\d+$/.test(value) || !semver.valid(value.slice(1)))
    throw new Error("retry_tag must be an existing stable release tag, such as v0.1.1.");
  return value;
}

export function prependChangelog(content: string, plan: ReleasePlan): string {
  if (new RegExp(`^## ${plan.tag.replaceAll(".", "\\.")}(?:\\s|$)`, "m").test(content))
    return content;
  const body = content.replace(/^# Changelog\s*/, "").trim();
  return `# Changelog\n\n${plan.notes.trim()}\n${body ? `\n${body}\n` : ""}`;
}
