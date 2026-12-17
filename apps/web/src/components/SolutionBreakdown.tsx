import type {
  CorrectAnswer,
  QuestionOptionItem,
  QuestionOptions,
  QuestionSolutionResponse,
  SubmitAnswerResponse,
} from '@jeelab/shared';
import { MathText } from './MathText';

function formatCorrectAnswer(
  answer: CorrectAnswer,
  tolerance: QuestionSolutionResponse['numerical_tolerance'],
): string {
  if (typeof answer === 'number') {
    if (tolerance) {
      return `${answer} (accepted range: [${tolerance.min}, ${tolerance.max}])`;
    }
    return String(answer);
  }

  if (typeof answer === 'string') {
    return answer;
  }

  if (Array.isArray(answer)) {
    return answer.join(', ');
  }

  return Object.entries(answer)
    .map(([key, val]) => `${key} → ${Array.isArray(val) ? val.join(', ') : String(val)}`)
    .join(' · ');
}

function collectMisconceptions(
  options: QuestionOptions,
): Array<{ label: string; key: string; misconception: string }> {
  if (!options) {
    return [];
  }

  const out: Array<{ label: string; key: string; misconception: string }> = [];
  const pushItems = (items: readonly QuestionOptionItem[], prefix = '') => {
    for (const item of items) {
      if (item.misconception) {
        out.push({
          label: prefix ? `${prefix} (${item.key})` : `Option ${item.key}`,
          key: `${prefix}-${item.key}`,
          misconception: item.misconception,
        });
      }
    }
  };

  if (Array.isArray(options)) {
    pushItems(options);
  } else if ('list_i' in options) {
    if (options.choices) {
      pushItems(options.choices);
    }
  } else {
    for (const sub of options.sub_questions) {
      if (sub.options) {
        pushItems(sub.options, sub.id);
      }
    }
  }

  return out;
}

function formatMarks(marks: number): string {
  if (marks > 0) {
    return `+${marks}`;
  }
  return String(marks);
}

export interface SolutionBreakdownProps {
  submission?: SubmitAnswerResponse | null;
  solutionData: QuestionSolutionResponse;
}

export function SolutionBreakdown({ submission, solutionData }: SolutionBreakdownProps) {
  const misconceptions = collectMisconceptions(solutionData.options);
  const sortedSteps = [...solutionData.solution_steps].sort(
    (a, b) => a.step_number - b.step_number,
  );

  return (
    <section
      aria-label="Solution and grading breakdown"
      className="mt-6 space-y-4 rounded-2xl border border-slate-200 bg-slate-50/80 p-5 dark:border-slate-800 dark:bg-slate-900/90"
    >
      {submission && (
        <div
          role="status"
          className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 ${
            submission.is_correct
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-800/70 dark:bg-emerald-950/50 dark:text-emerald-200'
              : submission.marks_awarded > 0
                ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-200'
                : 'border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200'
          }`}
        >
          <div>
            <p className="text-sm font-bold">
              {submission.is_correct
                ? 'Correct answer!'
                : submission.marks_awarded > 0
                  ? 'Partial credit awarded'
                  : 'Incorrect answer'}
            </p>
            <p className="mt-0.5 text-xs opacity-90">
              Correct answer:{' '}
              <span className="font-semibold">
                {formatCorrectAnswer(
                  solutionData.correct_answer,
                  solutionData.numerical_tolerance,
                )}
              </span>
            </p>
          </div>
          <span className="rounded-lg bg-white/80 px-3 py-1.5 font-mono text-sm font-bold shadow-2xs dark:bg-slate-900/80 dark:text-slate-100">
            {formatMarks(submission.marks_awarded)} marks
          </span>
        </div>
      )}

      {!submission && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-sm text-indigo-950 dark:border-indigo-800/70 dark:bg-indigo-950/50 dark:text-indigo-200">
          <span className="font-semibold">Official Answer: </span>
          <span className="font-mono font-semibold">
            {formatCorrectAnswer(solutionData.correct_answer, solutionData.numerical_tolerance)}
          </span>
        </div>
      )}

      <div>
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
          Analytical Summary
        </h3>
        <div className="mt-1.5 text-sm text-slate-800 dark:text-slate-300">
          <MathText text={solutionData.solution} />
        </div>
      </div>

      {sortedSteps.length > 0 && (
        <div className="space-y-2.5">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Step-by-step Derivation
          </h3>
          <ol className="space-y-2.5">
            {sortedSteps.map((step) => {
              const stepLatex = step.latex
                ? step.latex.trim().startsWith('$')
                  ? step.latex.trim()
                  : `$$${step.latex.trim()}$$`
                : null;

              return (
                <li
                  key={step.step_number}
                  className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs dark:border-slate-800 dark:bg-slate-950/60"
                >
                  <div className="flex items-baseline gap-2">
                    <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-indigo-100 font-mono text-xs font-bold text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">
                      {step.step_number}
                    </span>
                    <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {step.title}
                    </h4>
                  </div>
                  <div className="mt-1.5 pl-7 text-sm text-slate-700 dark:text-slate-300">
                    <MathText text={step.explanation} />
                    {stepLatex && (
                      <div className="mt-1 rounded-lg bg-slate-50 px-3 py-1.5 dark:bg-slate-900">
                        <MathText text={stepLatex} />
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {misconceptions.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Distractor Misconceptions
          </h3>
          <ul className="space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
            {misconceptions.map((item) => (
              <li
                key={item.key}
                className="flex flex-wrap items-baseline gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 dark:border-slate-800 dark:bg-slate-950/60"
              >
                <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                  {item.label}:
                </span>
                <MathText text={item.misconception} inline />
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
