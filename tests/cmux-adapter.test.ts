import { describe, expect, test } from "bun:test";
import {
  CmuxAdapter,
  looksLikeBusyEditorScreen,
  shellQuote,
  type CommandRunner,
} from "../src/server/adapters/cmux.js";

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
    expect(calls.some((c) => c[0].startsWith("focus-") || c[0] === "select-workspace")).toBe(false);
  });

  test("reuses an idle visible right-pane terminal surface instead of creating hidden background tabs", async () => {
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
              {
                ref: "pane:2",
                focused: false,
                pixel_frame: { x: 760, y: 0 },
                selected_surface_ref: "surface:42",
                surface_refs: ["surface:40", "surface:42"],
              },
            ],
          }),
        };
      }
      if (args[0] === "list-pane-surfaces") {
        return {
          stdout: JSON.stringify({
            pane_ref: "pane:2",
            surfaces: [
              {
                ref: "surface:40",
                index: 0,
                selected: false,
                title: "nvim --listen /tmp/old.sock",
                type: "terminal",
              },
              {
                ref: "surface:42",
                index: 1,
                selected: true,
                title: "…/projects/personal/opencode-training-wheels",
                type: "terminal",
              },
            ],
          }),
        };
      }
      if (args[0] === "read-screen") {
        return {
          stdout: "~/p/p/opencode-training-wheels main ❯\n",
        };
      }
      return { stdout: "OK" };
    });

    const adapter = new CmuxAdapter({ runner, env: {} });
    const binding = await adapter.ensureHelperPane({
      cwd: "/Users/dev/my app",
      initialCommand: "printf ready",
    });

    expect(binding.helperPaneID).toBe("pane:2");
    expect(binding.helperSurfaceID).toBe("surface:42");
    expect(calls.some((c) => c[0] === "new-surface")).toBe(false);
    expect(calls.some((c) => c[0] === "new-pane")).toBe(false);
    expect(calls.some((c) => c[0].startsWith("focus-") || c[0] === "select-workspace")).toBe(false);

    const readCall = calls.find((c) => c[0] === "read-screen")!;
    expect(readCall).toEqual([
      "read-screen",
      "--workspace",
      "workspace:1",
      "--surface",
      "surface:42",
    ]);

    const sendCall = calls.find((c) => c[0] === "send")!;
    expect(sendCall).toEqual([
      "send",
      "--workspace",
      "workspace:1",
      "--surface",
      "surface:42",
      "cd '/Users/dev/my app' && printf ready\n",
    ]);
  });

  test("falls back to new-surface with tab note when visible right-pane surface is running Neovim", async () => {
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
              {
                ref: "pane:2",
                focused: false,
                pixel_frame: { x: 760, y: 0 },
                selected_surface_ref: "surface:40",
                surface_refs: ["surface:40"],
              },
            ],
          }),
        };
      }
      if (args[0] === "list-pane-surfaces") {
        return {
          stdout: JSON.stringify({
            pane_ref: "pane:2",
            surfaces: [
              {
                ref: "surface:40",
                index: 0,
                selected: true,
                title: "…/projects/personal/opencode-training-wheels",
                type: "terminal",
              },
            ],
          }),
        };
      }
      if (args[0] === "read-screen") {
        return {
          stdout: [
            "    1 :root {",
            "    2   --bg: #0b1020;",
            "~/projects/docs/styles.css                     1,1            Top",
            "-- INSERT --",
          ].join("\n"),
        };
      }
      if (args[0] === "new-surface") {
        return { stdout: JSON.stringify({ surface_ref: "surface:41" }) };
      }
      return { stdout: "" };
    });

    const adapter = new CmuxAdapter({ runner, env: {} });
    const binding = await adapter.ensureHelperPane({
      cwd: "/workspace",
      initialCommand: "printf ready",
    });

    expect(binding.helperPaneID).toBe("pane:2");
    expect(binding.helperSurfaceID).toBe("surface:41");
    expect(binding.note).toContain("tab #2");
    expect(binding.note).toContain("busy");
    expect(calls.some((c) => c[0] === "new-surface")).toBe(true);
    expect(calls.some((c) => c[0] === "send")).toBe(false);
    expect(calls.some((c) => c[0].startsWith("focus-") || c[0] === "select-workspace")).toBe(false);
  });

  test("falls back to new-surface without reading screen when visible right-pane surface is a browser", async () => {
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
              {
                ref: "pane:2",
                focused: false,
                pixel_frame: { x: 760, y: 0 },
                selected_surface_ref: "surface:50",
                surface_refs: ["surface:50", "surface:51"],
              },
            ],
          }),
        };
      }
      if (args[0] === "list-pane-surfaces") {
        return {
          stdout: JSON.stringify({
            pane_ref: "pane:2",
            surfaces: [
              {
                ref: "surface:50",
                index: 0,
                selected: true,
                title: "http://localhost:3000",
                type: "browser",
              },
              { ref: "surface:51", index: 1, selected: false, title: "zsh", type: "terminal" },
            ],
          }),
        };
      }
      if (args[0] === "new-surface") {
        return { stdout: JSON.stringify({ surface_ref: "surface:52" }) };
      }
      return { stdout: "" };
    });

    const adapter = new CmuxAdapter({ runner, env: {} });
    const binding = await adapter.ensureHelperPane({
      cwd: "/workspace",
      initialCommand: "printf ready",
    });

    expect(binding.helperPaneID).toBe("pane:2");
    expect(binding.helperSurfaceID).toBe("surface:52");
    expect(binding.note).toContain("tab #3");
    expect(binding.note).toContain("browser");
    expect(calls.some((c) => c[0] === "read-screen")).toBe(false);
    expect(calls.some((c) => c[0] === "new-surface")).toBe(true);
    expect(calls.some((c) => c[0].startsWith("focus-") || c[0] === "select-workspace")).toBe(false);
  });

  test("looksLikeBusyEditorScreen distinguishes active editors from idle shell prompts", () => {
    expect(
      looksLikeBusyEditorScreen(
        "~/p/p/opencode-training-wheels main ❯\n",
        "…/projects/personal/opencode-training-wheels",
      ),
    ).toBe(false);
    expect(
      looksLikeBusyEditorScreen(
        "line 1\n~\n~\n~\n",
        "…/projects/personal/opencode-training-wheels",
      ),
    ).toBe(true);
    expect(
      looksLikeBusyEditorScreen(
        "",
        "cd /Users/dev/app && nvim --listen /tmp/oc-tw-12345678-abcdef.sock",
      ),
    ).toBe(true);
    expect(looksLikeBusyEditorScreen("src/app.ts   12,4   45%\n", "zsh")).toBe(true);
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

  test("prefers explicit TUI workspace override over stale shared-server env vars", async () => {
    const { runner, calls } = createFakeRunner((args) => {
      if (args[0] === "identify") {
        return {
          stdout: JSON.stringify({
            caller: { workspace_ref: "STALE-DAEMON-WS", surface_ref: "STALE-DAEMON-SURF" },
            focused: { workspace_ref: "LIVE-TUI-WS", surface_ref: "LIVE-TUI-SURF" },
          }),
        };
      }
      if (args[0] === "list-panes") {
        return {
          stdout: JSON.stringify({
            panes: [
              {
                ref: "pane:10",
                focused: true,
                pixel_frame: { x: 0, y: 0 },
                surface_refs: ["LIVE-TUI-SURF"],
              },
            ],
          }),
        };
      }
      if (args[0] === "new-pane") {
        return {
          stdout: JSON.stringify({ pane_ref: "pane:20", surface_ref: "surface:200" }),
        };
      }
      return { stdout: "" };
    });

    const adapter = new CmuxAdapter({
      runner,
      env: {
        CMUX_WORKSPACE_ID: "STALE-DAEMON-WS",
        CMUX_SURFACE_ID: "STALE-DAEMON-SURF",
      },
    });

    const binding = await adapter.ensureHelperPane({
      cwd: "/workspace",
      initialCommand: "printf ready",
      workspaceID: "LIVE-TUI-WS",
      callerSurfaceID: "LIVE-TUI-SURF",
      existing: {
        available: true,
        workspaceID: "STALE-DAEMON-WS",
        callerSurfaceID: "STALE-DAEMON-SURF",
        helperPaneID: "pane:old",
        helperSurfaceID: "surface:old",
      },
    });

    expect(binding).toEqual({
      available: true,
      workspaceID: "LIVE-TUI-WS",
      callerSurfaceID: "LIVE-TUI-SURF",
      helperPaneID: "pane:20",
      helperSurfaceID: "surface:200",
    });

    const listPanesCall = calls.find((c) => c[0] === "list-panes")!;
    expect(listPanesCall).toContain("--workspace");
    expect(listPanesCall).toContain("LIVE-TUI-WS");
    expect(listPanesCall).not.toContain("STALE-DAEMON-WS");

    const newPaneCall = calls.find((c) => c[0] === "new-pane")!;
    expect(newPaneCall).toContain("--workspace");
    expect(newPaneCall).toContain("LIVE-TUI-WS");
    expect(newPaneCall).not.toContain("STALE-DAEMON-WS");
  });
});
