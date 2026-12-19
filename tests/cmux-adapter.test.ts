import { describe, expect, test } from "bun:test";
import { CmuxAdapter, shellQuote, type CommandRunner } from "../src/server/adapters/cmux.js";

function createFakeRunner(
  handler: (args: readonly string[]) => { stdout?: string; stderr?: string; exitCode?: number },
): { runner: CommandRunner; calls: Array<readonly string[]> } {
  const calls: Array<readonly string[]> = [];
  const runner: CommandRunner = async (_binary, args) => {
    calls.push([...args]);
    const res = handler(args);
    return {
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      exitCode: res.exitCode ?? 0,
    };
  };
  return { runner, calls };
}

describe("shellQuote", () => {
  test("quotes spaces and single quotes safely", () => {
    expect(shellQuote("/tmp/my project")).toBe("'/tmp/my project'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("/simple/path.ts")).toBe("/simple/path.ts");
  });
});

describe("CmuxAdapter", () => {
  test("anchors to caller env vars when available", async () => {
    const { runner } = createFakeRunner(() => ({
      stdout: JSON.stringify({
        caller: { workspace_ref: "workspace:1", surface_ref: "surface:10" },
        focused: { workspace_ref: "workspace:99", surface_ref: "surface:99" },
      }),
    }));

    const adapter = new CmuxAdapter({
      runner,
      env: { CMUX_WORKSPACE_ID: "WS-ENV", CMUX_SURFACE_ID: "SURF-ENV" },
    });

    const binding = await adapter.identify();
    expect(binding).toEqual({
      available: true,
      workspaceID: "WS-ENV",
      callerSurfaceID: "SURF-ENV",
    });
  });

  test("notes focused fallback when caller context is absent", async () => {
    const { runner } = createFakeRunner(() => ({
      stdout: JSON.stringify({
        focused: { workspace_ref: "workspace:7", surface_ref: "surface:70" },
      }),
    }));

    const adapter = new CmuxAdapter({ runner, env: {} });
    const binding = await adapter.identify();

    expect(binding.available).toBe(true);
    expect(binding.workspaceID).toBe("workspace:7");
    expect(binding.note).toContain("focused");
  });

  test("creates a single right-side helper pane with --focus false when none exists", async () => {
    const { runner, calls } = createFakeRunner((args) => {
      if (args[0] === "identify") {
        return {
          stdout: JSON.stringify({
            caller: { workspace_ref: "workspace:1", surface_ref: "surface:10" },
          }),
        };
      }
      if (args[0] === "list-panes") {
        return {
          stdout: JSON.stringify({
            panes: [
              {
                ref: "pane:1",
                focused: true,
                pixel_frame: { x: 0, y: 0 },
                surface_refs: ["surface:10"],
              },
            ],
          }),
        };
      }
      if (args[0] === "new-pane") {
        return {
          stdout: JSON.stringify({ pane_ref: "pane:2", surface_ref: "surface:20" }),
        };
      }
      return { stdout: "" };
    });

    const adapter = new CmuxAdapter({ runner, env: {} });
    const binding = await adapter.ensureHelperPane({
      cwd: "/Users/dev/my app",
      initialCommand: "nvim --listen /tmp/tw.sock",
    });

    expect(binding.helperPaneID).toBe("pane:2");
    expect(binding.helperSurfaceID).toBe("surface:20");

    const createCall = calls.find((c) => c[0] === "new-pane")!;
    expect(createCall).toContain("--direction");
    expect(createCall).toContain("right");
    expect(createCall).toContain("--focus");
    expect(createCall).toContain("false");
    expect(createCall.join(" ")).toContain("cd '/Users/dev/my app' && nvim --listen /tmp/tw.sock");
    expect(calls.some((c) => c[0].startsWith("focus-"))).toBe(false);
  });

  test("reuses an existing right-side helper pane via new-surface instead of adding another split", async () => {
    const { runner, calls } = createFakeRunner((args) => {
      if (args[0] === "identify") {
        return {
          stdout: JSON.stringify({
            caller: { workspace_ref: "workspace:1", surface_ref: "surface:10" },
          }),
        };
      }
      if (args[0] === "list-panes") {
        return {
          stdout: JSON.stringify({
            panes: [
              {
                ref: "pane:1",
                pixel_frame: { x: 0, y: 0 },
                surface_refs: ["surface:10"],
              },
              {
                ref: "pane:2",
                pixel_frame: { x: 760, y: 0 },
                surface_refs: ["surface:20"],
              },
            ],
          }),
        };
      }
      if (args[0] === "new-surface") {
        return { stdout: JSON.stringify({ surface_ref: "surface:21" }) };
      }
      return { stdout: "" };
    });

    const adapter = new CmuxAdapter({ runner, env: {} });
    const binding = await adapter.ensureHelperPane({
      cwd: "/workspace",
      initialCommand: "nvim --listen /tmp/tw.sock",
    });

    expect(binding.helperPaneID).toBe("pane:2");
    expect(binding.helperSurfaceID).toBe("surface:21");
    expect(calls.some((c) => c[0] === "new-surface")).toBe(true);
    expect(calls.some((c) => c[0] === "new-pane")).toBe(false);
  });

  test("returns unavailable cleanly when cmux is missing", async () => {
    const { runner } = createFakeRunner(() => ({
      exitCode: 127,
      stderr: "cmux: command not found",
    }));

    const adapter = new CmuxAdapter({ runner, env: {} });
    const binding = await adapter.identify();

    expect(binding.available).toBe(false);
    expect(binding.note).toContain("cmux unavailable");
  });

  test("targets explicit workspace and surface when sending commands and reading screen", async () => {
    const { runner, calls } = createFakeRunner((args) => {
      if (args[0] === "read-screen") return { stdout: "PASS tests/auth.test.ts\n" };
      return { stdout: "OK" };
    });

    const adapter = new CmuxAdapter({ runner, env: {} });
    const binding = {
      available: true,
      workspaceID: "workspace:1",
      callerSurfaceID: "surface:10",
      helperPaneID: "pane:2",
      helperSurfaceID: "surface:20",
    };

    const result = await adapter.runCommand(binding, "bun test");
    expect(result.sent).toBe(true);
    expect(result.screenTail).toContain("PASS");

    expect(calls[0]).toEqual([
      "send",
      "--workspace",
      "workspace:1",
      "--surface",
      "surface:20",
      "bun test\n",
    ]);
    expect(calls[1]).toEqual([
      "read-screen",
      "--workspace",
      "workspace:1",
      "--surface",
      "surface:20",
      "--scrollback",
      "--lines",
      "60",
    ]);
  });

  test("types commands incrementally into the right pane followed by enter when paced", async () => {
    const { runner, calls } = createFakeRunner(() => ({ stdout: "OK" }));
    const adapter = new CmuxAdapter({ runner, env: {} });
    const binding = {
      available: true,
      workspaceID: "workspace:1",
      helperSurfaceID: "surface:20",
    };

    const ok = await adapter.typeCommand(binding, "nvim docs/index.html", {
      charDelayMs: 1,
      chunkSize: 8,
    });

    expect(ok).toBe(true);
    const sentPieces = calls.filter((c) => c[0] === "send").map((c) => c[5]);
    expect(sentPieces.join("")).toBe("nvim docs/index.html");
    expect(sentPieces.length).toBe(3);
    expect(calls[calls.length - 1]).toEqual([
      "send-key",
      "--workspace",
      "workspace:1",
      "--surface",
      "surface:20",
      "enter",
    ]);
  });
});
