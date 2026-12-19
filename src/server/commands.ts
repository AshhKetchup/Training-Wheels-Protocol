import type { Plugin } from "@opencode/plugin";
import { parseProtocolArgs, type TrainingSessionState } from "../shared/types.js";
import type { TrainingProtocolEngine } from "./protocol.js";

export const TRAINING_INSTRUCTION_KEY = "training-wheels-protocol";

export function buildTrainingInstructions(state: TrainingSessionState): string {
  return [
    `Training Wheels Protocol is ACTIVE for this session (editor: ${state.editor}).`,
    `Treat the work like an interactive coding notebook made of small, sequential cells:`,
    `1. Inspect the real project structure first (read/glob/grep only). Do NOT hardcode file names.`,
    `2. Call training_plan_cells to divide the feature into small logical cells (e.g. function, route, test).`,
    `3. Call training_open_cell for the current cell, explain its goal clearly, and STOP so the learner can choose [Try it yourself] or [Let agent do this].`,
    `4. Never use raw edit/write/patch while Training Wheels is active. Only write code with training_write_cell_code after the learner allows it.`,
    `5. If the learner wrote code or pseudocode in [Try it yourself], explain what worked and what the shortcomings were before rewriting the clean final implementation via training_write_cell_code.`,
    `6. After calling training_write_cell_code, STOP and wait for the learner to choose [Accept] or [Reject]. Never advance to the next cell early.`,
  ].join("\n");
}

export async function syncSessionInstructions(
  ctx: Plugin.Context,
  state: TrainingSessionState | null,
  sessionID: string,
): Promise<void> {
  try {
    if (state?.active) {
      await ctx.session.instructions.entry.put({
        sessionID,
        key: TRAINING_INSTRUCTION_KEY,
        value: buildTrainingInstructions(state),
      });
    } else {
      await ctx.session.instructions.entry.remove({
        sessionID,
        key: TRAINING_INSTRUCTION_KEY,
      });
    }
  } catch {
    // Session instructions sync is best-effort if the session is closing or unavailable.
  }
}

export async function registerTrainingCommands(
  ctx: Plugin.Context,
  engine: TrainingProtocolEngine,
) {
  return ctx.command.transform((editor) => {
    editor.add({
      name: "training-wheels-protocol",
      description:
        "Start or control the Training Wheels notebook learning protocol (subcommands: <task>, status, take-control, give-back, stop).",
      execute: async ({ sessionID, prompt, delivery }) => {
        const parsed = parseProtocolArgs(prompt.text);

        switch (parsed.action) {
          case "status": {
            const state = engine.getState(sessionID);
            const summary = state
              ? `Training Wheels (${state.active ? "ACTIVE" : "STOPPED"}) | editor=${state.editor} | control=${state.control} | cell=${state.currentCellIndex + 1}/${state.cells.length}`
              : "Training Wheels Protocol is not active for this session.";
            await ctx.session.synthetic({ sessionID, text: summary });
            return;
          }
          case "stop": {
            const stopped = await engine.stopSession(sessionID);
            await syncSessionInstructions(ctx, stopped, sessionID);
            await ctx.session.synthetic({
              sessionID,
              text: "Training Wheels Protocol stopped. Normal editing tools are re-enabled.",
            });
            return;
          }
          case "take_control": {
            await engine.takeControl(sessionID);
            await ctx.session.synthetic({
              sessionID,
              text: "You now have control of the right-side editor. Run `/training-wheels-protocol give-back` or use the panel when ready.",
            });
            return;
          }
          case "give_back": {
            const res = await engine.giveControlBack(sessionID, parsed.note);
            await ctx.session.prompt({
              sessionID,
              text: res.promptText,
              delivery,
            });
            return;
          }
          case "panel": {
            await ctx.session.synthetic({
              sessionID,
              text: "Open the Training Wheels panel from the TUI command palette or run `/training-wheels-protocol panel` in the TUI.",
            });
            return;
          }
          case "start": {
            const state = await engine.startSession({
              sessionID,
              task: parsed.task,
              editor: parsed.editor,
            });
            await syncSessionInstructions(ctx, state, sessionID);

            const kickoff = parsed.task
              ? [
                  `Training Wheels Protocol started for task: "${parsed.task}".`,
                  `Inspect the relevant files in this project first, then call training_plan_cells to break this task into small notebook cells, then call training_open_cell for cell 0 and wait for my choice.`,
                ].join("\n")
              : `Training Wheels Protocol started (${state.editor}, right pane ${state.cmux.available ? state.cmux.helperSurfaceID ?? "ready" : "unavailable"}). Ask me what feature or bug I want to build step-by-step.`;

            await ctx.session.prompt({
              sessionID,
              text: kickoff,
              delivery,
            });
          }
        }
      },
    });
  });
}
