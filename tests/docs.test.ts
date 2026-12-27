import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";

describe("documentation demo", () => {
  test("demo stages match their HTML controls and feedback does not replace the learner attempt", () => {
    const html = fs.readFileSync(new URL("../docs/index.html", import.meta.url), "utf8");
    const source = fs.readFileSync(new URL("../docs/app.js", import.meta.url), "utf8");
    const context = {
      document: { querySelector: () => null, querySelectorAll: () => [] },
      stages: {} as Record<string, any>,
    };
    vm.runInNewContext(`${source}\nglobalThis.stages = STAGES;`, context);
    const stages = [...html.matchAll(/data-demo-stage="([a-z]+)"/g)].map((match) => match[1]);
    expect(stages).toEqual(Object.keys(context.stages));
    expect(context.stages.review.code).toBe(context.stages.attempt.code);
    expect(context.stages.review.explanation).toContain("Illustrative AI score");
    expect(context.stages.review.actions).toContain("Keep my implementation");
    expect(context.stages.solution.code).not.toBe(context.stages.attempt.code);
    expect(html).not.toContain("/twp");
  });
});
