import { Plugin } from "@opencode/plugin";
import {
  TrainingWheelsRpc,
  type RpcChooseModeInput,
  type RpcDecideCellInput,
  type RpcGiveControlBackInput,
  type RpcStartInput,
} from "./rpc.js";
import { registerTrainingCommands, syncSessionInstructions } from "./server/commands.js";
import { TrainingProtocolEngine } from "./server/protocol.js";
import { registerTrainingTools } from "./server/tools.js";

const BLOCKED_DIRECT_WRITE_TOOLS = new Set(["edit", "write", "patch"]);

const MUTATING_SHELL_PATTERNS: readonly RegExp[] = [
  /(^|[;&|]\s*)(rm|mv|cp|chmod|chown|truncate)\b/,
  /(^|[;&|]\s*)(sed|perl)\s+[^|;&]*-i/,
  /(^|[;&|]\s*)git\s+(checkout|reset|clean|apply|rebase|merge|cherry-pick)\b/,
  /(^|[^0-9])>>?\s*[^\s&]/,
  /\|\s*tee\b/,
];

export function looksLikeMutatingShellCommand(command: string): boolean {
  return MUTATING_SHELL_PATTERNS.some((pattern) => pattern.test(command));
}

export function createTrainingWheelsServerPlugin(options?: {
  readonly createEngine?: (
    ctx: Plugin.Context,
    events: {
      onStateChanged: (state: any) => Promise<void>;
      onActivity: (sessionID: string, level: "info" | "warn" | "error", message: string) => Promise<void>;
    },
  ) => TrainingProtocolEngine;
}) {
  return Plugin.define({
    id: "opencode-training-wheels",
    async setup(ctx) {
      let emitStateChanged: ((sessionID: string, state: unknown) => Promise<void>) | undefined;
      let emitActivity:
        | ((sessionID: string, level: "info" | "warn" | "error", message: string) => Promise<void>)
        | undefined;

      const engineEvents = {
        onStateChanged: async (state: { sessionID: string }) => {
          await emitStateChanged?.(state.sessionID, state);
        },
        onActivity: async (
          sessionID: string,
          level: "info" | "warn" | "error",
          message: string,
        ) => {
          await emitActivity?.(sessionID, level, message);
        },
      };

      const engine = options?.createEngine
        ? options.createEngine(ctx, engineEvents)
        : new TrainingProtocolEngine({
            workspaceRoot: ctx.location.directory,
            events: engineEvents,
          });

      const rpcRegistration = await ctx.rpc.register(TrainingWheelsRpc, {
        start: async (raw, rpcCtx) => {
          const input = raw as RpcStartInput;
          try {
            const state = await engine.startSession(input);
            await syncSessionInstructions(ctx, state, input.sessionID);
            return { state };
          } catch (error) {
            return rpcCtx.error("setup_failed", String(error), {
              sessionID: input.sessionID,
              reason: String(error),
            });
          }
        },
        stop: async (raw) => {
          const { sessionID } = raw as { sessionID: string };
          const state = await engine.stopSession(sessionID);
          await syncSessionInstructions(ctx, state, sessionID);
          return { state };
        },
        status: async (raw) => {
          const { sessionID } = raw as { sessionID: string };
          return { state: engine.getState(sessionID) };
        },
        choose_mode: async (raw, rpcCtx) => {
          const input = raw as RpcChooseModeInput;
          try {
            return await engine.chooseMode(input.sessionID, input.mode);
          } catch (error) {
            return rpcCtx.error("invalid_state", String(error), {
              sessionID: input.sessionID,
              reason: String(error),
            });
          }
        },
        review_and_update: async (raw, rpcCtx) => {
          const { sessionID } = raw as { sessionID: string };
          try {
            return await engine.reviewAndUpdate(sessionID);
          } catch (error) {
            return rpcCtx.error("invalid_state", String(error), {
              sessionID: sessionID,
              reason: String(error),
            });
          }
        },
        decide_cell: async (raw, rpcCtx) => {
          const input = raw as RpcDecideCellInput;
          try {
            return await engine.decideCell(input.sessionID, input.decision, input.feedback);
          } catch (error) {
            return rpcCtx.error("invalid_state", String(error), {
              sessionID: input.sessionID,
              reason: String(error),
            });
          }
        },
        take_control: async (raw, rpcCtx) => {
          const { sessionID } = raw as { sessionID: string };
          try {
            const state = await engine.takeControl(sessionID);
            return { state };
          } catch (error) {
            return rpcCtx.error("invalid_state", String(error), {
              sessionID,
              reason: String(error),
            });
          }
        },
        give_control_back: async (raw, rpcCtx) => {
          const input = raw as RpcGiveControlBackInput;
          try {
            return await engine.giveControlBack(input.sessionID, input.note);
          } catch (error) {
            return rpcCtx.error("invalid_state", String(error), {
              sessionID: input.sessionID,
              reason: String(error),
            });
          }
        },
      });

      emitStateChanged = async (sessionID, state) => {
        await rpcRegistration.events.emit("state_changed", {
          sessionID,
          state: state as Record<string, unknown>,
        });
      };
      emitActivity = async (sessionID, level, message) => {
        await rpcRegistration.events.emit("activity", { sessionID, level, message });
      };

      const toolRegistration = await registerTrainingTools(ctx, engine);
      const commandRegistration = await registerTrainingCommands(ctx, engine);

      const toolBeforeHook = await ctx.tool.hook("execute.before", (event) => {
        if (!engine.isActive(event.sessionID)) return;

        if (BLOCKED_DIRECT_WRITE_TOOLS.has(event.tool)) {
          throw new Error(
            `Training Wheels Protocol is active: direct "${event.tool}" calls are blocked so every edit stays visible and rollback-safe. Use training_write_cell_code after the learner allows editing the current cell.`,
          );
        }

        if (event.tool === "shell") {
          const cmd =
            typeof (event.input as { command?: unknown })?.command === "string"
              ? (event.input as { command: string }).command
              : "";
          const gate = engine.checkAgentWritePermission(event.sessionID);
          if (engine.getState(event.sessionID)?.control === "human") {
            throw new Error(
              gate.reason ??
                "Training Wheels gate: shell commands are paused while the learner owns control.",
            );
          }
          if (looksLikeMutatingShellCommand(cmd)) {
            throw new Error(
              `Training Wheels gate: file-mutating shell command blocked ("${cmd}"). Use training_write_cell_code so changes stay visible in the editor and rollback-safe.`,
            );
          }
        }
      });

      return async () => {
        await toolBeforeHook.dispose();
        await commandRegistration.dispose();
        await toolRegistration.dispose();
        await rpcRegistration.dispose();
        await engine.dispose();
      };
    },
  });
}

export default createTrainingWheelsServerPlugin();
