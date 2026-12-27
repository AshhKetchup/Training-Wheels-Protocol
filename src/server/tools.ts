import type { Plugin } from "@opencode/plugin";
import type { CellDraft } from "../shared/types.js";
import type { CellFileChange, TrainingProtocolEngine } from "./protocol.js";
import {
  checkResultSchema,
  learningPlanSchema,
  rubricSchema,
  type AssessmentInput,
  type CheckResult,
  type LearningQuestionKind,
} from "../shared/learning.js";

export async function registerTrainingTools(ctx: Plugin.Context, engine: TrainingProtocolEngine) {
  return ctx.tool.transform((editor) => {
    editor.namespace({
      name: "training",
      description:
        "Notebook-style guided learning tools for Training Wheels Protocol. Use these to plan cells, open files visibly in the right-side editor, write cell code after learner approval, and run visible commands.",
    });

    editor.add({
      name: "plan_cells",
      description:
        "Define the ordered list of small learning cells for the active Training Wheels session after inspecting the codebase.",
      options: { namespace: "training", codemode: false },
      input: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description: "Short summary of the overall feature being built.",
          },
          cells: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                goal: { type: "string" },
                targetFile: { type: "string" },
                targetLine: { type: "integer", minimum: 1 },
                learning: learningPlanSchema,
              },
              required: ["title", "goal", "targetFile", "learning"],
              additionalProperties: false,
            },
          },
        },
        required: ["cells"],
        additionalProperties: false,
      },
      execute: async (raw, context) => {
        const input = raw as { task?: string; cells: CellDraft[] };
        const state = await engine.planCells(context.sessionID, input.cells, input.task);
        const list = state.cells
          .map((c) => `${c.index + 1}. ${c.title} (${c.targetFile}) — ${c.goal}`)
          .join("\n");
        return {
          content: [
            `Planned ${state.cells.length} training cells:`,
            list,
            "",
            `Next step: call training_open_cell with { "cellIndex": 0 } to open Cell 1 in the right-side editor and pause for the learner to pick [Try it yourself] or [Let agent do this].`,
          ].join("\n"),
        };
      },
    });

    editor.add({
      name: "open_cell",
      description:
        "Open a training cell's target file visibly in the right-side editor, snapshot its pre-cell state (State A), and pause for the learner to choose [Try it yourself] or [Let agent do this].",
      options: { namespace: "training", codemode: false },
      input: {
        type: "object",
        properties: {
          cellIndex: {
            type: "integer",
            minimum: 0,
            description: "Zero-based index of the cell to open. Defaults to the current cell.",
          },
        },
        additionalProperties: false,
      },
      execute: async (raw, context) => {
        const input = (raw ?? {}) as { cellIndex?: number };
        const state = await engine.openCell(context.sessionID, input.cellIndex);
        const cell = state.cells[state.currentCellIndex]!;
        return {
          content: [
            `Opened Cell ${cell.index + 1}/${state.cells.length}: "${cell.title}"`,
            `File: ${cell.targetFile}${cell.targetLine ? `:${cell.targetLine}` : ""}`,
            `Goal: ${cell.goal}`,
            `Status: awaiting_choice`,
            "",
            `STOP HERE and wait for the learner to choose [Try it yourself] or [Let agent do this] in the Training Wheels panel. Explain the cell's goal concisely in your reply without editing any files yet.`,
          ].join("\n"),
        };
      },
    });

    editor.add({
      name: "write_cell_code",
      description:
        "Write the current cell visibly only after explicit learner approval. For learner attempts, first use record_assessment and wait for their solution request. Then pause for Accept/Reject.",
      options: { namespace: "training", codemode: false },
      input: {
        type: "object",
        properties: {
          files: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                content: { type: "string" },
                line: { type: "integer", minimum: 1 },
              },
              required: ["path", "content"],
              additionalProperties: false,
            },
          },
          explanation: {
            type: "string",
            description:
              "Clear explanation of what this cell does, why it is written this way, and what to look at.",
          },
          reviewNotes: {
            type: "string",
            description:
              "When reviewing a learner attempt, explain what worked and what shortcomings were fixed.",
          },
          targetLine: { type: "integer", minimum: 1 },
        },
        required: ["files", "explanation"],
        additionalProperties: false,
      },
      execute: async (raw, context) => {
        const input = raw as {
          files: CellFileChange[];
          explanation: string;
          reviewNotes?: string;
          targetLine?: number;
        };
        const state = await engine.writeCellCode(context.sessionID, input);
        const cell = state.cells[state.currentCellIndex]!;
        return {
          content: [
            `Updated ${input.files.map((f) => f.path).join(", ")} visibly for Cell ${cell.index + 1}: "${cell.title}".`,
            `Status: awaiting_decision`,
            "",
            `STOP HERE and wait for the learner to choose [Accept] or [Reject]. Do not start the next cell until accepted.`,
          ].join("\n"),
        };
      },
    });

    editor.add({
      name: "record_assessment",
      description:
        "Score the latest captured learner implementation with evidence, preserve their code, and return control for retry/keep/agent-solution choice. Never grade the agent's replacement code.",
      options: { namespace: "training", codemode: false },
      input: {
        type: "object",
        properties: {
          attemptNumber: { type: "integer", minimum: 1 },
          rubric: rubricSchema,
          strengths: { type: "array", items: { type: "string" }, maxItems: 12 },
          improvements: { type: "array", items: { type: "string" }, maxItems: 12 },
          nextStep: { type: "string", minLength: 1, maxLength: 4000 },
          checks: { type: "array", items: checkResultSchema, maxItems: 12 },
        },
        required: ["attemptNumber", "rubric", "strengths", "improvements", "nextStep", "checks"],
        additionalProperties: false,
      },
      execute: async (raw, context) => {
        const state = await engine.recordAssessment(context.sessionID, raw as AssessmentInput);
        return {
          content: `Scored feedback recorded. Status: awaiting_revision. Learner code was NOT changed. STOP and wait for Retry my implementation, Keep my implementation, or Show agent solution.\n${JSON.stringify(state.cells[state.currentCellIndex]!.attempts.at(-1)!.assessment)}`,
        };
      },
    });

    editor.add({
      name: "record_learning_feedback",
      description:
        "Give 0–10 evidence-based feedback on a specific pending prediction, explain-back, or transfer response. Does not change editor control or code.",
      options: { namespace: "training", codemode: false },
      input: {
        type: "object",
        properties: {
          cellIndex: { type: "integer", minimum: 0 },
          kind: { type: "string", enum: ["prediction", "explanation", "transfer"] },
          revision: { type: "integer", minimum: 1 },
          score: { type: "integer", minimum: 0, maximum: 10 },
          feedback: { type: "string", minLength: 1, maxLength: 4000 },
        },
        required: ["cellIndex", "kind", "revision", "score", "feedback"],
        additionalProperties: false,
      },
      execute: async (raw, context) => {
        await engine.recordLearningFeedback(
          context.sessionID,
          raw as {
            cellIndex: number;
            kind: LearningQuestionKind;
            revision: number;
            score: number;
            feedback: string;
          },
        );
        return {
          content:
            "Learning response feedback saved in the panel and notebook. STOP; do not edit code or advance cells.",
        };
      },
    });

    editor.add({
      name: "record_verification",
      description:
        "Finish a learner-requested verification and return to their previous phase without rewriting code. Report not_run when the output does not confirm completion; all results are labeled model-reported.",
      options: { namespace: "training", codemode: false },
      input: {
        type: "object",
        properties: {
          checks: { type: "array", items: checkResultSchema, minItems: 1, maxItems: 1 },
        },
        required: ["checks"],
        additionalProperties: false,
      },
      execute: async (raw, context) => {
        await engine.recordVerification(
          context.sessionID,
          (raw as { checks: CheckResult[] }).checks,
        );
        return {
          content:
            "Verification results saved; original cell phase and control restored. STOP and let the learner continue.",
        };
      },
    });

    editor.add({
      name: "run_visible_command",
      description:
        "Run a verification or shell command visibly in the right-side cmux terminal pane so the learner can watch the output.",
      options: { namespace: "training", codemode: false },
      input: {
        type: "object",
        properties: {
          command: { type: "string" },
        },
        required: ["command"],
        additionalProperties: false,
      },
      execute: async (raw, context) => {
        const input = raw as { command: string };
        const result = await engine.runVisibleCommand(context.sessionID, input.command);
        if (!result.sent) {
          return {
            content: `Could not send command to right-side cmux pane (cmux pane unavailable). Command: ${input.command}`,
          };
        }
        return {
          content: `Sent command to right-side cmux pane: ${input.command}\n\nRecent screen output:\n${result.screenTail || "(no output captured yet)"}`,
        };
      },
    });

    editor.add({
      name: "get_state",
      description:
        "Inspect the active Training Wheels Protocol session state, cells, control owner, learner attempts, and rejection feedback.",
      options: { namespace: "training", codemode: false },
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async (_raw, context) => {
        const state = engine.getState(context.sessionID);
        return {
          content: state
            ? JSON.stringify(state, null, 2)
            : "Training Wheels Protocol is not active for this session.",
        };
      },
    });
  });
}
