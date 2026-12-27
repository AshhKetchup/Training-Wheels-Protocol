import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LearningNotebookStore } from "../src/server/learning-notebook.js";
import type { LearningNotebookEntry } from "../src/shared/learning.js";

describe("learning notebook storage", () => {
  let directory: string;
  let notebook: LearningNotebookStore;
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "tw-notebook-"));
    notebook = new LearningNotebookStore(directory);
  });
  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  function entry(sessionID: string, recordedAt = 1): LearningNotebookEntry {
    return {
      id: `${sessionID}:attempt`,
      sessionID,
      cellTitle: "Auth",
      concepts: ["validation"],
      kind: "attempt",
      score: 58,
      assessedOutOf: 80,
      feedback: "Add a type check",
      hintsUsed: 1,
      solutionViewed: false,
      recordedAt,
    };
  }
  test("empty notebooks load safely and saves use atomic restricted files and hashed session names", async () => {
    expect(await notebook.load()).toEqual([]);
    await notebook.save("../../escape", [entry("../../escape")]);
    const names = await fs.readdir(notebook.directory);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^notebook-[a-f0-9]{24}\.json$/);
    expect((await fs.stat(path.join(notebook.directory, names[0]!))).mode & 0o777).toBe(0o600);
    expect(await notebook.load()).toEqual([entry("../../escape")]);
  });
  test("separates concurrent sessions and loads project history in chronological order", async () => {
    await Promise.all([
      notebook.save("ses_a", [entry("ses_a", 2), entry("ses_b", 1)]),
      notebook.save("ses_b", [entry("ses_b", 1)]),
    ]);
    expect((await notebook.load()).map((item) => item.sessionID)).toEqual(["ses_b", "ses_a"]);
    expect((await fs.readdir(notebook.directory)).every((name) => name.endsWith(".json"))).toBe(
      true,
    );
  });
  test("does not overwrite a corrupted or unfamiliar notebook", async () => {
    await notebook.save("ses_a", [entry("ses_a")]);
    const [name] = await fs.readdir(notebook.directory);
    const file = path.join(notebook.directory, name!);
    await fs.writeFile(file, "user-authored non-JSON data");
    await expect(notebook.load()).rejects.toThrow();
    await expect(notebook.save("ses_a", [entry("ses_a", 2)])).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe("user-authored non-JSON data");
  });
});
