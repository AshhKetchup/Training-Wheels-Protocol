import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import semver from "semver";
import {
  parseGitLog,
  planRelease,
  prependChangelog,
  stableRetryTag,
  type ReleasePlan,
} from "./release-plan.js";

interface CommandResult {
  stdout: string;
  stderr?: string;
  exitCode: number;
}
export type Execute = (command: string[]) => Promise<CommandResult>;
export interface Registry {
  versions: Record<string, { dist: { shasum: string } }>;
}
interface GithubRelease {
  tagName: string;
  isDraft: boolean;
}
interface ReleaseDetails {
  isDraft: boolean;
  assets: Array<{ name: string; digest?: string }>;
}
export interface ReleaseOptions {
  root: string;
  publish: boolean;
  retryTag?: string;
  env?: Record<string, string | undefined>;
  execute: Execute;
  registry: (name: string) => Promise<Registry>;
}

export async function runRelease(
  options: ReleaseOptions,
): Promise<{ released?: string; skipped?: string; plan?: ReleasePlan }> {
  const { root, execute, registry, publish } = options;
  const env = options.env ?? process.env;
  const repository = "AshhKetchup/Training-Wheels-Protocol";
  const output = (result: CommandResult) =>
    `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`;
  const run = async (command: string[]) => {
    const result = await execute(command);
    if (result.exitCode !== 0)
      throw new Error(`${command.join(" ")} failed (${result.exitCode})\n${output(result)}`);
    return result.stdout.trim();
  };
  if (publish) {
    assert.equal(env.GITHUB_ACTIONS, "true", "Publishing is allowed only in GitHub Actions.");
    assert.equal(env.GITHUB_REPOSITORY, repository, "Forks cannot publish this package.");
    assert.equal(env.GITHUB_REF, "refs/heads/main", "Release only from main.");
    assert(
      ["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME ?? ""),
      "PRs cannot publish.",
    );
  }
  const status = await run(["git", "status", "--porcelain", "--untracked-files=no"]);
  if (status && publish) throw new Error("Release requires a clean tracked working tree.");
  const head = await run(["git", "rev-parse", "HEAD"]);
  const tags = (await run(["git", "tag", "--merged", "HEAD", "--list", "v*"]))
    .split("\n")
    .filter((tag) => semver.valid(tag.replace(/^v/, "")));
  const releases = JSON.parse(
    await run([
      "gh",
      "release",
      "list",
      "--repo",
      repository,
      "--limit",
      "100",
      "--json",
      "tagName,isDraft",
    ]),
  ) as GithubRelease[];
  const publishedTags = releases
    .filter((release) => !release.isDraft && tags.includes(release.tagName))
    .map((release) => release.tagName)
    .sort((a, b) => semver.rcompare(a.slice(1), b.slice(1)));
  const lastTag = publishedTags[0];
  let manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  let plan: ReleasePlan | null;
  const retryTag = options.retryTag ? stableRetryTag(options.retryTag) : undefined;
  if (publish && retryTag)
    assert.equal(
      env.GITHUB_EVENT_NAME,
      "workflow_dispatch",
      "Retry releases through workflow_dispatch.",
    );
  if (retryTag) {
    await run(["git", "rev-parse", "--verify", `${retryTag}^{commit}`]);
    if (!publish)
      return { skipped: `Retry ${retryTag} requires an Actions run with publishing enabled.` };
    await run(["git", "switch", "--detach", retryTag]);
    manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    assert.equal(manifest.version, retryTag.slice(1), "Tag and package versions must match.");
    const details = await execute([
      "gh",
      "release",
      "view",
      retryTag,
      "--repo",
      repository,
      "--json",
      "isDraft,assets",
    ]);
    if (details.exitCode !== 0 && !/not found/i.test(output(details)))
      throw new Error(output(details));
    plan = {
      version: manifest.version,
      tag: retryTag,
      bump: "patch",
      notes: `## ${retryTag}\n\nRecovered release from its immutable Git tag.\n`,
    };
  } else {
    const pending = tags.find(
      (tag) =>
        !tag.includes("-") &&
        !publishedTags.includes(tag) &&
        (!lastTag || semver.gt(tag.slice(1), lastTag.slice(1))),
    );
    if (pending)
      throw new Error(
        `Unfinished release ${pending}. Retry it using workflow_dispatch with retry_tag=${pending} before creating another release.`,
      );
    const history = await run([
      "git",
      "log",
      ...(lastTag ? [`${lastTag}..HEAD`] : ["HEAD"]),
      "--format=%H%x00%B%x00",
    ]);
    plan = planRelease(lastTag ?? manifest.version, parseGitLog(history), repository);
    if (!plan)
      return {
        skipped:
          "No fix, feature, performance, revert, or breaking-change commits since the last release.",
      };
  }
  if (!publish) return { plan };

  if (!retryTag) {
    const remoteHead = (await run(["git", "ls-remote", "origin", "refs/heads/main"])).split(
      /\s+/,
    )[0];
    if (remoteHead !== head)
      return {
        skipped:
          "A newer main commit superseded this run; its CI will release all outstanding changes.",
      };
    const preflight = await registry(manifest.name);
    if (preflight.versions[plan.version])
      throw new Error(
        "Proposed npm version already exists without a published matching GitHub release; immutable versions cannot be overwritten. Recover its existing tag instead.",
      );
    const latestStable = Object.keys(preflight.versions)
      .filter((version) => semver.valid(version) && !semver.prerelease(version))
      .sort(semver.rcompare)[0];
    if (latestStable && semver.lt(plan.version, latestStable))
      throw new Error(
        "Refusing to downgrade npm's latest release; registry and GitHub history must be reconciled.",
      );
    manifest.version = plan.version;
    manifest.publishConfig = { ...manifest.publishConfig, tag: "latest" };
    await fs.writeFile(path.join(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    let changelog = "";
    try {
      changelog = await fs.readFile(path.join(root, "CHANGELOG.md"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await fs.writeFile(path.join(root, "CHANGELOG.md"), prependChangelog(changelog, plan));
    await run(["bun", "run", "format"]);
    await run(["bun", "run", "check"]);
    await run(["bun", "run", "typecheck"]);
    await run(["bun", "test"]);
    await run(["bun", "run", "test:package"]);
    await run(["git", "config", "user.name", "github-actions[bot]"]);
    await run([
      "git",
      "config",
      "user.email",
      "41898282+github-actions[bot]@users.noreply.github.com",
    ]);
    await run(["git", "add", "package.json", "CHANGELOG.md"]);
    await run(["git", "commit", "-m", `chore(release): ${plan.version} [skip ci]`]);
    await run(["git", "tag", "-a", plan.tag, "-m", `Release ${plan.version}`]);
    // A racing human push rejects both updates atomically, before any public publication.
    await run([
      "git",
      "push",
      "--atomic",
      "origin",
      "HEAD:refs/heads/main",
      `refs/tags/${plan.tag}`,
    ]);
  } else {
    await run(["bun", "run", "check"]);
    await run(["bun", "run", "typecheck"]);
    await run(["bun", "test"]);
    await run(["bun", "run", "test:package"]);
  }

  const directory = path.join(root, "dist", "release");
  await fs.mkdir(directory, { recursive: true });
  const notes = path.join(directory, "notes.md");
  await fs.writeFile(notes, plan.notes);
  const existingRelease = await execute([
    "gh",
    "release",
    "view",
    plan.tag,
    "--repo",
    repository,
    "--json",
    "isDraft,assets",
  ]);
  if (existingRelease.exitCode !== 0) {
    if (!/not found/i.test(output(existingRelease))) throw new Error(output(existingRelease));
    await run([
      "gh",
      "release",
      "create",
      plan.tag,
      "--repo",
      repository,
      "--verify-tag",
      "--draft",
      "--title",
      `OpenCode Training Wheels ${plan.version}`,
      "--notes-file",
      notes,
    ]);
  }
  const packed = JSON.parse(
    await run(["npm", "pack", "--json", "--ignore-scripts", "--pack-destination", directory]),
  ) as Array<{ filename: string; shasum: string }>;
  assert.equal(packed.length, 1);
  const artifact = packed[0]!;
  assert.equal(path.basename(artifact.filename), artifact.filename);
  const archive = path.join(directory, artifact.filename);
  const before = await registry(manifest.name);
  const existingVersion = before.versions[plan.version];
  if (existingVersion) {
    assert.equal(
      existingVersion.dist.shasum,
      artifact.shasum,
      "Published npm version differs from this tag; immutable versions cannot be overwritten.",
    );
  } else {
    const latestStable = Object.keys(before.versions)
      .filter((version) => semver.valid(version) && !semver.prerelease(version))
      .sort(semver.rcompare)[0];
    if (latestStable && semver.lt(plan.version, latestStable))
      throw new Error("Refusing to downgrade npm's latest release.");
    await run([
      "npm",
      "publish",
      archive,
      "--ignore-scripts",
      "--access",
      "public",
      "--tag",
      "latest",
    ]);
    let verified = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const after = await registry(manifest.name);
      const published = after.versions[plan.version];
      if (published) {
        assert.equal(
          published.dist.shasum,
          artifact.shasum,
          "npm returned a conflicting immutable package.",
        );
        verified = true;
        break;
      }
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    assert(verified, "npm publication could not be verified; retry this tag.");
  }
  const details = JSON.parse(
    await run([
      "gh",
      "release",
      "view",
      plan.tag,
      "--repo",
      repository,
      "--json",
      "isDraft,assets",
    ]),
  ) as ReleaseDetails;
  const asset = details.assets.find((asset) => asset.name === artifact.filename);
  if (asset) {
    const digest = `sha256:${createHash("sha256")
      .update(await fs.readFile(archive))
      .digest("hex")}`;
    assert.equal(
      asset.digest,
      digest,
      "Existing GitHub asset differs; it will not be overwritten.",
    );
  } else {
    await run(["gh", "release", "upload", plan.tag, archive, "--repo", repository]);
  }
  if (details.isDraft)
    await run([
      "gh",
      "release",
      "edit",
      plan.tag,
      "--repo",
      repository,
      "--draft=false",
      "--latest",
    ]);
  return { released: plan.tag };
}

async function publicRegistry(name: string): Promise<Registry> {
  const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return { versions: {} };
  if (!response.ok) throw new Error(`npm registry returned ${response.status}`);
  return (await response.json()) as Registry;
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "..");
  const execute: Execute = async (command) => {
    console.log(`Release: ${command.join(" ")}`);
    const proc = Bun.spawn(command, { cwd: root, stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill("SIGKILL"), 180_000);
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (stderr) console.error(stderr.trim());
      return { stdout, stderr, exitCode };
    } finally {
      clearTimeout(timer);
    }
  };
  const result = await runRelease({
    root,
    publish: process.argv.includes("--publish"),
    retryTag: process.env.RETRY_TAG || undefined,
    execute,
    registry: publicRegistry,
  });
  console.log(JSON.stringify(result, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY)
    await fs.appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      result.released
        ? `Released **${result.released}** to npm and GitHub.\n`
        : `${result.skipped ?? result.plan?.notes}\n`,
    );
}
