import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { LearningNotebookEntry } from "../shared/learning.js";

interface NotebookFile {
  version: 1;
  sessionID: string;
  entries: LearningNotebookEntry[];
}

function parseNotebook(content: string): NotebookFile {
  const data = JSON.parse(content) as NotebookFile;
  if (
    data.version !== 1 ||
    typeof data.sessionID !== "string" ||
    !Array.isArray(data.entries) ||
    data.entries.some(
      (entry) =>
        !entry ||
        entry.sessionID !== data.sessionID ||
        typeof entry.id !== "string" ||
        !Array.isArray(entry.concepts) ||
        !entry.concepts.every((concept) => typeof concept === "string") ||
        typeof entry.feedback !== "string" ||
        typeof entry.recordedAt !== "number" ||
        ![
          "attempt",
          "hint",
          "check",
          "observation",
          "prediction",
          "explanation",
          "transfer",
        ].includes(entry.kind) ||
        !(
          entry.score === null ||
          (typeof entry.score === "number" && Number.isFinite(entry.score))
        ) ||
        typeof entry.assessedOutOf !== "number" ||
        typeof entry.hintsUsed !== "number" ||
        typeof entry.solutionViewed !== "boolean",
    )
  )
    throw new Error("Invalid learning notebook; existing file will not be overwritten.");
  return data;
}

/** Stores feedback and learner reflections, never source-file snapshots. */
export class LearningNotebookStore {
  readonly directory: string;
  private queue: Promise<void> = Promise.resolve();
  constructor(workspaceRoot: string) {
    this.directory = path.join(workspaceRoot, ".training-wheels", "learning");
  }

  async load(): Promise<LearningNotebookEntry[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const entries: LearningNotebookEntry[] = [];
    for (const name of names.filter((name) => /^notebook-[a-f0-9]{24}\.json$/.test(name))) {
      entries.push(
        ...parseNotebook(await fs.readFile(path.join(this.directory, name), "utf8")).entries,
      );
    }
    return entries.sort((a, b) => a.recordedAt - b.recordedAt).slice(-500);
  }

  save(sessionID: string, entries: readonly LearningNotebookEntry[]): Promise<void> {
    const write = async () => {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const name = `notebook-${createHash("sha256").update(sessionID).digest("hex").slice(0, 24)}.json`;
      const target = path.join(this.directory, name);
      try {
        const existing = parseNotebook(await fs.readFile(target, "utf8"));
        if (existing.sessionID !== sessionID) throw new Error("Notebook session mismatch.");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const temporary = `${target}.${createHash("sha256").update(`${Date.now()}-${Math.random()}`).digest("hex").slice(0, 12)}.tmp`;
      try {
        await fs.writeFile(
          temporary,
          JSON.stringify(
            {
              version: 1,
              sessionID,
              entries: entries.filter((entry) => entry.sessionID === sessionID).slice(-500),
            },
            null,
            2,
          ),
          { mode: 0o600, flag: "wx" },
        );
        await fs.rename(temporary, target);
      } finally {
        await fs.unlink(temporary).catch(() => {});
      }
    };
    const result = this.queue.then(write);
    this.queue = result.catch(() => {});
    return result;
  }
}
