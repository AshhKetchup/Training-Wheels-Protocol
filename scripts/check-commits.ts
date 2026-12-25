import { parseGitLog } from "./release-plan.js";

export function validCommitMessage(message: string): boolean {
  return (
    /^[a-z][a-z0-9-]*(?:\([^\r\n()]+\))?!?:\s+\S/.test(message) ||
    /^Merge (?:pull request|branch|remote-tracking branch)\b/.test(message)
  );
}

if (import.meta.main) {
  if (process.env.CI_EVENT === "pull_request") {
    if (!validCommitMessage(process.env.PR_TITLE ?? ""))
      throw new Error(
        "Use a Conventional Commit PR title: fix:, feat:, or feat!: (docs:/ci:/chore: for non-release changes).",
      );
  } else if (process.env.CI_EVENT === "push") {
    const before = process.env.BEFORE_SHA ?? "";
    if (!/^[a-f0-9]{40,64}$/.test(before)) throw new Error("Missing push baseline SHA.");
    const command = [
      "git",
      "log",
      ...(/^0+$/.test(before) ? ["-1", "HEAD"] : [`${before}..HEAD`]),
      "--format=%H%x00%B%x00",
    ];
    const proc = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(stderr);
    const invalid = parseGitLog(stdout).filter((commit) => !validCommitMessage(commit.message));
    if (invalid.length)
      throw new Error(
        `Use Conventional Commit messages for predictable releases:\n${invalid.map((commit) => `${commit.hash.slice(0, 7)} ${commit.message.split("\n")[0]}`).join("\n")}`,
      );
  }
}
