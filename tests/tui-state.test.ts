import { describe, expect, test } from "bun:test";
import type { TrainingSessionState } from "../src/shared/types.js";
import {
  formatCellStatusBadge,
  formatFooterStatus,
  getAvailableActions,
} from "../src/ui/review-panel.js";

function makeState(
  overrides: Partial<TrainingSessionState> = {},
): TrainingSessionState {
  return {
    sessionID: "ses_ui",
    active: true,
    completed: false,
    task: "Implement auth",
    editor: "neovim",
    control: "agent",
    currentCellIndex: 0,
    cells: [
      {
        id: "cell-1",
        index: 0,
        title: "Write login function",
        goal: "Validate credentials",
        targetFile: "src/auth.ts",
        status: "awaiting_choice",
        preCellSnapshots: [],
        attempts: [],
        feedbackHistory: [],
      },
    ],
    cmux: { available: true, helperSurfaceID: "surface:20" },
    updatedAt: 1,
    ...overrides,
  };
}

describe("review panel helpers", () => {
  test("formats cell status badges clearly", () => {
    expect(formatCellStatusBadge("pending")).toBe("[ ]");
    expect(formatCellStatusBadge("awaiting_choice")).toBe("[?]");
    expect(formatCellStatusBadge("human_attempt")).toBe("[YOU]");
    expect(formatCellStatusBadge("agent_writing")).toBe("[...]");
    expect(formatCellStatusBadge("awaiting_decision")).toBe("[REV]");
    expect(formatCellStatusBadge("accepted")).toBe("[x]");
  });

  test("formats footer status for planning, active cell, and completed sessions", () => {
    expect(formatFooterStatus(null)).toBe("");
    expect(formatFooterStatus(makeState({ active: false }))).toBe("");
    expect(formatFooterStatus(makeState({ cells: [], currentCellIndex: -1 }))).toBe(
      "TW: planning [AGENT]",
    );
    expect(formatFooterStatus(makeState({ control: "human" }))).toBe(
      "TW: 1/1 [YOU] Write login function",
    );
    expect(formatFooterStatus(makeState({ completed: true }))).toBe("TW: done (1/1)");
  });

  test("returns exact contextual actions for each notebook cell phase", () => {
    const choiceActions = getAvailableActions(makeState()).map((a) => a.id);
    expect(choiceActions).toEqual(["try_yourself", "let_agent", "take_control", "stop"]);

    const attemptState = makeState({
      control: "human",
      cells: [{ ...makeState().cells[0]!, status: "human_attempt" }],
    });
    expect(getAvailableActions(attemptState).map((a) => a.id)).toEqual([
      "review_and_update",
      "stop",
    ]);

    const decisionState = makeState({
      cells: [{ ...makeState().cells[0]!, status: "awaiting_decision" }],
    });
    expect(getAvailableActions(decisionState).map((a) => a.id)).toEqual([
      "accept",
      "reject",
      "take_control",
      "stop",
    ]);
  });
});
