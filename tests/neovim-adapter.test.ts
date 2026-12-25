import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  encodeMsgpack,
  MsgpackExt,
  MsgpackStreamDecoder,
  MsgpackRpcClient,
} from "../src/server/adapters/msgpack.js";
import { buildShortSocketPath, NeovimAdapter } from "../src/server/adapters/neovim.js";

interface MockNeovimState {
  mode: string;
  blocking: boolean;
  currentFile: string;
  buffers: Map<string, string[]>;
  cursor: [number, number];
  commands: string[];
  setLinesCalls: number;
  highlights: Map<string, unknown>;
  extmarks: Array<{ line: number; opts: Record<string, unknown> }>;
  clearedNamespaces: number;
  echoes: string[];
  winbars: string[];
  luaCalls: unknown[][];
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
    setLinesCalls: 0,
    highlights: new Map(),
    extmarks: [],
    clearedNamespaces: 0,
    echoes: [],
    winbars: [],
    luaCalls: [],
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
            case "nvim_exec_lua":
              state.luaCalls.push(params);
              result = String(params[0]).includes("termopen")
                ? { job: 10, buffer: 20 }
                : { exitCode: 0, output: "1 pass\n0 fail" };
              break;
            case "nvim_get_mode":
              result = { mode: state.mode, blocking: state.blocking };
              break;
            case "nvim_create_namespace":
              result = 7;
              break;
            case "nvim_set_hl":
              state.highlights.set(String(params[1]), params[2]);
              result = null;
              break;
            case "nvim_buf_set_extmark":
              state.extmarks.push({
                line: Number(params[2]),
                opts: (params[4] ?? {}) as Record<string, unknown>,
              });
              result = state.extmarks.length;
              break;
            case "nvim_buf_clear_namespace":
              state.clearedNamespaces += 1;
              state.extmarks = [];
              result = null;
              break;
            case "nvim_echo": {
              const chunks = params[0] as Array<[string, string]>;
              state.echoes.push(chunks.map((c) => c[0]).join(""));
              result = null;
              break;
            }
            case "nvim_set_option_value": {
              const name = String(params[0] ?? "");
              const value = String(params[1] ?? "");
              if (name === "winbar") {
                state.winbars.push(value);
              }
              result = null;
              break;
            }
            case "nvim_command": {
              const cmd = String(params[0] ?? "");
              state.commands.push(cmd);
              if (cmd.startsWith("silent edit ")) {
                const target = cmd.slice("silent edit ".length).replaceAll("\\ ", " ");
                const resolved = path.resolve(target);
                state.currentFile = resolved;
                ensureBuf(resolved);
                if (!state.buffers.has(resolved) || state.buffers.get(resolved)?.join("") === "") {
                  try {
                    const disk = await fs.readFile(resolved, "utf8");
                    const lines = disk.endsWith("\n")
                      ? disk.slice(0, -1).split("\n")
                      : disk.split("\n");
                    state.buffers.set(resolved, lines);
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
                const target = path.resolve(
                  cmd.slice("silent! bwipeout! ".length).replaceAll("\\ ", " "),
                );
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
                  ? (bufIdToPath.get(params[0].data[0]!) ?? state.currentFile)
                  : state.currentFile;
              result = state.buffers.get(target) ?? [];
              break;
            }
            case "nvim_buf_set_lines": {
              state.setLinesCalls += 1;
              const start = Number(params[1]);
              const end = Number(params[2]);
              const replacement = (params[4] as string[]).map(String);
              const existing = [...(state.buffers.get(state.currentFile) ?? [])];
              if (existing.length === 1 && existing[0] === "" && start === 0 && end === 0) {
                existing.splice(0, 1, ...replacement);
              } else {
                const actualEnd = end < 0 ? existing.length : end;
                existing.splice(start, actualEnd - start, ...replacement);
              }
              state.buffers.set(state.currentFile, existing);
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
      stepDelayMs: 0,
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

  test("streams multi-line writes in chunks, applies diff extmark highlights, and clears them", async () => {
    const file = path.join(tmpDir, "src/auth.ts");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "export const v = 1;\n", "utf8");

    const updated = [
      "export const v = 2;",
      "export function login(email: string) {",
      "  if (!email) throw new Error('missing');",
      "  return email.trim();",
      "}",
      "export function logout() {",
      "  return true;",
      "}",
      "",
    ].join("\n");

    await adapter.writeFile("src/auth.ts", updated, {
      previousContent: "export const v = 1;\n",
      label: "Cell 1",
    });

    expect(state.setLinesCalls).toBeGreaterThan(1);
    expect(state.highlights.has("TrainingWheelsAdded")).toBe(true);
    expect(state.highlights.has("TrainingWheelsChanged")).toBe(true);
    expect(state.extmarks.some((m) => m.opts.line_hl_group === "TrainingWheelsChanged")).toBe(true);
    expect(state.extmarks.some((m) => m.opts.line_hl_group === "TrainingWheelsAdded")).toBe(true);
    expect(state.extmarks.some((m) => Array.isArray(m.opts.virt_text))).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe(updated);

    await adapter.clearHighlights("src/auth.ts");
    expect(state.extmarks).toEqual([]);
    expect(state.clearedNamespaces).toBeGreaterThanOrEqual(2);
  });

  test("buildShortSocketPath creates distinct short socket paths per run for the same sessionID", () => {
    const first = buildShortSocketPath("ses_same_session_id_1234567890");
    const second = buildShortSocketPath("ses_same_session_id_1234567890");
    const explicit = buildShortSocketPath("ses_same_session_id_1234567890", "abc123");

    expect(first).not.toBe(second);
    expect(path.basename(first)).toMatch(/^oc-tw-[0-9a-f]{8}-[0-9a-f]{6}\.sock$/);
    expect(path.basename(second)).toMatch(/^oc-tw-[0-9a-f]{8}-[0-9a-f]{6}\.sock$/);
    expect(path.basename(explicit)).toMatch(/^oc-tw-[0-9a-f]{8}-abc123\.sock$/);
    // Must remain well under macOS's 104-byte Unix domain socket path limit.
    expect(Buffer.byteLength(first, "utf8")).toBeLessThan(100);
    expect(Buffer.byteLength(second, "utf8")).toBeLessThan(100);
  });

  test("announce sets winbar with escaped % tokens and never calls nvim_echo", async () => {
    await adapter.openFile("src/auth.ts");
    expect(state.commands).toContain("silent! set shortmess+=F");

    await adapter.announce("[Training Wheels] Cell 1: 100% done — check %s");
    expect(state.echoes).toEqual([]);
    expect(state.winbars).toEqual(["%#Title# [Training Wheels] Cell 1: 100%% done — check %%s"]);
  });

  test("quit saves and exits Neovim cleanly when in normal mode, and skips qa! in insert mode", async () => {
    await adapter.openFile("src/login.ts");
    await adapter.quit();
    expect(state.commands).toContain("silent! wa | silent! qa!");

    // Reconnect in insert mode: quit must NOT force-quit over active typing.
    const insertAdapter = new NeovimAdapter({
      workspaceRoot: tmpDir,
      sessionID: "ses_insert",
      socketPath,
      stepDelayMs: 0,
    });
    state.commands.length = 0;
    state.mode = "i";
    await insertAdapter.quit();
    expect(state.commands).not.toContain("silent! wa | silent! qa!");
  });

  test("reverts existing and newly created files cleanly", async () => {
    const existing = path.join(tmpDir, "src/login.ts");
    await fs.mkdir(path.dirname(existing), { recursive: true });
    await fs.writeFile(existing, "original()\n", "utf8");

    await adapter.writeFile("src/login.ts", "updated()\n", { targetLine: 1 });
    expect(await fs.readFile(existing, "utf8")).toBe("updated()\n");

    await adapter.revertFile({ path: "src/login.ts", existed: true, content: "original()\n" });
    expect(await fs.readFile(existing, "utf8")).toBe("original()\n");

    await adapter.writeFile("src/logout.ts", "export function logout() {}\n", { targetLine: 1 });
    await adapter.revertFile({ path: "src/logout.ts", existed: false, content: "" });
    const afterRevert = await adapter.readFile("src/logout.ts");
    expect(afterRevert.existed).toBe(false);
  });

  test("runs checks in a terminal split using separate Lua arguments without editing or saving the source", async () => {
    await adapter.openFile("src/auth.ts");
    const source = state.currentFile;
    state.buffers.set(source, ["// unsaved learner implementation"]);
    const writes = state.setLinesCalls;
    const result = await adapter.runVerification('bun test "tests/auth test.ts"');
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("1 pass");
    expect(state.luaCalls).toHaveLength(2);
    expect(state.luaCalls[0]![1]).toEqual(['bun test "tests/auth test.ts"', tmpDir]);
    expect(state.luaCalls[0]![0]).toContain("botright 8new");
    expect(state.luaCalls[0]![0]).not.toContain('bun test "tests/auth test.ts"');
    expect(state.buffers.get(source)).toEqual(["// unsaved learner implementation"]);
    expect(state.setLinesCalls).toBe(writes);
    expect(state.commands).not.toContain("silent write");
  });

  test("does not run checks while the learner is typing or for shell-mutating commands", async () => {
    state.mode = "i";
    await expect(adapter.runVerification("bun test")).rejects.toThrow(/mode/);
    state.mode = "n";
    await expect(adapter.runVerification("bun test; rm source.ts")).rejects.toThrow(/supported/);
    expect(state.luaCalls).toHaveLength(0);
  });
});

describe("NeovimAdapter live headless integration", () => {
  const nvimBin = Bun.which("nvim");
  test.skipIf(!nvimBin)(
    "streams edits and applies real extmark highlights in headless nvim",
    async () => {
      if (!nvimBin) throw new Error("Install Neovim to run the headless integration test.");

      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tw-live-nvim-"));
      const sock = path.join(dir, "live.sock");
      const proc = spawn(nvimBin, ["--headless", "--listen", sock], { stdio: "ignore" });
      const liveAdapter = new NeovimAdapter({
        workspaceRoot: dir,
        sessionID: "ses_live",
        socketPath: sock,
        binary: nvimBin,
        stepDelayMs: 5,
      });

      try {
        const ready = await liveAdapter.waitUntilConnected(3_000);
        expect(ready).toBe(true);

        await liveAdapter.openFile("demo.html", 1);
        await liveAdapter.announce("[Training Wheels] Cell 1: live headless test");
        await liveAdapter.writeFile(
          "demo.html",
          "<h1>Hello</h1>\n<p>Streamed live!</p>\n<button>Click</button>\n",
          { previousContent: "", label: "Cell 1" },
        );

        const disk = await fs.readFile(path.join(dir, "demo.html"), "utf8");
        expect(disk).toContain("Streamed live!");

        const testFile = path.join(dir, "saved.test.ts");
        const savedTest =
          'import { test, expect } from "bun:test"; test("saved disk version", () => expect(1).toBe(1));\n';
        await fs.writeFile(testFile, savedTest);
        await liveAdapter.openFile("saved.test.ts");
        const rpc = new MsgpackRpcClient(sock);
        try {
          await rpc.request("nvim_buf_set_lines", [
            0,
            0,
            -1,
            false,
            ['throw new Error("unsaved learner code");'],
          ]);
        } finally {
          await rpc.close();
        }
        expect((await liveAdapter.readFile("saved.test.ts")).source).toBe("buffer");
        const verification = await liveAdapter.runVerification("bun test saved.test.ts");
        expect(verification.exitCode).toBe(0);
        expect(verification.output).toContain("1 pass");
        expect((await liveAdapter.readFile("saved.test.ts")).content).toContain(
          "unsaved learner code",
        );
        const inspect = new MsgpackRpcClient(sock);
        try {
          const source = await inspect.request<{ lines: string[]; modified: boolean }>(
            "nvim_exec_lua",
            [
              "local file = ...; local buf = vim.fn.bufnr(file); return { lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false), modified = vim.bo[buf].modified }",
              [testFile],
            ],
          );
          expect(source.lines.join("\n")).toContain("unsaved learner code");
          expect(source.modified).toBe(true);
        } finally {
          await inspect.close();
        }
        expect(await fs.readFile(testFile, "utf8")).toBe(savedTest);
        await liveAdapter.saveFile("saved.test.ts");
        expect(await fs.readFile(testFile, "utf8")).toContain("unsaved learner code");

        await liveAdapter.clearHighlights("demo.html");
        const exited = new Promise<number | null>((resolve) => {
          proc.once("exit", (code) => resolve(code));
        });
        await liveAdapter.quit();
        const exitCode = await Promise.race([
          exited,
          new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 3_000)),
        ]);
        expect(exitCode).toBe(0);
      } finally {
        await liveAdapter.close();
        if (proc.exitCode === null) proc.kill("SIGKILL");
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});
