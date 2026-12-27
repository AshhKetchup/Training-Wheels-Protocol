export type LearningQuestionKind = "prediction" | "explanation" | "transfer";
export type Scaffolding = "worked_example" | "guided" | "independent";

export interface LearningReference {
  readonly title: string;
  readonly url: string;
  readonly section: string;
  readonly why: string;
  /** Excerpt checked by the agent using its source-reading tools; not a browser attestation. */
  readonly excerpt: string;
}

export interface CellLearningPlan {
  readonly objective: string;
  readonly concepts: readonly string[];
  readonly difficulty: "beginner" | "intermediate" | "advanced";
  readonly estimatedMinutes: number;
  readonly challenge: string;
  readonly acceptanceCriteria: readonly string[];
  readonly verificationCommand?: string;
  readonly architecture: readonly string[];
  readonly hints: readonly [string, string, string];
  readonly references: readonly LearningReference[];
  readonly predictionQuestion: string;
  readonly explanationQuestion: string;
  readonly transferChallenge: string;
}

export interface LearningAnswer {
  readonly kind: LearningQuestionKind;
  readonly revision: number;
  readonly answer: string;
  readonly submittedAt: number;
  readonly feedback?: { readonly score: number; readonly feedback: string };
}

export interface CheckResult {
  readonly command: string;
  readonly outcome: "passed" | "failed" | "not_run";
  readonly evidence: string;
}

export const SCORE_WEIGHTS = {
  correctness: 40,
  edgeCases: 20,
  readability: 20,
  testing: 20,
} as const;
export type ScoreDimension = keyof typeof SCORE_WEIGHTS;
export interface CriterionScore {
  readonly points: number | null;
  readonly evidence: string;
}
export interface AssessmentInput {
  readonly attemptNumber: number;
  readonly rubric: Readonly<Record<ScoreDimension, CriterionScore>>;
  readonly strengths: readonly string[];
  readonly improvements: readonly string[];
  readonly nextStep: string;
  readonly checks: readonly CheckResult[];
}
export interface AttemptAssessment extends AssessmentInput {
  readonly score: number | null;
  readonly assessedOutOf: number;
  readonly recordedAt: number;
}

export interface CellLearningProgress {
  readonly hintsUsed: number;
  readonly solutionViewed: boolean;
  readonly recommendedScaffolding: Scaffolding;
  readonly answers: readonly LearningAnswer[];
  readonly checks: readonly CheckResult[];
  readonly verificationReturnStatus?: "human_attempt" | "awaiting_revision" | "awaiting_decision";
  readonly verificationReturnControl?: "agent" | "human";
  readonly observedVerification?: {
    readonly command: string;
    readonly exitCode: number | null;
    readonly output: string;
  };
}

export interface LearningNotebookEntry {
  readonly id: string;
  readonly sessionID: string;
  readonly cellTitle: string;
  readonly concepts: readonly string[];
  readonly kind: "attempt" | "hint" | "check" | "observation" | LearningQuestionKind;
  readonly score: number | null;
  readonly assessedOutOf: number;
  readonly feedback: string;
  readonly answer?: string;
  readonly hintsUsed: number;
  readonly solutionViewed: boolean;
  readonly recordedAt: number;
}

const text = { type: "string", minLength: 1, maxLength: 4000 } as const;
const textList = { type: "array", items: text, maxItems: 12 } as const;
export const learningPlanSchema = {
  type: "object",
  properties: {
    objective: text,
    concepts: { ...textList, minItems: 1 },
    difficulty: { type: "string", enum: ["beginner", "intermediate", "advanced"] },
    estimatedMinutes: { type: "integer", minimum: 1, maximum: 30 },
    challenge: text,
    acceptanceCriteria: { ...textList, minItems: 1 },
    verificationCommand: text,
    architecture: textList,
    hints: {
      type: "array",
      items: text,
      minItems: 3,
      maxItems: 3,
      description: "Concept hint, code-location hint, then pseudocode. No full solution.",
    },
    references: {
      type: "array",
      maxItems: 2,
      items: {
        type: "object",
        properties: { title: text, url: text, section: text, why: text, excerpt: text },
        required: ["title", "url", "section", "why", "excerpt"],
        additionalProperties: false,
      },
    },
    predictionQuestion: text,
    explanationQuestion: text,
    transferChallenge: text,
  },
  required: [
    "objective",
    "concepts",
    "difficulty",
    "estimatedMinutes",
    "challenge",
    "acceptanceCriteria",
    "architecture",
    "hints",
    "references",
    "predictionQuestion",
    "explanationQuestion",
    "transferChallenge",
  ],
  additionalProperties: false,
} as const;

export const checkResultSchema = {
  type: "object",
  properties: {
    command: text,
    outcome: { type: "string", enum: ["passed", "failed", "not_run"] },
    evidence: text,
  },
  required: ["command", "outcome", "evidence"],
  additionalProperties: false,
} as const;

export const rubricSchema = {
  type: "object",
  properties: Object.fromEntries(
    Object.entries(SCORE_WEIGHTS).map(([key, maximum]) => [
      key,
      {
        type: "object",
        properties: {
          points: { anyOf: [{ type: "integer", minimum: 0, maximum }, { type: "null" }] },
          evidence: text,
        },
        required: ["points", "evidence"],
        additionalProperties: false,
      },
    ]),
  ),
  required: Object.keys(SCORE_WEIGHTS),
  additionalProperties: false,
} as const;

function requireText(value: string, name: string): void {
  if (typeof value !== "string" || !value.trim() || value.length > 4000)
    throw new Error(`${name} must be non-empty and at most 4000 characters.`);
}

export function isVerificationCommand(command: string): boolean {
  return (
    !/[;&|<>`\n\r]/.test(command) &&
    !command.includes("$(") &&
    /^(?:bun (?:test|run (?:test|typecheck|lint))|npm (?:test|run (?:test|typecheck|lint))|pnpm (?:test|run (?:test|typecheck|lint))|yarn (?:test|typecheck|lint)|npx (?:vitest run|jest|tsc --noEmit)|pytest|python3? -m pytest|go test|cargo (?:test|check)|mvn test|(?:gradle|\.\/gradlew) test|swift test|dotnet test)\b/.test(
      command.trim(),
    )
  );
}

export function validateLearningPlan(plan: CellLearningPlan): CellLearningPlan {
  for (const key of [
    "objective",
    "challenge",
    "predictionQuestion",
    "explanationQuestion",
    "transferChallenge",
  ] as const)
    requireText(plan[key], key);
  if (!["beginner", "intermediate", "advanced"].includes(plan.difficulty))
    throw new Error("Invalid learning difficulty.");
  if (
    !Number.isInteger(plan.estimatedMinutes) ||
    plan.estimatedMinutes < 1 ||
    plan.estimatedMinutes > 30
  )
    throw new Error("Cells must take 1–30 estimated minutes; prefer 5–15.");
  for (const key of ["concepts", "acceptanceCriteria", "architecture", "hints"] as const) {
    if (!Array.isArray(plan[key]) || plan[key].length > 12) throw new Error(`Invalid ${key}.`);
    plan[key].forEach((value) => {
      requireText(value, key);
    });
  }
  if (!plan.concepts.length || !plan.acceptanceCriteria.length || plan.hints.length !== 3)
    throw new Error("Provide concepts, criteria, and exactly three progressive hints.");
  if (plan.verificationCommand !== undefined) {
    requireText(plan.verificationCommand, "verificationCommand");
    if (!isVerificationCommand(plan.verificationCommand))
      throw new Error(
        "Use a single supported test/typecheck/lint command, without shell operators or substitutions.",
      );
  }
  if (!Array.isArray(plan.references) || plan.references.length > 2)
    throw new Error("Provide at most two optional references.");
  for (const reference of plan.references) {
    for (const key of ["title", "url", "section", "why", "excerpt"] as const)
      requireText(reference[key], key);
    const url = new URL(reference.url);
    if (url.protocol !== "https:" || url.username || url.password)
      throw new Error("References must use credential-free HTTPS URLs.");
  }
  return plan;
}

export function validateChecks(checks: readonly CheckResult[]): void {
  if (!Array.isArray(checks) || checks.length > 12)
    throw new Error("At most twelve check results are allowed.");
  for (const check of checks) {
    requireText(check.command, "command");
    requireText(check.evidence, "evidence");
    if (!["passed", "failed", "not_run"].includes(check.outcome))
      throw new Error("Invalid check outcome.");
  }
}

export function assessAttempt(input: AssessmentInput, now: number): AttemptAssessment {
  if (!Number.isInteger(input.attemptNumber) || input.attemptNumber < 1)
    throw new Error("Invalid attempt number.");
  let points = 0;
  let assessedOutOf = 0;
  for (const dimension of Object.keys(SCORE_WEIGHTS) as ScoreDimension[]) {
    const criterion = input.rubric?.[dimension];
    if (!criterion) throw new Error(`Missing ${dimension} score.`);
    requireText(criterion.evidence, `${dimension} evidence`);
    if (criterion.points === null) continue;
    if (
      !Number.isInteger(criterion.points) ||
      criterion.points < 0 ||
      criterion.points > SCORE_WEIGHTS[dimension]
    )
      throw new Error(`Invalid ${dimension} points.`);
    points += criterion.points;
    assessedOutOf += SCORE_WEIGHTS[dimension];
  }
  for (const key of ["strengths", "improvements"] as const) {
    if (!Array.isArray(input[key]) || input[key].length > 12) throw new Error(`Invalid ${key}.`);
    input[key].forEach((value) => {
      requireText(value, key);
    });
  }
  requireText(input.nextStep, "nextStep");
  validateChecks(input.checks);
  return { ...input, score: assessedOutOf ? points : null, assessedOutOf, recordedAt: now };
}

export function suggestScaffolding(
  concepts: readonly string[],
  history: readonly LearningNotebookEntry[],
): Scaffolding {
  const relevant = history.filter(
    (entry) =>
      ["attempt", "transfer"].includes(entry.kind) &&
      entry.score !== null &&
      entry.concepts.some((concept) =>
        concepts.some((candidate) => candidate.toLowerCase() === concept.toLowerCase()),
      ),
  );
  const latest = relevant.at(-1);
  if (
    latest?.kind === "transfer" &&
    !latest.solutionViewed &&
    latest.score !== null &&
    latest.score >= 8
  )
    return "independent";
  if (
    latest?.kind === "attempt" &&
    latest.assessedOutOf === 100 &&
    latest.score !== null &&
    latest.score < 50
  )
    return "worked_example";
  return "guided";
}

export function questionFor(plan: CellLearningPlan, kind: LearningQuestionKind): string {
  return {
    prediction: plan.predictionQuestion,
    explanation: plan.explanationQuestion,
    transfer: plan.transferChallenge,
  }[kind];
}

export function formatAssessment(assessment: AttemptAssessment): string {
  return assessment.score === null
    ? "Not assessed"
    : `${assessment.score}/${assessment.assessedOutOf}${assessment.assessedOutOf < 100 ? " (provisional; some criteria not assessed)" : ""}`;
}
