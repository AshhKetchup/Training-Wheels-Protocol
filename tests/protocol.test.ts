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
import { assessmentInput, learningPlan } from "./fixtures/learning.js";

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
  readonly writeCalls: Array<{
    path: string;
    content: string;
    options?: WriteFileOptions | number;
  }> = [];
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

  async saveFile(relativePath: string): Promise<void> {
    const content = this.liveBuffers.get(relativePath);
    if (content === undefined) return;
    const abs = path.join(this.root, relativePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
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

  async function startLearning(sessionID = "ses_learning") {
    await engine.startSession({ sessionID, task: "Learn validation" });
    await engine.planCells(sessionID, [
      {
        title: "Validate signup",
        goal: "Validate payload",
        targetFile: "src/auth.ts",
        learning: learningPlan,
      },
    ]);
    await engine.openCell(sessionID, 0);
    await engine.chooseMode(sessionID, "human");
    editor.liveBuffers.set("src/auth.ts", "// learner code: reject missing email\n");
    return sessionID;
  }

  test("scored review preserves live learner code and cannot be bypassed by model writes or replanning", async () => {
    const id = await startLearning();
    const review = await engine.reviewAndUpdate(id);
    expect(review.state.cells[0]!.status).toBe("agent_reviewing");
    expect(review.promptText).toContain("Do NOT write code");
    expect(review.promptText).toContain("training_record_assessment");
    await expect(
      engine.writeCellCode(id, {
        files: [{ path: "src/auth.ts", content: "agent replacement" }],
        explanation: "No",
      }),
    ).rejects.toThrow();
    await expect(engine.openCell(id, 0)).rejects.toThrow(/bypass/);
    await expect(
      engine.planCells(id, [{ title: "Bypass", goal: "Bypass", targetFile: "src/auth.ts" }]),
    ).rejects.toThrow(/replace/);
    await expect(engine.recordAssessment(id, assessmentInput(2))).rejects.toThrow(/latest/);
    const scored = await engine.recordAssessment(id, assessmentInput());
    expect(scored.control).toBe("human");
    expect(scored.cells[0]!.status).toBe("awaiting_revision");
    expect(scored.cells[0]!.attempts[0]!.assessment!.score).toBe(58);
    expect(scored.cells[0]!.attempts[0]!.assessment!.assessedOutOf).toBe(80);
    expect(editor.writeCalls).toEqual([]);
    expect(editor.liveBuffers.get("src/auth.ts")).toContain("learner code");
    expect(await fs.readFile(path.join(tmpDir, "src/auth.ts"), "utf8")).toBe("// initial auth\n");
    expect(scored.learningNotebook!.filter((entry) => entry.kind === "attempt")).toHaveLength(1);
    await expect(engine.giveControlBack(id)).rejects.toThrow(/Retry/);
    await expect(engine.recordAssessment(id, assessmentInput())).rejects.toThrow();
  });

  test("retry and keep preserve attempt scores without requiring an agent rewrite", async () => {
    const id = await startLearning();
    await engine.reviewAndUpdate(id);
    await engine.recordAssessment(id, assessmentInput());
    await engine.retryAttempt(id);
    expect(engine.getState(id)!.cells[0]!.status).toBe("human_attempt");
    editor.liveBuffers.set("src/auth.ts", "// learner retry with type checks\n");
    const second = await engine.reviewAndUpdate(id);
    expect(second.state.cells[0]!.attempts[1]!.attemptNumber).toBe(2);
    expect(second.state.cells[0]!.attempts[0]!.assessment!.score).toBe(58);
    await engine.recordAssessment(id, assessmentInput(2));
    await engine.keepImplementation(id);
    expect(engine.getState(id)!.cells[0]!.status).toBe("awaiting_decision");
    const accepted = await engine.decideCell(id, "accept");
    expect(accepted.state.completed).toBe(true);
    expect(editor.writeCalls).toEqual([]);
    expect(await fs.readFile(path.join(tmpDir, "src/auth.ts"), "utf8")).toBe(
      "// learner retry with type checks\n",
    );
    expect(
      accepted.state.learningNotebook!.filter((entry) => entry.kind === "attempt"),
    ).toHaveLength(2);
    expect(accepted.state.learningNotebook!.some((entry) => entry.kind === "transfer")).toBe(false);
  });

  test("explicit solution request permits rewriting but never changes the learner score", async () => {
    const id = await startLearning();
    await engine.reviewAndUpdate(id);
    await engine.recordAssessment(id, assessmentInput());
    await engine.useAgentSolution(id);
    expect(engine.checkAgentWritePermission(id).allowed).toBe(true);
    await engine.writeCellCode(id, {
      files: [{ path: "src/auth.ts", content: "// agent solution\n" }],
      explanation: "Added type checks",
    });
    expect(engine.getState(id)!.cells[0]!.attempts[0]!.assessment!.score).toBe(58);
    expect(engine.getState(id)!.cells[0]!.learningProgress!.solutionViewed).toBe(true);
    await engine.decideCell(id, "reject", "I want another attempt");
    expect(await fs.readFile(path.join(tmpDir, "src/auth.ts"), "utf8")).toBe("// initial auth\n");
    expect(engine.getState(id)!.cells[0]!.attempts[0]!.files[0]!.content).toContain("learner code");
    expect(engine.getState(id)!.cells[0]!.attempts[0]!.assessment!.score).toBe(58);
  });

  test("reveals exactly three progressive hints and records assistance without score deductions", async () => {
    const id = await startLearning();
    for (let i = 0; i < 3; i++) {
      const result = await engine.requestHint(id);
      expect(result.hint).toBe(learningPlan.hints[i]!);
      expect(result.state.learningNotebook!.at(-1)!.hintsUsed).toBe(i + 1);
    }
    await expect(engine.requestHint(id)).rejects.toThrow(/three hints/);
    await engine.reviewAndUpdate(id);
    const scored = await engine.recordAssessment(id, assessmentInput());
    expect(scored.cells[0]!.attempts[0]!.hintsUsed).toBe(3);
    expect(scored.cells[0]!.attempts[0]!.assessment!.score).toBe(58);
    expect(editor.writeCalls).toEqual([]);
  });

  test("prediction feedback is read-only, revision-specific, and preserves reflection history", async () => {
    const id = await startLearning();
    const response = await engine.submitLearningAnswer(
      id,
      "prediction",
      "Missing email should fail",
    );
    expect(response.state.control).toBe("human");
    expect(response.state.cells[0]!.status).toBe("human_attempt");
    expect(response.promptText).toContain("Do not write files");
    await engine.submitLearningAnswer(
      id,
      "prediction",
      "Missing email should fail before persistence",
    );
    await expect(
      engine.recordLearningFeedback(id, {
        cellIndex: 0,
        kind: "prediction",
        revision: 1,
        score: 7,
        feedback: "Good",
      }),
    ).rejects.toThrow(/revision/);
    await expect(
      engine.recordLearningFeedback(id, {
        cellIndex: 0,
        kind: "prediction",
        revision: 2,
        score: 11,
        feedback: "Good",
      }),
    ).rejects.toThrow(/0–10/);
    const feedback = await engine.recordLearningFeedback(id, {
      cellIndex: 0,
      kind: "prediction",
      revision: 2,
      score: 8,
      feedback: "Correct failure path and timing",
    });
    expect(feedback.control).toBe("human");
    expect(feedback.learningNotebook!.filter((entry) => entry.kind === "prediction")).toHaveLength(
      2,
    );
    expect(feedback.cells[0]!.learningProgress!.answers[0]!.feedback!.score).toBe(8);
    await expect(
      engine.recordLearningFeedback(id, {
        cellIndex: 0,
        kind: "prediction",
        revision: 2,
        score: 8,
        feedback: "Again",
      }),
    ).rejects.toThrow(/pending/);
    expect(editor.writeCalls).toEqual([]);
  });

  test("explain-back and transfer work after acceptance without mutating the accepted implementation", async () => {
    const id = await startLearning();
    await expect(engine.submitLearningAnswer(id, "transfer", "Practice")).rejects.toThrow(/after/);
    await engine.reviewAndUpdate(id);
    await engine.recordAssessment(id, assessmentInput());
    await engine.keepImplementation(id);
    await engine.decideCell(id, "accept");
    const before = editor.liveBuffers.get("src/auth.ts");
    for (const kind of ["explanation", "transfer"] as const) {
      await engine.submitLearningAnswer(
        id,
        kind,
        "Check types before persistence; optional display name must be a string",
        0,
      );
      await engine.recordLearningFeedback(id, {
        cellIndex: 0,
        kind,
        revision: 1,
        score: 8,
        feedback: "Good boundary reasoning; add a concrete failing-input example.",
      });
    }
    expect(engine.getState(id)!.completed).toBe(true);
    expect(engine.getState(id)!.cells[0]!.status).toBe("accepted");
    expect(editor.liveBuffers.get("src/auth.ts")).toBe(before);
    expect(editor.writeCalls).toEqual([]);
    expect(
      engine.getState(id)!.learningNotebook!.filter((entry) => entry.kind === "transfer"),
    ).toHaveLength(1);
  });

  test("verification blocks rewrites, checks only the approved command, and restores the learner phase", async () => {
    const id = await startLearning();
    const verification = await engine.prepareVerification(id);
    expect(verification.state.cells[0]!.status).toBe("agent_checking");
    expect(verification.promptText).toContain("unsaved Neovim");
    expect(engine.checkAgentWritePermission(id).allowed).toBe(false);
    await expect(engine.runVisibleCommand(id, "echo fake")).rejects.toThrow(/requested/);
    await expect(
      engine.recordVerification(id, [
        { command: "bun test other.test.ts", outcome: "passed", evidence: "Fake" },
      ]),
    ).rejects.toThrow(/requested/);
    await expect(
      engine.recordVerification(id, [
        {
          command: learningPlan.verificationCommand!,
          outcome: "passed",
          evidence: "No real command ran",
        },
      ]),
    ).rejects.toThrow(/completed/);
    const result = await engine.recordVerification(id, [
      {
        command: learningPlan.verificationCommand!,
        outcome: "not_run",
        evidence: "cmux unavailable; completion not observed",
      },
    ]);
    expect(result.cells[0]!.status).toBe("human_attempt");
    expect(result.control).toBe("human");
    expect(result.cells[0]!.learningProgress!.checks[0]!.outcome).toBe("not_run");
    expect(result.learningNotebook!.at(-1)!.feedback).toContain("Model-reported not_run");
    expect(result.cells[0]!.learningProgress!.verificationReturnStatus).toBeUndefined();
    expect(editor.writeCalls).toEqual([]);
  });

  test("taking control cancels review or check phases and rejects stale model reports", async () => {
    const id = await startLearning();
    await engine.reviewAndUpdate(id);
    const cancelledReview = await engine.takeControl(id);
    expect(cancelledReview.cells[0]!.status).toBe("human_attempt");
    expect(cancelledReview.cells[0]!.attempts).toHaveLength(1);
    await expect(engine.recordAssessment(id, assessmentInput())).rejects.toThrow();
    await engine.prepareVerification(id);
    const cancelledCheck = await engine.takeControl(id);
    expect(cancelledCheck.control).toBe("human");
    expect(cancelledCheck.cells[0]!.status).toBe("human_attempt");
    expect(cancelledCheck.cells[0]!.learningProgress!.checks[0]!.outcome).toBe("not_run");
    expect(cancelledCheck.cells[0]!.learningProgress!.verificationReturnStatus).toBeUndefined();
    await expect(
      engine.recordVerification(id, [
        { command: learningPlan.verificationCommand!, outcome: "not_run", evidence: "Late report" },
      ]),
    ).rejects.toThrow(/running/);
    expect(editor.writeCalls).toEqual([]);
  });

  test("cell paths and check commands cannot escape the project or inject shell mutations", async () => {
    await engine.startSession({ sessionID: "ses_paths" });
    await expect(
      engine.planCells("ses_paths", [
        { title: "Outside", goal: "No", targetFile: "../outside.ts" },
      ]),
    ).rejects.toThrow(/inside/);
    await expect(
      engine.planCells("ses_paths", [
        {
          title: "Injection",
          goal: "No",
          targetFile: "src/auth.ts",
          learning: { ...learningPlan, verificationCommand: "bun test; rm src/auth.ts" },
        },
      ]),
    ).rejects.toThrow(/single/);
    expect(engine.getState("ses_paths")!.cells).toEqual([]);
  });

  test("notebook feedback persists across engine restarts and excludes source snapshots", async () => {
    const id = await startLearning();
    await engine.reviewAndUpdate(id);
    await engine.recordAssessment(id, assessmentInput());
    const directory = path.join(tmpDir, ".training-wheels", "learning");
    const [name] = await fs.readdir(directory);
    const saved = await fs.readFile(path.join(directory, name!), "utf8");
    expect(saved).toContain("Good early return");
    expect(saved).not.toContain("learner code: reject missing email");
    expect(saved).not.toContain("preCellSnapshots");
    const restarted = new TrainingProtocolEngine({
      workspaceRoot: tmpDir,
      cmux: new CmuxAdapter({
        env: {},
        runner: async () => ({ stdout: "", stderr: "off", exitCode: 1 }),
      }),
      createEditor: ({ workspaceRoot }) => new MemoryEditorAdapter(workspaceRoot),
    });
    try {
      const state = await restarted.startSession({ sessionID: "ses_new", task: "Practice again" });
      expect(state.learningNotebook!.filter((entry) => entry.kind === "attempt")).toHaveLength(1);
      expect(state.learningNotebook![0]!.score).toBe(58);
    } finally {
      await restarted.dispose();
    }
  });

  test("executes full notebook loop: open -> try yourself -> review -> reject rollback -> retry -> accept", async () => {
    await engine.startSession({ sessionID: "ses_1", task: "Implement auth" });
    await engine.planCells("ses_1", [
      {
        title: "Write login function",
        goal: "Validate email & password",
        targetFile: "src/auth.ts",
        targetLine: 1,
      },
      {
        title: "Add login route",
        goal: "Wire POST /login",
        targetFile: "src/route.ts",
        targetLine: 1,
      },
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
    expect(review.state.cells[0]!.status).toBe("agent_reviewing");
    expect(review.state.cells[0]!.attempts.length).toBe(1);
    expect(review.state.cells[0]!.attempts[0]!.files[0]!.content).toContain("pseudo: if !email");
    expect(review.promptText).toContain("pseudo: if !email");
    expect(engine.checkAgentWritePermission("ses_1").allowed).toBe(false);
    await engine.recordAssessment("ses_1", assessmentInput());
    expect(engine.getState("ses_1")!.cells[0]!.status).toBe("awaiting_revision");
    expect(editor.writeCalls.length).toBe(0);
    await engine.useAgentSolution("ses_1");
    expect(engine.checkAgentWritePermission("ses_1").allowed).toBe(true);

    // 4. Agent writes clean code (State C) and also touches a new helper file.
    state = await engine.writeCellCode("ses_1", {
      files: [
        {
          path: "src/auth.ts",
          content: "export function login(email: string) { return Boolean(email); }\n",
        },
        { path: "src/auth-helper.ts", content: "export const helper = true;\n" },
      ],
      explanation: "Validates non-empty email cleanly.",
      reviewNotes: "Your pseudocode had the right guard; added TypeScript types.",
    });
    expect(state.cells[0]!.status).toBe("awaiting_decision");
    // Further writes blocked while waiting for Accept / Reject.
    expect(engine.checkAgentWritePermission("ses_1").allowed).toBe(false);

    // 5. User clicks [Reject] -> ENTIRE cell rolls back to State A, new file deleted, State B preserved!
    const rejected = await engine.decideCell(
      "ses_1",
      "reject",
      "Check password too, not just email",
    );
    expect(rejected.rolledBackFiles).toEqual(["src/auth.ts", "src/auth-helper.ts"]);
    expect(await fs.readFile(path.join(tmpDir, "src/auth.ts"), "utf8")).toBe("// initial auth\n");
    await expect(fs.access(path.join(tmpDir, "src/auth-helper.ts"))).rejects.toThrow();

    expect(rejected.state.currentCellIndex).toBe(0);
    expect(rejected.state.cells[0]!.status).toBe("awaiting_choice");
    // Learner's original attempt history is preserved!
    expect(rejected.state.cells[0]!.attempts.length).toBe(1);
    expect(rejected.state.cells[0]!.feedbackHistory).toEqual([
      "Check password too, not just email",
    ]);

    // 6. User chooses [Let agent do this] -> feedback passed to agent -> agent writes -> [Accept]!
    const agentChoice = await engine.chooseMode("ses_1", "agent");
    expect(agentChoice.promptText).toContain("Check password too, not just email");

    await engine.writeCellCode("ses_1", {
      files: [
        {
          path: "src/auth.ts",
          content:
            "export function login(email: string, password: string) { return Boolean(email && password); }\n",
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
    const started = await engine.startSession({
      sessionID: "ses_json",
      task: "Validate JSON state",
    });
    expect(findUndefinedOwnProperties(started)).toEqual([]);

    const planned = await engine.planCells("ses_json", [
      { title: "Step 1", goal: "Implement step 1", targetFile: "src/auth.ts" },
    ]);
    expect(findUndefinedOwnProperties(planned)).toEqual([]);
    expect(Object.hasOwn(planned, "lastError")).toBe(false);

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
    expect(Object.hasOwn(rejected.state.cells[0]!, "agentExplanation")).toBe(false);
    expect(Object.hasOwn(rejected.state.cells[0]!, "reviewNotes")).toBe(false);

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

  test("giveControlBack from human_attempt captures and reviews instead of bypassing scoring", async () => {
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
    expect(handback.state.cells[0]!.status).toBe("agent_reviewing");
    expect(handback.state.cells[0]!.attempts[0]!.files[0]!.content).toContain(
      "learner started writing",
    );
    expect(engine.checkAgentWritePermission("ses_hb").allowed).toBe(false);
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
              panes: [
                {
                  ref: "pane:1",
                  focused: true,
                  pixel_frame: { x: 0 },
                  surface_refs: ["surface:1"],
                },
              ],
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
      expect(typedText).toContain(
        `mkdir -p web && nvim --listen ${liveEditor.socketPath} web/index.html`,
      );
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
