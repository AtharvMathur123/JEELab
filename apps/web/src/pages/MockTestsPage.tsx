import type { AuthUser, MockTestSummary } from '@jeelab/shared';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { AuthMode } from '../components/AuthModal';
import { ApiClientError } from '../lib/api';
import { useMockTests, useStartMockTest } from '../lib/hooks';

export interface MockTestsPageProps {
  user: AuthUser | null;
  onOpenAuth: (mode: AuthMode) => void;
}

function formatDuration(minutes: number): string {
  const hrs = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hrs === 0) {
    return `${mins} min`;
  }
  return mins === 0 ? `${hrs}h` : `${hrs}h ${mins}m`;
}

export function MockTestsPage({ user, onOpenAuth }: MockTestsPageProps) {
  const navigate = useNavigate();
  const testsQuery = useMockTests();
  const startMutation = useStartMockTest();
  const [startingTestId, setStartingTestId] = useState<string | null>(null);

  const handleStartOrResume = async (test: MockTestSummary) => {
    if (!user) {
      onOpenAuth('login');
      return;
    }
    setStartingTestId(test.id);
    try {
      const started = await startMutation.mutateAsync(test.id);
      navigate(`/tests/${test.id}/attempts/${started.attempt.id}`, {
        state: { initialAttempt: started },
      });
    } finally {
      setStartingTestId(null);
    }
  };

  const handleViewResult = (test: MockTestSummary) => {
    if (!test.latest_attempt) {
      return;
    }
    if (!user) {
      onOpenAuth('login');
      return;
    }
    navigate(`/tests/${test.id}/attempts/${test.latest_attempt.id}`);
  };

  const tests = testsQuery.data?.tests ?? [];
  const startErrorMessage = startMutation.error
    ? startMutation.error instanceof ApiClientError
      ? startMutation.error.message
      : startMutation.error.message || 'Could not start mock test'
    : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            JEE Advanced CBT Mock Tests
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Full-length and sectional timed computer-based tests with JEE partial marking,
            auto-save, and step-by-step post-submission review.
          </p>
        </div>
        {!user && (
          <button
            type="button"
            onClick={() => onOpenAuth('login')}
            className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-400"
          >
            Sign in to take a test
          </button>
        )}
      </div>

      {startErrorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
        >
          {startErrorMessage}
        </div>
      )}

      {testsQuery.isLoading ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {[0, 1].map((idx) => (
            <div
              key={idx}
              className="h-48 animate-pulse rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
            />
          ))}
        </div>
      ) : testsQuery.isError ? (
        <div
          role="alert"
          className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
        >
          {testsQuery.error instanceof Error
            ? testsQuery.error.message
            : 'Failed to load mock tests.'}
        </div>
      ) : tests.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            No mock tests available yet
          </h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Published timed mock tests will appear here once configured.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {tests.map((test) => {
            const attempt = test.latest_attempt;
            const isStartingThis = startingTestId === test.id && startMutation.isPending;

            return (
              <article
                key={test.id}
                className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-6 shadow-xs dark:border-slate-800 dark:bg-slate-900"
              >
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100">
                      {test.title}
                    </h2>
                    {attempt && (
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                          attempt.status === 'in_progress'
                            ? 'bg-amber-50 text-amber-800 ring-1 ring-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-800/60'
                            : attempt.status === 'submitted'
                              ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-800/60'
                              : 'bg-slate-100 text-slate-700 ring-1 ring-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:ring-slate-700'
                        }`}
                      >
                        {attempt.status === 'in_progress'
                          ? 'In Progress'
                          : attempt.status === 'submitted'
                            ? 'Submitted'
                            : 'Expired'}
                      </span>
                    )}
                  </div>

                  {test.description && (
                    <p className="text-sm text-slate-600 dark:text-slate-400">{test.description}</p>
                  )}

                  <div className="flex flex-wrap gap-2 text-xs font-medium text-slate-700 dark:text-slate-300">
                    <span className="rounded-lg bg-slate-100 px-2.5 py-1 dark:bg-slate-800">
                      Duration: {formatDuration(test.duration_minutes)}
                    </span>
                    <span className="rounded-lg bg-slate-100 px-2.5 py-1 dark:bg-slate-800">
                      {test.question_count} Questions
                    </span>
                    <span className="rounded-lg bg-slate-100 px-2.5 py-1 dark:bg-slate-800">
                      Max Marks: {test.total_marks}
                    </span>
                  </div>

                  <div className="flex flex-wrap gap-2 text-xs text-slate-600 dark:text-slate-400">
                    <span className="rounded-md border border-slate-200 px-2 py-0.5 dark:border-slate-800">
                      Physics: {test.section_counts.Physics}
                    </span>
                    <span className="rounded-md border border-slate-200 px-2 py-0.5 dark:border-slate-800">
                      Chemistry: {test.section_counts.Chemistry}
                    </span>
                    <span className="rounded-md border border-slate-200 px-2 py-0.5 dark:border-slate-800">
                      Mathematics: {test.section_counts.Mathematics}
                    </span>
                  </div>
                </div>

                <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4 dark:border-slate-800">
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    {attempt && attempt.total_score !== null && attempt.max_score !== null ? (
                      <span>
                        Last Score:{' '}
                        <strong className="font-mono text-slate-900 dark:text-slate-100">
                          {attempt.total_score} / {attempt.max_score}
                        </strong>
                      </span>
                    ) : attempt?.status === 'in_progress' ? (
                      <span>Active timed session available</span>
                    ) : (
                      <span>Ready to start</span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {attempt && attempt.status !== 'in_progress' && (
                      <button
                        type="button"
                        onClick={() => handleViewResult(test)}
                        className="rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        View Result
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isStartingThis}
                      onClick={() => void handleStartOrResume(test)}
                      className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:opacity-60 dark:bg-indigo-500 dark:hover:bg-indigo-400"
                    >
                      {isStartingThis
                        ? 'Opening…'
                        : attempt?.status === 'in_progress'
                          ? 'Resume Test'
                          : attempt
                            ? 'Retake Test'
                            : 'Start Test'}
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
