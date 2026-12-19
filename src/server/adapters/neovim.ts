import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FileSnapshot } from "../../shared/types.js";
import { shellQuote } from "./cmux.js";
import type { EditorAdapter, EditorReadResult } from "./editor.js";
import { MsgpackRpcClient, type MsgpackValue } from "./msgpack.js";

export interface NeovimAdapterOptions {
  readonly workspaceRoot: string;
  readonly sessionID: string;
  readonly socketPath?: string;
  readonly binary?: string;
  readonly requestTimeoutMs?: number;
}

function escapeVimPath(filePath: string): string {
  return filePath.replaceAll("\\", "\\\\").replaceAll(" ", "\\ ").replaceAll("%", "\\%").replaceAll("#", "\\#");
}

function normalizeRelative(workspaceRoot: string, targetPath: string): { abs: string; rel: string } {
  const abs = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(workspaceRoot, targetPath);
  const rel = path.relative(workspaceRoot, abs).split(path.sep).join("/");
  return { abs, rel };
}

function contentToLines(content: string): string[] {
  if (content === "") return [];
  const normalized = content.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function linesToContent(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return `${lines.join("\n")}\n`;
}

export function buildShortSocketPath(sessionID: string): string {
  // Keep Unix socket path well under macOS's 104-byte sun_path limit.
  const digest = crypto.createHash("sha256").update(sessionID).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), `oc-tw-${digest}.sock`);
}

export class NeovimAdapter implements EditorAdapter {
  readonly kind = "neovim" as const;
  readonly socketPath: string;
  private readonly workspaceRoot: string;
  private readonly binary: string;
  private readonly rpc: MsgpackRpcClient;

  constructor(options: NeovimAdapterOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.binary = options.binary ?? "nvim";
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
      return true;
    } catch {
      return false;
    }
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

  private async findLoadedBuffer(absPath: string): Promise<MsgpackValue | undefined> {
    const buffers = await this.rpc.request<MsgpackValue[]>("nvim_list_bufs");
    if (!Array.isArray(buffers)) return undefined;
    for (const buf of buffers) {
      const loaded = await this.rpc.request<boolean>("nvim_buf_is_loaded", [buf]);
      if (!loaded) continue;
      const name = await this.rpc.request<string>("nvim_buf_get_name", [buf]);
      if (typeof name === "string" && name.length > 0 && path.resolve(name) === absPath) {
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

    if (typeof line === "number" && line >= 1) {
      const lineCount = await this.rpc.request<number>("nvim_buf_line_count", [0]);
      const clamped = Math.max(1, Math.min(line, Math.max(1, Number(lineCount) || 1)));
      await this.rpc.request("nvim_win_set_cursor", [0, [clamped, 0]]);
      await this.rpc.request("nvim_command", ["silent! normal! zz"]);
    }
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

  async writeFile(relativePath: string, content: string, targetLine?: number): Promise<void> {
    const { abs } = normalizeRelative(this.workspaceRoot, relativePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });

    if (await this.isConnected()) {
      await this.ensureSafeModeForAgent();
      await this.rpc.request("nvim_command", [`silent edit ${escapeVimPath(abs)}`]);
      const lines = contentToLines(content);
      await this.rpc.request("nvim_buf_set_lines", [0, 0, -1, false, lines]);
      if (typeof targetLine === "number" && targetLine >= 1) {
        const clamped = Math.max(1, Math.min(targetLine, Math.max(1, lines.length)));
        await this.rpc.request("nvim_win_set_cursor", [0, [clamped, 0]]);
        await this.rpc.request("nvim_command", ["silent! normal! zz"]);
      }
      await this.rpc.request("nvim_command", ["silent write"]);
      return;
    }

    await fs.writeFile(abs, content, "utf8");
  }

  async revertFile(snapshot: FileSnapshot): Promise<void> {
    const { abs } = normalizeRelative(this.workspaceRoot, snapshot.path);

    if (snapshot.existed) {
      await this.writeFile(snapshot.path, snapshot.content);
      return;
    }

    if (await this.isConnected()) {
      const buf = await this.findLoadedBuffer(abs);
      if (buf !== undefined) {
        await this.rpc.request("nvim_command", [`silent! bwipeout! ${escapeVimPath(abs)}`]);
      }
    }

    await fs.rm(abs, { force: true });
  }

  async close(): Promise<void> {
    await this.rpc.close();
  }
}
