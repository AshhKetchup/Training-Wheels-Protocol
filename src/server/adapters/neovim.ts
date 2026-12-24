import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FileSnapshot } from "../../shared/types.js";
import { shellQuote } from "./cmux.js";
import { buildStreamSteps, computeLineDiff, splitLines } from "./diff.js";
import type { EditorAdapter, EditorReadResult, WriteFileOptions } from "./editor.js";
import { MsgpackRpcClient, type MsgpackValue } from "./msgpack.js";
import { isVerificationCommand } from "../../shared/learning.js";

export interface NeovimAdapterOptions {
  readonly workspaceRoot: string;
  readonly sessionID: string;
  readonly socketPath?: string;
  readonly binary?: string;
  readonly requestTimeoutMs?: number;
  /** Delay in ms between streamed edit chunks (default 45ms; set 0 in tests). */
  readonly stepDelayMs?: number;
}

function escapeVimPath(filePath: string): string {
  return filePath
    .replaceAll("\\", "\\\\")
    .replaceAll(" ", "\\ ")
    .replaceAll("%", "\\%")
    .replaceAll("#", "\\#");
}

function normalizeRelative(workspaceRoot: string, targetPath: string): { abs: string; rel: string } {
  const abs = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(workspaceRoot, targetPath);
  const rel = path.relative(workspaceRoot, abs).split(path.sep).join("/");
  return { abs, rel };
}

function linesToContent(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  if (lines.length === 1 && lines[0] === "") return "";
  return `${lines.join("\n")}\n`;
}

async function canonicalFilePath(filePath: string): Promise<string> {
  let ancestor = path.resolve(filePath);
  const missing: string[] = [];
  while (true) {
    try { return path.join(await fs.realpath(ancestor), ...missing); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(ancestor) === ancestor) throw error;
      missing.unshift(path.basename(ancestor));
      ancestor = path.dirname(ancestor);
    }
  }
}

function normalizeWriteOptions(options?: WriteFileOptions | number): WriteFileOptions {
  if (typeof options === "number") return { targetLine: options };
  return options ?? {};
}

export function buildShortSocketPath(sessionID: string, nonce?: string): string {
  // Keep Unix socket path well under macOS's 104-byte sun_path limit.
  const digest = crypto.createHash("sha256").update(sessionID).digest("hex").slice(0, 8);
  const rawNonce = (nonce ?? crypto.randomBytes(3).toString("hex"))
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 8);
  const suffix = rawNonce || crypto.randomBytes(3).toString("hex");
  return path.join(os.tmpdir(), `oc-tw-${digest}-${suffix}.sock`);
}

export class NeovimAdapter implements EditorAdapter {
  readonly kind = "neovim" as const;
  readonly socketPath: string;
  private readonly workspaceRoot: string;
  private readonly binary: string;
  private readonly stepDelayMs: number;
  private readonly rpc: MsgpackRpcClient;
  private diffNamespaceId: number | null = null;
  private highlightsInitialized = false;
  private connectedOnce = false;

  constructor(options: NeovimAdapterOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.binary = options.binary ?? "nvim";
    this.stepDelayMs = options.stepDelayMs ?? 45;
    this.socketPath = options.socketPath ?? buildShortSocketPath(options.sessionID);
    this.rpc = new MsgpackRpcClient(this.socketPath, options.requestTimeoutMs ?? 5_000);
  }

  buildLaunchCommand(initialFile?: string): string {
    const parts = [this.binary, "--listen", shellQuote(this.socketPath)];
    if (initialFile) {
      const { abs } = normalizeRelative(this.workspaceRoot, initialFile);
      parts.push(shellQuote(abs));
    }
    return parts.join(" ");
  }

  async isConnected(): Promise<boolean> {
    try {
      await this.rpc.request("nvim_get_mode");
      this.connectedOnce = true;
      return true;
    } catch {
      return false;
    }
  }

  async waitUntilConnected(timeoutMs = 4_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.isConnected()) return true;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    return this.isConnected();
  }

  private async ensureSafeModeForAgent(): Promise<void> {
    const info = await this.rpc.request<{ mode?: string; blocking?: boolean }>("nvim_get_mode");
    const mode = typeof info?.mode === "string" ? info.mode : "";
    if (info?.blocking || mode.startsWith("i") || mode.startsWith("R") || mode.startsWith("c")) {
      throw new Error(
        `Neovim is currently busy in mode "${mode || "blocking"}". Finish editing or press <Esc> before letting the agent update the buffer.`,
      );
    }
  }

  private async ensureDiffHighlights(): Promise<number | null> {
    if (this.diffNamespaceId !== null && this.highlightsInitialized) {
      return this.diffNamespaceId;
    }
    try {
      const ns = await this.rpc.request<number>("nvim_create_namespace", ["training_wheels_diff"]);
      this.diffNamespaceId = Number(ns);
      await this.rpc.request("nvim_set_hl", [
        0,
        "TrainingWheelsAdded",
        { bg: 0x163326 },
      ]);
      await this.rpc.request("nvim_set_hl", [
        0,
        "TrainingWheelsChanged",
        { bg: 0x382a14 },
      ]);
      await this.rpc.request("nvim_set_hl", [
        0,
        "TrainingWheelsActive",
        { bg: 0x1f4d3b },
      ]);
      await this.rpc.request("nvim_set_hl", [
        0,
        "TrainingWheelsSignAdd",
        { fg: 0x34d399, bold: true },
      ]);
      await this.rpc.request("nvim_set_hl", [
        0,
        "TrainingWheelsSignChange",
        { fg: 0xfbbf24, bold: true },
      ]);
      await this.rpc.request("nvim_set_hl", [
        0,
        "TrainingWheelsTag",
        { fg: 0x60a5fa, italic: true },
      ]);
      await this.rpc.request("nvim_command", ["silent! setlocal number signcolumn=yes"]);
      await this.rpc.request("nvim_command", ["silent! set shortmess+=F"]);
      this.highlightsInitialized = true;
      return this.diffNamespaceId;
    } catch {
      return null;
    }
  }

  private async findLoadedBuffer(absPath: string): Promise<MsgpackValue | undefined> {
    const canonicalTarget = await canonicalFilePath(absPath);
    const buffers = await this.rpc.request<MsgpackValue[]>("nvim_list_bufs");
    if (!Array.isArray(buffers)) return undefined;
    for (const buf of buffers) {
      const loaded = await this.rpc.request<boolean>("nvim_buf_is_loaded", [buf]);
      if (!loaded) continue;
      const name = await this.rpc.request<string>("nvim_buf_get_name", [buf]);
      if (typeof name === "string" && name.length > 0 && await canonicalFilePath(name) === canonicalTarget) {
        return buf;
      }
    }
    return undefined;
  }

  async openFile(relativePath: string, line?: number): Promise<void> {
    const { abs } = normalizeRelative(this.workspaceRoot, relativePath);
    if (!(await this.isConnected())) return;

    await this.ensureSafeModeForAgent();
    await this.rpc.request("nvim_command", [`silent edit ${escapeVimPath(abs)}`]);
    await this.ensureDiffHighlights();

    if (typeof line === "number" && line >= 1) {
      const lineCount = await this.rpc.request<number>("nvim_buf_line_count", [0]);
      const clamped = Math.max(1, Math.min(line, Math.max(1, Number(lineCount) || 1)));
      await this.rpc.request("nvim_win_set_cursor", [0, [clamped, 0]]);
      await this.rpc.request("nvim_command", ["silent! normal! zz"]);
    }
    await this.rpc.request("nvim_command", ["silent! redraw"]);
  }

  async readFile(relativePath: string): Promise<EditorReadResult> {
    const { abs } = normalizeRelative(this.workspaceRoot, relativePath);

    // Prefer live Neovim buffer so unsaved learner pseudocode/code is always captured.
    if (await this.isConnected()) {
      const buf = await this.findLoadedBuffer(abs);
      if (buf !== undefined) {
        const lines = await this.rpc.request<string[]>("nvim_buf_get_lines", [buf, 0, -1, false]);
        if (Array.isArray(lines)) {
          return {
            existed: true,
            content: linesToContent(lines.map(String)),
            source: "buffer",
          };
        }
      }
    }

    try {
      const content = await fs.readFile(abs, "utf8");
      return { existed: true, content, source: "disk" };
    } catch (error: unknown) {
      if ((error as { code?: string }).code === "ENOENT") {
        return { existed: false, content: "", source: "disk" };
      }
      throw error;
    }
  }

  private async markLineRange(
    ns: number,
    startLine: number,
    endLine: number,
    hlGroup: string,
    signText: string,
    signHlGroup: string,
  ): Promise<void> {
    for (let line = startLine; line < endLine; line += 1) {
      await this.rpc.request("nvim_buf_set_extmark", [
        0,
        ns,
        line,
        0,
        {
          line_hl_group: hlGroup,
          sign_text: signText,
          sign_hl_group: signHlGroup,
          priority: 200,
        },
      ]);
    }
  }

  async writeFile(
    relativePath: string,
    content: string,
    rawOptions?: WriteFileOptions | number,
  ): Promise<void> {
    const options = normalizeWriteOptions(rawOptions);
    const { abs } = normalizeRelative(this.workspaceRoot, relativePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });

    if (await this.isConnected()) {
      await this.ensureSafeModeForAgent();
      await this.rpc.request("nvim_command", [`silent edit ${escapeVimPath(abs)}`]);
      const ns = await this.ensureDiffHighlights();

      const existingLines = await this.rpc.request<string[]>("nvim_buf_get_lines", [
        0,
        0,
        -1,
        false,
      ]);
      const currentContent = linesToContent(Array.isArray(existingLines) ? existingLines.map(String) : []);
      const diffBaseline = options.previousContent ?? currentContent;
      const shouldStream = options.stream !== false;

      if (shouldStream) {
        const steps = buildStreamSteps(currentContent, content);
        for (const step of steps) {
          await this.rpc.request("nvim_buf_set_lines", [
            0,
            step.startLine,
            step.endLine,
            false,
            step.lines,
          ]);
          if (ns !== null && step.activeEnd > step.activeStart) {
            await this.markLineRange(
              ns,
              step.activeStart,
              step.activeEnd,
              "TrainingWheelsActive",
              "+",
              "TrainingWheelsSignAdd",
            );
          }
          const lineCount = await this.rpc.request<number>("nvim_buf_line_count", [0]);
          const clampedCursor = Math.max(
            1,
            Math.min(step.cursorLine, Math.max(1, Number(lineCount) || 1)),
          );
          await this.rpc.request("nvim_win_set_cursor", [0, [clampedCursor, 0]]);
          await this.rpc.request("nvim_command", ["silent! normal! zz"]);
          await this.rpc.request("nvim_command", ["silent! redraw"]);
          if (this.stepDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.stepDelayMs));
          }
        }
      } else {
        await this.rpc.request("nvim_buf_set_lines", [0, 0, -1, false, splitLines(content)]);
      }

      // Apply persistent diff highlights so the learner clearly sees every added/modified line.
      const diff = computeLineDiff(diffBaseline, content);
      const finalLineCount = Math.max(1, splitLines(content).length);

      if (ns !== null) {
        await this.rpc.request("nvim_buf_clear_namespace", [0, ns, 0, -1]);
        for (const line of diff.addedLines) {
          if (line < finalLineCount) {
            await this.rpc.request("nvim_buf_set_extmark", [
              0,
              ns,
              line,
              0,
              {
                line_hl_group: "TrainingWheelsAdded",
                sign_text: "+",
                sign_hl_group: "TrainingWheelsSignAdd",
                priority: 200,
              },
            ]);
          }
        }
        for (const line of diff.changedLines) {
          if (line < finalLineCount) {
            await this.rpc.request("nvim_buf_set_extmark", [
              0,
              ns,
              line,
              0,
              {
                line_hl_group: "TrainingWheelsChanged",
                sign_text: "~",
                sign_hl_group: "TrainingWheelsSignChange",
                priority: 200,
              },
            ]);
          }
        }

        const totalMarked = diff.addedLines.length + diff.changedLines.length;
        if (totalMarked > 0) {
          const tagLine = Math.max(0, Math.min(diff.firstChangedLine - 1, finalLineCount - 1));
          const summaryParts: string[] = [];
          if (diff.addedLines.length > 0) summaryParts.push(`+${diff.addedLines.length} added`);
          if (diff.changedLines.length > 0) summaryParts.push(`~${diff.changedLines.length} changed`);
          const tagText = `  ← ${options.label ?? "Training Wheels"} (${summaryParts.join(", ")})`;
          await this.rpc.request("nvim_buf_set_extmark", [
            0,
            ns,
            tagLine,
            0,
            {
              virt_text: [[tagText, "TrainingWheelsTag"]],
              virt_text_pos: "eol",
              priority: 210,
            },
          ]);
        }
      }

      const focusLine = options.targetLine ?? diff.firstChangedLine;
      const clampedFocus = Math.max(1, Math.min(focusLine, finalLineCount));
      await this.rpc.request("nvim_win_set_cursor", [0, [clampedFocus, 0]]);
      await this.rpc.request("nvim_command", ["silent! normal! zz"]);
      await this.rpc.request("nvim_command", ["silent write"]);
      await this.rpc.request("nvim_command", ["silent! redraw"]);
      return;
    }

    await fs.writeFile(abs, content, "utf8");
  }

  async clearHighlights(relativePath?: string): Promise<void> {
    if (this.diffNamespaceId === null || !(await this.isConnected())) return;
    try {
      let targetBuf: MsgpackValue = 0;
      if (relativePath) {
        const { abs } = normalizeRelative(this.workspaceRoot, relativePath);
        const found = await this.findLoadedBuffer(abs);
        if (found !== undefined) targetBuf = found;
      }
      await this.rpc.request("nvim_buf_clear_namespace", [targetBuf, this.diffNamespaceId, 0, -1]);
      await this.rpc.request("nvim_command", ["silent! redraw"]);
    } catch {
      // Best-effort highlight cleanup.
    }
  }

  async announce(message: string): Promise<void> {
    if (!(await this.isConnected())) return;
    try {
      const escaped = message.replaceAll("%", "%%");
      const value = `%#Title# ${escaped}`;
      await this.rpc.request("nvim_set_option_value", ["winbar", value, { win: 0 }]);
      await this.rpc.request("nvim_command", ["silent! redraw"]);
    } catch {
      // Best-effort winbar announcement.
    }
  }

  async revertFile(snapshot: FileSnapshot): Promise<void> {
    const { abs } = normalizeRelative(this.workspaceRoot, snapshot.path);

    if (snapshot.existed) {
      await this.writeFile(snapshot.path, snapshot.content, { stream: false });
      await this.clearHighlights(snapshot.path);
      return;
    }

    if (await this.isConnected()) {
      await this.clearHighlights(snapshot.path);
      const buf = await this.findLoadedBuffer(abs);
      if (buf !== undefined) {
        await this.rpc.request("nvim_command", [`silent! bwipeout! ${escapeVimPath(abs)}`]);
      }
    }

    await fs.rm(abs, { force: true });
  }

  async quit(): Promise<void> {
    try {
      const info = await this.rpc.request<{ mode?: string; blocking?: boolean }>("nvim_get_mode");
      const mode = typeof info?.mode === "string" ? info.mode : "";
      const safe =
        !info?.blocking &&
        !mode.startsWith("i") &&
        !mode.startsWith("R") &&
        !mode.startsWith("c");
      if (safe) {
        try {
          await this.rpc.request("nvim_command", ["silent! wa | silent! qa!"]);
        } catch {
          // Neovim closes the RPC socket as it exits; ignore expected disconnect errors.
        }
      }
    } catch {
      // Not connected or already exited; nothing to quit.
    } finally {
      await this.close();
    }
  }

  async runVerification(command: string): Promise<{ exitCode: number | null; output: string }> {
    if (!isVerificationCommand(command)) throw new Error("Use a single supported verification command.");
    await this.ensureSafeModeForAgent();
    // Arguments are passed separately to Lua, never interpolated into executable editor code.
    const started = await this.rpc.request<{ job: number; buffer: number }>("nvim_exec_lua", [
      `local command, cwd = ...
       local origin = vim.api.nvim_get_current_win()
       vim.cmd('botright 8new')
       local buffer = vim.api.nvim_get_current_buf()
       vim.bo[buffer].bufhidden = 'hide'
       local job = vim.fn.termopen(command, { cwd = cwd })
       if vim.api.nvim_win_is_valid(origin) then vim.api.nvim_set_current_win(origin) end
       return { job = job, buffer = buffer }`,
      [command, this.workspaceRoot],
    ]);
    if (!(started.job > 0)) throw new Error("Neovim could not start the verification command.");
    const deadline = Date.now() + 30_000;
    while (true) {
      const result = await this.rpc.request<{ exitCode: number; output: string }>("nvim_exec_lua", [
        `local job, buffer = ...
         local code = vim.fn.jobwait({job}, 500)[1]
         local lines = vim.api.nvim_buf_get_lines(buffer, 0, -1, false)
         return { exitCode = code, output = table.concat(lines, '\\n') }`,
        [started.job, started.buffer],
      ]);
      if (result.exitCode >= 0) return { exitCode: result.exitCode, output: String(result.output).slice(-4000) };
      if (Date.now() >= deadline || result.exitCode !== -1) return { exitCode: null, output: String(result.output).slice(-4000) };
    }
  }

  async saveFile(relativePath: string): Promise<void> {
    if (!(await this.isConnected())) {
      if (this.connectedOnce) throw new Error("Reconnect Neovim before accepting unsaved work.");
      return; // Disk-only fallback has no live buffer to persist.
    }
    await this.ensureSafeModeForAgent();
    const { abs } = normalizeRelative(this.workspaceRoot, relativePath);
    const buffer = await this.findLoadedBuffer(abs);
    if (buffer === undefined) return; // Already-saved files need no buffer write.
    await this.rpc.request("nvim_exec_lua", [
      `local file = ...; local buffer = vim.fn.bufnr(file)
       if buffer >= 0 then vim.api.nvim_buf_call(buffer, function() vim.cmd('write') end) end`,
      [await canonicalFilePath(abs)],
    ]);
  }

  async close(): Promise<void> {
    this.diffNamespaceId = null;
    this.highlightsInitialized = false;
    await this.rpc.close();
  }
}
