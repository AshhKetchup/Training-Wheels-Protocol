import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "training-wheels-package-"));

async function run(command: string[], cwd: string): Promise<string> {
  console.log(`Checking: ${command.join(" ")}`);
  const proc = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, 120_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut || exitCode !== 0)
      throw new Error(
        `${command.join(" ")} ${timedOut ? "timed out" : `failed (${exitCode})`}\n${stdout}\n${stderr}`,
      );
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

try {
  const result = JSON.parse(
    await run(["npm", "pack", "--json", "--ignore-scripts", "--pack-destination", temporary], root),
  );
  assert.equal(result.length, 1);
  const packed = result[0] as { filename: string; files: Array<{ path: string }> };
  assert.equal(path.basename(packed.filename), packed.filename);
  assert(
    packed.files.every(
      (file) =>
        file.path.startsWith("src/") ||
        ["package.json", "tsconfig.json", "README.md", "LICENSE"].includes(file.path),
    ),
    "Unexpected files in the public package",
  );
  for (const required of [
    "LICENSE",
    "README.md",
    "tsconfig.json",
    "src/index.ts",
    "src/tui.tsx",
    "src/rpc.ts",
  ]) {
    assert(
      packed.files.some((file) => file.path === required),
      `Missing packed file: ${required}`,
    );
  }

  await run(["tar", "-xzf", path.join(temporary, packed.filename), "-C", temporary], root);
  const directory = path.join(temporary, "package");
  const manifest = JSON.parse(await fs.readFile(path.join(directory, "package.json"), "utf8"));
  assert.notEqual(manifest.private, true);
  assert.equal(manifest.license, "MIT");
  assert.equal(manifest.publishConfig.access, "public");
  const config = JSON.parse(await fs.readFile(path.join(directory, "tsconfig.json"), "utf8"));
  assert.equal(config.compilerOptions.jsxImportSource, "@opentui/solid");
  // Install only the packed production dependencies; no workspace node_modules are available here.
  await run(
    ["npm", "install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    directory,
  );
  const smoke = `
    import assert from 'node:assert/strict';
    const { default: server } = await import('./src/index.ts');
    const { default: tui } = await import('./src/tui.tsx');
    const { TrainingWheelsRpc } = await import('./src/rpc.ts');
    assert.equal(server.id, 'opencode-training-wheels');
    assert.equal(tui.id, 'opencode-training-wheels.tui');
    assert.equal(TrainingWheelsRpc.id, 'training-wheels');
    assert.equal(typeof server.setup, 'function');
    assert.equal(typeof tui.setup, 'function');
    assert(TrainingWheelsRpc.methods.request_hint);
    assert(TrainingWheelsRpc.methods.use_agent_solution);
    console.log('Packed server, TUI, and RPC imports passed');
    process.exit(0); // Host UI imports can own long-lived native workers outside OpenCode.
  `;
  await fs.writeFile(path.join(directory, "smoke.ts"), smoke);
  console.log((await run([process.execPath, "run", "smoke.ts"], directory)).trim());
  console.log(
    `Package ${manifest.name}@${manifest.version}: ${packed.files.length} files checked; clean production install passed.`,
  );
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
