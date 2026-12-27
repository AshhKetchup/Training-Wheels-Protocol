import { Rpc } from "@opencode/plugin/rpc";
import type {
  CellDecision,
  CellModeChoice,
  EditorKind,
  TrainingSessionState,
} from "./shared/types.js";

const sessionStateSchema = {
  type: "object",
  additionalProperties: true,
} as const;

const nullableSessionStateSchema = {
  anyOf: [sessionStateSchema, { type: "null" }],
} as const;

const errorPayloadSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    reason: { type: "string" },
  },
  required: ["sessionID", "reason"],
  additionalProperties: false,
} as const;

const learningAction = {
  input: {
    type: "object",
    properties: { sessionID: { type: "string" } },
    required: ["sessionID"],
    additionalProperties: false,
  },
  output: {
    type: "object",
    properties: {
      state: sessionStateSchema,
      promptText: { type: "string" },
      hint: { type: "string" },
    },
    required: ["state"],
    additionalProperties: false,
  },
  errors: { invalid_state: errorPayloadSchema },
} as const;

export const TrainingWheelsRpc = Rpc.define({
  id: "training-wheels",
  methods: {
    request_hint: learningAction,
    retry_attempt: learningAction,
    use_agent_solution: learningAction,
    keep_implementation: learningAction,
    prepare_verification: learningAction,
    submit_learning_answer: {
      ...learningAction,
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          kind: { type: "string", enum: ["prediction", "explanation", "transfer"] },
          answer: { type: "string", minLength: 1, maxLength: 4000 },
          cellIndex: { type: "integer", minimum: 0 },
        },
        required: ["sessionID", "kind", "answer"],
        additionalProperties: false,
      },
    },
    start: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          task: { type: "string" },
          editor: { type: "string", enum: ["neovim", "helix"] },
          cmuxWorkspaceID: { type: "string" },
          cmuxSurfaceID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: sessionStateSchema,
        },
        required: ["state"],
        additionalProperties: false,
      },
      errors: {
        setup_failed: errorPayloadSchema,
      },
    },
    stop: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: nullableSessionStateSchema,
        },
        required: ["state"],
        additionalProperties: false,
      },
    },
    status: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: nullableSessionStateSchema,
        },
        required: ["state"],
        additionalProperties: false,
      },
    },
    choose_mode: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          mode: { type: "string", enum: ["human", "agent"] },
        },
        required: ["sessionID", "mode"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: sessionStateSchema,
          promptText: { type: "string" },
        },
        required: ["state"],
        additionalProperties: false,
      },
      errors: {
        invalid_state: errorPayloadSchema,
      },
    },
    review_and_update: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: sessionStateSchema,
          attemptSummary: { type: "string" },
          promptText: { type: "string" },
        },
        required: ["state", "attemptSummary", "promptText"],
        additionalProperties: false,
      },
      errors: {
        invalid_state: errorPayloadSchema,
      },
    },
    decide_cell: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          decision: { type: "string", enum: ["accept", "reject"] },
          feedback: { type: "string" },
        },
        required: ["sessionID", "decision"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: sessionStateSchema,
          rolledBackFiles: {
            type: "array",
            items: { type: "string" },
          },
          promptText: { type: "string" },
        },
        required: ["state", "rolledBackFiles"],
        additionalProperties: false,
      },
      errors: {
        invalid_state: errorPayloadSchema,
      },
    },
    take_control: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: sessionStateSchema,
        },
        required: ["state"],
        additionalProperties: false,
      },
      errors: {
        invalid_state: errorPayloadSchema,
      },
    },
    give_control_back: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          note: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: sessionStateSchema,
          resyncSummary: { type: "string" },
          promptText: { type: "string" },
        },
        required: ["state", "resyncSummary", "promptText"],
        additionalProperties: false,
      },
      errors: {
        invalid_state: errorPayloadSchema,
      },
    },
  },
  events: {
    state_changed: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          state: sessionStateSchema,
        },
        required: ["sessionID", "state"],
        additionalProperties: false,
      },
    },
    activity: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          level: { type: "string", enum: ["info", "warn", "error"] },
          message: { type: "string" },
        },
        required: ["sessionID", "level", "message"],
        additionalProperties: false,
      },
    },
  },
});

export interface RpcStartInput {
  readonly sessionID: string;
  readonly task?: string;
  readonly editor?: EditorKind;
  readonly cmuxWorkspaceID?: string;
  readonly cmuxSurfaceID?: string;
}

export interface RpcChooseModeInput {
  readonly sessionID: string;
  readonly mode: CellModeChoice;
}

export interface RpcDecideCellInput {
  readonly sessionID: string;
  readonly decision: CellDecision;
  readonly feedback?: string;
}

export interface RpcGiveControlBackInput {
  readonly sessionID: string;
  readonly note?: string;
}

export interface RpcStateOutput {
  readonly state: TrainingSessionState;
}

export interface RpcNullableStateOutput {
  readonly state: TrainingSessionState | null;
}

export interface RpcChooseModeOutput {
  readonly state: TrainingSessionState;
  readonly promptText?: string;
}

export interface RpcReviewOutput {
  readonly state: TrainingSessionState;
  readonly attemptSummary: string;
  readonly promptText: string;
}

export interface RpcDecideOutput {
  readonly state: TrainingSessionState;
  readonly rolledBackFiles: readonly string[];
  readonly promptText?: string;
}

export interface RpcGiveControlBackOutput {
  readonly state: TrainingSessionState;
  readonly resyncSummary: string;
  readonly promptText: string;
}

export interface RpcLearningActionOutput {
  readonly state: TrainingSessionState;
  readonly promptText?: string;
  readonly hint?: string;
}
