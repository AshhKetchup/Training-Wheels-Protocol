import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { runRelease, type Execute, type Registry } from "../scripts/release-ci.js";

const sha = (value: string) => createHash("sha1").update(value).digest("hex");
const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "AshhKetchup/Training-Wheels-Protocol",
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
};

describe("CI release orchestration", () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "training-wheels-release-test-"));
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "opencode-training-wheels",
        version: "0.1.0-beta.1",
        publishConfig: { tag: "beta" },
      }),
    );
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function fixture() {
    const calls: string[][] = [];
    const tags = ["v0.1.0-beta.1"];
    const releases = new Map<
      string,
      { isDraft: boolean; assets: Array<{ name: string; digest: string }> }
    >([["v0.1.0-beta.1", { isDraft: false, assets: [] }]]);
    const registry: Registry = { versions: {} };
    const state = {
      head: "b".repeat(40),
      remote: "b".repeat(40),
      message: "fix: repair validation",
      failPush: false,
      failPublish: false,
      failUpload: false,
    };
    const execute: Execute = async (command) => {
      calls.push(command);
      const [binary, action] = command;
      if (binary === "git" && action === "status") return { stdout: "", exitCode: 0 };
      if (binary === "git" && action === "rev-parse") return { stdout: state.head, exitCode: 0 };
      if (binary === "git" && action === "tag" && command.includes("--merged"))
        return { stdout: tags.join("\n"), exitCode: 0 };
      if (binary === "git" && action === "log")
        return { stdout: `${"a".repeat(40)}\0${state.message}\0\n`, exitCode: 0 };
      if (binary === "git" && action === "ls-remote")
        return { stdout: `${state.remote}\trefs/heads/main`, exitCode: 0 };
      if (binary === "git" && action === "commit") state.head = "c".repeat(40);
      if (binary === "git" && action === "tag" && command[2] === "-a") tags.push(command[3]!);
      if (binary === "git" && action === "push") {
        if (state.failPush) return { stdout: "main advanced; rejected", exitCode: 1 };
        state.remote = state.head;
      }
      if (binary === "gh" && action === "release") {
        const tag = command[3]!;
        if (command[2] === "list")
          return {
            stdout: JSON.stringify(
              [...releases].map(([tagName, data]) => ({ tagName, isDraft: data.isDraft })),
            ),
            exitCode: 0,
          };
        if (command[2] === "view") {
          const release = releases.get(tag);
          return release
            ? { stdout: JSON.stringify(release), exitCode: 0 }
            : { stdout: "release not found", exitCode: 1 };
        }
        if (command[2] === "create") releases.set(tag, { isDraft: true, assets: [] });
        if (command[2] === "upload") {
          if (state.failUpload) return { stdout: "temporary upload failure", exitCode: 1 };
          const file = command[4]!;
          releases.get(tag)!.assets.push({
            name: path.basename(file),
            digest: `sha256:${createHash("sha256")
              .update(await fs.readFile(file))
              .digest("hex")}`,
          });
        }
        if (command[2] === "edit") releases.get(tag)!.isDraft = false;
      }
      if (binary === "npm" && action === "pack") {
        const manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
        const filename = `opencode-training-wheels-${manifest.version}.tgz`;
        const content = `artifact for ${manifest.version}`;
        await fs.writeFile(path.join(root, "dist", "release", filename), content);
        return { stdout: JSON.stringify([{ filename, shasum: sha(content) }]), exitCode: 0 };
      }
      if (binary === "npm" && action === "publish") {
        if (state.failPublish) return { stdout: "OIDC authentication failed", exitCode: 1 };
        const manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
        registry.versions[manifest.version] = {
          dist: { shasum: sha(`artifact for ${manifest.version}`) },
        };
      }
      return { stdout: "", exitCode: 0 };
    };
    return {
      calls,
      tags,
      releases,
      registry,
      state,
      execute,
      options: { root, publish: true, env, execute, registry: async () => registry },
    };
  }

  test("creates version commit/tag before publishing and exposes a GitHub release only after npm verification", async () => {
    const f = fixture();
    expect(await runRelease(f.options)).toEqual({ released: "v0.1.1" });
    const manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    expect(manifest.version).toBe("0.1.1");
    expect(manifest.publishConfig.tag).toBe("latest");
    expect(await fs.readFile(path.join(root, "CHANGELOG.md"), "utf8")).toContain(
      "repair validation",
    );
    const push = f.calls.findIndex((call) => call[0] === "git" && call[1] === "push");
    const publish = f.calls.findIndex((call) => call[0] === "npm" && call[1] === "publish");
    const edit = f.calls.findIndex((call) => call[0] === "gh" && call[2] === "edit");
    expect(push).toBeLessThan(publish);
    expect(publish).toBeLessThan(edit);
    expect(f.calls[push]).toContain("--atomic");
    expect(f.calls.some((call) => call.includes("--force"))).toBe(false);
    expect(f.releases.get("v0.1.1")!.isDraft).toBe(false);
  });
  test("never publishes for PRs, forks, local runs, or non-main refs", async () => {
    for (const override of [
      { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_REPOSITORY: "fork/repo" },
      { GITHUB_ACTIONS: "false" },
      { GITHUB_REF: "refs/heads/feature" },
    ]) {
      const f = fixture();
      await expect(runRelease({ ...f.options, env: { ...env, ...override } })).rejects.toThrow();
      expect(f.calls).toHaveLength(0);
    }
  });
  test("dry-run and docs-only histories do not change files or publish", async () => {
    const f = fixture();
    expect((await runRelease({ ...f.options, publish: false })).plan!.version).toBe("0.1.1");
    expect(JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")).version).toBe(
      "0.1.0-beta.1",
    );
    expect(f.calls.some((call) => call[1] === "publish" || call[1] === "commit")).toBe(false);
    f.state.message = "docs: improve README";
    expect((await runRelease(f.options)).skipped).toContain("No fix");
  });
  test("skips superseded jobs and aborts a racing atomic push before public publishing", async () => {
    const f = fixture();
    f.state.remote = "d".repeat(40);
    expect((await runRelease(f.options)).skipped).toContain("superseded");
    expect(f.calls.some((call) => call[1] === "publish" || call[1] === "commit")).toBe(false);
    f.state.remote = f.state.head;
    f.state.failPush = true;
    await expect(runRelease(f.options)).rejects.toThrow(/rejected/);
    expect(f.calls.some((call) => call[0] === "npm" && call[1] === "publish")).toBe(false);
  });
  test("keeps a failed npm publication as a draft and recovers without another version bump", async () => {
    const f = fixture();
    f.state.failPublish = true;
    await expect(runRelease(f.options)).rejects.toThrow(/authentication failed/);
    expect(f.releases.get("v0.1.1")!.isDraft).toBe(true);
    expect(f.tags).toContain("v0.1.1");
    await expect(runRelease(f.options)).rejects.toThrow(/Unfinished release/);
    const commits = f.calls.filter((call) => call[0] === "git" && call[1] === "commit").length;
    f.state.failPublish = false;
    expect(
      await runRelease({
        ...f.options,
        retryTag: "v0.1.1",
        env: { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" },
      }),
    ).toEqual({ released: "v0.1.1" });
    expect(f.calls.filter((call) => call[0] === "git" && call[1] === "commit")).toHaveLength(
      commits,
    );
  });
  test("retry after an asset failure verifies the existing npm tarball instead of republishing", async () => {
    const f = fixture();
    f.state.failUpload = true;
    await expect(runRelease(f.options)).rejects.toThrow(/upload failure/);
    const published = f.calls.filter((call) => call[0] === "npm" && call[1] === "publish").length;
    f.state.failUpload = false;
    expect(
      await runRelease({
        ...f.options,
        retryTag: "v0.1.1",
        env: { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" },
      }),
    ).toEqual({ released: "v0.1.1" });
    expect(f.calls.filter((call) => call[0] === "npm" && call[1] === "publish")).toHaveLength(
      published,
    );
  });
  test("refuses conflicting immutable npm versions and will not publish a GitHub release", async () => {
    const f = fixture();
    f.registry.versions["0.1.1"] = { dist: { shasum: "different artifact" } };
    await expect(runRelease(f.options)).rejects.toThrow(/immutable/);
    expect(f.releases.get("v0.1.1")).toBeUndefined();
    expect(f.calls.some((call) => call[0] === "npm" && call[1] === "publish")).toBe(false);
  });

  test("does not confuse successful command stderr with JSON stdout", async () => {
    const f = fixture();
    const execute: Execute = async (command) => {
      const result = await f.execute(command);
      if (command[0] === "npm" && command[1] === "pack")
        return { ...result, stderr: "npm notice package contents" };
      if (result.exitCode !== 0) return { ...result, stdout: "", stderr: result.stdout };
      return result;
    };
    expect(await runRelease({ ...f.options, execute })).toEqual({ released: "v0.1.1" });
  });

  test("registry downgrades fail before any version commit or tag is created", async () => {
    const f = fixture();
    f.registry.versions["2.0.0"] = { dist: { shasum: "newer version" } };
    await expect(runRelease(f.options)).rejects.toThrow(/downgrade/);
    expect(f.calls.some((call) => call[0] === "git" && ["commit", "push"].includes(call[1]!))).toBe(
      false,
    );
    expect(JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")).version).toBe(
      "0.1.0-beta.1",
    );
  });

  test("recovery will not overwrite an existing mismatched GitHub asset", async () => {
    const f = fixture();
    await runRelease(f.options);
    f.releases.get("v0.1.1")!.assets[0]!.digest = "sha256:unrelated-user-asset";
    const uploads = f.calls.filter((call) => call[0] === "gh" && call[2] === "upload").length;
    await expect(
      runRelease({
        ...f.options,
        retryTag: "v0.1.1",
        env: { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" },
      }),
    ).rejects.toThrow(/not be overwritten/);
    expect(f.calls.filter((call) => call[0] === "gh" && call[2] === "upload")).toHaveLength(
      uploads,
    );
  });
});
