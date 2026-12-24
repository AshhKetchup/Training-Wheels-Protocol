import type { Plugin } from "@opencode/plugin";
import type { TrainingSessionState } from "../shared/types.js";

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
    `7. While working, send short public progress updates before inspecting files, implementing the cell, or running checks. Say what you are doing and why; do not expose private chain-of-thought. The learner sees these updates streamed in the training panel.`,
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
