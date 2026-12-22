import type { AuthUser, MockTestSummary, StudentProgressResponse } from '@jeelab/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ActivityChart } from '../components/ActivityChart';
import {
  AnswerSheet,
  buildChapterRows,
  practiceLink,
  type ChapterRow,
} from '../components/AnswerSheet';
import type { AuthMode } from '../components/AuthModal';
import { MathText } from '../components/MathText';
import {
  useLeaderboard,
  useMockTests,
  useMyProgress,
  useMyStats,
  useQuestionCoverage,
} from '../lib/hooks';

export interface DashboardPageProps {
  user: AuthUser | null;
  isLoadingSession: boolean;
  onOpenAuth: (mode: AuthMode) => void;
}

const PRIMARY_BUTTON =
  'inline-flex min-h-11 items-center rounded-md bg-indigo-600 px-5 text-base font-semibold text-white hover:bg-indigo-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 dark:bg-indigo-500 dark:hover:bg-indigo-600 dark:focus-visible:outline-indigo-300';
const TEXT_LINK =
  'font-semibold text-indigo-700 underline decoration-indigo-300 underline-offset-4 hover:decoration-indigo-700 dark:text-indigo-300 dark:decoration-indigo-700 dark:hover:decoration-indigo-300';
const MUTED = 'text-base text-slate-600 dark:text-slate-300';

function questions(count: number): string {
  return count === 1 ? '1 question' : `${count} questions`;
}

function trimNumber(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '');
}

interface NextStep {
  label: string;
  to: string;
}

/** The single most useful thing to do now: a running test, then mistakes, then new ground. */
function pickNextStep(
  rows: ChapterRow[],
  progress: StudentProgressResponse | undefined,
  runningTest: MockTestSummary | undefined,
): NextStep | null {
  if (runningTest) {
    return {
      label: `Resume ${runningTest.title}`,
      to: `/tests/${runningTest.id}/attempts/${runningTest.latest_attempt!.id}`,
    };
  }
  const redo = progress?.redo[0];
  if (redo) {
    return { label: `Retry ${redo.chapter}`, to: practiceLink(redo, redo.question_id) };
  }
  const unfinished = rows.filter((row) => row.correct + row.wrong < row.total);
  const started = unfinished.find((row) => row.correct > 0);
  const next = started ?? unfinished[0];
  return next
    ? { label: `${started ? 'Continue' : 'Start'} ${next.chapter}`, to: practiceLink(next) }
    : null;
}

function Panel({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <div className="flex items-baseline justify-between gap-4 pb-3">
        <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function CandidateDetails({ user }: { user: AuthUser }) {
  const stats = useMyStats(true).data;
  const fields: Array<[string, string]> = [
    ['Name', user.display_name || user.email],
    ['Rank', stats ? String(stats.global_rank) : '–'],
    ['XP', stats ? trimNumber(stats.xp) : '–'],
    [
      'Accuracy',
      stats && stats.total_solved > 0 ? `${trimNumber(stats.accuracy_pct)}%` : '–',
    ],
  ];
  return (
    <dl className="grid grid-cols-3 border-b border-print-line sm:grid-cols-[minmax(0,1fr)_8rem_8rem_8rem]">
      {fields.map(([label, value], index) => (
        <div
          key={label}
          className={`min-w-0 px-4 py-2.5 ${
            index === 0
              ? 'col-span-3 border-b border-print-line sm:col-span-1 sm:border-b-0'
              : index === 1
                ? 'sm:border-l sm:border-print-line'
                : 'border-l border-print-line'
          }`}
        >
          <dt className="text-sm text-print">{label}</dt>
          <dd className="truncate text-xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function RedoList({ progress }: { progress: StudentProgressResponse }) {
  if (progress.redo.length === 0) {
    return (
      <p className={MUTED}>
        {progress.correct === 0
          ? 'Questions you get wrong are kept here so you can try them again.'
          : 'Nothing to retry. Every question you answered, you got right.'}
      </p>
    );
  }
  return (
    <ul className="divide-y divide-slate-200 border-y border-slate-200 dark:divide-slate-800 dark:border-slate-800">
      {progress.redo.map((item) => (
        <li key={item.question_id}>
          <Link
            to={practiceLink(item, item.question_id)}
            className="block py-3 hover:bg-white focus-visible:outline-2 focus-visible:outline-indigo-600 dark:hover:bg-slate-900 sm:px-2"
          >
            <span className="font-semibold text-slate-900 dark:text-slate-100">
              {item.chapter}
            </span>
            <span className="mt-0.5 line-clamp-2 text-slate-600 dark:text-slate-300">
              <MathText text={item.statement} inline />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function MockTestList({ tests }: { tests: MockTestSummary[] }) {
  if (tests.length === 0) {
    return <p className={MUTED}>No mock tests are published yet.</p>;
  }
  return (
    <ul className="divide-y divide-slate-200 border-y border-slate-200 dark:divide-slate-800 dark:border-slate-800">
      {tests.slice(0, 4).map((test) => {
        const attempt = test.latest_attempt;
        const scored = attempt && attempt.total_score !== null && attempt.max_score !== null;
        return (
          <li key={test.id} className="flex items-baseline justify-between gap-4 py-3">
            <div className="min-w-0">
              <p className="font-semibold text-slate-900 dark:text-slate-100">{test.title}</p>
              <p className="text-slate-600 dark:text-slate-300">
                {questions(test.question_count)} in {test.duration_minutes} minutes
              </p>
            </div>
            {attempt && (scored || attempt.status === 'in_progress') ? (
              <Link to={`/tests/${test.id}/attempts/${attempt.id}`} className={`shrink-0 ${TEXT_LINK}`}>
                {scored
                  ? `Scored ${trimNumber(attempt.total_score!)} of ${trimNumber(attempt.max_score!)}`
                  : 'Resume'}
              </Link>
            ) : (
              <Link to="/tests" className={`shrink-0 ${TEXT_LINK}`}>
                View test
              </Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function TopStudents({ userId }: { userId: string }) {
  const query = useLeaderboard(true, 5);
  if (query.isError) {
    return <p className={MUTED}>The leaderboard didn’t load. Refresh to try again.</p>;
  }
  if (!query.data) {
    return <p className={MUTED}>Loading…</p>;
  }
  return (
    <table className="w-full text-left text-base">
      <thead className="text-sm text-slate-600 dark:text-slate-300">
        <tr className="border-b border-slate-200 dark:border-slate-800">
          <th className="w-14 py-2 font-medium">Rank</th>
          <th className="py-2 font-medium">Student</th>
          <th className="py-2 text-right font-medium">XP</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-200 tabular-nums text-slate-900 dark:divide-slate-800 dark:text-slate-100">
        {query.data.entries.map((entry) => (
          <tr key={entry.user_id} className={entry.user_id === userId ? 'font-bold' : undefined}>
            <td className="py-2">{entry.global_rank}</td>
            <td className="py-2">
              {entry.display_name || 'Unnamed student'}
              {entry.user_id === userId && ' (you)'}
            </td>
            <td className="py-2 text-right">{trimNumber(entry.xp)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function DashboardPage({ user, isLoadingSession, onOpenAuth }: DashboardPageProps) {
  const coverageQuery = useQuestionCoverage();
  const progressQuery = useMyProgress(Boolean(user));
  const testsQuery = useMockTests();

  const coverage = coverageQuery.data;
  const progress = user ? progressQuery.data : undefined;
  const failed = coverageQuery.isError || (Boolean(user) && progressQuery.isError);

  if (failed) {
    return (
      <div role="alert" className="max-w-xl py-10">
        <h1 className="text-3xl font-bold text-slate-900 dark:text-slate-100">
          Your dashboard didn’t load
        </h1>
        <p className={`mt-2 ${MUTED}`}>
          The server didn’t send your progress. Your answers are safe, and practice may still work.
        </p>
        <div className="mt-5 flex flex-wrap items-center gap-5">
          <button
            type="button"
            className={PRIMARY_BUTTON}
            onClick={() => {
              void coverageQuery.refetch();
              if (user) {
                void progressQuery.refetch();
              }
            }}
          >
            Try again
          </button>
          <Link to="/practice" className={TEXT_LINK}>
            Go to practice
          </Link>
        </div>
      </div>
    );
  }

  if (isLoadingSession || !coverage || (user && !progress)) {
    return (
      <div role="status" aria-label="Loading your dashboard" className="space-y-6">
        <div className="h-12 max-w-lg animate-pulse rounded-md bg-slate-200 dark:bg-slate-800" />
        <div className="h-[36rem] animate-pulse rounded-md border border-print-line bg-sheet" />
      </div>
    );
  }

  const rows = buildChapterRows(coverage, progress);
  const tests = testsQuery.data?.tests ?? [];
  const runningTest = user
    ? tests.find((test) => test.latest_attempt?.status === 'in_progress')
    : undefined;
  const nextStep = pickNextStep(rows, progress, runningTest);
  const correct = progress?.correct ?? 0;
  const wrong = progress?.wrong ?? 0;
  const untouched = coverage.total - correct - wrong;

  let headline = `${coverage.total} JEE Advanced questions to practise`;
  let detail = 'Sign up and a bubble fills in for every question you get right. You can read the questions without an account.';
  if (coverage.total === 0) {
    headline = 'No questions are published yet';
    detail = 'Chapters appear here as soon as their first question is published.';
  } else if (user && correct + wrong === 0) {
    headline = `${questions(coverage.total)}, none answered yet`;
    detail = 'Pick any chapter below. A bubble fills in for every question you get right.';
  } else if (user) {
    headline = `${correct} of ${questions(coverage.total)} right`;
    detail = [
      wrong > 0 ? `${wrong} to retry` : null,
      untouched > 0 ? `${untouched} you haven’t tried` : null,
    ]
      .filter(Boolean)
      .join(' and ');
    detail = detail ? `You have ${detail}.` : 'You have finished the whole sheet.';
  }

  return (
    <div className="space-y-10">
      <div className="space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
          <div>
            <h1 className="text-balance text-4xl font-bold leading-none tracking-tight text-slate-900 [font-stretch:112%] dark:text-slate-100 sm:text-5xl">
              {headline}
            </h1>
            <p className="mt-2.5 max-w-[60ch] text-lg leading-snug text-slate-600 dark:text-slate-300">
              {detail}
            </p>
          </div>
          {user ? (
            nextStep && (
              <Link to={nextStep.to} className={PRIMARY_BUTTON}>
                {nextStep.label}
              </Link>
            )
          ) : (
            <div className="flex flex-wrap items-center gap-5">
              <button type="button" onClick={() => onOpenAuth('signup')} className={PRIMARY_BUTTON}>
                Create an account
              </button>
              <Link to="/practice" className={TEXT_LINK}>
                Browse questions
              </Link>
            </div>
          )}
        </div>

        {coverage.total > 0 && (
          <AnswerSheet
            rows={rows}
            showScores={Boolean(user)}
            header={user ? <CandidateDetails user={user} /> : undefined}
          />
        )}
      </div>

      {user && progress && (
        <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
          <div className="min-w-0 space-y-10">
            <Panel title="Questions to retry">
              <RedoList progress={progress} />
            </Panel>
            <Panel
              title="Mock tests"
              action={
                tests.length > 0 && (
                  <Link to="/tests" className={TEXT_LINK}>
                    All mock tests
                  </Link>
                )
              }
            >
              {testsQuery.isError ? (
                <p className={MUTED}>Mock tests didn’t load. Refresh to try again.</p>
              ) : testsQuery.data ? (
                <MockTestList tests={tests} />
              ) : (
                <p className={MUTED}>Loading…</p>
              )}
            </Panel>
          </div>
          <div className="min-w-0 space-y-10">
            <Panel title="Last 14 days">
              <ActivityChart daily={progress.daily} />
            </Panel>
            <Panel title="Top students">
              <TopStudents userId={user.id} />
            </Panel>
          </div>
        </div>
      )}
    </div>
  );
}
