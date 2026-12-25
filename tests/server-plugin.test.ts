import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { createTrainingWheelsServerPlugin, looksLikeMutatingShellCommand } from "../src/index.js";
import { CmuxAdapter } from "../src/server/adapters/cmux.js";
import { HelixAdapter } from "../src/server/adapters/helix.js";
import { TrainingProtocolEngine } from "../src/server/protocol.js";
import { learningPlan } from "./fixtures/learning.js";

function createMockPluginContext(directory: string) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  let rpcHandlers: Record<string, any> = {};
  const emittedEvents: Array<{ name: string; data: unknown }> = [];
  const toolBeforeHooks: Array<(event: any) => Promise<void> | void> = [];
  const instructions = new Map<string, string>();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const synthetics: Array<{ sessionID: string; text: string }> = [];

  const ctx = {
    location: { directory },
    options: {},
    rpc: {
      register: async (_def: unknown, handlers: Record<string, any>) => {
        rpcHandlers = handlers;
        return {
          dispose: async () => {},
          events: {
            emit: async (name: string, data: unknown) => {
              emittedEvents.push({ name, data });
            },
          },
        };
      },
    },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          namespace: () => {},
          add: (tool: any) => {
            const id = tool.options?.namespace
              ? `${tool.options.namespace}_${tool.name}`
              : tool.name;
            tools.set(id, tool);
          },
        });
        return { dispose: async () => {} };
      },
      hook: async (name: string, cb: (event: any) => Promise<void> | void) => {
        if (name === "execute.before") toolBeforeHooks.push(cb);
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          add: (def: any) => commands.set(def.name, def),
        });
        return { dispose: async () => {} };
      },
    },
    session: {
      instructions: {
        entry: {
          put: async ({
            sessionID,
            key,
            value,
          }: {
            sessionID: string;
            key: string;
            value: string;
          }) => {
            instructions.set(`${sessionID}:${key}`, value);
          },
          remove: async ({ sessionID, key }: { sessionID: string; key: string }) => {
            instructions.delete(`${sessionID}:${key}`);
          },
        },
      },
      prompt: async ({ sessionID, text }: { sessionID: string; text: string }) => {
        prompts.push({ sessionID, text });
      },
      synthetic: async ({ sessionID, text }: { sessionID: string; text: string }) => {
        synthetics.push({ sessionID, text });
      },
    },
  } as unknown as Plugin.Context;

  return {
    ctx,
    tools,
    commands,
    getRpcHandlers: () => rpcHandlers,
    emittedEvents,
    toolBeforeHooks,
    instructions,
    prompts,
    synthetics,
  };
}

describe("looksLikeMutatingShellCommand", () => {
  test("detects mutating shell commands while allowing read-only test/git inspection", () => {
    expect(looksLikeMutatingShellCommand("bun test")).toBe(false);
    expect(looksLikeMutatingShellCommand("git status --short")).toBe(false);
    expect(looksLikeMutatingShellCommand("echo hack > src/auth.ts")).toBe(true);
    expect(looksLikeMutatingShellCommand("sed -i '' 's/a/b/' src/auth.ts")).toBe(true);
    expect(looksLikeMutatingShellCommand("rm -f src/auth.ts")).toBe(true);
    expect(looksLikeMutatingShellCommand("git checkout -- src/auth.ts")).toBe(true);
  });
});

describe("server plugin integration", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tw-server-"));
    await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, "src/auth.ts"), "// clean\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("registers tools, commands, RPC handlers, and enforces write gates during training", async () => {
    const mock = createMockPluginContext(tmpDir);
    const plugin = createTrainingWheelsServerPlugin({
      createEngine: (ctx, events) =>
        new TrainingProtocolEngine({
          workspaceRoot: ctx.location.directory,
          cmux: new CmuxAdapter({
            runner: async () => ({ stdout: "", stderr: "disabled", exitCode: 1 }),
            env: {},
          }),
          createEditor: ({ workspaceRoot }) => new HelixAdapter({ workspaceRoot }),
          events,
        }),
    });

    const cleanup = await plugin.setup(mock.ctx);

    expect([...mock.tools.keys()].sort()).toEqual([
      "training_get_state",
      "training_open_cell",
      "training_plan_cells",
      "training_record_assessment",
      "training_record_learning_feedback",
      "training_record_verification",
      "training_run_visible_command",
      "training_write_cell_code",
    ]);
    expect(mock.commands.size).toBe(0);

    // Before training starts, direct edit hook allows execution.
    for (const hook of mock.toolBeforeHooks) {
      await hook({ tool: "edit", sessionID: "ses_a", input: {} });
    }

    // Start via RPC.
    const rpc = mock.getRpcHandlers();
    await rpc.start(
      { sessionID: "ses_a", task: "Add login" },
      { signal: new AbortController().signal, error: () => ({}) },
    );
    expect(mock.instructions.has("ses_a:training-wheels-protocol")).toBe(true);

    // Direct edit/write/patch and mutating shell are now blocked!
    expect(() => mock.toolBeforeHooks[0]!({ tool: "edit", sessionID: "ses_a", input: {} })).toThrow(
      /training_write_cell_code/,
    );
    expect(() =>
      mock.toolBeforeHooks[0]!({
        tool: "shell",
        sessionID: "ses_a",
        input: { command: "echo nope > src/auth.ts" },
      }),
    ).toThrow(/file-mutating shell command blocked/);

    // Read-only test command is allowed while agent drives.
    mock.toolBeforeHooks[0]!({
      tool: "shell",
      sessionID: "ses_a",
      input: { command: "bun test" },
    });

    // Plan and open Cell 1 via registered tools.
    await mock.tools.get("training_plan_cells").execute(
      {
        task: "Add login",
        cells: [
          {
            title: "Write login",
            goal: "Validate user",
            targetFile: "src/auth.ts",
            learning: learningPlan,
          },
        ],
      },
      { sessionID: "ses_a" },
    );
    await mock.tools.get("training_open_cell").execute({ cellIndex: 0 }, { sessionID: "ses_a" });

    // Learner chooses Try it yourself -> shell commands blocked while human owns control.
    await rpc.choose_mode({ sessionID: "ses_a", mode: "human" }, { error: () => ({}) });
    expect(() =>
      mock.toolBeforeHooks[0]!({
        tool: "shell",
        sessionID: "ses_a",
        input: { command: "bun test" },
      }),
    ).toThrow(/learner currently owns control/);

    // Stop clears instructions and re-enables normal edits.
    await rpc.stop({ sessionID: "ses_a" }, { error: () => ({}) });
    expect(mock.instructions.has("ses_a:training-wheels-protocol")).toBe(false);
    mock.toolBeforeHooks[0]!({ tool: "edit", sessionID: "ses_a", input: {} });

    await cleanup?.();
  });
});
