import { Plugin } from "@opencode/plugin/tui";
import { Show } from "solid-js";
import {
  TrainingWheelsRpc,
  type RpcChooseModeOutput,
  type RpcDecideOutput,
  type RpcGiveControlBackOutput,
  type RpcNullableStateOutput,
  type RpcReviewOutput,
  type RpcStateOutput,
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

export { formatRpcError };

interface TuiMemoryStore {
  sessions: Record<string, TrainingSessionState | null>;
}

export default Plugin.define({
  id: "opencode-training-wheels.tui",
  setup(context) {
    const [store, updateStore] = context.storage.memory<TuiMemoryStore>("training-wheels-state", {
      initial: { sessions: {} },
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
      updateStore((draft) => {
        draft.sessions[sessionID] = state;
      });
    };

    const getSessionState = (sessionID: string): TrainingSessionState | null => {
      return store.sessions[sessionID] ?? null;
    };

    const sendPromptToSession = async (sessionID: string, text?: string) => {
      if (!text?.trim()) return;
      await context.client.session.prompt({
        sessionID,
        text,
      });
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
          case "try_yourself": {
            const res = (await rpc.choose_mode(
              { sessionID, mode: "human" },
              { location },
            )) as RpcChooseModeOutput;
            setSessionState(sessionID, res.state);
            context.ui.toast.show({
              title: "Your turn",
              message: "Write code or pseudocode in the right-side editor, then press [r] to review.",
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
              description: "Optional note about what you changed (agent will also resync live buffers):",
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
        (cell?.status === "awaiting_choice" || cell?.status === "awaiting_decision")
      ) {
        context.ui.panel.open(TRAINING_PANEL_NAME);
      }
    });

    const unsubscribeActivity = rpc.events.on("activity", (event) => {
      const data = event.data as { level?: "info" | "warn" | "error"; message?: string };
      if (!data?.message) return;
      if (data.level === "error" || data.level === "warn") {
        context.ui.toast.show({
          title: "Training Wheels",
          message: data.message,
          variant: data.level === "error" ? "error" : "warning",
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
            onAction={handleAction}
          />
        </Show>
      ),
    });

    const removeFooterSlot = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const label = () => (input.sessionID ? formatFooterStatus(getSessionState(input.sessionID)) : "");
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
      removePanelSlot();
      removeFooterSlot();
    };
  },
});
