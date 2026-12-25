import { describe, expect, test } from "bun:test";
import tuiPlugin from "../src/tui.js";
import type { TrainingSessionState } from "../src/shared/types.js";
import { getAgentProgress } from "../src/ui/agent-progress.js";

function setupTui(prompt: () => Promise<void> = async () => {}) {
  const sessions: Record<string, TrainingSessionState> = {};
  const rpcListeners = new Map<string, (event: any) => void>();
  let executionListener: (event: any) => void = () => {};
  let memory: any;
  let commands: any[] = [];
  const toasts: any[] = [];
  const removed: string[] = [];
  const state = (sessionID: string): TrainingSessionState => ({
    sessionID,
    active: true,
    completed: false,
    task: "Auth",
    editor: "neovim",
    control: "agent",
    currentCellIndex: -1,
    cells: [],
    cmux: { available: true },
    updatedAt: 1,
  });
  const context = {
    storage: {
      memory: (_key: string, { initial }: any) => {
        memory = initial;
        return [memory, (mutate: (draft: any) => void) => mutate(memory)];
      },
    },
    client: {
      rpc: () => ({
        start: async ({ sessionID }: any) => {
          sessions[sessionID] = state(sessionID);
          return { state: sessions[sessionID] };
        },
        events: {
          on: (name: string, cb: (event: any) => void) => {
            rpcListeners.set(name, cb);
            return () => removed.push(name);
          },
        },
      }),
      session: { prompt },
    },
    data: {
      location: { default: () => ({ directory: "/project" }) },
      listen: (cb: (event: any) => void) => {
        executionListener = cb;
        return () => removed.push("execution");
      },
      session: {
        message: { list: () => [] },
        status: () => "idle",
        permission: { list: () => [] },
      },
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "ses_a" }) },
      toast: { show: (toast: any) => toasts.push(toast) },
      panel: { open: () => true },
      slot: () => () => removed.push("slot"),
    },
    keymap: {
      layer: (factory: () => any) => {
        commands = factory().commands;
      },
    },
  } as unknown as Parameters<typeof tuiPlugin.setup>[0];
  const cleanup = tuiPlugin.setup(context);
  return {
    memory,
    toasts,
    removed,
    cleanup: async () => {
      const dispose = await cleanup;
      if (dispose) await dispose();
    },
    start: (task: string) =>
      commands.find((command) => command.id === "training-wheels.protocol").run(task),
    activity: (sessionID: string, level: string, message: string) =>
      rpcListeners.get("activity")!({ data: { sessionID, level, message } }),
    execution: (type: string, data: any) => executionListener({ details: { type, data } }),
    addSession: (sessionID: string) => {
      memory.sessions[sessionID] = state(sessionID);
    },
  };
}

describe("TUI live progress wiring", () => {
  test("marks a submitted prompt working immediately and settles execution status", async () => {
    let resolvePrompt!: () => void;
    const tui = setupTui(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        }),
    );
    const start = tui.start("Add auth");
    await Promise.resolve();
    expect(tui.memory.runs.ses_a.waiting).toBe(true);
    expect(getAgentProgress(tui.memory.sessions.ses_a, [], false, tui.memory.runs.ses_a).busy).toBe(
      true,
    );
    const startedAt = tui.memory.runs.ses_a.startedAt;
    tui.execution("session.execution.started", { sessionID: "ses_a" });
    expect(tui.memory.runs.ses_a.startedAt).toBe(startedAt);
    expect(tui.memory.runs.ses_a.waiting).toBe(false);
    resolvePrompt();
    await start;
    tui.execution("session.execution.succeeded", { sessionID: "ses_a" });
    expect(tui.memory.runs.ses_a.endedAt).toBeNumber();
    expect(getAgentProgress(tui.memory.sessions.ses_a, [], true, tui.memory.runs.ses_a).busy).toBe(
      false,
    );
    await tui.cleanup();
    expect(tui.removed).toEqual(["state_changed", "activity", "execution", "slot", "slot"]);
  });

  test("keeps informational activity bounded and isolates background-session warnings", async () => {
    const tui = setupTui();
    await tui.start("Auth");
    tui.addSession("ses_b");
    for (let i = 0; i < 10; i++) tui.activity("ses_a", "info", `Update ${i}`);
    expect(tui.memory.activities.ses_a.map((item: any) => item.message)).toEqual([
      "Update 7",
      "Update 8",
      "Update 9",
    ]);
    const toastCount = tui.toasts.length;
    tui.activity("ses_b", "warn", "Background warning");
    expect(tui.toasts.length).toBe(toastCount);
    expect(tui.memory.activities.ses_b[0].message).toBe("Background warning");
    tui.activity("ses_a", "error", "Active error");
    expect(tui.toasts.at(-1).message).toBe("Active error");
    tui.activity("ses_missing", "warn", "Ignore inactive session");
    expect(tui.memory.activities.ses_missing).toBeUndefined();
    await tui.cleanup();
  });

  test("handles submission failure and execution failure/interruption without hanging", async () => {
    const tui = setupTui(async () => {
      throw new Error("Offline");
    });
    await tui.start("Auth");
    expect(tui.memory.runs.ses_a.waiting).toBe(false);
    expect(tui.memory.runs.ses_a.error).toBe("Offline");
    expect(tui.toasts.at(-1).message).toBe("Offline");
    tui.execution("session.execution.started", { sessionID: "ses_a" });
    expect(tui.memory.runs.ses_a.error).toBeUndefined();
    tui.execution("session.execution.failed", {
      sessionID: "ses_a",
      error: { message: "Rate limit" },
    });
    expect(tui.memory.runs.ses_a.error).toBe("Rate limit");
    tui.execution("session.execution.started", { sessionID: "ses_a" });
    tui.execution("session.execution.interrupted", { sessionID: "ses_a", reason: "user" });
    expect(tui.memory.runs.ses_a.error).toBe("Interrupted (user)");
    await tui.cleanup();
  });
});
