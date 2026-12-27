import { describe, expect, test } from "bun:test";
import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
} from "@opencode/client";
import { formatAgentProgress, getAgentProgress, type AgentRun } from "../src/ui/agent-progress.js";
import type { TrainingSessionState } from "../src/shared/types.js";
import { buildTrainingInstructions } from "../src/server/commands.js";

const state: TrainingSessionState = {
  sessionID: "ses_progress",
  active: true,
  completed: false,
  task: "Add auth",
  editor: "neovim",
  control: "agent",
  currentCellIndex: -1,
  cells: [],
  cmux: { available: false },
  updatedAt: 1,
};
const run: AgentRun = { startedAt: 1000, waiting: false };
function assistant(
  id: string,
  content: SessionMessageAssistant["content"],
): SessionMessageAssistant {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "test" },
    time: { created: 1000 },
    content,
  };
}
function tool(
  id: string,
  status: "streaming" | "running" | "completed" | "error",
): SessionMessageAssistantTool {
  const states = {
    streaming: { status: "streaming", input: '{"path":' },
    running: { status: "running", input: { path: "src/auth.ts" } },
    completed: {
      status: "completed",
      input: { path: "src/auth.ts" },
      output: [{ type: "text", text: "secret output" }],
    },
    error: { status: "error", input: { path: "src/auth.ts" }, error: { message: "failed" } },
  } as const;
  return {
    type: "tool",
    id,
    name: "read",
    time: { created: 1000 },
    state: states[status],
  } as SessionMessageAssistantTool;
}
function cellState(status: TrainingSessionState["cells"][number]["status"]): TrainingSessionState {
  return {
    ...state,
    currentCellIndex: 0,
    cells: [
      {
        id: "cell-1",
        index: 0,
        title: "Auth",
        goal: "Add auth",
        targetFile: "src/auth.ts",
        status,
        attempts: [],
        feedbackHistory: [],
        preCellSnapshots: [],
      },
    ],
  };
}

describe("live agent progress", () => {
  test("shows activity immediately before any model text or execution event", () => {
    const progress = getAgentProgress(state, [], false, { ...run, waiting: true });
    expect(progress.busy).toBe(true);
    expect(progress.label).toContain("waiting for model output");
    expect(formatAgentProgress(progress, 5250)).toContain("4s");
    expect(formatAgentProgress(progress, 5250)).toContain("[t] Take control");
    expect(formatAgentProgress(progress, 5500)).not.toBe(formatAgentProgress(progress, 5250));
  });

  test("reflects cached partial responses and replacements without duplicated deltas", () => {
    const messages = [assistant("a", [{ type: "text", text: "Inspecting" }])];
    expect(getAgentProgress(state, messages, true, run).text).toBe("Inspecting");
    messages[0]!.content[0] = { type: "text", text: "Inspecting the auth route." };
    const progress = getAgentProgress(state, messages, true, run);
    expect(progress.text).toBe("Inspecting the auth route.");
    expect(progress.label).toBe("Responding");
  });

  test("only mirrors public text; shows tools even when there is no response", () => {
    const progress = getAgentProgress(
      state,
      [assistant("a", [{ type: "reasoning", text: "private thought" }, tool("t", "running")])],
      true,
      run,
    );
    expect(progress.text).toBe("");
    expect(progress.label).toBe("Running read — src/auth.ts");
    expect(progress.tools).toEqual(["Running read — src/auth.ts"]);
  });

  test("handles streaming tool input safely and shows completed/failed tools", () => {
    const progress = getAgentProgress(
      state,
      [assistant("a", [tool("t1", "completed"), tool("t2", "error"), tool("t3", "streaming")])],
      true,
      run,
    );
    expect(progress.label).toBe("Preparing read");
    expect(progress.tools).toEqual([
      "Done read — src/auth.ts",
      "Failed read — src/auth.ts",
      "Preparing read",
    ]);
    expect(JSON.stringify(progress)).not.toContain("secret output");
  });

  test("resets previews at handoff boundaries and the latest user turn", () => {
    const old = assistant("old", [{ type: "text", text: "Previous cell" }]);
    const next = assistant("new", [{ type: "text", text: "Current cell" }]);
    expect(
      getAgentProgress(state, [old], false, { ...run, afterMessageID: "old", waiting: true }).text,
    ).toBe("");
    expect(getAgentProgress(state, [old, next], true, { ...run, afterMessageID: "old" }).text).toBe(
      "Current cell",
    );
    const user = { id: "u", type: "user", time: { created: 1000 } } as SessionMessageInfo;
    expect(getAgentProgress(state, [old, user, next], true, run).text).toBe("Current cell");
  });

  test("keeps multiple model steps but bounds preview text and tool history", () => {
    const progress = getAgentProgress(
      state,
      [
        assistant("a", [{ type: "text", text: "a".repeat(3000) }, tool("t1", "completed")]),
        assistant("b", [
          { type: "text", text: "latest" },
          tool("t2", "completed"),
          tool("t3", "completed"),
          tool("t4", "running"),
        ]),
      ],
      true,
      run,
    );
    expect(progress.text.length).toBe(2000);
    expect(progress.text.endsWith("latest")).toBe(true);
    expect(progress.tools.length).toBe(3);
  });

  test("does not pretend an idle, finished, paused, or decision-waiting agent is working", () => {
    expect(getAgentProgress(state, [], false, run).busy).toBe(false);
    expect(getAgentProgress(state, [], false, run).label).toContain("Agent idle");
    expect(getAgentProgress(state, [], true, { ...run, endedAt: 2000 }).busy).toBe(false);
    expect(getAgentProgress({ ...state, control: "human" }, [], true, run).label).toContain(
      "You are driving",
    );
    expect(getAgentProgress(cellState("awaiting_choice"), [], true, run).label).toContain(
      "Waiting for you",
    );
    expect(getAgentProgress(cellState("awaiting_decision"), [], true, run).label).toContain(
      "Ready for review",
    );
    expect(getAgentProgress({ ...state, completed: true }, [], true, run).label).toBe(
      "All cells completed",
    );
    expect(getAgentProgress(null, [], true, run).label).toBe("");
    expect(getAgentProgress({ ...state, active: false }, [], true, run).text).toBe("");
  });

  test("exposes failures, retries, and permission waits instead of an endless spinner", () => {
    const failed = getAgentProgress(cellState("awaiting_decision"), [], true, {
      ...run,
      error: "Network failure",
    });
    expect(failed.busy).toBe(false);
    expect(failed.label).toBe("Agent stopped: Network failure");
    expect(formatAgentProgress(failed, 10000)).toBe(failed.label);
    const message = {
      ...assistant("a", []),
      retry: { attempt: 2, at: 2000, error: { message: "Rate limited" } },
    } as SessionMessageAssistant;
    expect(getAgentProgress(state, [message], true, run).label).toContain(
      "Retrying model request (attempt 2)",
    );
    const permission = getAgentProgress(state, [], true, run, true);
    expect(permission.busy).toBe(false);
    expect(permission.label).toContain("Waiting for permission");
  });

  test("asks the agent for public progress updates without requesting private reasoning", () => {
    const instructions = buildTrainingInstructions(state);
    expect(instructions).toContain("short public progress updates");
    expect(instructions).toContain("do not expose private chain-of-thought");
  });
});
