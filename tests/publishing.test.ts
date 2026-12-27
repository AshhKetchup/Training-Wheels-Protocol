import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import semver from "semver";

const read = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

describe("public package distribution", () => {
  test("declares a licensed public package with the correct repository and complete source exports", () => {
    const manifest = JSON.parse(read("package.json"));
    expect(manifest.private).not.toBe(true);
    expect(semver.valid(manifest.version)).toBe(manifest.version);
    expect(manifest.license).toBe("MIT");
    expect(manifest.description).toContain("OpenCode V2");
    expect(manifest.repository.url).toBe(
      "git+https://github.com/AshhKetchup/Training-Wheels-Protocol.git",
    );
    expect(manifest.publishConfig).toEqual({
      access: "public",
      registry: "https://registry.npmjs.org/",
      tag: semver.prerelease(manifest.version) ? "beta" : "latest",
    });
    expect(Object.keys(manifest.exports)).toEqual([".", "./tui", "./rpc"]);
    expect(manifest.files).toContain("tsconfig.json");
    expect(read("LICENSE")).toContain("MIT License");
    expect(read("README.md")).not.toContain("/Users/I764547");
    const readme = read("README.md");
    expect(readme).toContain("> AI should help you become a better developer");
    expect(readme).toContain("## Prerequisites");
    expect(readme).toContain("## How to Use");
    expect(readme).toContain("## How to Contribute");
    expect(readme.split("\n").length).toBeLessThan(80);
  });

  test("community listing draft explicitly targets V2 and matches current contribution format", () => {
    const entry = Bun.YAML.parse(read("release/awesome-opencode.yaml")) as Record<string, string>;
    expect(entry.repo).toBe("https://github.com/AshhKetchup/Training-Wheels-Protocol");
    expect(entry.description).toContain("OpenCode V2 only");
    expect(entry.min_version).toBe("2.2.7");
    expect(entry.tagline.length).toBeLessThanOrEqual(120);
    expect(read("release/COMMUNITY.md")).toContain("25 stars");
    expect(read("release/COMMUNITY.md")).toContain("moderator approval");
  });

  test("CI/CD runs on main PRs/pushes and releases only after CI with scoped OIDC permissions", () => {
    const source = read(".github/workflows/ci-cd.yml");
    const workflow = Bun.YAML.parse(source) as any;
    expect(workflow.on.pull_request.branches).toEqual(["main"]);
    expect(workflow.on.push.branches).toEqual(["main"]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.release.permissions["id-token"]).toBe("write");
    expect(workflow.jobs.release.permissions.contents).toBe("write");
    expect(workflow.jobs.release.needs).toBe("ci");
    expect(workflow.jobs.release.if).toContain("github.event_name != 'pull_request'");
    const commands = workflow.jobs.ci.steps.map((step: any) => step.run);
    for (const command of [
      "bun run lint",
      "bun run format:check",
      "bun run typecheck",
      "bun test",
      "bun run test:package",
    ])
      expect(commands).toContain(command);
    expect(workflow.jobs.release.steps.some((step: any) => step.run === "bun run release:ci")).toBe(
      true,
    );
    expect(source).not.toContain("secrets.NPM_TOKEN");
    expect(read("release/NOTES.md")).toContain("#v0.1.0-beta.1");
  });
});
