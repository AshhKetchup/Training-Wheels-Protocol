import fs from "node:fs/promises";
import path from "node:path";
import type { FileSnapshot } from "../../shared/types.js";
import { shellQuote } from "./cmux.js";
import type { EditorAdapter, EditorReadResult, WriteFileOptions } from "./editor.js";

export interface HelixAdapterOptions {
  readonly workspaceRoot: string;
  readonly binary?: string;
}

/**
 * Placeholder Helix adapter.
 *
 * Helix does not yet expose a built-in remote RPC socket API comparable to Neovim's
 * `--listen` msgpack-rpc interface. This adapter can launch Helix and perform
 * disk-level snapshot/edit/revert operations, while surfacing its current limitation
 * clearly. Use the Neovim adapter for live buffer streaming, diff highlights, and mode-safe edits.
 */
export class HelixAdapter implements EditorAdapter {
  readonly kind = "helix" as const;
  private readonly workspaceRoot: string;
  private readonly binary: string;

  constructor(options: HelixAdapterOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.binary = options.binary ?? "hx";
  }

  buildLaunchCommand(initialFile?: string): string {
    if (!initialFile) return this.binary;
    const abs = path.resolve(this.workspaceRoot, initialFile);
    return `${this.binary} ${shellQuote(abs)}`;
  }

  async isConnected(): Promise<boolean> {
    return false;
  }

  async waitUntilConnected(): Promise<boolean> {
    return false;
  }

  async openFile(_relativePath: string, _line?: number): Promise<void> {
    // Live remote navigation for an already-running Helix instance is not yet supported.
  }

  async readFile(relativePath: string): Promise<EditorReadResult> {
    const abs = path.resolve(this.workspaceRoot, relativePath);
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

  async writeFile(
    relativePath: string,
    content: string,
    _options?: WriteFileOptions | number,
  ): Promise<void> {
    const abs = path.resolve(this.workspaceRoot, relativePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }

  async clearHighlights(): Promise<void> {}

  async announce(): Promise<void> {}

  async revertFile(snapshot: FileSnapshot): Promise<void> {
    const abs = path.resolve(this.workspaceRoot, snapshot.path);
    if (snapshot.existed) {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, snapshot.content, "utf8");
      return;
    }
    await fs.rm(abs, { force: true });
  }

  async quit(): Promise<void> {}

  async close(): Promise<void> {}
}
