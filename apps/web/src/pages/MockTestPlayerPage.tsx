import {
  JEE_MARKING_RULES,
  type AuthUser,
  type CorrectAnswer,
  type MatchListOptions,
  type MockTestQuestionItem,
  type MockTestQuestionResult,
  type ParagraphOptions,
  type QuestionOptionItem,
  type QuestionOptions,
  type StartMockTestResponse,
  type Subject,
  type SubmitMockTestResponse,
} from '@jeelab/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import type { AuthMode } from '../components/AuthModal';
import { DiagramSvg, MathText } from '../components/MathText';
import { SolutionBreakdown } from '../components/SolutionBreakdown';
import { ApiClientError } from '../lib/api';
import {
  useMockTestAttempt,
  useSaveMockTestResponse,
  useStartMockTest,
  useSubmitMockTestAttempt,
} from '../lib/hooks';

const SECTIONS: readonly Subject[] = ['Physics', 'Chemistry', 'Mathematics'];

type PaletteStatus =
  | 'not_visited'
  | 'not_answered'
  | 'answered'
  | 'marked_for_review'
  | 'answered_and_marked';

export interface MockTestPlayerPageProps {
  user: AuthUser | null;
  onOpenAuth: (mode: AuthMode) => void;
}

function isOptionArray(options: QuestionOptions): options is QuestionOptionItem[] {
  return Array.isArray(options);
}

function isMatchList(options: QuestionOptions): options is MatchListOptions {
  return options !== null && !Array.isArray(options) && 'list_i' in options;
}

function isParagraph(options: QuestionOptions): options is ParagraphOptions {
  return options !== null && !Array.isArray(options) && 'sub_questions' in options;
}

function hasResponseValue(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

function getPaletteStatus(params: {
  questionId: string;
  responses: Record<string, unknown>;
  marked: Record<string, boolean>;
  visited: Record<string, boolean>;
}): PaletteStatus {
  const answered = hasResponseValue(params.responses[params.questionId]);
  const marked = params.marked[params.questionId] === true;
  const visited = params.visited[params.questionId] === true;

  if (answered && marked) {
    return 'answered_and_marked';
  }
  if (marked) {
    return 'marked_for_review';
  }
  if (answered) {
    return 'answered';
  }
  if (visited) {
    return 'not_answered';
  }
  return 'not_visited';
}

function paletteButtonClass(status: PaletteStatus, isActive: boolean): string {
  const activeRing = isActive
    ? ' ring-2 ring-slate-900 ring-offset-2 dark:ring-slate-100 dark:ring-offset-slate-900'
    : '';
  switch (status) {
    case 'not_visited':
      return `border-slate-300 bg-slate-100 text-slate-700 hover:bg-slate-200 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700${activeRing}`;
    case 'not_answered':
      return `border-rose-600 bg-rose-500 text-white hover:bg-rose-600 dark:border-rose-500 dark:bg-rose-600 dark:hover:bg-rose-500${activeRing}`;
    case 'answered':
      return `border-emerald-700 bg-emerald-600 text-white hover:bg-emerald-700 dark:border-emerald-500 dark:bg-emerald-600 dark:hover:bg-emerald-500${activeRing}`;
    case 'marked_for_review':
      return `border-purple-700 bg-purple-600 text-white hover:bg-purple-700 dark:border-purple-500 dark:bg-purple-600 dark:hover:bg-purple-500${activeRing}`;
    case 'answered_and_marked':
      return `border-emerald-400 bg-purple-700 text-white ring-2 ring-emerald-400 dark:bg-purple-600 dark:ring-emerald-400${isActive ? ' ring-offset-2 dark:ring-offset-slate-900' : ''}`;
  }
}

function formatCountdown(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return [hrs, mins, secs].map((n) => String(n).padStart(2, '0')).join(':');
}

function formatMarkingRule(questionType: MockTestQuestionItem['question_type']): string {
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

export function MockTestPlayerPage({ user, onOpenAuth }: MockTestPlayerPageProps) {
  const { testId = '', attemptId } = useParams<{ testId: string; attemptId?: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const initialAttempt = (
    location.state as { initialAttempt?: StartMockTestResponse } | null
  )?.initialAttempt;

  const startMutation = useStartMockTest();
  const attemptQuery = useMockTestAttempt(
    testId || undefined,
    attemptId,
    initialAttempt && initialAttempt.attempt.id === attemptId
      ? initialAttempt
      : undefined,
  );

  const attemptData = attemptQuery.data;

  // If visited via /tests/:testId without :attemptId, provide an explicit start/resume action
  if (!user) {
    return (
      <div className="mx-auto max-w-xl rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-xs dark:border-slate-800 dark:bg-slate-900">
        <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
          Sign in to open Mock Test
        </h1>
        <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
          Your timed test session, auto-saved responses, and score analytics are tied to your student account.
        </p>
        <div className="mt-5 flex justify-center gap-3">
          <button
            type="button"
            onClick={() => onOpenAuth('login')}
            className="rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-400"
          >
            Sign in
          </button>
          <Link
            to="/tests"
            className="rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            Back to Mock Tests
          </Link>
        </div>
      </div>
    );
  }

  if (!attemptId) {
    const handleLaunch = async () => {
      const started = await startMutation.mutateAsync(testId);
      navigate(`/tests/${testId}/attempts/${started.attempt.id}`, {
        replace: true,
        state: { initialAttempt: started },
      });
    };

    return (
      <div className="mx-auto max-w-xl rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-xs dark:border-slate-800 dark:bg-slate-900">
        <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
          Ready to start your timed attempt?
        </h1>
        <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
          If you already have an active in-progress attempt for this mock test, it will automatically resume with your saved responses and remaining timer.
        </p>
        {startMutation.error && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
          >
            {startMutation.error instanceof Error
              ? startMutation.error.message
              : 'Unable to start mock test'}
          </div>
        )}
        <div className="mt-6 flex justify-center gap-3">
          <button
            type="button"
            disabled={startMutation.isPending}
            onClick={() => void handleLaunch()}
            className="rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-700 disabled:opacity-60 dark:bg-indigo-500 dark:hover:bg-indigo-400"
          >
            {startMutation.isPending ? 'Starting…' : 'Start / Resume Test'}
          </button>
          <Link
            to="/tests"
            className="rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            Back to Mock Tests
          </Link>
        </div>
      </div>
    );
  }

  if (attemptQuery.isLoading) {
    return (
      <div className="space-y-4">
        <div className="h-16 animate-pulse rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900" />
        <div className="h-96 animate-pulse rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900" />
      </div>
    );
  }

  if (attemptQuery.isError || !attemptData) {
    return (
      <div
        role="alert"
        className="mx-auto max-w-xl rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center text-rose-900 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
      >
        <p className="text-sm font-semibold">
          {attemptQuery.error instanceof Error
            ? attemptQuery.error.message
            : 'Unable to load mock test attempt.'}
        </p>
        <Link
          to="/tests"
          className="mt-4 inline-block rounded-xl border border-rose-300 bg-white px-4 py-2 text-xs font-semibold text-rose-800 dark:border-rose-800 dark:bg-slate-900 dark:text-rose-200"
        >
          Back to Mock Tests
        </Link>
      </div>
    );
  }

  if (!('score_breakdown' in attemptData)) {
    return (
      <ActiveCbtPlayer
        testId={testId}
        attemptId={attemptId}
        data={attemptData}
      />
    );
  }

  return <SubmittedReviewView data={attemptData} />;
}

function ActiveCbtPlayer({
  testId,
  attemptId,
  data,
}: {
  testId: string;
  attemptId: string;
  data: StartMockTestResponse;
}) {
  const saveMutation = useSaveMockTestResponse(testId, attemptId);
  const submitMutation = useSubmitMockTestAttempt(testId, attemptId);

  const [responses, setResponses] = useState<Record<string, unknown>>(
    () => ({ ...data.attempt.responses }),
  );
  const [marked, setMarked] = useState<Record<string, boolean>>(
    () => ({ ...data.attempt.marked_for_review }),
  );
  const [visited, setVisited] = useState<Record<string, boolean>>(() => {
    const init = { ...data.attempt.visited };
    const firstId = data.questions[0]?.question_id;
    if (firstId) {
      init[firstId] = true;
    }
    return init;
  });

  const [activeIndex, setActiveIndex] = useState(0);
  const [activeSection, setActiveSection] = useState<Subject>(
    () => data.questions[0]?.section ?? 'Physics',
  );
  const [numericalInputs, setNumericalInputs] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const q of data.questions) {
      if (q.question_type === 'numerical') {
        const val = data.attempt.responses[q.question_id];
        if (typeof val === 'number') {
          out[q.question_id] = String(val);
        }
      }
    }
    return out;
  });

  const [remainingSeconds, setRemainingSeconds] = useState<number>(() => {
    const expMs = Date.parse(data.attempt.expires_at);
    return Number.isFinite(expMs)
      ? Math.max(0, Math.floor((expMs - Date.now()) / 1000))
      : data.attempt.remaining_seconds;
  });

  const autoSubmittedRef = useRef(false);
  const numericalDebounceRef = useRef<number | null>(null);

  useEffect(() => {
    const expMs = Date.parse(data.attempt.expires_at);
    if (!Number.isFinite(expMs)) {
      return;
    }
    const tick = () => {
      const secs = Math.max(0, Math.floor((expMs - Date.now()) / 1000));
      setRemainingSeconds(secs);
      if (secs === 0 && !autoSubmittedRef.current) {
        autoSubmittedRef.current = true;
        submitMutation.mutate();
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [data.attempt.expires_at, submitMutation]);

  const questions = data.questions;
  const activeQuestion = questions[activeIndex] ?? questions[0] ?? null;

  const sectionQuestions = useMemo(
    () =>
      questions
        .map((q, idx) => ({ question: q, index: idx }))
        .filter((entry) => entry.question.section === activeSection),
    [questions, activeSection],
  );

  const paletteCounts = useMemo(() => {
    const counts: Record<PaletteStatus, number> = {
      not_visited: 0,
      not_answered: 0,
      answered: 0,
      marked_for_review: 0,
      answered_and_marked: 0,
    };
    for (const q of questions) {
      const st = getPaletteStatus({
        questionId: q.question_id,
        responses,
        marked,
        visited,
      });
      counts[st] += 1;
    }
    return counts;
  }, [questions, responses, marked, visited]);

  const persistUpdate = (payload: {
    question_id: string;
    response?: unknown;
    marked_for_review?: boolean;
    visited?: boolean;
  }) => {
    saveMutation.mutate(payload);
  };

  const selectQuestion = (index: number) => {
    const target = questions[index];
    if (!target) {
      return;
    }
    setActiveIndex(index);
    setActiveSection(target.section);
    if (!visited[target.question_id]) {
      setVisited((prev) => ({ ...prev, [target.question_id]: true }));
      persistUpdate({ question_id: target.question_id, visited: true });
    }
  };

  const handleSelectSection = (section: Subject) => {
    setActiveSection(section);
    const firstInSection = questions.findIndex((q) => q.section === section);
    if (firstInSection !== -1) {
      selectQuestion(firstInSection);
    }
  };

  const updateResponse = (questionId: string, nextValue: unknown, immediate = true) => {
    setResponses((prev) => {
      const copy = { ...prev };
      if (nextValue === null || nextValue === undefined) {
        delete copy[questionId];
      } else {
        copy[questionId] = nextValue;
      }
      return copy;
    });
    setVisited((prev) => ({ ...prev, [questionId]: true }));
    if (immediate) {
      persistUpdate({
        question_id: questionId,
        response: nextValue === undefined ? null : nextValue,
        visited: true,
      });
    }
  };

  const handleToggleMarkAndNext = () => {
    if (!activeQuestion) {
      return;
    }
    const qId = activeQuestion.question_id;
    const nextMark = !(marked[qId] === true);
    setMarked((prev) => {
      const copy = { ...prev };
      if (nextMark) {
        copy[qId] = true;
      } else {
        delete copy[qId];
      }
      return copy;
    });
    setVisited((prev) => ({ ...prev, [qId]: true }));
    persistUpdate({
      question_id: qId,
      marked_for_review: nextMark,
      visited: true,
    });
    if (activeIndex + 1 < questions.length) {
      selectQuestion(activeIndex + 1);
    }
  };

  const handleClearResponse = () => {
    if (!activeQuestion) {
      return;
    }
    const qId = activeQuestion.question_id;
    if (activeQuestion.question_type === 'numerical') {
      setNumericalInputs((prev) => ({ ...prev, [qId]: '' }));
    }
    updateResponse(qId, null, true);
  };

  const handleSaveAndNext = () => {
    if (!activeQuestion) {
      return;
    }
    const qId = activeQuestion.question_id;
    const currentResp = responses[qId];
    persistUpdate({
      question_id: qId,
      ...(currentResp !== undefined ? { response: currentResp } : {}),
      visited: true,
    });
    if (activeIndex + 1 < questions.length) {
      selectQuestion(activeIndex + 1);
    }
  };

  const handleSubmitTest = () => {
    if (submitMutation.isPending) {
      return;
    }
    autoSubmittedRef.current = true;
    submitMutation.mutate();
  };

  const saveError = saveMutation.error
    ? saveMutation.error instanceof ApiClientError
      ? saveMutation.error.message
      : saveMutation.error.message
    : null;
  const submitError = submitMutation.error
    ? submitMutation.error instanceof ApiClientError
      ? submitMutation.error.message
      : submitMutation.error.message
    : null;

  return (
    <div className="space-y-4">
      {/* Top CBT bar: test title, live countdown timer, submit */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200 bg-white px-5 py-3.5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
        <div>
          <h1 className="text-lg font-bold text-slate-900 dark:text-slate-100">{data.test.title}</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {questions.length} Questions · {data.test.total_marks} Max Marks
            {saveMutation.isPending ? ' · Saving…' : ' · Auto-saved'}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div
            aria-label="Remaining time"
            className={`rounded-xl border px-3.5 py-1.5 font-mono text-base font-bold ${
              remainingSeconds <= 300
                ? 'border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-300'
                : 'border-slate-200 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
            }`}
          >
            {formatCountdown(remainingSeconds)}
          </div>
          <button
            type="button"
            disabled={submitMutation.isPending}
            onClick={handleSubmitTest}
            className="rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-emerald-700 disabled:opacity-60 dark:bg-emerald-600 dark:hover:bg-emerald-500"
          >
            {submitMutation.isPending ? 'Submitting…' : 'Submit Test'}
          </button>
        </div>
      </div>

      {(saveError || submitError) && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
        >
          {submitError || saveError}
        </div>
      )}

      {/* Section tabs: Physics / Chemistry / Mathematics */}
      <div
        role="tablist"
        aria-label="Mock test sections"
        className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white p-2 shadow-xs dark:border-slate-800 dark:bg-slate-900"
      >
        {SECTIONS.map((sec) => {
          const inSec = questions.filter((q) => q.section === sec);
          const answeredInSec = inSec.filter((q) =>
            hasResponseValue(responses[q.question_id]),
          ).length;
          const isCurrent = activeSection === sec;
          return (
            <button
              key={sec}
              type="button"
              role="tab"
              aria-selected={isCurrent}
              onClick={() => handleSelectSection(sec)}
              className={`rounded-xl px-4 py-2 text-sm font-semibold transition ${
                isCurrent
                  ? 'bg-indigo-600 text-white shadow-xs dark:bg-indigo-500'
                  : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              {sec}{' '}
              <span className="ml-1 font-mono text-xs opacity-85">
                ({answeredInSec}/{inSec.length})
              </span>
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Main question viewport */}
        <section className="space-y-4 lg:col-span-8">
          {activeQuestion ? (
            <article className="rounded-2xl border border-slate-200 bg-white p-6 shadow-xs dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 dark:border-slate-800">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-lg bg-slate-900 px-2.5 py-1 font-mono text-xs font-bold text-white dark:bg-slate-800 dark:text-slate-100">
                    Q{activeIndex + 1}
                  </span>
                  <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-semibold text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300">
                    {activeQuestion.section}
                  </span>
                  <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    {activeQuestion.chapter}
                  </span>
                </div>
                <span className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-0.5 font-mono text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  {formatMarkingRule(activeQuestion.question_type)}
                </span>
              </div>

              <div className="mt-4 text-base text-slate-900 dark:text-slate-100">
                <MathText text={activeQuestion.statement} />
              </div>

              {(activeQuestion.diagram_source || activeQuestion.diagram_url) && (
                <div className="mt-4">
                  <DiagramSvg
                    markup={activeQuestion.diagram_source}
                    url={activeQuestion.diagram_url}
                    alt={`Diagram for Question ${activeIndex + 1}`}
                  />
                </div>
              )}

              <div className="mt-5">
                <CbtAnswerInputs
                  question={activeQuestion}
                  responseValue={responses[activeQuestion.question_id]}
                  numericalText={numericalInputs[activeQuestion.question_id] ?? ''}
                  onNumericalTextChange={(text) => {
                    const qId = activeQuestion.question_id;
                    setNumericalInputs((prev) => ({ ...prev, [qId]: text }));
                    const trimmed = text.trim();
                    if (!trimmed) {
                      updateResponse(qId, null, true);
                      return;
                    }
                    const parsed = Number(trimmed);
                    if (!Number.isFinite(parsed)) {
                      return;
                    }
                    setResponses((prev) => ({ ...prev, [qId]: parsed }));
                    setVisited((prev) => ({ ...prev, [qId]: true }));
                    if (numericalDebounceRef.current !== null) {
                      window.clearTimeout(numericalDebounceRef.current);
                    }
                    numericalDebounceRef.current = window.setTimeout(() => {
                      persistUpdate({
                        question_id: qId,
                        response: parsed,
                        visited: true,
                      });
                    }, 300);
                  }}
                  onUpdateResponse={(val) =>
                    updateResponse(activeQuestion.question_id, val, true)
                  }
                />
              </div>

              {/* Action bar */}
              <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4 dark:border-slate-800">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={activeIndex <= 0}
                    onClick={() => selectQuestion(activeIndex - 1)}
                    className="rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-45 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    onClick={handleClearResponse}
                    className="rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    Clear Response
                  </button>
                  <button
                    type="button"
                    onClick={handleToggleMarkAndNext}
                    className="rounded-xl border border-purple-300 bg-purple-50 px-3.5 py-2 text-xs font-semibold text-purple-800 transition hover:bg-purple-100 dark:border-purple-800 dark:bg-purple-950/60 dark:text-purple-200 dark:hover:bg-purple-900/60"
                  >
                    {marked[activeQuestion.question_id]
                      ? 'Unmark Review & Next'
                      : 'Mark for Review & Next'}
                  </button>
                </div>

                <button
                  type="button"
                  onClick={handleSaveAndNext}
                  className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-400"
                >
                  {activeIndex + 1 < questions.length ? 'Save & Next' : 'Save'}
                </button>
              </div>
            </article>
          ) : (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
              No questions configured for this mock test.
            </div>
          )}
        </section>

        {/* JEE-Style Color-Coded Question Palette */}
        <aside
          aria-label="Question palette"
          className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900 lg:col-span-4"
        >
          <div>
            <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
              Question Palette ({activeSection})
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Click any question number to jump directly.
            </p>
          </div>

          <div className="grid grid-cols-5 gap-2">
            {sectionQuestions.map(({ question, index }) => {
              const status = getPaletteStatus({
                questionId: question.question_id,
                responses,
                marked,
                visited,
              });
              const isCurrent = index === activeIndex;
              return (
                <button
                  key={question.question_id}
                  type="button"
                  onClick={() => selectQuestion(index)}
                  aria-label={`Question ${index + 1} (${status.replace(/_/g, ' ')})`}
                  aria-current={isCurrent ? 'true' : undefined}
                  className={`flex h-10 items-center justify-center rounded-lg border font-mono text-xs font-bold transition ${paletteButtonClass(
                    status,
                    isCurrent,
                  )}`}
                >
                  {index + 1}
                </button>
              );
            })}
          </div>

          {/* All-section quick jumper if needed */}
          {sectionQuestions.length === 0 && (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              No questions in {activeSection}.
            </p>
          )}

          <div className="space-y-2 border-t border-slate-100 pt-4 text-xs text-slate-700 dark:border-slate-800 dark:text-slate-300">
            <h3 className="font-semibold text-slate-900 dark:text-slate-100">Palette Legend</h3>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-1">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <span className="inline-block size-4 rounded border border-slate-300 bg-slate-100 dark:border-slate-700 dark:bg-slate-800" />
                  Not Visited
                </span>
                <span className="font-mono font-semibold">{paletteCounts.not_visited}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <span className="inline-block size-4 rounded border border-rose-600 bg-rose-500 dark:border-rose-500 dark:bg-rose-600" />
                  Not Answered
                </span>
                <span className="font-mono font-semibold">{paletteCounts.not_answered}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <span className="inline-block size-4 rounded border border-emerald-700 bg-emerald-600 dark:border-emerald-500 dark:bg-emerald-600" />
                  Answered
                </span>
                <span className="font-mono font-semibold">{paletteCounts.answered}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <span className="inline-block size-4 rounded border border-purple-700 bg-purple-600 dark:border-purple-500 dark:bg-purple-600" />
                  Marked for Review
                </span>
                <span className="font-mono font-semibold">{paletteCounts.marked_for_review}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <span className="inline-block size-4 rounded border border-emerald-400 bg-purple-700 ring-2 ring-emerald-400 dark:bg-purple-600" />
                  Answered & Marked
                </span>
                <span className="font-mono font-semibold">
                  {paletteCounts.answered_and_marked}
                </span>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

function CbtAnswerInputs({
  question,
  responseValue,
  numericalText,
  onNumericalTextChange,
  onUpdateResponse,
}: {
  question: MockTestQuestionItem;
  responseValue: unknown;
  numericalText: string;
  onNumericalTextChange: (text: string) => void;
  onUpdateResponse: (value: unknown) => void;
}) {
  if (question.question_type === 'single_choice' && isOptionArray(question.options)) {
    const selected = typeof responseValue === 'string' ? responseValue : '';
    return (
      <div className="space-y-2.5" role="radiogroup" aria-label="Single choice options">
        {question.options.map((opt) => {
          const checked = selected === opt.key;
          return (
            <label
              key={opt.key}
              className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 transition ${
                checked
                  ? 'border-indigo-600 bg-indigo-50/70 ring-1 ring-indigo-600/20 dark:border-indigo-500 dark:bg-indigo-950/50 dark:ring-indigo-500/30'
                  : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
              }`}
            >
              <input
                type="radio"
                name={`cbt-single-${question.question_id}`}
                value={opt.key}
                checked={checked}
                onChange={() => onUpdateResponse(opt.key)}
                className="mt-1 size-4 accent-indigo-600 dark:accent-indigo-400"
              />
              <span className="font-mono text-sm font-bold text-slate-700 dark:text-indigo-400">
                {opt.key}.
              </span>
              <div className="flex-1 text-sm text-slate-800 dark:text-slate-100">
                <MathText text={opt.text} />
              </div>
            </label>
          );
        })}
      </div>
    );
  }

  if (question.question_type === 'multi_correct' && isOptionArray(question.options)) {
    const selectedArr = Array.isArray(responseValue)
      ? responseValue.map(String)
      : [];
    return (
      <div className="space-y-2.5" role="group" aria-label="Multiple correct options">
        {question.options.map((opt) => {
          const checked = selectedArr.includes(opt.key);
          return (
            <label
              key={opt.key}
              className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 transition ${
                checked
                  ? 'border-indigo-600 bg-indigo-50/70 ring-1 ring-indigo-600/20 dark:border-indigo-500 dark:bg-indigo-950/50 dark:ring-indigo-500/30'
                  : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
              }`}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => {
                  const next = checked
                    ? selectedArr.filter((k) => k !== opt.key)
                    : [...selectedArr, opt.key];
                  onUpdateResponse(next.length > 0 ? next : null);
                }}
                className="mt-1 size-4 rounded accent-indigo-600 dark:accent-indigo-400"
              />
              <span className="font-mono text-sm font-bold text-slate-700 dark:text-indigo-400">
                {opt.key}.
              </span>
              <div className="flex-1 text-sm text-slate-800 dark:text-slate-100">
                <MathText text={opt.text} />
              </div>
            </label>
          );
        })}
      </div>
    );
  }

  if (question.question_type === 'numerical') {
    return (
      <div className="max-w-xs space-y-1.5">
        <label
          htmlFor={`cbt-num-${question.question_id}`}
          className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
        >
          Numerical Value
        </label>
        <input
          id={`cbt-num-${question.question_id}`}
          type="number"
          step="any"
          value={numericalText}
          onChange={(e) => onNumericalTextChange(e.target.value)}
          placeholder="Enter numerical value"
          className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 font-mono text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-indigo-400"
        />
      </div>
    );
  }

  if (question.question_type === 'match_list' && isMatchList(question.options)) {
    const opts = question.options;
    const matrixVal =
      responseValue && typeof responseValue === 'object' && !Array.isArray(responseValue)
        ? (responseValue as Record<string, string | string[]>)
        : {};
    const choiceVal = typeof responseValue === 'string' ? responseValue : '';

    return (
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-800/60">
            <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-600 dark:text-slate-400">
              List I
            </h3>
            <ul className="space-y-1.5 text-sm text-slate-900 dark:text-slate-100">
              {opts.list_i.map((item) => (
                <li key={item.key} className="flex gap-2">
                  <span className="font-mono font-bold text-slate-800 dark:text-indigo-400">
                    {item.key}.
                  </span>
                  <MathText text={item.text} inline />
                </li>
              ))}
            </ul>
          </div>
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-800/60">
            <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-600 dark:text-slate-400">
              List II
            </h3>
            <ul className="space-y-1.5 text-sm text-slate-900 dark:text-slate-100">
              {opts.list_ii.map((item) => (
                <li key={item.key} className="flex gap-2">
                  <span className="font-mono font-bold text-slate-800 dark:text-indigo-400">
                    {item.key}.
                  </span>
                  <MathText text={item.text} inline />
                </li>
              ))}
            </ul>
          </div>
        </div>

        {opts.choices ? (
          <div className="space-y-2">
            {opts.choices.map((ch) => (
              <label
                key={ch.key}
                className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition ${
                  choiceVal === ch.key
                    ? 'border-indigo-600 bg-indigo-50/70 dark:border-indigo-500 dark:bg-indigo-950/50'
                    : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
                }`}
              >
                <input
                  type="radio"
                  name={`cbt-match-${question.question_id}`}
                  checked={choiceVal === ch.key}
                  onChange={() => onUpdateResponse(ch.key)}
                  className="mt-1 size-4 accent-indigo-600 dark:accent-indigo-400"
                />
                <span className="font-mono text-sm font-bold dark:text-indigo-400">{ch.key}.</span>
                <div className="text-slate-900 dark:text-slate-100">
                  <MathText text={ch.text} />
                </div>
              </label>
            ))}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
            <table className="min-w-full divide-y divide-slate-200 text-xs dark:divide-slate-800">
              <thead className="bg-slate-50 dark:bg-slate-800 dark:text-slate-300">
                <tr>
                  <th className="px-3 py-2 text-left font-semibold text-slate-700 dark:text-slate-300">
                    List I
                  </th>
                  {opts.list_ii.map((r) => (
                    <th key={r.key} className="px-3 py-2 text-center font-mono font-bold">
                      {r.key}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white dark:divide-slate-800 dark:bg-slate-900">
                {opts.list_i.map((l) => {
                  const raw = matrixVal[l.key];
                  const selectedSet = new Set(
                    Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [],
                  );
                  return (
                    <tr key={l.key}>
                      <td className="px-3 py-2 font-mono font-bold text-slate-800 dark:text-indigo-400">
                        {l.key}
                      </td>
                      {opts.list_ii.map((r) => {
                        const checked = selectedSet.has(r.key);
                        return (
                          <td key={r.key} className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                const nextSet = new Set(selectedSet);
                                if (checked) {
                                  nextSet.delete(r.key);
                                } else {
                                  nextSet.add(r.key);
                                }
                                const nextMap = { ...matrixVal };
                                if (nextSet.size === 0) {
                                  delete nextMap[l.key];
                                } else {
                                  nextMap[l.key] = [...nextSet];
                                }
                                onUpdateResponse(
                                  Object.keys(nextMap).length > 0 ? nextMap : null,
                                );
                              }}
                              className="size-4 accent-indigo-600 dark:accent-indigo-400"
                            />
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  if (question.question_type === 'paragraph' && isParagraph(question.options)) {
    const pMap =
      responseValue && typeof responseValue === 'object' && !Array.isArray(responseValue)
        ? (responseValue as Record<string, unknown>)
        : {};
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 text-sm text-slate-800 dark:border-slate-800 dark:bg-slate-800/60 dark:text-slate-100">
          <MathText text={question.options.stem} />
        </div>
        {question.options.sub_questions.map((sub, sIdx) => {
          const subVal = pMap[sub.id];
          return (
            <div
              key={sub.id}
              className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                <span className="mr-2 font-mono text-xs text-indigo-700 dark:text-indigo-400">
                  ({sIdx + 1})
                </span>
                <MathText text={sub.prompt} inline />
              </div>
              {sub.question_type === 'numerical' ? (
                <input
                  type="number"
                  step="any"
                  value={typeof subVal === 'number' ? String(subVal) : ''}
                  onChange={(e) => {
                    const trimmed = e.target.value.trim();
                    const next = { ...pMap };
                    if (!trimmed) {
                      delete next[sub.id];
                    } else {
                      const num = Number(trimmed);
                      if (!Number.isFinite(num)) {
                        return;
                      }
                      next[sub.id] = num;
                    }
                    onUpdateResponse(Object.keys(next).length > 0 ? next : null);
                  }}
                  placeholder="Enter numerical value"
                  className="w-56 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                />
              ) : (
                sub.options && (
                  <div className="space-y-1.5">
                    {sub.options.map((opt) => {
                      const isMulti = sub.question_type === 'multi_correct';
                      const checked = isMulti
                        ? Array.isArray(subVal) && subVal.includes(opt.key)
                        : subVal === opt.key;
                      return (
                        <label
                          key={opt.key}
                          className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm text-slate-900 transition dark:text-slate-100 ${
                            checked
                              ? 'border-indigo-600 bg-indigo-50/70 dark:border-indigo-500 dark:bg-indigo-950/50'
                              : 'border-slate-200 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
                          }`}
                        >
                          <input
                            type={isMulti ? 'checkbox' : 'radio'}
                            name={`cbt-para-${question.question_id}-${sub.id}`}
                            checked={checked}
                            onChange={() => {
                              const next = { ...pMap };
                              if (isMulti) {
                                const arr = Array.isArray(subVal)
                                  ? subVal.map(String)
                                  : [];
                                const updated = checked
                                  ? arr.filter((k) => k !== opt.key)
                                  : [...arr, opt.key];
                                if (updated.length === 0) {
                                  delete next[sub.id];
                                } else {
                                  next[sub.id] = updated;
                                }
                              } else {
                                next[sub.id] = opt.key;
                              }
                              onUpdateResponse(
                                Object.keys(next).length > 0 ? next : null,
                              );
                            }}
                            className="mt-1 size-4 accent-indigo-600 dark:accent-indigo-400"
                          />
                          <span className="font-mono font-bold dark:text-indigo-400">
                            {opt.key}.
                          </span>
                          <MathText text={opt.text} inline />
                        </label>
                      );
                    })}
                  </div>
                )
              )}
            </div>
          );
        })}
      </div>
    );
  }

  return null;
}

function SubmittedReviewView({ data }: { data: SubmitMockTestResponse }) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const questions = data.questions;
  const activeResult: MockTestQuestionResult | null =
    questions[selectedIndex] ?? questions[0] ?? null;

  const { score_breakdown: bd } = data;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-xs dark:border-slate-800 dark:bg-slate-900">
        <div>
          <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-800/60">
            {data.attempt.status === 'expired' ? 'Auto-Submitted (Expired)' : 'Submitted'}
          </span>
          <h1 className="mt-2 text-2xl font-bold text-slate-900 dark:text-slate-100">
            {data.test.title}
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <div className="rounded-2xl border border-indigo-200 bg-indigo-50 px-5 py-3 text-center dark:border-indigo-800/70 dark:bg-indigo-950/50">
            <span className="block text-xs font-semibold uppercase tracking-wide text-indigo-700 dark:text-indigo-300">
              Total Score
            </span>
            <span className="font-mono text-2xl font-bold text-indigo-950 dark:text-indigo-100">
              {bd.total_score} / {bd.max_score}
            </span>
          </div>
          <Link
            to="/tests"
            className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            All Mock Tests
          </Link>
        </div>
      </div>

      {/* Section & Chapter Breakdown */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
          <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
            Section-wise Score Breakdown
          </h2>
          <div className="mt-3 overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-xs dark:divide-slate-800">
              <thead className="bg-slate-50 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                <tr>
                  <th className="px-3 py-2 text-left font-semibold">Section</th>
                  <th className="px-3 py-2 text-right font-semibold">Score</th>
                  <th className="px-3 py-2 text-right font-semibold">Correct</th>
                  <th className="px-3 py-2 text-right font-semibold">Incorrect</th>
                  <th className="px-3 py-2 text-right font-semibold">Unattempted</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {bd.sections.map((sec) => (
                  <tr key={sec.section}>
                    <td className="px-3 py-2 font-semibold text-slate-900 dark:text-slate-100">
                      {sec.section}
                    </td>
                    <td className="px-3 py-2 text-right font-mono font-bold text-slate-900 dark:text-slate-100">
                      {sec.score} / {sec.max_score}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-emerald-700 dark:text-emerald-400">
                      {sec.correct}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-rose-700 dark:text-rose-400">
                      {sec.incorrect}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-slate-500 dark:text-slate-400">
                      {sec.unattempted}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
          <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
            Chapter-wise Breakdown
          </h2>
          <div className="mt-3 max-h-56 overflow-y-auto">
            <table className="min-w-full divide-y divide-slate-200 text-xs dark:divide-slate-800">
              <thead className="bg-slate-50 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                <tr>
                  <th className="px-3 py-2 text-left font-semibold">Chapter</th>
                  <th className="px-3 py-2 text-left font-semibold">Section</th>
                  <th className="px-3 py-2 text-right font-semibold">Score</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {bd.chapters.map((ch) => (
                  <tr key={`${ch.section}-${ch.chapter}`}>
                    <td className="px-3 py-2 font-medium text-slate-900 dark:text-slate-100">
                      {ch.chapter}
                    </td>
                    <td className="px-3 py-2 text-slate-600 dark:text-slate-400">{ch.section}</td>
                    <td className="px-3 py-2 text-right font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {ch.score} / {ch.max_score}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Question-by-Question Solution Review */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <aside className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900 lg:col-span-4">
          <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">Review Questions</h2>
          <div className="mt-3 grid grid-cols-5 gap-2">
            {questions.map((q, idx) => {
              const color = q.unattempted
                ? 'border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                : q.is_correct
                  ? 'border-emerald-700 bg-emerald-600 text-white dark:border-emerald-500'
                  : q.marks_awarded > 0
                    ? 'border-amber-600 bg-amber-500 text-white dark:border-amber-500'
                    : 'border-rose-700 bg-rose-600 text-white dark:border-rose-500';
              return (
                <button
                  key={q.question_id}
                  type="button"
                  onClick={() => setSelectedIndex(idx)}
                  className={`flex h-10 items-center justify-center rounded-lg border font-mono text-xs font-bold transition ${color} ${
                    idx === selectedIndex
                      ? 'ring-2 ring-slate-900 ring-offset-2 dark:ring-slate-100 dark:ring-offset-slate-900'
                      : ''
                  }`}
                >
                  {idx + 1}
                </button>
              );
            })}
          </div>
        </aside>

        <section className="lg:col-span-8">
          {activeResult && (
            <article className="rounded-2xl border border-slate-200 bg-white p-6 shadow-xs dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 dark:border-slate-800">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-lg bg-slate-900 px-2.5 py-1 font-mono text-xs font-bold text-white dark:bg-slate-800 dark:text-slate-100">
                    Q{selectedIndex + 1}
                  </span>
                  <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-semibold text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300">
                    {activeResult.section}
                  </span>
                  <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    {activeResult.chapter}
                  </span>
                </div>
                <span className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-xs font-bold text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
                  {activeResult.marks_awarded > 0
                    ? `+${activeResult.marks_awarded}`
                    : activeResult.marks_awarded}{' '}
                  / {activeResult.max_marks} marks
                </span>
              </div>

              <div className="mt-4 text-base text-slate-900 dark:text-slate-100">
                <MathText text={activeResult.statement} />
              </div>

              {(activeResult.diagram_source || activeResult.diagram_url) && (
                <div className="mt-4">
                  <DiagramSvg
                    markup={activeResult.diagram_source}
                    url={activeResult.diagram_url}
                    alt={`Diagram for Question ${selectedIndex + 1}`}
                  />
                </div>
              )}

              <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-800/60 dark:text-slate-300">
                <span className="font-semibold">Your Answer: </span>
                <span className="font-mono">
                  {activeResult.unattempted
                    ? 'Unattempted'
                    : JSON.stringify(activeResult.selected_answer)}
                </span>
              </div>

              <SolutionBreakdown
                submission={{
                  submission_id: activeResult.question_id,
                  question_id: activeResult.question_id,
                  is_correct: activeResult.is_correct,
                  marks_awarded: activeResult.marks_awarded,
                  correct_answer: activeResult.correct_answer as CorrectAnswer,
                  numerical_tolerance: activeResult.numerical_tolerance,
                  solution: activeResult.solution,
                  solution_steps: activeResult.solution_steps,
                  options: activeResult.options,
                }}
                solutionData={{
                  question_id: activeResult.question_id,
                  correct_answer: activeResult.correct_answer as CorrectAnswer,
                  numerical_tolerance: activeResult.numerical_tolerance,
                  solution: activeResult.solution,
                  solution_steps: activeResult.solution_steps,
                  options: activeResult.options,
                }}
              />
            </article>
          )}
        </section>
      </div>
    </div>
  );
}
