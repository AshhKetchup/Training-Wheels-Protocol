import { describe, expect, test } from "bun:test";
import { TrainingWheelsRpc } from "../src/rpc.js";
import { getCurrentCell, parseProtocolArgs, type TrainingSessionState } from "../src/shared/types.js";

describe("parseProtocolArgs", () => {
  test("parses empty input as start with empty task", () => {
    expect(parseProtocolArgs("")).toEqual({ action: "start", task: "" });
    expect(parseProtocolArgs("   ")).toEqual({ action: "start", task: "" });
  });

  test("parses explicit control subcommands", () => {
    expect(parseProtocolArgs("status")).toEqual({ action: "status" });
    expect(parseProtocolArgs("panel")).toEqual({ action: "panel" });
    expect(parseProtocolArgs("stop")).toEqual({ action: "stop" });
    expect(parseProtocolArgs("take-control")).toEqual({ action: "take_control" });
    expect(parseProtocolArgs("pause")).toEqual({ action: "take_control" });
    expect(parseProtocolArgs("give-back finished password check")).toEqual({
      action: "give_back",
      note: "finished password check",
    });
    expect(parseProtocolArgs("resume")).toEqual({ action: "give_back", note: "" });
  });

  test("parses task descriptions and optional editor flags", () => {
    expect(parseProtocolArgs("implement auth in nextjs")).toEqual({
      action: "start",
      task: "implement auth in nextjs",
    });
    expect(parseProtocolArgs("start --editor nvim add login route")).toEqual({
      action: "start",
      task: "add login route",
      editor: "neovim",
    });
    expect(parseProtocolArgs("-e hx add logout")).toEqual({
      action: "start",
      task: "add logout",
      editor: "helix",
    });
  });
});

describe("getCurrentCell", () => {
  test("returns active cell or undefined when out of bounds", () => {
    const base: TrainingSessionState = {
      sessionID: "ses_1",
      active: true,
      completed: false,
      task: "auth",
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
      cmux: { available: false },
      updatedAt: 1,
    };

    expect(getCurrentCell(base)?.id).toBe("cell-1");
    expect(getCurrentCell({ ...base, currentCellIndex: 1 })).toBeUndefined();
    expect(getCurrentCell(null)).toBeUndefined();
  });
});

describe("TrainingWheelsRpc", () => {
  test("exposes expected RPC id, methods, and events", () => {
    expect(TrainingWheelsRpc.id).toBe("training-wheels");
    expect(Object.keys(TrainingWheelsRpc.methods).sort()).toEqual([
      "choose_mode",
      "decide_cell",
      "give_control_back",
      "keep_implementation",
      "prepare_verification",
      "request_hint",
      "retry_attempt",
      "review_and_update",
      "start",
      "status",
      "stop",
      "submit_learning_answer",
      "take_control",
      "use_agent_solution",
    ]);
    expect(Object.keys(TrainingWheelsRpc.events).sort()).toEqual([
      "activity",
      "state_changed",
    ]);
  });
});
