import { For, Show, createMemo, type Accessor } from "solid-js";
import { usePlugin } from "@opencode/plugin/tui";
import type { TrainingCell } from "../shared/types.js";
import {
  formatAssessment,
  SCORE_WEIGHTS,
  type ScoreDimension,
  type CellLearningPlan,
  type AttemptAssessment,
} from "../shared/learning.js";

export function CellLearningDetails(props: { readonly cell: TrainingCell }) {
  const context = usePlugin();
  const base = () => context.theme.text.base;
  const muted = () => context.theme.text.weak;
  const accent = () => context.theme.text.accent;
  const assessment = createMemo(() => props.cell.attempts.at(-1)?.assessment);
  return (
    <box flexDirection="column" gap={1}>
      <Show when={props.cell.learning}>
        {(plan: Accessor<CellLearningPlan>) => (
          <box flexDirection="column" gap={1}>
            <text fg={accent()}>
              <b>Learning Objective</b> — {plan().objective}
            </text>
            <text fg={muted()}>
              {plan().difficulty} · ~{plan().estimatedMinutes} minutes ·{" "}
              {plan().concepts.join(", ")}
            </text>
            <text fg={muted()}>
              Suggested support: {props.cell.learningProgress?.recommendedScaffolding ?? "guided"}{" "}
              (not a mastery rating)
            </text>
            <text fg={base()}>
              <b>Your Challenge</b> — {plan().challenge}
            </text>
            <For each={plan().acceptanceCriteria}>
              {(criterion) => <text fg={base()}>□ {criterion}</text>}
            </For>
            <Show when={plan().verificationCommand}>
              <text fg={muted()}>Check: {plan().verificationCommand} · [p] Predict · [v] Run</text>
            </Show>
            <Show when={plan().architecture.length}>
              <text fg={accent()}>
                <b>Where this fits</b>
              </text>
              <For each={plan().architecture}>
                {(relationship) => <text fg={muted()}>{relationship}</text>}
              </For>
            </Show>
            <Show when={props.cell.learningProgress?.hintsUsed}>
              <text fg={accent()}>
                <b>Hints revealed ({props.cell.learningProgress?.hintsUsed}/3)</b>
              </text>
              <For each={plan().hints.slice(0, props.cell.learningProgress?.hintsUsed ?? 0)}>
                {(hint, index) => (
                  <text fg={base()}>
                    {index() + 1}. {hint}
                  </text>
                )}
              </For>
            </Show>
            <For each={plan().references}>
              {(reference) => (
                <box flexDirection="column">
                  <text fg={accent()}>
                    <b>Optional reference: {reference.title}</b> — {reference.section}
                  </text>
                  <text fg={muted()}>{reference.url}</text>
                  <text fg={base()}>{reference.why}</text>
                  <text fg={muted()}>Agent-checked excerpt: {reference.excerpt}</text>
                </box>
              )}
            </For>
          </box>
        )}
      </Show>
      <Show when={assessment()}>
        {(review: Accessor<AttemptAssessment>) => (
          <box flexDirection="column" gap={1}>
            <text fg={accent()}>
              <b>Implementation feedback: {formatAssessment(review())}</b>
            </text>
            <text fg={muted()}>
              AI assessment of your captured attempt #{review().attemptNumber}, not the agent
              solution. Hints used: {props.cell.attempts.at(-1)?.hintsUsed ?? 0}.
            </text>
            <For each={Object.keys(SCORE_WEIGHTS) as ScoreDimension[]}>
              {(dimension) => (
                <text fg={base()}>
                  {dimension}: {review().rubric[dimension].points ?? "not assessed"}/
                  {SCORE_WEIGHTS[dimension]} — {review().rubric[dimension].evidence}
                </text>
              )}
            </For>
            <For each={review().strengths}>
              {(strength) => <text fg={base()}>Strength: {strength}</text>}
            </For>
            <For each={review().improvements}>
              {(improvement) => <text fg={base()}>Improve: {improvement}</text>}
            </For>
            <text fg={accent()}>Next step: {review().nextStep}</text>
            <For each={review().checks}>
              {(check) => (
                <text fg={muted()}>
                  Model-reported {check.outcome}: {check.command} — {check.evidence}
                </text>
              )}
            </For>
          </box>
        )}
      </Show>
      <For each={props.cell.learningProgress?.checks}>
        {(check) => (
          <text fg={muted()}>
            Model-reported {check.outcome}: {check.command} — {check.evidence}
          </text>
        )}
      </For>
      <For each={props.cell.learningProgress?.answers}>
        {(answer) => (
          <box flexDirection="column">
            <text fg={accent()}>
              <b>
                {answer.kind} · revision {answer.revision} ·{" "}
                {answer.feedback ? `${answer.feedback.score}/10` : "Feedback pending"}
              </b>
            </text>
            <text fg={base()}>{answer.answer}</text>
            <Show when={answer.feedback}>
              <text fg={muted()}>{answer.feedback!.feedback}</text>
            </Show>
          </box>
        )}
      </For>
      <Show when={props.cell.status === "awaiting_revision"}>
        <text fg={accent()}>
          Your implementation is unchanged. [r] Retry · [k] Keep my implementation · [2] Show agent
          solution
        </text>
      </Show>
    </box>
  );
}
