import type { AssessmentInput, CellLearningPlan } from "../../src/shared/learning.js";

export const learningPlan: CellLearningPlan = {
  objective: "Understand input validation",
  concepts: ["input validation"],
  difficulty: "beginner",
  estimatedMinutes: 10,
  challenge: "Validate the signup payload using the existing validation module.",
  acceptanceCriteria: ["Accept valid input", "Reject missing fields", "Reject invalid types"],
  verificationCommand: "bun test tests/auth.test.ts",
  architecture: ["src/route.ts calls src/auth.ts; auth validates the payload before persistence."],
  hints: [
    "Validate at the API boundary.",
    "Look at the existing schema in src/auth.ts.",
    "Check required fields, then their types, then return the parsed value.",
  ],
  references: [
    {
      title: "Example documentation",
      url: "https://example.com/docs/validation",
      section: "Boundary validation",
      why: "Explains where validation belongs",
      excerpt: "Validate input at the boundary.",
    },
  ],
  predictionQuestion: "What will the missing-email test return, and why?",
  explanationQuestion: "Why validate at the API boundary?",
  transferChallenge: "Submit your own code or pseudocode to validate an optional display name.",
};

export function assessmentInput(attemptNumber = 1): AssessmentInput {
  return {
    attemptNumber,
    rubric: {
      correctness: { points: 30, evidence: "The captured guard rejects missing email." },
      edgeCases: { points: 12, evidence: "Incorrect input types are not checked." },
      readability: { points: 16, evidence: "Names and guard clauses are clear." },
      testing: { points: null, evidence: "No test execution or test source was observed." },
    },
    strengths: ["Good early return"],
    improvements: ["Check invalid input types"],
    nextStep: "Add a string type check before using email.",
    checks: [
      {
        command: "bun test tests/auth.test.ts",
        outcome: "not_run",
        evidence: "No completed test output observed.",
      },
    ],
  };
}
