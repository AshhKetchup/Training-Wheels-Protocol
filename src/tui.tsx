import { Plugin } from "@opencode/plugin/tui";
import { Show } from "solid-js";
import { getAgentProgress, type AgentRun, type TrainingActivity } from "./ui/agent-progress.js";
import {
  TrainingWheelsRpc,
  type RpcChooseModeOutput,
  type RpcDecideOutput,
  type RpcGiveControlBackOutput,
  type RpcNullableStateOutput,
  type RpcReviewOutput,
  type RpcStateOutput,
  type RpcLearningActionOutput,
} from "./rpc.js";
import {
  formatRpcError,
  getCurrentCell,
  parseProtocolArgs,
  type TrainingSessionState,
} from "./shared/types.js";
import {
  formatFooterStatus,
  TRAINING_PANEL_NAME,
  TrainingReviewPanel,
  type PanelActionItem,
} from "./ui/review-panel.js";
import { questionFor, type LearningQuestionKind } from "./shared/learning.js";

export { formatRpcError };

interface TuiMemoryStore {
  sessions: Record<string, TrainingSessionState | null>;
  runs: Record<string, AgentRun | undefined>;
  activities: Record<string, TrainingActivity[]>;
}

export default Plugin.define({
  id: "opencode-training-wheels.tui",
  setup(context) {
    const [store, updateStore] = context.storage.memory<TuiMemoryStore>("training-wheels-state", {
      initial: { sessions: {}, runs: {}, activities: {} },
    });

    const rpc = context.client.rpc(TrainingWheelsRpc);

    const getLocation = () => context.location ?? context.data.location.default();

    const getActiveSessionID = (): string | undefined => {
      const route = context.ui.router.current();
      if (route.type === "session") return route.sessionID;
      const activeTab = context.ui.tabs.enabled()
        ? context.ui.tabs.list().find((t) => t.active)
        : undefined;
      return activeTab?.sessionID;
    };

    const setSessionState = (sessionID: string, state: TrainingSessionState | null) => {
      const wasActive = store.sessions[sessionID]?.active;
      const initialRun: AgentRun | undefined =
        state?.active && !wasActive
          ? {
              startedAt: Date.now(),
              afterMessageID: context.data.session.message.list(sessionID).at(-1)?.id,
              waiting: false,
            }
          : undefined;
      updateStore((draft) => {
        draft.sessions[sessionID] = state;
        if (!state?.active || !wasActive) {
          draft.runs ??= {};
          draft.activities ??= {};
          draft.runs[sessionID] = initialRun;
          draft.activities[sessionID] = [];
        }
      });
    };

    const getSessionState = (sessionID: string): TrainingSessionState | null => {
      return store.sessions[sessionID] ?? null;
    };

    const beginRun = (sessionID: string, waiting: boolean) => {
      const messages = context.data.session.message.list(sessionID);
      const run: AgentRun = { startedAt: Date.now(), afterMessageID: messages.at(-1)?.id, waiting };
      updateStore((draft) => {
        draft.runs ??= {};
        draft.activities ??= {};
        draft.runs[sessionID] = run;
        draft.activities[sessionID] = [];
      });
      return run;
    };

    const getProgress = (sessionID: string) =>
      getAgentProgress(
        getSessionState(sessionID),
        context.data.session.message.list(sessionID),
        context.data.session.status(sessionID) === "running",
        store.runs?.[sessionID],
        (context.data.session.permission.list(sessionID)?.length ?? 0) > 0,
      );

    const sendPromptToSession = async (sessionID: string, text?: string) => {
      if (!text?.trim()) return;
      const run = beginRun(sessionID, true);
      try {
        await context.client.session.prompt({ sessionID, text });
      } catch (error) {
        updateStore((draft) => {
          if (draft.runs[sessionID]?.startedAt !== run.startedAt) return;
          draft.runs[sessionID] = {
            ...run,
            waiting: false,
            endedAt: Date.now(),
            error: formatRpcError(error),
          };
        });
        throw error;
      }
    };

    const refreshStatus = async (sessionID: string): Promise<TrainingSessionState | null> => {
      try {
        const res = (await rpc.status(
          { sessionID },
          { location: getLocation() },
        )) as RpcNullableStateOutput;
        setSessionState(sessionID, res.state);
        return res.state;
      } catch {
        return getSessionState(sessionID);
      }
    };

    const handleAction = async (sessionID: string, action: PanelActionItem["id"]) => {
      const location = getLocation();
      try {
        switch (action) {
          case "hint": {
            const res = (await rpc.request_hint(
              { sessionID },
              { location },
            )) as RpcLearningActionOutput;
            setSessionState(sessionID, res.state);
            await context.ui.dialog.alert({
              title: "Progressive hint",
              message: res.hint ?? "Hint revealed in the panel.",
            });
            return;
          }
          case "retry_attempt": {
            const res = (await rpc.retry_attempt(
              { sessionID },
              { location },
            )) as RpcLearningActionOutput;
            setSessionState(sessionID, res.state);
            return;
          }
          case "keep_implementation": {
            const res = (await rpc.keep_implementation(
              { sessionID },
              { location },
            )) as RpcLearningActionOutput;
            setSessionState(sessionID, res.state);
            return;
          }
          case "use_agent_solution": {
            const res = (await rpc.use_agent_solution(
              { sessionID },
              { location },
            )) as RpcLearningActionOutput;
            setSessionState(sessionID, res.state);
            await sendPromptToSession(sessionID, res.promptText);
            return;
          }
          case "predict":
          case "explain_back":
          case "transfer": {
            const state = getSessionState(sessionID);
            if (!state) return;
            const kind: LearningQuestionKind =
              action === "predict"
                ? "prediction"
                : action === "explain_back"
                  ? "explanation"
                  : "transfer";
            const eligible = state.cells.filter(
              (cell) =>
                cell.learning &&
                (kind === "prediction"
                  ? cell.index === state.currentCellIndex
                  : ["awaiting_revision", "awaiting_decision", "accepted"].includes(cell.status)),
            );
            let cell = eligible.find((candidate) => candidate.index === state.currentCellIndex);
            if (kind !== "prediction" && eligible.length > 1) {
              const index = await context.ui.dialog.select<number>({
                title: "Choose a learning cell",
                options: eligible.map((candidate) => ({
                  title: `${candidate.index + 1}. ${candidate.title}`,
                  value: candidate.index,
                })),
              });
              if (index === undefined) return;
              cell = eligible.find((candidate) => candidate.index === index);
            }
            cell ??= eligible[0];
            if (!cell?.learning) return;
            const answer = await context.ui.dialog.prompt({
              title:
                kind === "transfer"
                  ? "Transfer exercise — your code/pseudocode"
                  : kind === "prediction"
                    ? "Predict before running"
                    : "Explain it back",
              description: `${questionFor(cell.learning, kind)}${kind === "transfer" ? " Submit your own code/pseudocode and any check evidence; this does not overwrite your accepted code." : ""}`,
              placeholder: "Your answer (optional; cancel to skip)",
            });
            if (!answer?.trim()) return;
            const res = (await rpc.submit_learning_answer(
              { sessionID, kind, answer, cellIndex: cell.index },
              { location },
            )) as RpcLearningActionOutput;
            setSessionState(sessionID, res.state);
            await sendPromptToSession(sessionID, res.promptText);
            return;
          }
          case "verify": {
            const cell = getCurrentCell(getSessionState(sessionID));
            if (!cell?.learning) return;
            if (!cell.learningProgress?.answers.some((answer) => answer.kind === "prediction")) {
              const choice = await context.ui.dialog.select<string>({
                title: "Predict the result before running?",
                options: [
                  {
                    title: "Make a prediction first",
                    value: "predict",
                    description: cell.learning.predictionQuestion,
                  },
                  {
                    title: "Run without a prediction",
                    value: "run",
                    description: "Learning checkpoints are optional",
                  },
                ],
              });
              if (!choice) return;
              if (choice === "predict") {
                await handleAction(sessionID, "predict");
                return;
              }
            }
            const res = (await rpc.prepare_verification(
              { sessionID },
              { location },
            )) as RpcLearningActionOutput;
            setSessionState(sessionID, res.state);
            await sendPromptToSession(sessionID, res.promptText);
            return;
          }
          case "notebook": {
            const entries = getSessionState(sessionID)?.learningNotebook ?? [];
            const selected = await context.ui.dialog.select<string>({
              title: "Learning notebook — saved AI feedback",
              options: [...entries].reverse().map((entry) => ({
                title: `${entry.cellTitle} · ${entry.kind} · ${entry.score === null ? "not assessed" : `${entry.score}/${entry.assessedOutOf}`}`,
                value: entry.id,
                description: `${entry.concepts.join(", ")} · ${entry.hintsUsed} hints`,
              })),
            });
            const entry = entries.find((item) => item.id === selected);
            if (entry)
              await context.ui.dialog.alert({
                title: `${entry.cellTitle}: ${entry.kind}`,
                message: `${entry.feedback}${entry.answer ? `\n\nYour response:\n${entry.answer}` : ""}\n\nHints used: ${entry.hintsUsed}. Agent solution viewed: ${entry.solutionViewed}. AI feedback, not proof of mastery.`,
              });
            return;
          }
          case "try_yourself": {
            const res = (await rpc.choose_mode(
              { sessionID, mode: "human" },
              { location },
            )) as RpcChooseModeOutput;
            setSessionState(sessionID, res.state);
            context.ui.toast.show({
              title: "Your turn",
              message:
                "Write code/pseudocode in the right-side editor. [h] Hint · [r] Scored feedback (no rewrite).",
              variant: "info",
            });
            return;
          }
          case "let_agent": {
            const res = (await rpc.choose_mode(
              { sessionID, mode: "agent" },
              { location },
            )) as RpcChooseModeOutput;
            setSessionState(sessionID, res.state);
            await sendPromptToSession(sessionID, res.promptText);
            return;
          }
          case "review_and_update": {
            const res = (await rpc.review_and_update(
              { sessionID },
              { location },
            )) as RpcReviewOutput;
            setSessionState(sessionID, res.state);
            context.ui.toast.show({
              title: "Reviewing attempt",
              message: res.attemptSummary,
              variant: "info",
            });
            await sendPromptToSession(sessionID, res.promptText);
            return;
          }
          case "accept": {
            const res = (await rpc.decide_cell(
              { sessionID, decision: "accept" },
              { location },
            )) as RpcDecideOutput;
            setSessionState(sessionID, res.state);
            context.ui.toast.show({
              title: "Cell accepted",
              message: res.state.completed
                ? "All notebook cells completed!"
                : `Moving to Cell ${res.state.currentCellIndex + 1}/${res.state.cells.length}`,
              variant: "success",
            });
            await sendPromptToSession(sessionID, res.promptText);
            return;
          }
          case "reject": {
            const feedback = await context.ui.dialog.prompt({
              title: "Reject cell & roll back to pre-cell state",
              description:
                "This cell's file changes will be rolled back cleanly while preserving your attempt history. What changes do you want?",
              placeholder: "e.g., Also validate password length and return 400",
            });
            if (feedback === undefined) return;
            const res = (await rpc.decide_cell(
              { sessionID, decision: "reject", feedback },
              { location },
            )) as RpcDecideOutput;
            setSessionState(sessionID, res.state);
            context.ui.toast.show({
              title: "Cell rolled back",
              message: `Restored ${res.rolledBackFiles.join(", ") || "pre-cell state"}`,
              variant: "warning",
            });
            await sendPromptToSession(sessionID, res.promptText);
            return;
          }
          case "take_control": {
            const res = (await rpc.take_control({ sessionID }, { location })) as RpcStateOutput;
            setSessionState(sessionID, res.state);
            context.ui.toast.show({
              title: "You are driving",
              message: "Agent writes paused. Edit freely in the right-side editor.",
              variant: "info",
            });
            return;
          }
          case "give_back": {
            const note = await context.ui.dialog.prompt({
              title: "Give control back to agent",
              description:
                "Optional note about what you changed (agent will also resync live buffers):",
              placeholder: "e.g., I implemented the helper; please wire the route",
            });
            if (note === undefined) return;
            const res = (await rpc.give_control_back(
              { sessionID, note },
              { location },
            )) as RpcGiveControlBackOutput;
            setSessionState(sessionID, res.state);
            context.ui.toast.show({
              title: "Control returned",
              message: res.resyncSummary,
              variant: "success",
            });
            await sendPromptToSession(sessionID, res.promptText);
            return;
          }
          case "stop": {
            let nextState: TrainingSessionState | null = null;
            try {
              const res = (await rpc.stop({ sessionID }, { location })) as RpcNullableStateOutput;
              nextState = res.state;
              context.ui.toast.show({
                title: "Training Wheels stopped",
                message: "Returned to normal OpenCode mode.",
                variant: "info",
              });
            } finally {
              setSessionState(sessionID, nextState);
              context.ui.panel.close();
            }
            return;
          }
        }
      } catch (error) {
        context.ui.toast.show({
          title: "Training Wheels error",
          message: formatRpcError(error),
          variant: "error",
        });
      }
    };

    const runProtocolCommand = async (rawInput?: string) => {
      const sessionID = getActiveSessionID();
      if (!sessionID) {
        context.ui.toast.show({
          title: "Open a session first",
          message: "Start or open a session before running /training-wheels-protocol.",
          variant: "warning",
        });
        return;
      }

      const parsed = parseProtocolArgs(rawInput);
      const location = getLocation();

      try {
        switch (parsed.action) {
          case "panel": {
            await refreshStatus(sessionID);
            context.ui.panel.open(TRAINING_PANEL_NAME);
            return;
          }
          case "status": {
            const state = await refreshStatus(sessionID);
            const msg = formatFooterStatus(state) || "Training Wheels Protocol is not active.";
            context.ui.toast.show({ title: "Training Wheels", message: msg, variant: "info" });
            return;
          }
          case "stop": {
            await handleAction(sessionID, "stop");
            return;
          }
          case "take_control": {
            await handleAction(sessionID, "take_control");
            return;
          }
          case "give_back": {
            const res = (await rpc.give_control_back(
              { sessionID, note: parsed.note },
              { location },
            )) as RpcGiveControlBackOutput;
            setSessionState(sessionID, res.state);
            await sendPromptToSession(sessionID, res.promptText);
            return;
          }
          case "start": {
            const cmuxWorkspaceID = process.env.CMUX_WORKSPACE_ID?.trim() || undefined;
            const cmuxSurfaceID = process.env.CMUX_SURFACE_ID?.trim() || undefined;
            const res = (await rpc.start(
              {
                sessionID,
                task: parsed.task,
                editor: parsed.editor,
                ...(cmuxWorkspaceID ? { cmuxWorkspaceID } : {}),
                ...(cmuxSurfaceID ? { cmuxSurfaceID } : {}),
              },
              { location },
            )) as RpcStateOutput;
            setSessionState(sessionID, res.state);
            context.ui.panel.open(TRAINING_PANEL_NAME);

            context.ui.toast.show({
              title: "Training Wheels active",
              message: res.state.cmux.available
                ? `Opened ${res.state.editor} in right pane (${res.state.cmux.helperSurfaceID ?? "ready"}).`
                : `Started (${res.state.editor}); ${res.state.cmux.note ?? "cmux pane unavailable"}.`,
              variant: res.state.cmux.available ? "success" : "warning",
            });

            if (parsed.task) {
              await sendPromptToSession(
                sessionID,
                [
                  `Training Wheels Protocol is active for task: "${parsed.task}".`,
                  `Inspect the project files first, call training_plan_cells to divide this into small notebook cells, then call training_open_cell for cell 0 and wait for my choice.`,
                ].join("\n"),
              );
            }
          }
        }
      } catch (error) {
        context.ui.toast.show({
          title: "Training Wheels error",
          message: formatRpcError(error),
          variant: "error",
        });
      }
    };

    const unsubscribeState = rpc.events.on("state_changed", (event) => {
      const data = event.data as { sessionID?: string; state?: TrainingSessionState };
      if (!data?.sessionID || !data.state) return;
      setSessionState(data.sessionID, data.state);

      const cell = getCurrentCell(data.state);
      const activeSession = getActiveSessionID();
      if (
        data.state.active &&
        activeSession === data.sessionID &&
        (cell?.status === "awaiting_choice" ||
          cell?.status === "awaiting_decision" ||
          cell?.status === "awaiting_revision")
      ) {
        context.ui.panel.open(TRAINING_PANEL_NAME);
      }
    });

    const unsubscribeActivity = rpc.events.on("activity", (event) => {
      const data = event.data as {
        sessionID?: string;
        level?: "info" | "warn" | "error";
        message?: string;
      };
      if (!data?.sessionID || !data.message || !getSessionState(data.sessionID)?.active) return;
      const sessionID = data.sessionID;
      const activity: TrainingActivity = {
        level: data.level ?? "info",
        message: data.message.slice(0, 500),
      };
      updateStore((draft) => {
        draft.activities ??= {};
        draft.activities[sessionID] = [...(draft.activities[sessionID] ?? []), activity].slice(-3);
      });
      if (getActiveSessionID() !== sessionID) return;
      if (data.level === "error" || data.level === "warn") {
        context.ui.toast.show({
          title: "Training Wheels",
          message: data.message,
          variant: data.level === "error" ? "error" : "warning",
        });
      }
    });

    const unsubscribeExecution = context.data.listen(({ details: event }) => {
      if (!event.type.startsWith("session.execution.")) return;
      if (!("sessionID" in event.data)) return;
      const sessionID = event.data.sessionID;
      if (typeof sessionID !== "string" || !getSessionState(sessionID)?.active) return;
      if (event.type === "session.execution.started") {
        // A locally submitted prompt already captured the pre-run message boundary.
        const run = store.runs?.[sessionID]?.waiting
          ? store.runs[sessionID]!
          : beginRun(sessionID, false);
        updateStore((draft) => {
          draft.runs[sessionID] = { ...run, waiting: false };
        });
      } else if (
        event.type === "session.execution.succeeded" ||
        event.type === "session.execution.failed" ||
        event.type === "session.execution.interrupted"
      ) {
        updateStore((draft) => {
          const run = draft.runs?.[sessionID];
          if (!run) return;
          draft.runs[sessionID] = {
            ...run,
            waiting: false,
            endedAt: Date.now(),
            error:
              event.type === "session.execution.failed"
                ? formatRpcError(event.data.error)
                : event.type === "session.execution.interrupted"
                  ? `Interrupted (${event.data.reason})`
                  : undefined,
          };
        });
      }
    });

    const removePanelSlot = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === TRAINING_PANEL_NAME}>
          <TrainingReviewPanel
            panel={panel}
            getState={getSessionState}
            getProgress={getProgress}
            getActivities={(sessionID) => store.activities?.[sessionID] ?? []}
            onAction={handleAction}
          />
        </Show>
      ),
    });

    const removeFooterSlot = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const label = () => {
          if (!input.sessionID) return "";
          const status = formatFooterStatus(getSessionState(input.sessionID));
          return status ? `${status} · ${getProgress(input.sessionID).label}` : "";
        };
        return (
          <Show when={label().length > 0}>
            <text fg={(context.theme as any)?.text?.accent}>{label()}</text>
          </Show>
        );
      },
    });

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "training-wheels.protocol",
          title: "Training Wheels Protocol",
          description: "Start or control notebook-style guided coding in a shared right-side pane",
          group: "Training Wheels",
          palette: true,
          suggested: true,
          slash: {
            name: "training-wheels-protocol",
            arguments: true,
          },
          run: (input) => runProtocolCommand(input),
        },
        {
          id: "training-wheels.panel",
          title: "Open Training Wheels Panel",
          group: "Training Wheels",
          palette: true,
          run: () => runProtocolCommand("panel"),
        },
      ],
    }));

    return () => {
      unsubscribeState();
      unsubscribeActivity();
      unsubscribeExecution();
      removePanelSlot();
      removeFooterSlot();
    };
  },
});
