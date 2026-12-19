import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FileSnapshot, TrainingSessionState } from "../src/shared/types.js";
import { CmuxAdapter } from "../src/server/adapters/cmux.js";
import type {
  EditorAdapter,
  EditorReadResult,
  WriteFileOptions,
} from "../src/server/adapters/editor.js";
import { TrainingProtocolEngine } from "../src/server/protocol.js";

function findUndefinedOwnProperties(value: unknown, trail = "$"): string[] {
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findUndefinedOwnProperties(item, `${trail}[${index}]`));
  }
  const paths: string[] = [];
  for (const key of Object.keys(value)) {
    const child = (value as Record<string, unknown>)[key];
    const nextTrail = `${trail}.${key}`;
    if (child === undefined) {
      paths.push(nextTrail);
    } else {
      paths.push(...findUndefinedOwnProperties(child, nextTrail));
    }
  }
  return paths;
}

class MemoryEditorAdapter implements EditorAdapter {
  private static nextSocketSeq = 1;
  readonly kind = "neovim" as const;
  readonly socketPath: string;
  readonly opened: Array<{ path: string; line?: number }> = [];
  readonly writeCalls: Array<{ path: string; content: string; options?: WriteFileOptions | number }> = [];
  readonly clearedHighlights: Array<string | undefined> = [];
  readonly announcements: string[] = [];
  readonly liveBuffers = new Map<string, string>();
  connected = true;
  quitCalls = 0;
  closed = false;

  constructor(
    private readonly root: string,
    socketPath?: string,
  ) {
    this.socketPath = socketPath ?? `/tmp/fake-nvim-${MemoryEditorAdapter.nextSocketSeq++}.sock`;
  }

  buildLaunchCommand(initialFile?: string): string {
    return initialFile
      ? `nvim --listen ${this.socketPath} ${initialFile}`
      : `nvim --listen ${this.socketPath}`;
  }

  async isConnected(): Promise<boolean> {
    return !this.closed && this.connected;
  }

  async waitUntilConnected(): Promise<boolean> {
    this.connected = true;
    return !this.closed;
  }

  async openFile(relativePath: string, line?: number): Promise<void> {
    this.opened.push({ path: relativePath, line });
  }

  async readFile(relativePath: string): Promise<EditorReadResult> {
    if (this.liveBuffers.has(relativePath)) {
      return { existed: true, content: this.liveBuffers.get(relativePath)!, source: "buffer" };
    }
    const abs = path.join(this.root, relativePath);
    try {
      const content = await fs.readFile(abs, "utf8");
      return { existed: true, content, source: "disk" };
    } catch (error: unknown) {
      if ((error as { code?: string }).code === "ENOENT") {
        return { existed: false, content: "", source: "disk" };
      }
      throw error;
    }
  }

  async writeFile(
    relativePath: string,
    content: string,
    options?: WriteFileOptions | number,
  ): Promise<void> {
    this.writeCalls.push({ path: relativePath, content, options });
    const abs = path.join(this.root, relativePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
    this.liveBuffers.set(relativePath, content);
  }

  async clearHighlights(relativePath?: string): Promise<void> {
    this.clearedHighlights.push(relativePath);
  }

  async announce(message: string): Promise<void> {
    this.announcements.push(message);
  }

  async revertFile(snapshot: FileSnapshot): Promise<void> {
    const abs = path.join(this.root, snapshot.path);
    if (snapshot.existed) {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, snapshot.content, "utf8");
      this.liveBuffers.set(snapshot.path, snapshot.content);
      return;
    }
    this.liveBuffers.delete(snapshot.path);
    await fs.rm(abs, { force: true });
  }

  async quit(): Promise<void> {
    this.quitCalls += 1;
    this.connected = false;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe("TrainingProtocolEngine", () => {
  let tmpDir: string;
  let editor: MemoryEditorAdapter;
  let engine: TrainingProtocolEngine;
  let emittedStates: TrainingSessionState[];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tw-proto-"));
    await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, "src/auth.ts"), "// initial auth\n", "utf8");

    emittedStates = [];
    const cmux = new CmuxAdapter({
      runner: async () => ({ stdout: "", stderr: "no cmux in unit test", exitCode: 1 }),
      env: {},
    });

    engine = new TrainingProtocolEngine({
      workspaceRoot: tmpDir,
      cmux,
      createEditor: ({ workspaceRoot }) => {
        editor = new MemoryEditorAdapter(workspaceRoot);
        return editor;
      },
      events: {
        onStateChanged: (state) => {
          emittedStates.push(state);
        },
      },
    });
  });

  afterEach(async () => {
    await engine.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("executes full notebook loop: open -> try yourself -> review -> reject rollback -> retry -> accept", async () => {
    await engine.startSession({ sessionID: "ses_1", task: "Implement auth" });
    await engine.planCells("ses_1", [
      { title: "Write login function", goal: "Validate email & password", targetFile: "src/auth.ts", targetLine: 1 },
      { title: "Add login route", goal: "Wire POST /login", targetFile: "src/route.ts", targetLine: 1 },
    ]);

    // 1. Open Cell 1 -> State A captured, awaiting user choice.
    let state = await engine.openCell("ses_1", 0);
    expect(state.cells[0]!.status).toBe("awaiting_choice");
    expect(state.cells[0]!.preCellSnapshots[0]!.content).toBe("// initial auth\n");
    expect(engine.checkAgentWritePermission("ses_1").allowed).toBe(false);

    // 2. User chooses [Try it yourself] -> control shifts to human.
    const humanChoice = await engine.chooseMode("ses_1", "human");
    expect(humanChoice.state.control).toBe("human");
    expect(humanChoice.state.cells[0]!.status).toBe("human_attempt");
    expect(engine.checkAgentWritePermission("ses_1").allowed).toBe(false);

    // Learner writes pseudocode directly in Neovim buffer (without even saving).
    editor.liveBuffers.set("src/auth.ts", "// pseudo: if !email throw\n// verify hash\n");

    // 3. User clicks [Review and update the code] -> State B preserved in history!
    const review = await engine.reviewAndUpdate("ses_1");
    expect(review.state.control).toBe("agent");
    expect(review.state.cells[0]!.status).toBe("agent_writing");
    expect(review.state.cells[0]!.attempts.length).toBe(1);
    expect(review.state.cells[0]!.attempts[0]!.files[0]!.content).toContain("pseudo: if !email");
    expect(review.promptText).toContain("pseudo: if !email");
    expect(engine.checkAgentWritePermission("ses_1").allowed).toBe(true);

    // 4. Agent writes clean code (State C) and also touches a new helper file.
    state = await engine.writeCellCode("ses_1", {
      files: [
        { path: "src/auth.ts", content: "export function login(email: string) { return Boolean(email); }\n" },
        { path: "src/auth-helper.ts", content: "export const helper = true;\n" },
      ],
      explanation: "Validates non-empty email cleanly.",
      reviewNotes: "Your pseudocode had the right guard; added TypeScript types.",
    });
    expect(state.cells[0]!.status).toBe("awaiting_decision");
    // Further writes blocked while waiting for Accept / Reject.
    expect(engine.checkAgentWritePermission("ses_1").allowed).toBe(false);

    // 5. User clicks [Reject] -> ENTIRE cell rolls back to State A, new file deleted, State B preserved!
    const rejected = await engine.decideCell("ses_1", "reject", "Check password too, not just email");
    expect(rejected.rolledBackFiles).toEqual(["src/auth.ts", "src/auth-helper.ts"]);
    expect(await fs.readFile(path.join(tmpDir, "src/auth.ts"), "utf8")).toBe("// initial auth\n");
    await expect(fs.access(path.join(tmpDir, "src/auth-helper.ts"))).rejects.toThrow();

    expect(rejected.state.currentCellIndex).toBe(0);
    expect(rejected.state.cells[0]!.status).toBe("awaiting_choice");
    // Learner's original attempt history is preserved!
    expect(rejected.state.cells[0]!.attempts.length).toBe(1);
    expect(rejected.state.cells[0]!.feedbackHistory).toEqual(["Check password too, not just email"]);

    // 6. User chooses [Let agent do this] -> feedback passed to agent -> agent writes -> [Accept]!
    const agentChoice = await engine.chooseMode("ses_1", "agent");
    expect(agentChoice.promptText).toContain("Check password too, not just email");

    await engine.writeCellCode("ses_1", {
      files: [
        {
          path: "src/auth.ts",
          content: "export function login(email: string, password: string) { return Boolean(email && password); }\n",
        },
      ],
      explanation: "Now checks both email and password.",
    });

    const accepted = await engine.decideCell("ses_1", "accept");
    expect(accepted.state.cells[0]!.status).toBe("accepted");
    expect(accepted.state.currentCellIndex).toBe(1);
    expect(accepted.state.completed).toBe(false);
    expect(accepted.promptText).toContain('Cell 2 ("Add login route")');
    expect(emittedStates.length).toBeGreaterThan(5);
  });

  test("never emits or stores own properties with undefined values across the full state lifecycle", async () => {
    const started = await engine.startSession({ sessionID: "ses_json", task: "Validate JSON state" });
    expect(findUndefinedOwnProperties(started)).toEqual([]);

    const planned = await engine.planCells("ses_json", [
      { title: "Step 1", goal: "Implement step 1", targetFile: "src/auth.ts" },
    ]);
    expect(findUndefinedOwnProperties(planned)).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(planned, "lastError")).toBe(false);

    const opened = await engine.openCell("ses_json", 0);
    expect(findUndefinedOwnProperties(opened)).toEqual([]);

    const chosen = await engine.chooseMode("ses_json", "agent");
    expect(findUndefinedOwnProperties(chosen.state)).toEqual([]);

    const written = await engine.writeCellCode("ses_json", {
      files: [{ path: "src/auth.ts", content: "export const ok = true;\n" }],
      explanation: "Initial implementation.",
      reviewNotes: "Looks clean.",
    });
    expect(findUndefinedOwnProperties(written)).toEqual([]);

    const rejected = await engine.decideCell("ses_json", "reject", "Use a function instead");
    expect(findUndefinedOwnProperties(rejected.state)).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(rejected.state.cells[0], "agentExplanation")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(rejected.state.cells[0], "reviewNotes")).toBe(false);

    const stopped = await engine.stopSession("ses_json");
    expect(stopped).not.toBeNull();
    expect(findUndefinedOwnProperties(stopped)).toEqual([]);

    expect(emittedStates.length).toBe(7);
    for (const emitted of emittedStates) {
      expect(findUndefinedOwnProperties(emitted)).toEqual([]);
    }
  });

  test("supports mid-step takeControl and giveControlBack with live buffer resync", async () => {
    await engine.startSession({ sessionID: "ses_2", task: "Logout" });
    await engine.planCells("ses_2", [
      { title: "Write logout", goal: "Clear session", targetFile: "src/auth.ts" },
    ]);
    await engine.openCell("ses_2", 0);
    await engine.chooseMode("ses_2", "agent");

    await engine.takeControl("ses_2");
    expect(engine.checkAgentWritePermission("ses_2").allowed).toBe(false);

    editor.liveBuffers.set("src/auth.ts", "export function logout() { return 'cleared'; }\n");
    const handback = await engine.giveControlBack("ses_2", "I wrote logout myself");

    expect(handback.state.control).toBe("agent");
    expect(handback.promptText).toContain("I wrote logout myself");
    expect(handback.promptText).toContain("export function logout()");
    expect(engine.checkAgentWritePermission("ses_2").allowed).toBe(true);
  });

  test("giveControlBack from human_attempt transitions cell to agent_writing so agent writes are unblocked", async () => {
    await engine.startSession({ sessionID: "ses_hb", task: "Logout" });
    await engine.planCells("ses_hb", [
      { title: "Write logout", goal: "Clear session", targetFile: "src/auth.ts" },
    ]);
    await engine.openCell("ses_hb", 0);
    await engine.chooseMode("ses_hb", "human");
    expect(engine.checkAgentWritePermission("ses_hb").allowed).toBe(false);

    editor.liveBuffers.set("src/auth.ts", "// learner started writing\n");
    const handback = await engine.giveControlBack("ses_hb", "Please finish it");
    expect(handback.state.control).toBe("agent");
    expect(handback.state.cells[0]!.status).toBe("agent_writing");
    expect(engine.checkAgentWritePermission("ses_hb").allowed).toBe(true);
  });

  test("stopSession quits editor cleanly and restarting creates a fresh unique socket path", async () => {
    const firstState = await engine.startSession({ sessionID: "ses_restart", task: "Run 1" });
    const firstEditor = editor;
    expect(firstState.editorSocket).toBe(firstEditor.socketPath);

    await engine.stopSession("ses_restart");
    expect(firstEditor.quitCalls).toBe(1);
    expect(firstEditor.closed).toBe(true);

    const secondState = await engine.startSession({ sessionID: "ses_restart", task: "Run 2" });
    const secondEditor = editor;
    expect(secondEditor).not.toBe(firstEditor);
    expect(secondState.editorSocket).toBe(secondEditor.socketPath);
    expect(secondState.editorSocket).not.toBe(firstState.editorSocket);
  });

  test("starts right pane in shell, visibly types nvim command on openCell, streams edits with baseline, and clears highlights on accept", async () => {
    const cmuxCalls: Array<readonly string[]> = [];
    const liveCmux = new CmuxAdapter({
      env: {},
      runner: async (_bin, args) => {
        cmuxCalls.push([...args]);
        if (args[0] === "identify") {
          return {
            stdout: JSON.stringify({
              caller: { workspace_ref: "workspace:1", surface_ref: "surface:1" },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "list-panes") {
          return {
            stdout: JSON.stringify({
              panes: [{ ref: "pane:1", focused: true, pixel_frame: { x: 0 }, surface_refs: ["surface:1"] }],
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "new-pane") {
          return {
            stdout: JSON.stringify({ pane_ref: "pane:2", surface_ref: "surface:2" }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "OK", stderr: "", exitCode: 0 };
      },
    });

    let liveEditor!: MemoryEditorAdapter;
    const shellEngine = new TrainingProtocolEngine({
      workspaceRoot: tmpDir,
      cmux: liveCmux,
      createEditor: ({ workspaceRoot }) => {
        liveEditor = new MemoryEditorAdapter(workspaceRoot);
        liveEditor.connected = false;
        return liveEditor;
      },
    });

    try {
      await shellEngine.startSession({ sessionID: "ses_shell", task: "Build docs" });
      const newPaneCall = cmuxCalls.find((c) => c[0] === "new-pane")!;
      // Shell opens first, NOT blank nvim.
      expect(newPaneCall.join(" ")).not.toContain("nvim --listen");
      expect(newPaneCall.join(" ")).toContain("Training Wheels Protocol ready");

      await shellEngine.planCells("ses_shell", [
        { title: "Create page", goal: "Add index.html", targetFile: "web/index.html" },
      ]);
      await shellEngine.openCell("ses_shell", 0);

      // Opening Cell 1 visibly types `mkdir -p web && nvim --listen ... web/index.html`.
      const typedText = cmuxCalls
        .filter((c) => c[0] === "send")
        .map((c) => c[5])
        .join("");
      expect(typedText).toContain(`mkdir -p web && nvim --listen ${liveEditor.socketPath} web/index.html`);
      expect(liveEditor.connected).toBe(true);

      await shellEngine.chooseMode("ses_shell", "agent");
      await shellEngine.writeCellCode("ses_shell", {
        files: [{ path: "web/index.html", content: "<h1>Hi</h1>\n" }],
        explanation: "Created heading.",
      });

      const lastWrite = liveEditor.writeCalls[liveEditor.writeCalls.length - 1]!;
      expect(lastWrite.options).toMatchObject({
        previousContent: "",
        label: "Cell 1",
        stream: true,
      });

      await shellEngine.decideCell("ses_shell", "accept");
      expect(liveEditor.clearedHighlights).toContain("web/index.html");
    } finally {
      await shellEngine.dispose();
    }
  });

  test("startSession forwards TUI cmuxWorkspaceID and cmuxSurfaceID to bind to the live TUI workspace", async () => {
    const cmuxCalls: Array<readonly string[]> = [];
    const sharedServerCmux = new CmuxAdapter({
      env: {
        CMUX_WORKSPACE_ID: "STALE-DAEMON-WS",
        CMUX_SURFACE_ID: "STALE-DAEMON-SURF",
      },
      runner: async (_bin, args) => {
        cmuxCalls.push([...args]);
        if (args[0] === "identify") {
          return {
            stdout: JSON.stringify({
              caller: { workspace_ref: "STALE-DAEMON-WS", surface_ref: "STALE-DAEMON-SURF" },
              focused: { workspace_ref: "LIVE-TUI-WS", surface_ref: "LIVE-TUI-SURF" },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "list-panes") {
          return {
            stdout: JSON.stringify({
              panes: [
                {
                  ref: "pane:1",
                  focused: true,
                  pixel_frame: { x: 0 },
                  surface_refs: ["LIVE-TUI-SURF"],
                },
              ],
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "new-pane") {
          return {
            stdout: JSON.stringify({ pane_ref: "pane:2", surface_ref: "surface:22" }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "OK", stderr: "", exitCode: 0 };
      },
    });

    const tuiEngine = new TrainingProtocolEngine({
      workspaceRoot: tmpDir,
      cmux: sharedServerCmux,
      createEditor: ({ workspaceRoot }) => new MemoryEditorAdapter(workspaceRoot),
    });

    try {
      const state = await tuiEngine.startSession({
        sessionID: "ses_tui_ws",
        task: "Target live TUI workspace",
        cmuxWorkspaceID: "LIVE-TUI-WS",
        cmuxSurfaceID: "LIVE-TUI-SURF",
      });

      expect(state.cmux).toEqual({
        available: true,
        workspaceID: "LIVE-TUI-WS",
        callerSurfaceID: "LIVE-TUI-SURF",
        helperPaneID: "pane:2",
        helperSurfaceID: "surface:22",
      });

      const listPanesCall = cmuxCalls.find((c) => c[0] === "list-panes")!;
      expect(listPanesCall).toContain("LIVE-TUI-WS");
      expect(listPanesCall).not.toContain("STALE-DAEMON-WS");

      const newPaneCall = cmuxCalls.find((c) => c[0] === "new-pane")!;
      expect(newPaneCall).toContain("LIVE-TUI-WS");
      expect(newPaneCall).not.toContain("STALE-DAEMON-WS");
    } finally {
      await tuiEngine.dispose();
    }
  });
});
