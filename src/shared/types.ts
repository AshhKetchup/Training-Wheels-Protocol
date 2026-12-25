import type {
  AttemptAssessment,
  CellLearningPlan,
  CellLearningProgress,
  LearningNotebookEntry,
} from "./learning.js";

export type ControlOwner = "agent" | "human";

export type EditorKind = "neovim" | "helix";

export type CellStatus =
  | "pending"
  | "awaiting_choice"
  | "human_attempt"
  | "agent_writing"
  | "agent_reviewing"
  | "awaiting_revision"
  | "agent_checking"
  | "awaiting_decision"
  | "accepted";

export type CellModeChoice = "human" | "agent";

export type CellDecision = "accept" | "reject";

export interface FileSnapshot {
  /** Workspace-relative normalized path (POSIX slashes). */
  readonly path: string;
  readonly existed: boolean;
  readonly content: string;
}

export interface AttemptRecord {
  readonly attemptNumber: number;
  readonly capturedAt: number;
  readonly files: readonly FileSnapshot[];
  readonly diffSummary: string;
  readonly hintsUsed?: number;
  readonly solutionViewed?: boolean;
  readonly assessment?: AttemptAssessment;
}

export interface CellDraft {
  readonly title: string;
  readonly goal: string;
  readonly targetFile: string;
  readonly targetLine?: number;
  readonly learning?: CellLearningPlan;
}

export interface TrainingCell {
  readonly id: string;
  readonly index: number;
  readonly title: string;
  readonly goal: string;
  readonly targetFile: string;
  readonly targetLine?: number;
  readonly status: CellStatus;
  /** State A: clean file snapshots captured immediately before this cell started. */
  readonly preCellSnapshots: readonly FileSnapshot[];
  /** State B history: every learner code/pseudocode attempt preserved across rejections. */
  readonly attempts: readonly AttemptRecord[];
  /** Learner rejection notes recorded when revisiting this cell. */
  readonly feedbackHistory: readonly string[];
  readonly agentExplanation?: string;
  readonly reviewNotes?: string;
  readonly learning?: CellLearningPlan;
  readonly learningProgress?: CellLearningProgress;
}

export interface CmuxBinding {
  readonly available: boolean;
  readonly workspaceID?: string;
  readonly callerSurfaceID?: string;
  readonly helperPaneID?: string;
  readonly helperSurfaceID?: string;
  readonly note?: string;
}

export interface TrainingSessionState {
  readonly sessionID: string;
  readonly active: boolean;
  readonly completed: boolean;
  readonly task: string;
  readonly editor: EditorKind;
  readonly control: ControlOwner;
  readonly currentCellIndex: number;
  readonly cells: readonly TrainingCell[];
  readonly cmux: CmuxBinding;
  readonly editorSocket?: string;
  readonly lastError?: string;
  readonly updatedAt: number;
  readonly learningNotebook?: readonly LearningNotebookEntry[];
  readonly notebookWarning?: string;
}

export type ProtocolSubcommand =
  | { readonly action: "start"; readonly task: string; readonly editor?: EditorKind }
  | { readonly action: "status" }
  | { readonly action: "panel" }
  | { readonly action: "stop" }
  | { readonly action: "take_control" }
  | { readonly action: "give_back"; readonly note: string };

/**
 * Parses raw arguments passed to `/training-wheels-protocol ...`.
 *
 * Supported forms:
 * - `` (empty) -> start with empty task
 * - `status` -> inspect current session
 * - `panel` -> open/focus review panel
 * - `stop` -> end protocol session
 * - `pause` | `take-control` -> hand editor control to learner
 * - `resume [note]` | `give-back [note]` -> return control to agent with resync
 * - `[--editor neovim|helix] <task>` -> start protocol for `<task>`
 */
export function parseProtocolArgs(raw?: string): ProtocolSubcommand {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { action: "start", task: "" };
  }

  const tokens = trimmed.split(/\s+/);
  const first = tokens[0]!.toLowerCase();
  const rest = trimmed.slice(tokens[0]!.length).trim();

  switch (first) {
    case "status":
      return { action: "status" };
    case "panel":
      return { action: "panel" };
    case "stop":
    case "end":
    case "exit":
      return { action: "stop" };
    case "pause":
    case "take-control":
    case "take":
      return { action: "take_control" };
    case "resume":
    case "give-back":
    case "handback":
      return { action: "give_back", note: rest };
    default: {
      let editor: EditorKind | undefined;
      const taskTokens: string[] = [];
      let i = 0;
      if (first === "start") {
        i = 1;
      }
      while (i < tokens.length) {
        const token = tokens[i]!;
        if ((token === "--editor" || token === "-e") && i + 1 < tokens.length) {
          const candidate = tokens[i + 1]!.toLowerCase();
          if (candidate === "neovim" || candidate === "nvim") {
            editor = "neovim";
            i += 2;
            continue;
          }
          if (candidate === "helix" || candidate === "hx") {
            editor = "helix";
            i += 2;
            continue;
          }
        }
        taskTokens.push(token);
        i += 1;
      }
      return {
        action: "start",
        task: taskTokens.join(" ").trim(),
        ...(editor ? { editor } : {}),
      };
    }
  }
}

export function getCurrentCell(
  state: TrainingSessionState | null | undefined,
): TrainingCell | undefined {
  if (!state) return undefined;
  if (state.currentCellIndex < 0 || state.currentCellIndex >= state.cells.length) return undefined;
  return state.cells[state.currentCellIndex];
}

export function formatRpcError(error: unknown): string {
  if (error instanceof Error) {
    const typed = (error as { type?: unknown }).type;
    const message = error.message || error.name || "Unknown error";
    return typeof typed === "string" && typed.trim() ? `${typed.trim()}: ${message}` : message;
  }

  if (typeof error === "string") {
    return error;
  }

  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const type =
      typeof record.type === "string" && record.type.trim() ? record.type.trim() : undefined;
    const message =
      typeof record.message === "string" && record.message.trim()
        ? record.message.trim()
        : undefined;
    if (message) {
      return type ? `${type}: ${message}` : message;
    }
    try {
      const serialized = JSON.stringify(error);
      if (serialized) return serialized;
    } catch {
      // Fall through to String(error) for circular structures.
    }
  }

  return String(error);
}
