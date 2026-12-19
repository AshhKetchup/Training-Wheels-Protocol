import { describe, expect, test } from "bun:test";
import { buildStreamSteps, computeLineDiff, splitLines } from "../src/server/adapters/diff.js";

function applySteps(initial: string, steps: ReturnType<typeof buildStreamSteps>): string[] {
  const lines = splitLines(initial);
  for (const step of steps) {
    lines.splice(step.startLine, step.endLine - step.startLine, ...step.lines);
  }
  return lines;
}

describe("computeLineDiff", () => {
  test("marks every line as added for a brand new file", () => {
    const diff = computeLineDiff("", "line1\nline2\nline3\n");
    expect(diff.addedLines).toEqual([0, 1, 2]);
    expect(diff.changedLines).toEqual([]);
    expect(diff.firstChangedLine).toBe(1);
  });

  test("distinguishes modified lines from newly inserted lines", () => {
    const before = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
    const after = "const a = 1;\nconst b = 20;\nconst extra = 99;\nconst c = 3;\n";
    const diff = computeLineDiff(before, after);

    expect(diff.changedLines).toEqual([1]);
    expect(diff.addedLines).toEqual([2]);
    expect(diff.firstChangedLine).toBe(2);
  });
});

describe("buildStreamSteps", () => {
  test("streams a new file in multiple ordered chunks that reconstruct exact content", () => {
    const content = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const steps = buildStreamSteps("", content, { minChunkLines: 3, maxFrames: 10 });

    expect(steps.length).toBe(4);
    expect(steps[0]!.cursorLine).toBe(3);
    expect(steps[3]!.cursorLine).toBe(12);
    expect(applySteps("", steps)).toEqual(splitLines(content));
  });

  test("edits only the changed middle hunk while keeping prefix and suffix anchored", () => {
    const before = "header();\noldLine1();\noldLine2();\nfooter();\n";
    const after = "header();\nnewLine1();\nnewLine2();\nnewLine3();\nnewLine4();\nfooter();\n";
    const steps = buildStreamSteps(before, after, { minChunkLines: 2, maxFrames: 10 });

    expect(steps.length).toBe(2);
    expect(steps[0]!.startLine).toBe(1);
    expect(steps[0]!.endLine).toBe(3);
    expect(steps[1]!.startLine).toBe(3);
    expect(steps[1]!.endLine).toBe(3);
    expect(applySteps(before, steps)).toEqual(splitLines(after));
  });

  test("handles pure deletions cleanly", () => {
    const before = "a\nb\nc\nd\n";
    const after = "a\nd\n";
    const steps = buildStreamSteps(before, after);
    expect(steps.length).toBe(1);
    expect(applySteps(before, steps)).toEqual(["a", "d"]);
  });
});
