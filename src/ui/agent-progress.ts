import type { SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client";
import { getCurrentCell, type TrainingSessionState } from "../shared/types.js";

/** UI-only bookkeeping; streamed content stays in OpenCode's reactive message cache. */
export interface AgentRun {
  readonly startedAt: number;
  readonly afterMessageID?: string;
  readonly waiting: boolean;
  readonly endedAt?: number;
  readonly error?: string;
}

export interface TrainingActivity {
  readonly level: "info" | "warn" | "error";
  readonly message: string;
}

export interface AgentProgress {
  readonly busy: boolean;
  readonly label: string;
  readonly text: string;
  readonly tools: readonly string[];
  readonly startedAt?: number;
  readonly endedAt?: number;
}

function describeTool(tool: SessionMessageAssistantTool): string {
  const status = tool.state.status;
  const verb = { streaming: "Preparing", running: "Running", completed: "Done", error: "Failed" }[
    status
  ];
  const input = "input" in tool.state ? tool.state.input : undefined;
  const detail =
    input &&
    typeof input === "object" &&
    [input.path, input.filePath, input.command, input.pattern].find(
      (value) => typeof value === "string",
    );
  return `${verb} ${tool.name}${detail ? ` — ${String(detail).replace(/\s+/g, " ").slice(0, 100)}` : ""}`;
}

export function getAgentProgress(
  state: TrainingSessionState | null,
  messages: readonly SessionMessageInfo[],
  running: boolean,
  run?: AgentRun,
  waitingForPermission = false,
): AgentProgress {
  const empty: AgentProgress = { busy: false, label: "", text: "", tools: [] };
  if (!state?.active) return empty;

  // A handoff starts a fresh preview, not a replay of the previous cell's answer.
  const boundary = run?.afterMessageID
    ? messages.findIndex((message) => message.id === run.afterMessageID)
    : -1;
  let start = boundary + 1;
  for (let i = start; i < messages.length; i++) {
    if (messages[i]!.type === "user") start = i + 1;
  }
  const assistants = messages.slice(start).filter((message) => message.type === "assistant");
  let text = "";
  const tools: SessionMessageAssistantTool[] = [];
  for (const message of assistants) {
    for (const part of message.content) {
      // Only public assistant text is mirrored, never private reasoning or raw tool output.
      if (part.type === "text") text = `${text}${text ? "\n" : ""}${part.text}`.slice(-2000);
      if (part.type === "tool") tools.push(part);
    }
  }
  const latest = assistants.at(-1);
  const activeTool = tools.findLast(
    (tool) => tool.state.status === "streaming" || tool.state.status === "running",
  );
  let busy = run?.endedAt === undefined && (running || run?.waiting === true);
  let label = "Agent idle — [t] Take control or send a message to continue";
  const cell = getCurrentCell(state);

  if (busy) {
    label = latest?.retry
      ? `Retrying model request (attempt ${latest.retry.attempt})`
      : activeTool
        ? describeTool(activeTool)
        : text.trim()
          ? "Responding"
          : "Working — waiting for model output";
    if (!activeTool && !text.trim() && cell?.status === "agent_reviewing")
      label = "Reviewing your implementation";
    if (!activeTool && !text.trim() && cell?.status === "agent_checking")
      label = "Running verification checks";
  }
  if (waitingForPermission) {
    busy = false;
    label = "Waiting for permission — close panel [q] to reply";
  }
  if (cell?.status === "awaiting_choice" || cell?.status === "awaiting_decision") {
    busy = false;
    label =
      cell.status === "awaiting_choice"
        ? "Waiting for you — [1] Try it yourself / [2] Let agent do this"
        : "Ready for review — [a] Accept / [x] Reject";
  }
  if (state.control === "human") {
    busy = false;
    label = "You are driving — agent writes paused";
  }
  if (cell?.status === "awaiting_revision") {
    busy = false;
    label = "Feedback ready — [r] Retry / [k] Keep / [2] Agent solution";
  }
  if (state.completed) {
    busy = false;
    label = "All cells completed";
  }
  if (run?.error || state.lastError) {
    busy = false;
    label = `Agent stopped: ${run?.error ?? state.lastError}`;
  }
  return {
    busy,
    label,
    text,
    tools: tools.slice(-3).map(describeTool),
    startedAt: run?.startedAt,
    endedAt: run?.endedAt,
  };
}

export function formatAgentProgress(progress: AgentProgress, now: number): string {
  if (!progress.busy) return progress.label;
  const frames = ["◐", "◓", "◑", "◒"];
  const seconds = Math.max(0, Math.floor((now - (progress.startedAt ?? now)) / 1000));
  return `${frames[Math.floor(now / 250) % frames.length]} ${progress.label} · ${seconds}s · [t] Take control`;
}
