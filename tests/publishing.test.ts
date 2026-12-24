import { describe, expect, test } from "bun:test";
import fs from "node:fs";

const read = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

describe("public package distribution", () => {
  test("declares a licensed public beta with the correct repository and complete source exports", () => {
    const manifest = JSON.parse(read("package.json"));
    expect(manifest.private).not.toBe(true);
    expect(manifest.version).toBe("0.1.0-beta.1");
    expect(manifest.license).toBe("MIT");
    expect(manifest.description).toContain("OpenCode V2");
    expect(manifest.repository.url).toBe("git+https://github.com/AshhKetchup/Training-Wheels-Protocol.git");
    expect(manifest.publishConfig).toEqual({ access: "public", registry: "https://registry.npmjs.org/", tag: "beta" });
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

  test("release workflow template uses OIDC, validates its version, and does not embed publishing tokens", () => {
    const source = read("release/publish.yml");
    const workflow = Bun.YAML.parse(source) as any;
    expect(workflow.permissions["id-token"]).toBe("write");
    expect(workflow.jobs.publish["runs-on"]).toBe("ubuntu-latest");
    expect(workflow.jobs.publish.steps.some((step: any) => step.run === "bun run test:package")).toBe(true);
    expect(source).toContain("process.env.REF_NAME !== `v${version}`");
    expect(source).not.toContain("secrets.NPM_TOKEN");
    expect(read("release/NOTES.md")).toContain("#v0.1.0-beta.1");
  });
});
