import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  encodeMsgpack,
  MsgpackExt,
  MsgpackStreamDecoder,
} from "../src/server/adapters/msgpack.js";
import { NeovimAdapter } from "../src/server/adapters/neovim.js";

interface MockNeovimState {
  mode: string;
  blocking: boolean;
  currentFile: string;
  buffers: Map<string, string[]>;
  cursor: [number, number];
  commands: string[];
}

async function startMockNeovimServer(socketPath: string): Promise<{
  server: net.Server;
  state: MockNeovimState;
}> {
  const state: MockNeovimState = {
    mode: "n",
    blocking: false,
    currentFile: "",
    buffers: new Map(),
    cursor: [1, 0],
    commands: [],
  };

  const bufIdToPath = new Map<number, string>();
  const pathToBufId = new Map<string, number>();
  let nextBufId = 1;

  const ensureBuf = (filePath: string): number => {
    const resolved = path.resolve(filePath);
    let id = pathToBufId.get(resolved);
    if (!id) {
      id = nextBufId++;
      pathToBufId.set(resolved, id);
      bufIdToPath.set(id, resolved);
      if (!state.buffers.has(resolved)) state.buffers.set(resolved, [""]);
    }
    return id;
  };

  const server = net.createServer((socket) => {
    const decoder = new MsgpackStreamDecoder();
    socket.on("data", async (chunk: Buffer) => {
      const frames = decoder.push(new Uint8Array(chunk));
      for (const frame of frames) {
        if (!Array.isArray(frame) || frame[0] !== 0) continue;
        const [, msgid, method, params] = frame as [number, number, string, unknown[]];
        let result: unknown = null;
        let error: unknown = null;

        try {
          switch (method) {
            case "nvim_get_mode":
              result = { mode: state.mode, blocking: state.blocking };
              break;
            case "nvim_command": {
              const cmd = String(params[0] ?? "");
              state.commands.push(cmd);
              if (cmd.startsWith("silent edit ")) {
                const target = cmd.slice("silent edit ".length).replaceAll("\\ ", " ");
                const resolved = path.resolve(target);
                state.currentFile = resolved;
                ensureBuf(resolved);
                if (!state.buffers.has(resolved)) {
                  try {
                    const disk = await fs.readFile(resolved, "utf8");
                    state.buffers.set(resolved, disk.split("\n"));
                  } catch {
                    state.buffers.set(resolved, [""]);
                  }
                }
              } else if (cmd === "silent write" && state.currentFile) {
                const lines = state.buffers.get(state.currentFile) ?? [];
                await fs.mkdir(path.dirname(state.currentFile), { recursive: true });
                await fs.writeFile(
                  state.currentFile,
                  lines.length === 0 ? "" : `${lines.join("\n")}\n`,
                  "utf8",
                );
              } else if (cmd.startsWith("silent! bwipeout! ")) {
                const target = path.resolve(cmd.slice("silent! bwipeout! ".length).replaceAll("\\ ", " "));
                state.buffers.delete(target);
                const id = pathToBufId.get(target);
                if (id) {
                  pathToBufId.delete(target);
                  bufIdToPath.delete(id);
                }
              }
              break;
            }
            case "nvim_list_bufs":
              result = [...bufIdToPath.keys()].map((id) => new MsgpackExt(0, new Uint8Array([id])));
              break;
            case "nvim_buf_is_loaded":
              result = true;
              break;
            case "nvim_buf_get_name": {
              const ext = params[0] as MsgpackExt;
              const id = ext.data[0]!;
              result = bufIdToPath.get(id) ?? "";
              break;
            }
            case "nvim_buf_line_count": {
              const lines = state.buffers.get(state.currentFile) ?? [""];
              result = Math.max(1, lines.length);
              break;
            }
            case "nvim_buf_get_lines": {
              const target =
                params[0] instanceof MsgpackExt
                  ? bufIdToPath.get(params[0].data[0]!) ?? state.currentFile
                  : state.currentFile;
              result = state.buffers.get(target) ?? [];
              break;
            }
            case "nvim_buf_set_lines": {
              const lines = (params[4] as string[]).map(String);
              state.buffers.set(state.currentFile, lines);
              result = null;
              break;
            }
            case "nvim_win_set_cursor": {
              const pos = params[1] as [number, number];
              state.cursor = pos;
              result = null;
              break;
            }
            default:
              error = [0, `Unknown method: ${method}`];
          }
        } catch (err) {
          error = [0, String(err)];
        }

        socket.write(encodeMsgpack([1, msgid, error, result]));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  return { server, state };
}

describe("NeovimAdapter", () => {
  let tmpDir: string;
  let socketPath: string;
  let server: net.Server;
  let state: MockNeovimState;
  let adapter: NeovimAdapter;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tw-nvim-"));
    socketPath = path.join(tmpDir, "nvim.sock");
    const started = await startMockNeovimServer(socketPath);
    server = started.server;
    state = started.state;
    adapter = new NeovimAdapter({
      workspaceRoot: tmpDir,
      sessionID: "ses_test",
      socketPath,
    });
  });

  afterEach(async () => {
    await adapter.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("opens files visibly and positions cursor", async () => {
    const file = path.join(tmpDir, "src/auth.ts");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "line1\nline2\nline3\n", "utf8");
    state.buffers.set(path.resolve(file), ["line1", "line2", "line3"]);

    await adapter.openFile("src/auth.ts", 2);
    expect(state.currentFile).toBe(path.resolve(file));
    expect(state.cursor).toEqual([2, 0]);
  });

  test("reads unsaved learner pseudocode directly from live Neovim buffer", async () => {
    const file = path.join(tmpDir, "src/login.ts");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "export function login() {}\n", "utf8");

    await adapter.openFile("src/login.ts");
    // Simulate learner typing unsaved pseudocode inside Neovim without saving (:w).
    state.buffers.set(path.resolve(file), [
      "// pseudocode: check email and password not empty",
      "// compare hashed password and return token",
    ]);

    const read = await adapter.readFile("src/login.ts");
    expect(read.source).toBe("buffer");
    expect(read.existed).toBe(true);
    expect(read.content).toContain("pseudocode: check email");
  });

  test("refuses to clobber buffer while learner is in insert mode", async () => {
    state.mode = "i";
    await expect(adapter.writeFile("src/login.ts", "export const ok = true;\n")).rejects.toThrow(
      /mode "i"/,
    );
  });

  test("writes visibly to buffer + disk and cleanly reverts existing and newly created files", async () => {
    const existing = path.join(tmpDir, "src/login.ts");
    await fs.mkdir(path.dirname(existing), { recursive: true });
    await fs.writeFile(existing, "original()\n", "utf8");

    await adapter.writeFile("src/login.ts", "updated()\n", 1);
    expect(await fs.readFile(existing, "utf8")).toBe("updated()\n");
    expect(state.buffers.get(path.resolve(existing))).toEqual(["updated()"]);

    await adapter.revertFile({ path: "src/login.ts", existed: true, content: "original()\n" });
    expect(await fs.readFile(existing, "utf8")).toBe("original()\n");

    // Newly created file reverts by deleting from disk and wiping buffer.
    await adapter.writeFile("src/logout.ts", "export function logout() {}\n", 1);
    expect(await fs.readFile(path.join(tmpDir, "src/logout.ts"), "utf8")).toContain("logout");

    await adapter.revertFile({ path: "src/logout.ts", existed: false, content: "" });
    const afterRevert = await adapter.readFile("src/logout.ts");
    expect(afterRevert.existed).toBe(false);
  });
});
