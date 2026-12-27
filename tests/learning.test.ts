import { describe, expect, test } from "bun:test";
import {
  assessAttempt,
  formatAssessment,
  questionFor,
  suggestScaffolding,
  validateLearningPlan,
  type LearningNotebookEntry,
  type ScoreDimension,
} from "../src/shared/learning.js";
import { assessmentInput, learningPlan } from "./fixtures/learning.js";

describe("learning metadata and scoring", () => {
  test("validates focused learning metadata and question mappings", () => {
    expect(validateLearningPlan(learningPlan)).toEqual(learningPlan);
    expect(questionFor(learningPlan, "prediction")).toBe(learningPlan.predictionQuestion);
    expect(questionFor(learningPlan, "explanation")).toBe(learningPlan.explanationQuestion);
    expect(questionFor(learningPlan, "transfer")).toBe(learningPlan.transferChallenge);
  });
  test("rejects empty objectives, missing criteria, wrong hint counts, and bad estimates", () => {
    expect(() => validateLearningPlan({ ...learningPlan, objective: " " })).toThrow();
    expect(() => validateLearningPlan({ ...learningPlan, concepts: [] })).toThrow();
    expect(() => validateLearningPlan({ ...learningPlan, acceptanceCriteria: [] })).toThrow();
    expect(() => validateLearningPlan({ ...learningPlan, hints: ["one"] as any })).toThrow();
    expect(() => validateLearningPlan({ ...learningPlan, estimatedMinutes: 31 })).toThrow();
    expect(() => validateLearningPlan({ ...learningPlan, estimatedMinutes: 1.5 })).toThrow();
  });
  test("rejects unsafe or excessive references instead of opening arbitrary URLs", () => {
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://example.com",
      "https://user:secret@example.com",
    ]) {
      expect(() =>
        validateLearningPlan({
          ...learningPlan,
          references: [{ ...learningPlan.references[0]!, url }],
        }),
      ).toThrow();
    }
    expect(() =>
      validateLearningPlan({
        ...learningPlan,
        references: Array(3).fill(learningPlan.references[0]),
      }),
    ).toThrow();
  });
  test("calculates scores deterministically and labels unassessed criteria provisionally", () => {
    const assessment = assessAttempt(assessmentInput(), 123);
    expect(assessment.score).toBe(58);
    expect(assessment.assessedOutOf).toBe(80);
    expect(assessment.recordedAt).toBe(123);
    expect(formatAssessment(assessment)).toContain("58/80 (provisional");
    const complete = assessAttempt(
      {
        ...assessmentInput(),
        rubric: {
          ...assessmentInput().rubric,
          testing: {
            points: 15,
            evidence: "Captured tests cover the normal path, but no type-error cases.",
          },
        },
      },
      123,
    );
    expect(formatAssessment(complete)).toBe("73/100");
  });
  test("null is not zero and a wholly unassessed attempt gets no invented score", () => {
    const input = assessmentInput();
    const rubric = Object.fromEntries(
      Object.entries(input.rubric).map(([key, value]) => [key, { ...value, points: null }]),
    ) as typeof input.rubric;
    const unassessed = assessAttempt({ ...input, rubric }, 1);
    expect(unassessed.score).toBeNull();
    expect(unassessed.assessedOutOf).toBe(0);
    expect(formatAssessment(unassessed)).toBe("Not assessed");
    const zero = assessAttempt(
      {
        ...input,
        rubric: {
          ...rubric,
          correctness: { points: 0, evidence: "The implementation always throws." },
        },
      },
      1,
    );
    expect(zero.score).toBe(0);
    expect(zero.assessedOutOf).toBe(40);
  });
  test("rejects missing evidence, fractional or out-of-range scores, and invalid checks", () => {
    const input = assessmentInput();
    for (const dimension of [
      "correctness",
      "edgeCases",
      "readability",
      "testing",
    ] as ScoreDimension[]) {
      for (const points of [-1, 41, 0.5, NaN]) {
        expect(() =>
          assessAttempt(
            { ...input, rubric: { ...input.rubric, [dimension]: { points, evidence: "Example" } } },
            1,
          ),
        ).toThrow();
      }
    }
    expect(() =>
      assessAttempt(
        { ...input, rubric: { ...input.rubric, correctness: { points: 40, evidence: "" } } },
        1,
      ),
    ).toThrow();
    expect(() =>
      assessAttempt(
        {
          ...input,
          checks: [{ command: "bun test", outcome: "unknown" as any, evidence: "No output" }],
        },
        1,
      ),
    ).toThrow();
  });
  test("suggests support based on relevant evidence, not accepted cells or unrelated concepts", () => {
    const entry: LearningNotebookEntry = {
      id: "1",
      sessionID: "ses",
      cellTitle: "Auth",
      concepts: ["Input Validation"],
      kind: "attempt",
      score: 30,
      assessedOutOf: 100,
      feedback: "Needs practice",
      hintsUsed: 0,
      solutionViewed: false,
      recordedAt: 1,
    };
    expect(suggestScaffolding(["input validation"], [])).toBe("guided");
    expect(suggestScaffolding(["input validation"], [entry])).toBe("worked_example");
    expect(suggestScaffolding(["routing"], [entry])).toBe("guided");
    expect(
      suggestScaffolding(
        ["input validation"],
        [{ ...entry, kind: "transfer", score: 8, assessedOutOf: 10 }],
      ),
    ).toBe("independent");
    expect(
      suggestScaffolding(
        ["input validation"],
        [{ ...entry, kind: "transfer", score: 8, assessedOutOf: 10, solutionViewed: true }],
      ),
    ).toBe("guided");
    expect(suggestScaffolding(["input validation"], [{ ...entry, score: null }])).toBe("guided");
  });
});
