import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FileSnapshot, TrainingSessionState } from "../src/shared/types.js";
import { CmuxAdapter } from "../src/server/adapters/cmux.js";
import type { EditorAdapter, EditorReadResult } from "../src/server/adapters/editor.js";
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
  readonly kind = "neovim" as const;
  readonly socketPath = "/tmp/fake-nvim.sock";
  readonly opened: Array<{ path: string; line?: number }> = [];
  readonly liveBuffers = new Map<string, string>();
  closed = false;

  constructor(private readonly root: string) {}

  buildLaunchCommand(): string {
    return "nvim --listen /tmp/fake-nvim.sock";
  }

  async isConnected(): Promise<boolean> {
    return !this.closed;
  }

  async waitUntilConnected(): Promise<boolean> {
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

  async writeFile(relativePath: string, content: string): Promise<void> {
    const abs = path.join(this.root, relativePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
    this.liveBuffers.set(relativePath, content);
  }

  async clearHighlights(): Promise<void> {}

  async announce(): Promise<void> {}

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
});
