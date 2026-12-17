import {
  JEE_MARKING_RULES,
  type AuthUser,
  type CorrectAnswer,
  type CreateFlagResponse,
  type MatchListOptions,
  type ParagraphOptions,
  type PublicQuestionDetail,
  type QuestionOptionItem,
  type QuestionOptions,
  type SubmitAnswerResponse,
} from '@jeelab/shared';
import { useRef, useState } from 'react';
import { ApiClientError } from '../lib/api';
import { useQuestionSolution, useSubmitAnswer } from '../lib/hooks';
import type { AuthMode } from './AuthModal';
import { FlagModal } from './FlagModal';
import { DiagramSvg, MathText } from './MathText';
import { SolutionBreakdown } from './SolutionBreakdown';

function isOptionArray(options: QuestionOptions): options is QuestionOptionItem[] {
  return Array.isArray(options);
}

function isMatchList(options: QuestionOptions): options is MatchListOptions {
  return options !== null && !Array.isArray(options) && 'list_i' in options;
}

function isParagraph(options: QuestionOptions): options is ParagraphOptions {
  return options !== null && !Array.isArray(options) && 'sub_questions' in options;
}

function formatMarkingBadge(questionType: PublicQuestionDetail['question_type']): string {
  switch (questionType) {
    case 'single_choice':
      return `+${JEE_MARKING_RULES.single_choice.fullMarks} / ${JEE_MARKING_RULES.single_choice.negativeMarks}`;
    case 'multi_correct':
      return `+${JEE_MARKING_RULES.multi_correct.fullMarks} (partial +${JEE_MARKING_RULES.multi_correct.partialPerCorrectOption}) / ${JEE_MARKING_RULES.multi_correct.negativeMarks}`;
    case 'numerical':
      return `+${JEE_MARKING_RULES.numerical.fullMarks} / 0`;
    case 'match_list':
      return `+${JEE_MARKING_RULES.match_list.fullMarks} / ${JEE_MARKING_RULES.match_list.negativeMarks}`;
    case 'paragraph':
      return `+${JEE_MARKING_RULES.paragraph.fullMarks} / ${JEE_MARKING_RULES.paragraph.negativeMarks}`;
  }
}

function ClearSelectionButton({
  disabled,
  onClick,
  label = 'Clear selection',
}: {
  disabled: boolean;
  onClick: () => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-45 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:bg-slate-700 dark:hover:text-slate-100"
    >
      {label}
    </button>
  );
}

export interface QuestionCardProps {
  question: PublicQuestionDetail;
  user: AuthUser | null;
  onRequireAuth: (mode: AuthMode) => void;
  onAutoQuarantined?: (result: CreateFlagResponse) => void;
}

export function QuestionCard({
  question,
  user,
  onRequireAuth,
  onAutoQuarantined,
}: QuestionCardProps) {
  const openedAtRef = useRef<number>(Date.now());

  // Answer state across all 5 JEE Advanced formats
  const [singleChoice, setSingleChoice] = useState<string>('');
  const [multiCorrect, setMultiCorrect] = useState<string[]>([]);
  const [numericalText, setNumericalText] = useState<string>('');
  const [matchChoiceKey, setMatchChoiceKey] = useState<string>('');
  const [matchMatrix, setMatchMatrix] = useState<Record<string, string[]>>({});
  const [paragraphSelections, setParagraphSelections] = useState<
    Record<string, string | string[]>
  >({});
  const [paragraphNumericalText, setParagraphNumericalText] = useState<Record<string, string>>({});

  const [showSolution, setShowSolution] = useState(false);
  const [flagModalOpen, setFlagModalOpen] = useState(false);
  const [submitResult, setSubmitResult] = useState<SubmitAnswerResponse | null>(null);

  const submitMutation = useSubmitAnswer(question.id);
  const solutionQuery = useQuestionSolution(
    question.id,
    showSolution && Boolean(user) && !submitResult,
  );

  const buildSelectedAnswer = (): CorrectAnswer | null => {
    switch (question.question_type) {
      case 'single_choice':
        return singleChoice || null;

      case 'multi_correct':
        return multiCorrect.length > 0 ? multiCorrect : null;

      case 'numerical': {
        const trimmed = numericalText.trim();
        if (!trimmed) {
          return null;
        }
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? parsed : null;
      }

      case 'match_list': {
        if (!isMatchList(question.options)) {
          return null;
        }
        if (question.options.choices) {
          return matchChoiceKey || null;
        }
        const mapped: Record<string, string[]> = {};
        for (const left of question.options.list_i) {
          const targets = matchMatrix[left.key] ?? [];
          if (targets.length === 0) {
            return null;
          }
          mapped[left.key] = targets;
        }
        return mapped;
      }

      case 'paragraph': {
        if (!isParagraph(question.options)) {
          return null;
        }
        const answers: Record<string, string | string[] | number> = {};
        for (const sub of question.options.sub_questions) {
          if (sub.question_type === 'numerical') {
            const raw = (paragraphNumericalText[sub.id] ?? '').trim();
            if (!raw) {
              return null;
            }
            const parsed = Number(raw);
            if (!Number.isFinite(parsed)) {
              return null;
            }
            answers[sub.id] = parsed;
          } else if (sub.question_type === 'single_choice') {
            const val = paragraphSelections[sub.id];
            if (typeof val !== 'string' || !val) {
              return null;
            }
            answers[sub.id] = val;
          } else {
            const val = paragraphSelections[sub.id];
            if (!Array.isArray(val) || val.length === 0) {
              return null;
            }
            answers[sub.id] = val;
          }
        }
        return answers;
      }
    }
  };

  const candidateAnswer = buildSelectedAnswer();

  const handleSubmit = async () => {
    if (!user) {
      onRequireAuth('login');
      return;
    }
    if (candidateAnswer === null) {
      return;
    }
    const elapsedSeconds = Math.max(
      0,
      Math.round((Date.now() - openedAtRef.current) / 1000),
    );
    const res = await submitMutation.mutateAsync({
      selected_answer: candidateAnswer,
      time_spent_seconds: elapsedSeconds,
      mode: 'practice',
    });
    setSubmitResult(res);
    setShowSolution(true);
  };

  const handleToggleSolution = () => {
    if (!user) {
      onRequireAuth('login');
      return;
    }
    setShowSolution((prev) => !prev);
  };

  const handleOpenFlag = () => {
    if (!user) {
      onRequireAuth('login');
      return;
    }
    setFlagModalOpen(true);
  };

  const toggleMultiOption = (key: string) => {
    setMultiCorrect((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  };

  const toggleMatrixCell = (leftKey: string, rightKey: string) => {
    setMatchMatrix((prev) => {
      const current = prev[leftKey] ?? [];
      const next = current.includes(rightKey)
        ? current.filter((item) => item !== rightKey)
        : [...current, rightKey];
      return { ...prev, [leftKey]: next };
    });
  };

  const toggleParagraphMultiOption = (subId: string, key: string) => {
    setParagraphSelections((prev) => {
      const current = Array.isArray(prev[subId]) ? (prev[subId] as string[]) : [];
      const next = current.includes(key)
        ? current.filter((item) => item !== key)
        : [...current, key];
      return { ...prev, [subId]: next };
    });
  };

  const resolvedSolution = submitResult
    ? {
        question_id: submitResult.question_id,
        correct_answer: submitResult.correct_answer,
        numerical_tolerance: submitResult.numerical_tolerance,
        solution: submitResult.solution,
        solution_steps: submitResult.solution_steps,
        options: submitResult.options,
      }
    : solutionQuery.data;

  const submitErrorMessage = submitMutation.error
    ? submitMutation.error instanceof ApiClientError
      ? submitMutation.error.message
      : submitMutation.error.message || 'Submission failed'
    : null;

  return (
    <article className="rounded-2xl border border-slate-200 bg-white p-6 shadow-xs dark:border-slate-800 dark:bg-slate-900">
      {/* Header metadata */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300">
            {question.subject}
          </span>
          <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
            {question.chapter}
          </span>
          {question.topic && (
            <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-400">
              {question.topic}
            </span>
          )}
          {question.difficulty && (
            <span
              className={`rounded-full px-2.5 py-1 text-xs font-semibold capitalize ${
                question.difficulty === 'rank_decider'
                  ? 'bg-purple-50 text-purple-700 dark:bg-purple-950/70 dark:text-purple-300'
                  : question.difficulty === 'hard'
                    ? 'bg-amber-50 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300'
                    : question.difficulty === 'medium'
                      ? 'bg-sky-50 text-sky-700 dark:bg-sky-950/70 dark:text-sky-300'
                      : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300'
              }`}
            >
              {question.difficulty.replace('_', ' ')}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          <span className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
            {formatMarkingBadge(question.question_type)}
          </span>
          {question.estimated_solve_time !== null && (
            <span>~{Math.max(1, Math.round(question.estimated_solve_time / 60))} min</span>
          )}
          <button
            type="button"
            onClick={handleOpenFlag}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-rose-800 dark:hover:bg-rose-950/50 dark:hover:text-rose-300"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="size-3.5" aria-hidden="true">
              <path d="M3.5 2.75a.75.75 0 0 0-1.5 0v14.5a.75.75 0 0 0 1.5 0v-4.392l1.657-.348a6.449 6.449 0 0 1 4.271.572 7.948 7.948 0 0 0 5.965.524l2.078-.64A.75.75 0 0 0 18 12.25v-8.5a.75.75 0 0 0-.904-.734l-2.38.501a7.25 7.25 0 0 1-4.186-.363l-.502-.2a8.75 8.75 0 0 0-5.053-.439l-1.475.31V2.75Z" />
            </svg>
            Flag Issue
          </button>
        </div>
      </div>

      {/* Stem & diagram */}
      <div className="mt-5 space-y-4">
        <div className="text-[15px] text-slate-900 dark:text-slate-100">
          <MathText text={question.statement} />
        </div>

        {(question.diagram_source || question.diagram_url) && (
          <DiagramSvg
            markup={question.diagram_source}
            url={question.diagram_url}
            alt={`Diagram for ${question.chapter}`}
          />
        )}
      </div>

      {/* Answer controls */}
      <div className="mt-6 space-y-4">
        {(question.question_type === 'single_choice' ||
          question.question_type === 'multi_correct') &&
          isOptionArray(question.options) && (
            <fieldset className="space-y-2.5">
              <legend className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                {question.question_type === 'single_choice'
                  ? 'Select one option'
                  : 'Select one or more options'}
              </legend>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {question.options.map((opt) => {
                  const isSingle = question.question_type === 'single_choice';
                  const checked = isSingle
                    ? singleChoice === opt.key
                    : multiCorrect.includes(opt.key);

                  return (
                    <label
                      key={opt.key}
                      className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 transition ${
                        checked
                          ? 'border-indigo-600 bg-indigo-50/70 ring-1 ring-indigo-600/20 dark:border-indigo-500 dark:bg-indigo-950/50 dark:ring-indigo-500/30'
                          : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/60 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700 dark:hover:bg-slate-800/70'
                      }`}
                    >
                      <input
                        type={isSingle ? 'radio' : 'checkbox'}
                        name={isSingle ? `q-${question.id}` : `q-${question.id}-${opt.key}`}
                        value={opt.key}
                        checked={checked}
                        onChange={() =>
                          isSingle ? setSingleChoice(opt.key) : toggleMultiOption(opt.key)
                        }
                        className="mt-1 size-4 shrink-0 accent-indigo-600 dark:accent-indigo-400"
                      />
                      <span className="flex min-w-0 flex-1 items-baseline gap-2 text-sm text-slate-900 dark:text-slate-100">
                        <span className="font-mono font-semibold text-indigo-700 dark:text-indigo-400">
                          ({opt.key})
                        </span>
                        <MathText text={opt.text} inline />
                      </span>
                    </label>
                  );
                })}
              </div>
              {question.question_type === 'single_choice' && (
                <div className="flex justify-end pt-1">
                  <ClearSelectionButton
                    disabled={!singleChoice}
                    onClick={() => setSingleChoice('')}
                  />
                </div>
              )}
            </fieldset>
          )}

        {question.question_type === 'numerical' && (
          <div className="max-w-sm">
            <label
              htmlFor={`num-${question.id}`}
              className="block text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400"
            >
              Numerical Answer
            </label>
            <input
              id={`num-${question.id}`}
              type="text"
              inputMode="decimal"
              value={numericalText}
              onChange={(e) => setNumericalText(e.target.value)}
              placeholder="Enter integer or decimal value"
              className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus:border-indigo-600 focus:outline-2 focus:outline-indigo-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-indigo-400 dark:focus:outline-indigo-400/20"
            />
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Graded against the verified tolerance window (negative numbers and decimals allowed).
            </p>
          </div>
        )}

        {question.question_type === 'match_list' && isMatchList(question.options) && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-4 rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-800/60 md:grid-cols-2">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  List I
                </h3>
                <ul className="mt-2 space-y-2 text-sm text-slate-900 dark:text-slate-100">
                  {question.options.list_i.map((item) => (
                    <li key={item.key} className="flex items-baseline gap-2">
                      <span className="font-mono font-semibold text-indigo-700 dark:text-indigo-400">
                        ({item.key})
                      </span>
                      <MathText text={item.text} inline />
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  List II
                </h3>
                <ul className="mt-2 space-y-2 text-sm text-slate-900 dark:text-slate-100">
                  {question.options.list_ii.map((item) => (
                    <li key={item.key} className="flex items-baseline gap-2">
                      <span className="font-mono font-semibold text-indigo-700 dark:text-indigo-400">
                        ({item.key})
                      </span>
                      <MathText text={item.text} inline />
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            {question.options.choices ? (
              <fieldset className="space-y-2">
                <legend className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Select matching code
                </legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {question.options.choices.map((choice) => {
                    const checked = matchChoiceKey === choice.key;
                    return (
                      <label
                        key={choice.key}
                        className={`flex cursor-pointer items-center gap-3 rounded-xl border p-3 transition ${
                          checked
                            ? 'border-indigo-600 bg-indigo-50/70 dark:border-indigo-500 dark:bg-indigo-950/50'
                            : 'border-slate-200 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
                        }`}
                      >
                        <input
                          type="radio"
                          name={`match-choice-${question.id}`}
                          value={choice.key}
                          checked={checked}
                          onChange={() => setMatchChoiceKey(choice.key)}
                          className="size-4 accent-indigo-600 dark:accent-indigo-400"
                        />
                        <span className="font-mono text-sm font-semibold text-indigo-700 dark:text-indigo-400">
                          ({choice.key})
                        </span>
                        <MathText
                          text={choice.text}
                          inline
                          className="text-sm text-slate-900 dark:text-slate-100"
                        />
                      </label>
                    );
                  })}
                </div>
                <div className="flex justify-end pt-1">
                  <ClearSelectionButton
                    disabled={!matchChoiceKey}
                    onClick={() => setMatchChoiceKey('')}
                  />
                </div>
              </fieldset>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
                <table className="w-full text-left text-sm">
                  <thead className="bg-slate-50 text-xs uppercase text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                    <tr>
                      <th className="px-3 py-2">List I</th>
                      {question.options.list_ii.map((right) => (
                        <th key={right.key} className="px-3 py-2 text-center font-mono">
                          {right.key}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800 dark:bg-slate-900">
                    {question.options.list_i.map((left) => (
                      <tr key={left.key}>
                        <td className="px-3 py-2 font-mono font-semibold text-indigo-700 dark:text-indigo-400">
                          {left.key}
                        </td>
                        {question.options &&
                          isMatchList(question.options) &&
                          question.options.list_ii.map((right) => {
                            const selected = (matchMatrix[left.key] ?? []).includes(right.key);
                            return (
                              <td key={right.key} className="px-3 py-2 text-center">
                                <input
                                  type="checkbox"
                                  aria-label={`Match ${left.key} to ${right.key}`}
                                  checked={selected}
                                  onChange={() => toggleMatrixCell(left.key, right.key)}
                                  className="size-4 accent-indigo-600 dark:accent-indigo-400"
                                />
                              </td>
                            );
                          })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {question.question_type === 'paragraph' && isParagraph(question.options) && (
          <div className="space-y-4">
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 text-sm text-slate-900 dark:border-slate-800 dark:bg-slate-800/60 dark:text-slate-100">
              <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Passage
              </p>
              <MathText text={question.options.stem} />
            </div>

            <div className="space-y-4">
              {question.options.sub_questions.map((sub, idx) => (
                <div
                  key={sub.id}
                  className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs dark:border-slate-800 dark:bg-slate-900/90"
                >
                  <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
                    <span className="mr-2 font-mono text-xs font-bold text-indigo-700 dark:text-indigo-400">
                      Q{idx + 1}.
                    </span>
                    <MathText text={sub.prompt} inline />
                  </div>

                  {sub.question_type === 'numerical' ? (
                    <input
                      type="text"
                      inputMode="decimal"
                      aria-label={`Numerical answer for sub-question ${sub.id}`}
                      value={paragraphNumericalText[sub.id] ?? ''}
                      onChange={(e) =>
                        setParagraphNumericalText((prev) => ({
                          ...prev,
                          [sub.id]: e.target.value,
                        }))
                      }
                      placeholder="Enter numeric value"
                      className="mt-2.5 w-full max-w-xs rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-600 focus:outline-2 focus:outline-indigo-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                    />
                  ) : (
                    sub.options && (
                      <>
                        <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                          {sub.options.map((opt) => {
                            const isSingle = sub.question_type === 'single_choice';
                            const selected = isSingle
                              ? paragraphSelections[sub.id] === opt.key
                              : Array.isArray(paragraphSelections[sub.id]) &&
                                (paragraphSelections[sub.id] as string[]).includes(opt.key);

                            return (
                              <label
                                key={opt.key}
                                className={`flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm text-slate-900 transition dark:text-slate-100 ${
                                  selected
                                    ? 'border-indigo-600 bg-indigo-50/70 dark:border-indigo-500 dark:bg-indigo-950/50'
                                    : 'border-slate-200 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
                                }`}
                              >
                                <input
                                  type={isSingle ? 'radio' : 'checkbox'}
                                  name={`para-${question.id}-${sub.id}`}
                                  checked={selected}
                                  onChange={() =>
                                    isSingle
                                      ? setParagraphSelections((prev) => ({
                                          ...prev,
                                          [sub.id]: opt.key,
                                        }))
                                      : toggleParagraphMultiOption(sub.id, opt.key)
                                  }
                                  className="size-4 accent-indigo-600 dark:accent-indigo-400"
                                />
                                <span className="font-mono font-semibold text-indigo-700 dark:text-indigo-400">
                                  ({opt.key})
                                </span>
                                <MathText text={opt.text} inline />
                              </label>
                            );
                          })}
                        </div>
                        {sub.question_type === 'single_choice' && (
                          <div className="mt-2 flex justify-end">
                            <ClearSelectionButton
                              disabled={!paragraphSelections[sub.id]}
                              onClick={() =>
                                setParagraphSelections((prev) => {
                                  const next = { ...prev };
                                  delete next[sub.id];
                                  return next;
                                })
                              }
                            />
                          </div>
                        )}
                      </>
                    )
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {submitErrorMessage && (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
        >
          {submitErrorMessage}
        </div>
      )}

      {/* Action bar */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4 dark:border-slate-800">
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitMutation.isPending || (Boolean(user) && candidateAnswer === null)}
            className="rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-indigo-500 dark:hover:bg-indigo-400"
          >
            {!user
              ? 'Sign in to submit'
              : submitMutation.isPending
                ? 'Grading…'
                : 'Submit Answer'}
          </button>

          <button
            type="button"
            onClick={handleToggleSolution}
            aria-expanded={showSolution}
            className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            {showSolution ? 'Hide Solution' : 'Show Solution'}
          </button>
        </div>

        <span className="font-mono text-xs text-slate-400 dark:text-slate-500">
          ID: {question.id.slice(0, 8)}
        </span>
      </div>

      {showSolution && solutionQuery.isLoading && !resolvedSolution && (
        <p className="mt-4 text-sm text-slate-500 dark:text-slate-400">
          Loading verified solution…
        </p>
      )}

      {showSolution && solutionQuery.isError && !resolvedSolution && (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
        >
          {solutionQuery.error instanceof Error
            ? solutionQuery.error.message
            : 'Unable to load solution'}
        </div>
      )}

      {showSolution && resolvedSolution && (
        <SolutionBreakdown submission={submitResult} solutionData={resolvedSolution} />
      )}

      <FlagModal
        open={flagModalOpen}
        questionId={question.id}
        onClose={() => setFlagModalOpen(false)}
        onAutoQuarantined={onAutoQuarantined}
      />
    </article>
  );
}
