import fs from "node:fs/promises";
import path from "node:path";
import type {
  AttemptRecord,
  CellDecision,
  CellDraft,
  CellModeChoice,
  CmuxBinding,
  EditorKind,
  FileSnapshot,
  TrainingCell,
  TrainingSessionState,
} from "../shared/types.js";
import { CmuxAdapter, shellQuote } from "./adapters/cmux.js";
import type { EditorAdapter, WriteFileOptions } from "./adapters/editor.js";
import { HelixAdapter } from "./adapters/helix.js";
import { NeovimAdapter } from "./adapters/neovim.js";

export interface ProtocolEvents {
  onStateChanged?: (state: TrainingSessionState) => Promise<void> | void;
  onActivity?: (
    sessionID: string,
    level: "info" | "warn" | "error",
    message: string,
  ) => Promise<void> | void;
}

export type EditorFactory = (input: {
  readonly sessionID: string;
  readonly editor: EditorKind;
  readonly workspaceRoot: string;
}) => EditorAdapter;

export interface TrainingProtocolEngineOptions {
  readonly workspaceRoot: string;
  readonly cmux?: CmuxAdapter;
  readonly createEditor?: EditorFactory;
  readonly events?: ProtocolEvents;
  readonly now?: () => number;
}

export interface CellFileChange {
  readonly path: string;
  readonly content: string;
  readonly line?: number;
}

export interface WriteCellCodeInput {
  readonly files: readonly CellFileChange[];
  readonly explanation: string;
  readonly reviewNotes?: string;
  readonly targetLine?: number;
}

export interface WriteGateResult {
  readonly allowed: boolean;
  readonly reason?: string;
}

interface SessionRecord {
  state: TrainingSessionState;
  editor: EditorAdapter;
}

function normalizePath(workspaceRoot: string, filePath: string): string {
  const abs = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(workspaceRoot, filePath);
  return path.relative(workspaceRoot, abs).split(path.sep).join("/");
}

export function sanitizeJsonState<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function omitLastError(state: TrainingSessionState): TrainingSessionState {
  const { lastError: _lastError, ...rest } = state;
  return rest;
}

function summarizeSnapshotDiff(
  before: readonly FileSnapshot[],
  after: readonly FileSnapshot[],
): string {
  const beforeMap = new Map(before.map((s) => [s.path, s]));
  const parts: string[] = [];

  for (const snap of after) {
    const prev = beforeMap.get(snap.path);
    const prevText = prev?.existed ? prev.content : "";
    if (!snap.existed && !prev?.existed) {
      parts.push(`${snap.path}: (no content yet)`);
      continue;
    }
    if (prevText === snap.content) {
      parts.push(`${snap.path}: (unchanged from pre-cell state)`);
      continue;
    }
    const prevLines = prevText ? prevText.split("\n").length : 0;
    const nextLines = snap.content ? snap.content.split("\n").length : 0;
    parts.push(`${snap.path}: changed (${prevLines} -> ${nextLines} lines)`);
  }

  return parts.join("; ") || "No file changes captured";
}

export class TrainingProtocolEngine {
  private readonly workspaceRoot: string;
  private readonly cmux: CmuxAdapter;
  private readonly createEditor: EditorFactory;
  private readonly events: ProtocolEvents;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionRecord>();

  constructor(options: TrainingProtocolEngineOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.cmux = options.cmux ?? new CmuxAdapter();
    this.createEditor =
      options.createEditor ??
      (({ sessionID, editor, workspaceRoot }) =>
        editor === "helix"
          ? new HelixAdapter({ workspaceRoot })
          : new NeovimAdapter({ workspaceRoot, sessionID }));
    this.events = options.events ?? {};
    this.now = options.now ?? (() => Date.now());
  }

  getState(sessionID: string): TrainingSessionState | null {
    return this.sessions.get(sessionID)?.state ?? null;
  }

  isActive(sessionID: string): boolean {
    return this.sessions.get(sessionID)?.state.active === true;
  }

  private requireRecord(sessionID: string): SessionRecord {
    const record = this.sessions.get(sessionID);
    if (!record || !record.state.active) {
      throw new Error(`Training Wheels Protocol is not active for session "${sessionID}".`);
    }
    return record;
  }

  private requireCurrentCell(record: SessionRecord): TrainingCell {
    const { cells, currentCellIndex } = record.state;
    const cell = cells[currentCellIndex];
    if (!cell) {
      throw new Error("No active training cell. Plan and open cells first.");
    }
    return cell;
  }

  private async commitState(
    record: SessionRecord,
    next: TrainingSessionState,
    activity?: { level: "info" | "warn" | "error"; message: string },
  ): Promise<TrainingSessionState> {
    record.state = sanitizeJsonState({ ...next, updatedAt: this.now() });
    await this.events.onStateChanged?.(record.state);
    if (activity) {
      await this.events.onActivity?.(record.state.sessionID, activity.level, activity.message);
      await this.cmux.log(record.state.cmux, activity.level, activity.message);
    }
    await this.syncSidebar(record.state);
    return record.state;
  }

  private async syncSidebar(state: TrainingSessionState): Promise<void> {
    if (!state.cmux.available) return;
    if (!state.active) {
      await this.cmux.clearSidebarStatus(state.cmux);
      return;
    }
    const total = state.cells.length;
    const accepted = state.cells.filter((c) => c.status === "accepted").length;
    const current = state.cells[state.currentCellIndex];

    if (total === 0) {
      await this.cmux.setSidebarStatus(state.cmux, "TW: planning cells", 0, "#3b82f6");
      return;
    }
    if (state.completed) {
      await this.cmux.setSidebarStatus(state.cmux, `TW: done (${total}/${total})`, 1, "#22c55e");
      return;
    }
    const driver = state.control === "human" ? "YOU" : "AGENT";
    const color = state.control === "human" ? "#f59e0b" : "#3b82f6";
    const label = `TW: ${state.currentCellIndex + 1}/${total} [${driver}] ${current?.title ?? ""}`.slice(
      0,
      48,
    );
    await this.cmux.setSidebarStatus(state.cmux, label, accepted / total, color);
  }

  private replaceCell(
    state: TrainingSessionState,
    index: number,
    updater: (cell: TrainingCell) => TrainingCell,
  ): TrainingSessionState {
    const cells = state.cells.map((cell, i) => (i === index ? updater(cell) : cell));
    return { ...state, cells };
  }

  private async captureSnapshot(editor: EditorAdapter, relativePath: string): Promise<FileSnapshot> {
    const rel = normalizePath(this.workspaceRoot, relativePath);
    const read = await editor.readFile(rel);
    return {
      path: rel,
      existed: read.existed,
      content: read.content,
    };
  }

  async startSession(input: {
    readonly sessionID: string;
    readonly task?: string;
    readonly editor?: EditorKind;
    readonly cmuxWorkspaceID?: string;
    readonly cmuxSurfaceID?: string;
  }): Promise<TrainingSessionState> {
    const existing = this.sessions.get(input.sessionID);
    const editorKind: EditorKind = input.editor ?? existing?.state.editor ?? "neovim";
    const reuseActiveSession = Boolean(existing?.state.active && existing.state.editor === editorKind);

    if (existing && !reuseActiveSession) {
      await existing.editor.quit();
      await existing.editor.close();
    }

    const editor = reuseActiveSession
      ? existing!.editor
      : this.createEditor({
          sessionID: input.sessionID,
          editor: editorKind,
          workspaceRoot: this.workspaceRoot,
        });

    // Start the right-side pane in a normal interactive shell first so the learner
    // watches every command (like `nvim --listen ... <file>`) get typed visibly.
    const cmux: CmuxBinding = await this.cmux.ensureHelperPane({
      cwd: this.workspaceRoot,
      initialCommand: `printf '\\n# Training Wheels Protocol ready (${editorKind}) — waiting for Cell 1...\\n'`,
      existing: reuseActiveSession ? existing?.state.cmux : undefined,
      workspaceID: input.cmuxWorkspaceID,
      callerSurfaceID: input.cmuxSurfaceID,
    });

    const initialState: TrainingSessionState = {
      sessionID: input.sessionID,
      active: true,
      completed: false,
      task: (input.task ?? existing?.state.task ?? "").trim(),
      editor: editorKind,
      control: "agent",
      currentCellIndex: -1,
      cells: [],
      cmux,
      ...(editor.socketPath ? { editorSocket: editor.socketPath } : {}),
      updatedAt: this.now(),
    };

    const record: SessionRecord = { state: initialState, editor };
    this.sessions.set(input.sessionID, record);

    const note = cmux.available
      ? `Started Training Wheels (${editorKind}) in right pane ${cmux.helperSurfaceID ?? ""}${cmux.note ? ` — ${cmux.note}` : ""}`.trim()
      : `Started Training Wheels (${editorKind}) without cmux pane (${cmux.note ?? "unavailable"})`;

    return this.commitState(record, initialState, { level: "info", message: note });
  }

  async stopSession(sessionID: string): Promise<TrainingSessionState | null> {
    const record = this.sessions.get(sessionID);
    if (!record) return null;

    await record.editor.quit();
    await record.editor.close();
    const stopped: TrainingSessionState = {
      ...record.state,
      active: false,
      control: "human",
    };
    return this.commitState(record, stopped, {
      level: "info",
      message: "Stopped Training Wheels Protocol",
    });
  }

  async planCells(
    sessionID: string,
    drafts: readonly CellDraft[],
    task?: string,
  ): Promise<TrainingSessionState> {
    const record = this.requireRecord(sessionID);
    if (drafts.length === 0) {
      throw new Error("At least one training cell is required.");
    }

    const cells: TrainingCell[] = drafts.map((draft, index) => ({
      id: `cell-${index + 1}`,
      index,
      title: draft.title.trim(),
      goal: draft.goal.trim(),
      targetFile: normalizePath(this.workspaceRoot, draft.targetFile),
      ...(typeof draft.targetLine === "number" ? { targetLine: draft.targetLine } : {}),
      status: "pending",
      preCellSnapshots: [],
      attempts: [],
      feedbackHistory: [],
    }));

    const next: TrainingSessionState = {
      ...omitLastError(record.state),
      task: task?.trim() ? task.trim() : record.state.task,
      completed: false,
      control: "agent",
      currentCellIndex: 0,
      cells,
    };

    return this.commitState(record, next, {
      level: "info",
      message: `Planned ${cells.length} training cells`,
    });
  }

  async openCell(sessionID: string, cellIndex?: number): Promise<TrainingSessionState> {
    const record = this.requireRecord(sessionID);
    const index = cellIndex ?? (record.state.currentCellIndex >= 0 ? record.state.currentCellIndex : 0);
    const cell = record.state.cells[index];
    if (!cell) {
      throw new Error(`Cell index ${index} does not exist.`);
    }

    let preCellSnapshots = [...cell.preCellSnapshots];
    if (!preCellSnapshots.some((s) => s.path === cell.targetFile)) {
      const snap = await this.captureSnapshot(record.editor, cell.targetFile);
      preCellSnapshots.push(snap);
    }

    // If the editor isn't running yet inside the right-side cmux shell, visibly type
    // the shell command (e.g. `mkdir -p docs && nvim --listen ... docs/index.html`).
    if (record.state.cmux.available && !(await record.editor.isConnected())) {
      const parentRel = path.posix.dirname(cell.targetFile);
      let needsMkdir = false;
      if (parentRel && parentRel !== ".") {
        try {
          await fs.access(path.resolve(this.workspaceRoot, parentRel));
        } catch {
          needsMkdir = true;
        }
      }
      const launchBase = record.editor.buildLaunchCommand(cell.targetFile);
      const visibleCmd = needsMkdir ? `mkdir -p ${shellQuote(parentRel)} && ${launchBase}` : launchBase;
      await this.cmux.typeCommand(record.state.cmux, visibleCmd);
      await record.editor.waitUntilConnected(4_000);
    }

    await record.editor.openFile(cell.targetFile, cell.targetLine);
    await record.editor.announce(
      `[Training Wheels] Cell ${index + 1}/${record.state.cells.length}: ${cell.title}`,
    );

    const next = this.replaceCell(
      {
        ...omitLastError(record.state),
        currentCellIndex: index,
        control: "agent",
      },
      index,
      (c) => ({
        ...c,
        status: "awaiting_choice",
        preCellSnapshots,
      }),
    );

    return this.commitState(record, next, {
      level: "info",
      message: `Opened Cell ${index + 1}: ${cell.title} (${cell.targetFile})`,
    });
  }

  async chooseMode(
    sessionID: string,
    mode: CellModeChoice,
  ): Promise<{ state: TrainingSessionState; promptText?: string }> {
    const record = this.requireRecord(sessionID);
    const cell = this.requireCurrentCell(record);

    if (cell.status !== "awaiting_choice") {
      throw new Error(
        `Cannot choose mode while cell "${cell.title}" is in status "${cell.status}".`,
      );
    }

    if (mode === "human") {
      const next = this.replaceCell(
        { ...omitLastError(record.state), control: "human" },
        cell.index,
        (c) => ({ ...c, status: "human_attempt" }),
      );
      const committed = await this.commitState(record, next, {
        level: "info",
        message: `Cell ${cell.index + 1}: learner driving (${cell.targetFile})`,
      });
      return { state: committed };
    }

    const next = this.replaceCell(
      { ...omitLastError(record.state), control: "agent" },
      cell.index,
      (c) => ({ ...c, status: "agent_writing" }),
    );
    const committed = await this.commitState(record, next, {
      level: "info",
      message: `Cell ${cell.index + 1}: agent implementing`,
    });

    const feedbackNote =
      cell.feedbackHistory.length > 0
        ? `\nLearner feedback from previous rejection(s):\n${cell.feedbackHistory.map((f, i) => `- #${i + 1}: ${f}`).join("\n")}`
        : "";

    const attemptNote =
      cell.attempts.length > 0
        ? `\nEarlier learner attempt count preserved in history: ${cell.attempts.length}.`
        : "";

    const promptText = [
      `Training Wheels Cell ${cell.index + 1}/${committed.cells.length}: "${cell.title}"`,
      `Goal: ${cell.goal}`,
      `Target file: ${cell.targetFile}${cell.targetLine ? `:${cell.targetLine}` : ""}`,
      `The learner chose [Let agent do this].`,
      feedbackNote,
      attemptNote,
      `Implement ONLY this cell using training_write_cell_code, explain your reasoning clearly, and stop to wait for [Accept] or [Reject].`,
    ]
      .filter(Boolean)
      .join("\n");

    return { state: committed, promptText };
  }

  async reviewAndUpdate(sessionID: string): Promise<{
    state: TrainingSessionState;
    attemptSummary: string;
    promptText: string;
  }> {
    const record = this.requireRecord(sessionID);
    const cell = this.requireCurrentCell(record);

    if (cell.status !== "human_attempt") {
      throw new Error(
        `Cannot review learner attempt while cell "${cell.title}" is in status "${cell.status}".`,
      );
    }

    const pathsToRead = new Set<string>([
      cell.targetFile,
      ...cell.preCellSnapshots.map((s) => s.path),
    ]);

    const attemptFiles: FileSnapshot[] = [];
    for (const relPath of pathsToRead) {
      attemptFiles.push(await this.captureSnapshot(record.editor, relPath));
    }

    const attemptSummary = summarizeSnapshotDiff(cell.preCellSnapshots, attemptFiles);
    const attempt: AttemptRecord = {
      attemptNumber: cell.attempts.length + 1,
      capturedAt: this.now(),
      files: attemptFiles,
      diffSummary: attemptSummary,
    };

    const next = this.replaceCell(
      { ...omitLastError(record.state), control: "agent" },
      cell.index,
      (c) => ({
        ...c,
        status: "agent_writing",
        attempts: [...c.attempts, attempt],
      }),
    );

    const committed = await this.commitState(record, next, {
      level: "info",
      message: `Cell ${cell.index + 1}: reviewing learner attempt #${attempt.attemptNumber}`,
    });

    const targetAttempt = attemptFiles.find((f) => f.path === cell.targetFile);
    const targetBefore = cell.preCellSnapshots.find((f) => f.path === cell.targetFile);

    const promptText = [
      `Training Wheels Cell ${cell.index + 1}/${committed.cells.length}: "${cell.title}"`,
      `Goal: ${cell.goal}`,
      `Target file: ${cell.targetFile}`,
      `The learner completed [Try it yourself] (attempt #${attempt.attemptNumber}) and clicked [Review and update the code].`,
      `Summary: ${attemptSummary}`,
      "",
      `--- Pre-cell content (State A) ---`,
      targetBefore?.existed ? targetBefore.content : "(file did not exist yet)",
      "",
      `--- Learner attempt (State B — may be code, partial code, or pseudocode) ---`,
      targetAttempt?.existed ? targetAttempt.content : "(empty)",
      "",
      `Instructions:`,
      `1. Clearly explain what worked in the learner's logic/pseudocode and what the shortcomings or missing edge cases are.`,
      `2. Call training_write_cell_code to cleanly write the final implementation for this cell in ${cell.targetFile} (replacing any pseudocode as if written cleanly from scratch) and include both explanation and reviewNotes.`,
      `3. Stop and wait for the learner to click [Accept] or [Reject].`,
    ].join("\n");

    return { state: committed, attemptSummary, promptText };
  }

  async writeCellCode(
    sessionID: string,
    input: WriteCellCodeInput,
  ): Promise<TrainingSessionState> {
    const record = this.requireRecord(sessionID);
    const cell = this.requireCurrentCell(record);

    const gate = this.checkAgentWritePermission(sessionID);
    if (!gate.allowed) {
      throw new Error(gate.reason ?? "Agent file writes are currently blocked by Training Wheels.");
    }

    if (input.files.length === 0) {
      throw new Error("writeCellCode requires at least one file update.");
    }

    const snapshots = [...cell.preCellSnapshots];
    for (const file of input.files) {
      const rel = normalizePath(this.workspaceRoot, file.path);
      if (!snapshots.some((s) => s.path === rel)) {
        snapshots.push(await this.captureSnapshot(record.editor, rel));
      }
    }

    for (const file of input.files) {
      const rel = normalizePath(this.workspaceRoot, file.path);
      const prevSnap = snapshots.find((s) => s.path === rel);
      const writeOpts: WriteFileOptions = {
        targetLine: file.line ?? input.targetLine,
        previousContent: prevSnap?.existed ? prevSnap.content : "",
        label: `Cell ${cell.index + 1}`,
        stream: true,
      };
      await record.editor.writeFile(rel, file.content, writeOpts);
    }
    await record.editor.announce(
      `[Training Wheels] Cell ${cell.index + 1} updated — press [a] Accept or [x] Reject`,
    );

    const next = this.replaceCell(
      { ...omitLastError(record.state), control: "agent" },
      cell.index,
      (c) => ({
        ...c,
        status: "awaiting_decision",
        preCellSnapshots: snapshots,
        agentExplanation: input.explanation.trim(),
        ...(input.reviewNotes?.trim() ? { reviewNotes: input.reviewNotes.trim() } : {}),
      }),
    );

    return this.commitState(record, next, {
      level: "info",
      message: `Cell ${cell.index + 1}: code written; awaiting Accept/Reject`,
    });
  }

  async decideCell(
    sessionID: string,
    decision: CellDecision,
    feedback?: string,
  ): Promise<{
    state: TrainingSessionState;
    rolledBackFiles: readonly string[];
    promptText?: string;
  }> {
    const record = this.requireRecord(sessionID);
    const cell = this.requireCurrentCell(record);

    if (cell.status !== "awaiting_decision") {
      throw new Error(
        `Cannot ${decision} cell "${cell.title}" while it is in status "${cell.status}".`,
      );
    }

    if (decision === "accept") {
      for (const snapshot of cell.preCellSnapshots) {
        await record.editor.clearHighlights(snapshot.path);
      }
      await record.editor.announce(`[Training Wheels] Cell ${cell.index + 1} accepted`);

      const isLast = cell.index >= record.state.cells.length - 1;
      const nextIndex = isLast ? cell.index : cell.index + 1;
      const next = this.replaceCell(
        {
          ...omitLastError(record.state),
          currentCellIndex: nextIndex,
          completed: isLast,
          control: "agent",
        },
        cell.index,
        (c) => ({ ...c, status: "accepted" }),
      );

      const committed = await this.commitState(record, next, {
        level: "info",
        message: `Cell ${cell.index + 1} accepted`,
      });

      const nextCell = committed.cells[nextIndex];
      const promptText = isLast
        ? `The learner accepted the final cell ("${cell.title}"). Summarize what was built across all ${committed.cells.length} cells and suggest one small verification command or follow-up check.`
        : `The learner accepted Cell ${cell.index + 1} ("${cell.title}"). Move to Cell ${nextIndex + 1} ("${nextCell?.title}") by calling training_open_cell for cellIndex=${nextIndex}, explain its goal briefly, and pause for [Try it yourself] or [Let agent do this].`;

      return { state: committed, rolledBackFiles: [], promptText };
    }

    // Reject -> restore State A (pre-cell clean state) for every file touched by this cell,
    // while keeping cell.attempts (State B history) intact for context.
    const rolledBackFiles: string[] = [];
    for (const snapshot of cell.preCellSnapshots) {
      await record.editor.clearHighlights(snapshot.path);
      await record.editor.revertFile(snapshot);
      rolledBackFiles.push(snapshot.path);
    }
    await record.editor.openFile(cell.targetFile, cell.targetLine);
    await record.editor.announce(
      `[Training Wheels] Cell ${cell.index + 1} rolled back to pre-cell state`,
    );

    const cleanedFeedback = feedback?.trim();
    const next = this.replaceCell(
      {
        ...omitLastError(record.state),
        control: "agent",
      },
      cell.index,
      (c) => {
        const { agentExplanation: _agentExplanation, reviewNotes: _reviewNotes, ...restCell } = c;
        return {
          ...restCell,
          status: "awaiting_choice",
          feedbackHistory: cleanedFeedback
            ? [...c.feedbackHistory, cleanedFeedback]
            : c.feedbackHistory,
        };
      },
    );

    const committed = await this.commitState(record, next, {
      level: "warn",
      message: `Cell ${cell.index + 1} rejected and rolled back (${rolledBackFiles.length} file(s))`,
    });

    const promptText = cleanedFeedback
      ? [
          `The learner rejected Cell ${cell.index + 1} ("${cell.title}").`,
          `Rolled back to pre-cell state (State A): ${rolledBackFiles.join(", ") || cell.targetFile}.`,
          `Learner's requested changes: ${cleanedFeedback}`,
          `Acknowledge the requested changes concisely and wait for the learner to pick [Try it yourself] or [Let agent do this] on this cell.`,
        ].join("\n")
      : [
          `The learner rejected Cell ${cell.index + 1} ("${cell.title}").`,
          `Rolled back to pre-cell state (State A): ${rolledBackFiles.join(", ") || cell.targetFile}.`,
          `Ask what changes the learner wants for this cell before proceeding.`,
        ].join("\n");

    return { state: committed, rolledBackFiles, promptText };
  }

  async takeControl(sessionID: string): Promise<TrainingSessionState> {
    const record = this.requireRecord(sessionID);
    await record.editor.announce("[Training Wheels] You are driving — edit freely");
    const next: TrainingSessionState = {
      ...omitLastError(record.state),
      control: "human",
    };
    return this.commitState(record, next, {
      level: "info",
      message: "Learner took manual control of the right-side editor",
    });
  }

  async giveControlBack(
    sessionID: string,
    note?: string,
  ): Promise<{ state: TrainingSessionState; resyncSummary: string; promptText: string }> {
    const record = this.requireRecord(sessionID);
    const current = record.state.cells[record.state.currentCellIndex];

    let resyncSummary = "Control returned to agent.";
    let liveBufferText = "";
    if (current) {
      const latest = await this.captureSnapshot(record.editor, current.targetFile);
      resyncSummary = summarizeSnapshotDiff(current.preCellSnapshots, [latest]);
      liveBufferText = latest.existed ? latest.content : "(file does not exist yet)";
    }

    let next: TrainingSessionState = {
      ...omitLastError(record.state),
      control: "agent",
    };
    if (current?.status === "human_attempt") {
      next = this.replaceCell(next, current.index, (c) => ({ ...c, status: "agent_writing" }));
    }

    await record.editor.announce("[Training Wheels] Control returned to agent");

    const committed = await this.commitState(record, next, {
      level: "info",
      message: `Control returned to agent (${resyncSummary})`,
    });

    const promptText = [
      `The learner handed control back to the agent.`,
      note?.trim() ? `Learner note: ${note.trim()}` : "",
      `Resync summary: ${resyncSummary}`,
      current ? `Current live content of ${current.targetFile}:\n${liveBufferText}` : "",
      `Continue from the learner's actual current code rather than an outdated plan.`,
    ]
      .filter(Boolean)
      .join("\n\n");

    return { state: committed, resyncSummary, promptText };
  }

  async runVisibleCommand(sessionID: string, command: string): Promise<{
    sent: boolean;
    screenTail: string;
  }> {
    const record = this.requireRecord(sessionID);
    if (record.state.control === "human") {
      throw new Error(
        "Cannot send shell commands to the right-side pane while the learner owns control.",
      );
    }
    const res = await this.cmux.runCommand(record.state.cmux, command, { charDelayMs: 18 });
    await this.events.onActivity?.(
      sessionID,
      res.sent ? "info" : "warn",
      res.sent ? `Ran visible command: ${command}` : `Failed to send command: ${command}`,
    );
    return { sent: res.sent, screenTail: res.screenTail };
  }

  checkAgentWritePermission(sessionID: string): WriteGateResult {
    const record = this.sessions.get(sessionID);
    if (!record || !record.state.active) {
      return { allowed: true };
    }
    if (record.state.control === "human") {
      return {
        allowed: false,
        reason:
          "Training Wheels gate: the learner currently owns control of the right-side editor. Wait until they click [Review and update the code] or give control back.",
      };
    }
    const current = record.state.cells[record.state.currentCellIndex];
    if (!current) {
      return {
        allowed: false,
        reason:
          "Training Wheels gate: plan cells with training_plan_cells and open a cell with training_open_cell before writing code.",
      };
    }
    if (current.status === "awaiting_choice") {
      return {
        allowed: false,
        reason: `Training Wheels gate: Cell ${current.index + 1} ("${current.title}") is waiting for the learner to choose [Try it yourself] or [Let agent do this].`,
      };
    }
    if (current.status === "human_attempt") {
      return {
        allowed: false,
        reason: `Training Wheels gate: Cell ${current.index + 1} ("${current.title}") is in learner attempt mode. Wait for [Review and update the code].`,
      };
    }
    if (current.status === "awaiting_decision") {
      return {
        allowed: false,
        reason: `Training Wheels gate: Cell ${current.index + 1} ("${current.title}") is awaiting learner [Accept] or [Reject]. Do not edit further until decided.`,
      };
    }
    if (current.status !== "agent_writing") {
      return {
        allowed: false,
        reason: `Training Wheels gate: Cell ${current.index + 1} is in status "${current.status}". Open the next cell before writing.`,
      };
    }
    return { allowed: true };
  }

  async dispose(): Promise<void> {
    for (const record of this.sessions.values()) {
      await record.editor.close();
    }
    this.sessions.clear();
  }
}
