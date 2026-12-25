import type { PanelInput } from "@opencode/plugin/tui/context";
import { usePlugin } from "@opencode/plugin/tui";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type Accessor,
} from "solid-js";
import {
  formatAgentProgress,
  type AgentProgress,
  type TrainingActivity,
} from "./agent-progress.js";
import { CellLearningDetails } from "./cell-learning.js";
import {
  getCurrentCell,
  type CellStatus,
  type TrainingCell,
  type TrainingSessionState,
} from "../shared/types.js";

export const TRAINING_PANEL_NAME = "training-wheels.panel";

export interface PanelActionItem {
  readonly id:
    | "try_yourself"
    | "let_agent"
    | "review_and_update"
    | "accept"
    | "reject"
    | "take_control"
    | "give_back"
    | "hint"
    | "retry_attempt"
    | "keep_implementation"
    | "use_agent_solution"
    | "predict"
    | "explain_back"
    | "transfer"
    | "verify"
    | "notebook"
    | "stop";
  readonly key: string;
  readonly label: string;
  readonly description: string;
}

export function formatCellStatusBadge(status: CellStatus): string {
  switch (status) {
    case "accepted":
      return "[x]";
    case "awaiting_choice":
      return "[?]";
    case "human_attempt":
      return "[YOU]";
    case "agent_writing":
      return "[...]";
    case "agent_reviewing":
      return "[SCORE]";
    case "agent_checking":
      return "[TEST]";
    case "awaiting_revision":
      return "[FEEDBACK]";
    case "awaiting_decision":
      return "[REV]";
    default:
      return "[ ]";
  }
}

export function formatFooterStatus(state: TrainingSessionState | null | undefined): string {
  if (!state?.active) return "";
  const total = state.cells.length;
  const driver = state.control === "human" ? "YOU" : "AGENT";
  if (total === 0) {
    return `TW: planning [${driver}]`;
  }
  if (state.completed) {
    return `TW: done (${total}/${total})`;
  }
  const current = getCurrentCell(state);
  const idx = Math.max(1, state.currentCellIndex + 1);
  return `TW: ${idx}/${total} [${driver}] ${current?.title ?? ""}`.trim();
}

export function getAvailableActions(
  state: TrainingSessionState | null | undefined,
): PanelActionItem[] {
  if (!state?.active) return [];
  const current = getCurrentCell(state);
  const actions: PanelActionItem[] = [];

  if (current?.status === "awaiting_choice") {
    actions.push(
      {
        id: "try_yourself",
        key: "1",
        label: "Try it yourself",
        description: "Write code or pseudocode directly in the right-side editor",
      },
      {
        id: "let_agent",
        key: "2",
        label: "Let agent do this",
        description: "Watch the agent implement this cell visibly in the editor",
      },
    );
  } else if (current?.status === "human_attempt") {
    actions.push({
      id: "review_and_update",
      key: "r",
      label: "Review my implementation",
      description: "Get scored feedback without replacing your implementation",
    });
  } else if (current?.status === "awaiting_revision" && state.control === "human") {
    actions.push(
      {
        id: "retry_attempt",
        key: "r",
        label: "Retry my implementation",
        description: "Apply feedback yourself; preserve previous scores and code",
      },
      {
        id: "keep_implementation",
        key: "k",
        label: "Keep my implementation",
        description: "Keep your current code and proceed to Accept/Reject",
      },
      {
        id: "use_agent_solution",
        key: "2",
        label: "Show agent solution",
        description: "Explicitly allow an agent rewrite after reviewing your score",
      },
    );
  } else if (current?.status === "awaiting_decision") {
    actions.push(
      {
        id: "accept",
        key: "a",
        label: "Accept",
        description: "Keep this cell's changes and move to the next cell",
      },
      {
        id: "reject",
        key: "x",
        label: "Reject",
        description: "Roll back this entire cell to pre-cell state and specify changes",
      },
    );
  }

  if (current?.learning) {
    const status = current.status;
    if (
      ["human_attempt", "awaiting_revision"].includes(status) &&
      state.control === "human" &&
      (current.learningProgress?.hintsUsed ?? 0) < 3
    ) {
      actions.push({
        id: "hint",
        key: "h",
        label: "Next hint",
        description: "Concept → code location → pseudocode; never an automatic solution",
      });
    }
    if (["awaiting_choice", "human_attempt", "awaiting_revision"].includes(status))
      actions.push({
        id: "predict",
        key: "p",
        label: "Predict before running",
        description: "Predict the behavior or test result and get feedback",
      });
    if (
      ["human_attempt", "awaiting_revision", "awaiting_decision"].includes(status) &&
      current.learning.verificationCommand
    )
      actions.push({
        id: "verify",
        key: "v",
        label: "Run checks",
        description: "Optional prediction first; check without permitting a rewrite",
      });
  }
  if (
    state.cells.some(
      (cell) =>
        cell.learning &&
        ["awaiting_revision", "awaiting_decision", "accepted"].includes(cell.status),
    )
  ) {
    actions.push(
      {
        id: "explain_back",
        key: "e",
        label: "Explain it back",
        description: "Answer a short why/how question; receive a 0–10 score",
      },
      {
        id: "transfer",
        key: "d",
        label: "Transfer exercise",
        description: "Submit your own code/pseudocode for a related mini-challenge",
      },
    );
  }
  if (state.learningNotebook?.length)
    actions.push({
      id: "notebook",
      key: "n",
      label: "Learning notebook",
      description: "Browse saved scores, feedback, hints, and reflections",
    });

  if (state.control === "agent" && !state.completed) {
    actions.push({
      id: "take_control",
      key: "t",
      label: "Take control",
      description: "Pause agent input and edit the right-side editor yourself",
    });
  } else if (
    state.control === "human" &&
    !["human_attempt", "awaiting_revision"].includes(current?.status ?? "")
  ) {
    actions.push({
      id: "give_back",
      key: "g",
      label: "Give control back",
      description: "Resync your live buffer edits and return control to the agent",
    });
  }

  actions.push({
    id: "stop",
    key: "s",
    label: "Stop protocol",
    description: "Exit Training Wheels mode and re-enable normal editing",
  });

  return actions;
}

export interface TrainingReviewPanelProps {
  readonly panel: PanelInput;
  readonly getState: (sessionID: string) => TrainingSessionState | null;
  readonly getProgress: (sessionID: string) => AgentProgress;
  readonly getActivities: (sessionID: string) => readonly TrainingActivity[];
  readonly onAction: (sessionID: string, action: PanelActionItem["id"]) => Promise<void>;
}

export function TrainingReviewPanel(props: TrainingReviewPanelProps) {
  const context = usePlugin();
  const state = createMemo(() => props.getState(props.panel.sessionID));
  const currentCell = createMemo(() => getCurrentCell(state()));
  const actions = createMemo(() => getAvailableActions(state()));
  const progress = createMemo(() => props.getProgress(props.panel.sessionID));
  const busy = createMemo(() => progress().busy);
  const [now, setNow] = createSignal(Date.now());
  createEffect(() => {
    if (!busy()) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    onCleanup(() => clearInterval(timer));
  });

  const runAction = (id: PanelActionItem["id"]) => {
    void props.onAction(props.panel.sessionID, id);
  };

  const openActionMenu = async () => {
    const items = actions();
    if (items.length === 0) return;
    const picked = await context.ui.dialog.select<PanelActionItem["id"]>({
      title: "Training Wheels Action",
      options: items.map((item) => ({
        title: `[${item.key}] ${item.label}`,
        value: item.id,
        description: item.description,
      })),
    });
    if (picked) {
      await props.onAction(props.panel.sessionID, picked);
    }
  };

  context.keymap.layer(() => ({
    commands: [
      ...actions()
        .filter((action) =>
          [
            "hint",
            "retry_attempt",
            "keep_implementation",
            "use_agent_solution",
            "predict",
            "verify",
            "explain_back",
            "transfer",
            "notebook",
          ].includes(action.id),
        )
        .map((action) => ({
          id: `training-wheels.panel.learning.${action.id}`,
          title: action.label,
          bind: action.key,
          enabled: () => actions().some((item) => item.id === action.id),
          run: () => runAction(action.id),
        })),
      {
        id: "training-wheels.panel.try",
        title: "Try it yourself",
        bind: "1",
        enabled: () => currentCell()?.status === "awaiting_choice",
        run: () => runAction("try_yourself"),
      },
      {
        id: "training-wheels.panel.agent",
        title: "Let agent do this",
        bind: "2",
        enabled: () => currentCell()?.status === "awaiting_choice",
        run: () => runAction("let_agent"),
      },
      {
        id: "training-wheels.panel.review",
        title: "Review my implementation",
        bind: "r",
        enabled: () => currentCell()?.status === "human_attempt",
        run: () => runAction("review_and_update"),
      },
      {
        id: "training-wheels.panel.accept",
        title: "Accept cell",
        bind: "a",
        enabled: () => currentCell()?.status === "awaiting_decision",
        run: () => runAction("accept"),
      },
      {
        id: "training-wheels.panel.reject",
        title: "Reject cell",
        bind: "x",
        enabled: () => currentCell()?.status === "awaiting_decision",
        run: () => runAction("reject"),
      },
      {
        id: "training-wheels.panel.take",
        title: "Take control",
        bind: "t",
        enabled: () => state()?.active === true && state()?.control === "agent",
        run: () => runAction("take_control"),
      },
      {
        id: "training-wheels.panel.give",
        title: "Give control back",
        bind: "g",
        enabled: () =>
          state()?.active === true &&
          state()?.control === "human" &&
          currentCell()?.status !== "human_attempt",
        run: () => runAction("give_back"),
      },
      {
        id: "training-wheels.panel.stop",
        title: "Stop protocol",
        bind: "s",
        enabled: () => state()?.active === true,
        run: () => runAction("stop"),
      },
      {
        id: "training-wheels.panel.menu",
        title: "Action menu",
        bind: "enter",
        run: () => openActionMenu(),
      },
      {
        id: "training-wheels.panel.fullscreen",
        title: "Toggle fullscreen",
        bind: "f",
        run: props.panel.toggleFullscreen,
      },
      {
        id: "training-wheels.panel.close",
        title: "Close panel",
        bind: "q",
        run: props.panel.close,
      },
    ],
  }));

  const textBase = () => (context.theme as any)?.text?.base;
  const textMuted = () => (context.theme as any)?.text?.weak ?? (context.theme as any)?.text?.muted;
  const textAccent = () =>
    (context.theme as any)?.text?.accent ?? (context.theme as any)?.text?.strong;

  return (
    <box flexDirection="column" padding={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={textAccent()}>
          <b>TRAINING WHEELS PROTOCOL</b>
        </text>
        <Show when={state()?.active}>
          <text fg={textBase()}>
            {state()!.control === "human" ? "[YOU DRIVING]" : "[AGENT DRIVING]"}
          </text>
        </Show>
      </box>

      <Show when={state()?.active}>
        <box flexDirection="column" gap={1} flexShrink={0}>
          <text fg={textAccent()}>
            <b>Live Agent Activity</b>
          </text>
          <text fg={textAccent()}>{formatAgentProgress(progress(), now())}</text>
          <Show
            when={
              progress().text ||
              progress().tools.length ||
              props.getActivities(props.panel.sessionID).length
            }
          >
            <scrollbox height={6} stickyScroll stickyStart="bottom">
              <box flexDirection="column">
                <For each={progress().tools}>{(tool) => <text fg={textMuted()}>{tool}</text>}</For>
                <For each={props.getActivities(props.panel.sessionID)}>
                  {(activity) => (
                    <text fg={activity.level === "info" ? textMuted() : textAccent()}>
                      {activity.message}
                    </text>
                  )}
                </For>
                <Show when={progress().text}>
                  <text fg={textBase()}>{progress().text}</text>
                </Show>
              </box>
            </scrollbox>
          </Show>
        </box>
      </Show>

      <Show
        when={state()}
        fallback={
          <text fg={textMuted()}>
            No active training session. Run /training-wheels-protocol &lt;task&gt; to start.
          </text>
        }
      >
        {(s: Accessor<TrainingSessionState>) => (
          <scrollbox flexGrow={1}>
            <box flexDirection="column" gap={1}>
              <text fg={textBase()}>Task: {s().task || "(describe a feature in chat)"}</text>
              <text fg={textMuted()}>
                Editor: {s().editor} | Right pane:{" "}
                {s().cmux.available
                  ? `${s().cmux.helperSurfaceID ?? "ready"}`
                  : `unavailable (${s().cmux.note ?? "run inside cmux"})`}
              </text>

              <box flexDirection="column" marginTop={1}>
                <text fg={textAccent()}>
                  <b>Notebook Cells ({s().cells.length})</b>
                </text>
                <Show
                  when={s().cells.length > 0}
                  fallback={
                    <text fg={textMuted()}>
                      Waiting for the agent to inspect the project and plan cells...
                    </text>
                  }
                >
                  <For each={s().cells}>
                    {(cell) => {
                      const isCurrent = () => cell.index === s().currentCellIndex;
                      return (
                        <text fg={isCurrent() ? textAccent() : textBase()}>
                          {isCurrent() ? "▸ " : "  "}
                          {cell.index + 1}. {formatCellStatusBadge(cell.status)} {cell.title} (
                          {cell.targetFile})
                        </text>
                      );
                    }}
                  </For>
                </Show>
              </box>

              <Show when={currentCell()}>
                {(cell: Accessor<TrainingCell>) => (
                  <box flexDirection="column" marginTop={1} gap={1}>
                    <text fg={textAccent()}>
                      <b>
                        Current Cell {cell().index + 1}: {cell().title}
                      </b>
                    </text>
                    <text fg={textBase()}>Goal: {cell().goal}</text>
                    <text fg={textMuted()}>
                      File: {cell().targetFile}
                      {cell().targetLine ? `:${cell().targetLine}` : ""} | Attempts saved:{" "}
                      {cell().attempts.length}
                    </text>

                    <CellLearningDetails cell={cell()} />

                    <Show when={cell().status === "human_attempt"}>
                      <text fg={textAccent()}>
                        Write real code, partial code, or pseudocode directly in {cell().targetFile}{" "}
                        in the right-side editor, then press [r] for scored feedback. Your code will
                        not be replaced.
                      </text>
                    </Show>

                    <Show when={cell().reviewNotes}>
                      <box flexDirection="column">
                        <text fg={textAccent()}>
                          <b>Review of Your Attempt</b>
                        </text>
                        <text fg={textBase()}>{cell().reviewNotes}</text>
                      </box>
                    </Show>

                    <Show when={cell().agentExplanation}>
                      <box flexDirection="column">
                        <text fg={textAccent()}>
                          <b>Agent Reasoning &amp; Explanation</b>
                        </text>
                        <text fg={textBase()}>{cell().agentExplanation}</text>
                      </box>
                    </Show>

                    <Show when={cell().feedbackHistory.length > 0}>
                      <box flexDirection="column">
                        <text fg={textMuted()}>
                          <b>Previous Feedback</b>
                        </text>
                        <For each={cell().feedbackHistory}>
                          {(fb, i) => (
                            <text fg={textMuted()}>
                              - #{i() + 1}: {fb}
                            </text>
                          )}
                        </For>
                      </box>
                    </Show>
                  </box>
                )}
              </Show>

              <Show when={s().learningNotebook?.length}>
                <box flexDirection="column" gap={1}>
                  <text fg={textAccent()}>
                    <b>Learning Notebook — [n] Browse history</b>
                  </text>
                  <text fg={textMuted()}>
                    Saved locally in .training-wheels/learning/. Scores are AI feedback, not proof
                    of mastery.
                  </text>
                  <For each={s().learningNotebook?.slice(-5)}>
                    {(entry) => (
                      <text fg={textBase()}>
                        {entry.cellTitle} · {entry.kind} ·{" "}
                        {entry.score === null
                          ? "not assessed"
                          : `${entry.score}/${entry.assessedOutOf}`}{" "}
                        · hints {entry.hintsUsed}
                      </text>
                    )}
                  </For>
                </box>
              </Show>
              <Show when={s().notebookWarning}>
                <text fg={textAccent()}>{s().notebookWarning}</text>
              </Show>

              <box flexDirection="column" marginTop={1}>
                <text fg={textAccent()}>
                  <b>Actions (press key or Enter for menu)</b>
                </text>
                <For each={actions()}>
                  {(item) => (
                    <text fg={textBase()}>
                      [{item.key}] {item.label} — {item.description}
                    </text>
                  )}
                </For>
                <text fg={textMuted()}>[f] Fullscreen [q] Close panel</text>
              </box>
            </box>
          </scrollbox>
        )}
      </Show>
    </box>
  );
}
