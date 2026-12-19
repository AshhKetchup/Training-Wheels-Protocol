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

interface CmuxSurfaceInfo {
  readonly id?: string;
  readonly index?: number;
  readonly ref?: string;
  readonly selected?: boolean;
  readonly title?: string;
  readonly type?: string;
}

interface CmuxListPaneSurfacesPayload {
  readonly pane_ref?: string;
  readonly surfaces?: readonly CmuxSurfaceInfo[];
}

export interface EnsureHelperPaneOptions {
  readonly cwd: string;
  readonly initialCommand?: string;
  readonly existing?: CmuxBinding;
  readonly reuseVisibleRightSurface?: boolean;
  readonly workspaceID?: string;
  readonly callerSurfaceID?: string;
}

export function looksLikeBusyEditorScreen(screen: string, title?: string): boolean {
  if (title) {
    if (
      /--listen\b/.test(title) ||
      /(?:^|&&\s*|;\s*|\|\|\s*)(?:n?vim|hx|helix|nano|emacs|less|man|top|htop)(?:\s|$)/i.test(
        title.trim(),
      ) ||
      /\s-\s(?:N?VIM|HELIX)\s*$/i.test(title)
    ) {
      return true;
    }
  }

  const nonEmptyLines = screen
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  if (nonEmptyLines.length === 0) return false;

  // Multiple lone tilde lines are the classic Vim/Neovim empty-buffer indicator.
  const tildeLines = nonEmptyLines.filter((line) => /^~\s*$/.test(line)).length;
  if (tildeLines >= 2) return true;

  // Inspect the bottom few visible lines for editor statuslines, rulers, or mode banners.
  const tailLines = nonEmptyLines.slice(-4);
  for (const line of tailLines) {
    if (
      /--\s*(?:INSERT|REPLACE|VISUAL(?:\s+(?:LINE|BLOCK))?|SELECT|TERMINAL)\s*--/.test(line) ||
      /\[No Name\]/.test(line) ||
      /\b\d+,\d+(?:-\d+)?\s+(?:Top|Bot|All|\d+%)\s*$/.test(line) ||
      /^\s*(?:NORMAL|INSERT|VISUAL|COMMAND|REPLACE|SELECT)\s+.*(?:\d+:\d+|\d+%|\b(?:unix|utf-8|dos)\b)/i.test(
        line,
      ) ||
      /^\s*(?:NOR|INS|SEL)\s+\S+/.test(line) ||
      /^--More--/.test(line) ||
      /^\(END\)$/.test(line)
    ) {
      return true;
    }
  }

  return false;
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

  async identify(override?: {
    readonly workspaceID?: string;
    readonly callerSurfaceID?: string;
  }): Promise<CmuxBinding> {
    const overrideWorkspace = override?.workspaceID?.trim() || undefined;
    const overrideSurface = override?.callerSurfaceID?.trim() || undefined;
    const envWorkspace = this.env.CMUX_WORKSPACE_ID?.trim() || undefined;
    const envSurface = this.env.CMUX_SURFACE_ID?.trim() || undefined;

    const result = await this.run(["identify", "--json"]);
    if (result.exitCode !== 0) {
      return {
        available: false,
        workspaceID: overrideWorkspace ?? envWorkspace,
        callerSurfaceID: overrideSurface ?? envSurface,
        note: `cmux unavailable: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
      };
    }

    const payload = parseJsonSafely<CmuxIdentifyPayload>(result.stdout);
    const caller = payload?.caller;
    const focused = payload?.focused;

    let workspaceID: string | undefined;
    let callerSurfaceID: string | undefined;
    let usedFocusedFallback = false;

    if (overrideWorkspace) {
      workspaceID = overrideWorkspace;
      callerSurfaceID =
        overrideSurface ??
        (focused?.workspace_ref === overrideWorkspace ? focused.surface_ref : undefined);
    } else {
      workspaceID = envWorkspace ?? caller?.workspace_ref ?? focused?.workspace_ref;
      callerSurfaceID =
        overrideSurface ?? envSurface ?? caller?.surface_ref ?? focused?.surface_ref;
      usedFocusedFallback = !envWorkspace && !caller?.workspace_ref && Boolean(focused?.workspace_ref);
    }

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
    const requestedWorkspaceID = options.workspaceID?.trim() || undefined;
    const requestedCallerSurfaceID = options.callerSurfaceID?.trim() || undefined;
    const canReuseExisting =
      Boolean(options.existing?.available && options.existing.workspaceID) &&
      (!requestedWorkspaceID || options.existing!.workspaceID === requestedWorkspaceID);

    const base = canReuseExisting
      ? options.existing!
      : await this.identify(
          requestedWorkspaceID || requestedCallerSurfaceID
            ? { workspaceID: requestedWorkspaceID, callerSurfaceID: requestedCallerSurfaceID }
            : undefined,
        );

    if (!base.available || !base.workspaceID) {
      return base;
    }

    const workspaceID = base.workspaceID;
    const panesRes = await this.run(["list-panes", "--workspace", workspaceID, "--json"]);
    const panes = parseJsonSafely<CmuxListPanesPayload>(panesRes.stdout)?.panes ?? [];

    // 1. Reuse tracked helper surface if it still exists in this workspace.
    if (canReuseExisting && options.existing?.helperSurfaceID) {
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
      const surfacesRes = await this.run([
        "list-pane-surfaces",
        "--workspace",
        workspaceID,
        "--pane",
        rightPane.ref,
        "--json",
      ]);
      const surfaces =
        parseJsonSafely<CmuxListPaneSurfacesPayload>(surfacesRes.stdout)?.surfaces ?? [];
      const selectedSurface =
        surfaces.find((s) => s.selected) ??
        (rightPane.selected_surface_ref
          ? surfaces.find((s) => s.ref === rightPane.selected_surface_ref)
          : undefined);
      const visibleSurfaceRef = rightPane.selected_surface_ref ?? selectedSurface?.ref;

      // Prefer reusing the already-visible right-pane terminal shell so we never
      // leave the learner staring at a different tab while typing into a hidden tab.
      if (options.reuseVisibleRightSurface !== false && visibleSurfaceRef) {
        const isTerminal = !selectedSurface?.type || selectedSurface.type === "terminal";
        if (isTerminal) {
          const candidateBinding: CmuxBinding = {
            ...base,
            helperPaneID: rightPane.ref,
            helperSurfaceID: visibleSurfaceRef,
          };
          const viewport = await this.readScreen(candidateBinding, 30, { scrollback: false });
          if (!looksLikeBusyEditorScreen(viewport, selectedSurface?.title)) {
            const cdPrefix = `cd ${shellQuote(options.cwd)}`;
            const startupCommand = options.initialCommand?.trim()
              ? `${cdPrefix} && ${options.initialCommand}`
              : cdPrefix;
            const sent = await this.sendText(candidateBinding, `${startupCommand}\n`);
            if (sent) {
              return candidateBinding;
            }
          }
        }
      }

      // Fall back to adding a new terminal tab in rightPane without stealing focus.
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
      const existingCount = surfaces.length || rightPane.surface_refs?.length || 0;
      const tabLabel = existingCount > 0 ? `tab #${existingCount + 1}` : "a new tab";
      const reason =
        options.reuseVisibleRightSurface === false
          ? "a fresh terminal tab was requested"
          : !visibleSurfaceRef
            ? "no visible right-pane terminal was selected"
            : selectedSurface?.type && selectedSurface.type !== "terminal"
              ? `the visible right tab was ${selectedSurface.type}`
              : "the visible right tab was busy";
      const tabNote = `Opened right-pane ${tabLabel} (${helperSurfaceID ?? "terminal"}) because ${reason}.`;
      const note = base.note ? `${base.note} ${tabNote}` : tabNote;
      return {
        ...base,
        helperPaneID: rightPane.ref,
        helperSurfaceID,
        note,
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

  async readScreen(
    binding: CmuxBinding,
    lines = 80,
    options?: { readonly scrollback?: boolean },
  ): Promise<string> {
    if (!binding.available || !binding.workspaceID || !binding.helperSurfaceID) return "";
    const args = [
      "read-screen",
      "--workspace",
      binding.workspaceID,
      "--surface",
      binding.helperSurfaceID,
    ];
    if (options?.scrollback !== false) {
      args.push("--scrollback", "--lines", String(lines));
    }
    const result = await this.run(args);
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
