import { describe, expect, test } from "bun:test";
import { formatRpcError, type TrainingSessionState } from "../src/shared/types.js";
import {
  formatCellStatusBadge,
  formatFooterStatus,
  getAvailableActions,
} from "../src/ui/review-panel.js";
import { learningPlan } from "./fixtures/learning.js";

function makeState(overrides: Partial<TrainingSessionState> = {}): TrainingSessionState {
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
    expect(formatCellStatusBadge("agent_reviewing")).toBe("[SCORE]");
    expect(formatCellStatusBadge("agent_checking")).toBe("[TEST]");
    expect(formatCellStatusBadge("awaiting_revision")).toBe("[FEEDBACK]");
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

  test("exposes hints, optional checkpoints, and explicit post-review decisions without write-bypass actions", () => {
    const cell = { ...makeState().cells[0]!, learning: learningPlan };
    const attempt = makeState({ control: "human", cells: [{ ...cell, status: "human_attempt" }] });
    expect(getAvailableActions(attempt).map((action) => action.id)).toEqual([
      "review_and_update",
      "hint",
      "predict",
      "verify",
      "stop",
    ]);
    const feedback = makeState({
      control: "human",
      cells: [{ ...cell, status: "awaiting_revision" }],
    });
    const ids = getAvailableActions(feedback).map((action) => action.id);
    expect(ids).toEqual([
      "retry_attempt",
      "keep_implementation",
      "use_agent_solution",
      "hint",
      "predict",
      "verify",
      "explain_back",
      "transfer",
      "stop",
    ]);
    expect(ids).not.toContain("give_back");
    const completed = makeState({ completed: true, cells: [{ ...cell, status: "accepted" }] });
    expect(getAvailableActions(completed).map((action) => action.id)).toEqual([
      "explain_back",
      "transfer",
      "stop",
    ]);
  });
});

describe("formatRpcError", () => {
  test("extracts messages from Error instances", () => {
    expect(formatRpcError(new Error("Connection refused"))).toBe("Connection refused");

    const typedError = Object.assign(new Error("Bad state"), { type: "rpc.invalid_state" });
    expect(formatRpcError(typedError)).toBe("rpc.invalid_state: Bad state");
  });

  test("formats plain RPC error objects with type and message", () => {
    expect(formatRpcError({ type: "rpc.internal", message: "boom" })).toBe("rpc.internal: boom");
    expect(formatRpcError({ message: "only message" })).toBe("only message");
  });

  test("preserves plain string errors", () => {
    expect(formatRpcError("something went wrong")).toBe("something went wrong");
  });

  test("serializes nested objects instead of returning [object Object]", () => {
    const formatted = formatRpcError({
      code: 500,
      details: { field: "state.lastError", reason: "Expected JSON value" },
    });
    expect(formatted).not.toBe("[object Object]");
    expect(formatted).toBe(
      '{"code":500,"details":{"field":"state.lastError","reason":"Expected JSON value"}}',
    );
  });

  test("handles circular objects safely without throwing", () => {
    const circular: Record<string, unknown> = { name: "loop" };
    circular.self = circular;
    expect(typeof formatRpcError(circular)).toBe("string");
  });
});
