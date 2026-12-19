import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CmuxBinding } from "../../shared/types.js";

const execFileAsync = promisify(execFile);

export interface CommandRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type CommandRunner = (
  binary: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
) => Promise<CommandRunResult>;

export interface CmuxAdapterOptions {
  readonly binary?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly runner?: CommandRunner;
}

interface CmuxIdentifyTarget {
  readonly workspace_ref?: string;
  readonly pane_ref?: string;
  readonly surface_ref?: string;
}

interface CmuxIdentifyPayload {
  readonly caller?: CmuxIdentifyTarget;
  readonly focused?: CmuxIdentifyTarget;
}

interface CmuxPaneInfo {
  readonly ref?: string;
  readonly id?: string;
  readonly focused?: boolean;
  readonly pixel_frame?: { readonly x?: number; readonly y?: number };
  readonly selected_surface_ref?: string;
  readonly surface_refs?: readonly string[];
  readonly surface_ids?: readonly string[];
}

interface CmuxListPanesPayload {
  readonly panes?: readonly CmuxPaneInfo[];
}

export interface EnsureHelperPaneOptions {
  readonly cwd: string;
  readonly initialCommand?: string;
  readonly existing?: CmuxBinding;
}

export interface RunVisibleCommandResult {
  readonly command: string;
  readonly screenTail: string;
  readonly sent: boolean;
}

export function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export const defaultCommandRunner: CommandRunner = async (binary, args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(binary, [...args], {
      cwd: options?.cwd,
      env: options?.env,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error: unknown) {
    const err = error as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    return {
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? String(error),
      exitCode: typeof err.code === "number" ? err.code : 1,
    };
  }
};

function parseJsonSafely<T>(raw: string): T | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return undefined;
  }
}

function parseRefFromOutput(raw: string, kind: "pane" | "surface" | "workspace"): string | undefined {
  const parsed = parseJsonSafely<Record<string, unknown>>(raw);
  if (parsed) {
    const direct = parsed[`${kind}_ref`] ?? parsed[kind] ?? parsed[`${kind}_id`];
    if (typeof direct === "string" && direct.length > 0) return direct;
  }
  const match = raw.match(new RegExp(`\\b${kind}:[a-zA-Z0-9_-]+\\b`));
  return match?.[0];
}

export class CmuxAdapter {
  private readonly binary: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly runner: CommandRunner;

  constructor(options: CmuxAdapterOptions = {}) {
    this.binary = options.binary ?? "cmux";
    this.env = options.env ?? process.env;
    this.runner = options.runner ?? defaultCommandRunner;
  }

  private async run(args: readonly string[], cwd?: string): Promise<CommandRunResult> {
    return this.runner(this.binary, args, { cwd, env: this.env });
  }

  async identify(): Promise<CmuxBinding> {
    const envWorkspace = this.env.CMUX_WORKSPACE_ID?.trim() || undefined;
    const envSurface = this.env.CMUX_SURFACE_ID?.trim() || undefined;

    const result = await this.run(["identify", "--json"]);
    if (result.exitCode !== 0) {
      return {
        available: false,
        workspaceID: envWorkspace,
        callerSurfaceID: envSurface,
        note: `cmux unavailable: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
      };
    }

    const payload = parseJsonSafely<CmuxIdentifyPayload>(result.stdout);
    const caller = payload?.caller;
    const focused = payload?.focused;

    const workspaceID = envWorkspace ?? caller?.workspace_ref ?? focused?.workspace_ref;
    const callerSurfaceID = envSurface ?? caller?.surface_ref ?? focused?.surface_ref;
    const usedFocusedFallback = !envWorkspace && !caller?.workspace_ref && Boolean(focused?.workspace_ref);

    if (!workspaceID) {
      return {
        available: false,
        note: "cmux responded without an active workspace reference",
      };
    }

    return {
      available: true,
      workspaceID,
      callerSurfaceID,
      ...(usedFocusedFallback
        ? { note: "Caller env vars absent; anchored to currently focused cmux workspace." }
        : {}),
    };
  }

  async ensureHelperPane(options: EnsureHelperPaneOptions): Promise<CmuxBinding> {
    const base =
      options.existing?.available && options.existing.workspaceID
        ? options.existing
        : await this.identify();

    if (!base.available || !base.workspaceID) {
      return base;
    }

    const workspaceID = base.workspaceID;
    const panesRes = await this.run(["list-panes", "--workspace", workspaceID, "--json"]);
    const panes = parseJsonSafely<CmuxListPanesPayload>(panesRes.stdout)?.panes ?? [];

    // 1. Reuse tracked helper surface if it still exists in this workspace.
    if (options.existing?.helperSurfaceID) {
      const stillAlive = panes.some(
        (pane) =>
          pane.surface_refs?.includes(options.existing!.helperSurfaceID!) ||
          pane.surface_ids?.includes(options.existing!.helperSurfaceID!) ||
          pane.selected_surface_ref === options.existing!.helperSurfaceID,
      );
      if (stillAlive) {
        return {
          ...base,
          helperPaneID: options.existing.helperPaneID,
          helperSurfaceID: options.existing.helperSurfaceID,
        };
      }
    }

    // 2. Locate caller pane so we can reuse an existing pane to its right.
    const callerPane = panes.find(
      (pane) =>
        (base.callerSurfaceID &&
          (pane.surface_refs?.includes(base.callerSurfaceID) ||
            pane.surface_ids?.includes(base.callerSurfaceID) ||
            pane.selected_surface_ref === base.callerSurfaceID)) ||
        pane.focused,
    );
    const callerX = callerPane?.pixel_frame?.x ?? 0;
    const rightPane = panes.find(
      (pane) => pane.ref && pane.ref !== callerPane?.ref && (pane.pixel_frame?.x ?? 0) > callerX,
    );

    if (rightPane?.ref) {
      const args = [
        "new-surface",
        "--workspace",
        workspaceID,
        "--pane",
        rightPane.ref,
        "--type",
        "terminal",
        "--working-directory",
        options.cwd,
        "--focus",
        "false",
      ];
      if (options.initialCommand?.trim()) {
        args.push("--command", options.initialCommand);
      }
      args.push("--json");

      const created = await this.run(args, options.cwd);
      if (created.exitCode !== 0) {
        return {
          ...base,
          available: false,
          note: `Failed to add helper surface: ${created.stderr.trim() || `exit ${created.exitCode}`}`,
        };
      }
      const helperSurfaceID = parseRefFromOutput(created.stdout, "surface");
      return {
        ...base,
        helperPaneID: rightPane.ref,
        helperSurfaceID,
      };
    }

    // 3. Create one right-side helper pane in a single focus-neutral command.
    const cdPrefix = `cd ${shellQuote(options.cwd)}`;
    const startupCommand = options.initialCommand?.trim()
      ? `${cdPrefix} && ${options.initialCommand}`
      : cdPrefix;

    const createArgs = [
      "new-pane",
      "--workspace",
      workspaceID,
      "--type",
      "terminal",
      "--direction",
      "right",
      "--focus",
      "false",
      "--command",
      startupCommand,
      "--json",
    ];
    const created = await this.run(createArgs, options.cwd);
    if (created.exitCode !== 0) {
      return {
        ...base,
        available: false,
        note: `Failed to create right helper pane: ${created.stderr.trim() || `exit ${created.exitCode}`}`,
      };
    }

    let helperPaneID = parseRefFromOutput(created.stdout, "pane");
    let helperSurfaceID = parseRefFromOutput(created.stdout, "surface");

    if (!helperPaneID || !helperSurfaceID) {
      const afterPanesRes = await this.run(["list-panes", "--workspace", workspaceID, "--json"]);
      const afterPanes = parseJsonSafely<CmuxListPanesPayload>(afterPanesRes.stdout)?.panes ?? [];
      const newest = afterPanes.find((pane) => pane.ref && pane.ref !== callerPane?.ref);
      helperPaneID ??= newest?.ref;
      helperSurfaceID ??= newest?.selected_surface_ref ?? newest?.surface_refs?.[0];
    }

    return {
      ...base,
      helperPaneID,
      helperSurfaceID,
    };
  }

  async sendText(binding: CmuxBinding, text: string): Promise<boolean> {
    if (!binding.available || !binding.workspaceID || !binding.helperSurfaceID) return false;
    const result = await this.run([
      "send",
      "--workspace",
      binding.workspaceID,
      "--surface",
      binding.helperSurfaceID,
      text,
    ]);
    return result.exitCode === 0;
  }

  async sendKey(binding: CmuxBinding, key: string): Promise<boolean> {
    if (!binding.available || !binding.workspaceID || !binding.helperSurfaceID) return false;
    const result = await this.run([
      "send-key",
      "--workspace",
      binding.workspaceID,
      "--surface",
      binding.helperSurfaceID,
      key,
    ]);
    return result.exitCode === 0;
  }

  async typeCommand(
    binding: CmuxBinding,
    command: string,
    options: { readonly charDelayMs?: number; readonly chunkSize?: number } = {},
  ): Promise<boolean> {
    if (!binding.available || !binding.workspaceID || !binding.helperSurfaceID) return false;
    const delayMs = options.charDelayMs ?? 18;
    const chunkSize = Math.max(1, options.chunkSize ?? 4);

    if (delayMs <= 0) {
      return this.sendText(binding, `${command}\n`);
    }

    for (let i = 0; i < command.length; i += chunkSize) {
      const piece = command.slice(i, i + chunkSize);
      const ok = await this.sendText(binding, piece);
      if (!ok) return false;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return this.sendKey(binding, "enter");
  }

  async runCommand(
    binding: CmuxBinding,
    command: string,
    options: { readonly charDelayMs?: number } = {},
  ): Promise<RunVisibleCommandResult> {
    const sent = await this.typeCommand(binding, command, {
      charDelayMs: options.charDelayMs ?? 0,
    });
    if (!sent) {
      return { command, screenTail: "", sent: false };
    }
    const screenTail = await this.readScreen(binding, 60);
    return { command, screenTail, sent: true };
  }

  async readScreen(binding: CmuxBinding, lines = 80): Promise<string> {
    if (!binding.available || !binding.workspaceID || !binding.helperSurfaceID) return "";
    const result = await this.run([
      "read-screen",
      "--workspace",
      binding.workspaceID,
      "--surface",
      binding.helperSurfaceID,
      "--scrollback",
      "--lines",
      String(lines),
    ]);
    return result.exitCode === 0 ? result.stdout : "";
  }

  async setSidebarStatus(
    binding: CmuxBinding,
    label: string,
    progress?: number,
    color = "#3b82f6",
  ): Promise<void> {
    if (!binding.available || !binding.workspaceID) return;
    await this.run([
      "set-status",
      "training-wheels",
      label,
      "--workspace",
      binding.workspaceID,
      "--color",
      color,
    ]);
    if (typeof progress === "number") {
      const clamped = Math.max(0, Math.min(1, progress));
      await this.run([
        "set-progress",
        clamped.toFixed(2),
        "--workspace",
        binding.workspaceID,
        "--label",
        label,
      ]);
    }
  }

  async clearSidebarStatus(binding: CmuxBinding): Promise<void> {
    if (!binding.available || !binding.workspaceID) return;
    await this.run(["clear-status", "training-wheels", "--workspace", binding.workspaceID]);
    await this.run(["clear-progress", "--workspace", binding.workspaceID]);
  }

  async log(
    binding: CmuxBinding,
    level: "info" | "warn" | "error",
    message: string,
  ): Promise<void> {
    if (!binding.available || !binding.workspaceID) return;
    await this.run([
      "log",
      "--workspace",
      binding.workspaceID,
      "--level",
      level,
      "--",
      message,
    ]);
  }
}
