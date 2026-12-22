import type { AuthUser, QuestionListQuery } from '@jeelab/shared';
import { SUBJECTS } from '@jeelab/shared';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { AuthMode } from '../components/AuthModal';
import { FilterBar } from '../components/FilterBar';
import { MathText } from '../components/MathText';
import { QuestionCard } from '../components/QuestionCard';
import { StatsBar } from '../components/StatsBar';
import { useQuestion, useQuestions } from '../lib/hooks';

export interface PracticeArenaPageProps {
  user: AuthUser | null;
  onOpenAuth: (mode: AuthMode) => void;
}

export function PracticeArenaPage({ user, onOpenAuth }: PracticeArenaPageProps) {
  // The dashboard links here with ?subject=, ?chapter= and ?question= as a starting point.
  const [searchParams] = useSearchParams();
  const [filters, setFilters] = useState<Partial<QuestionListQuery>>(() => ({
    subject: SUBJECTS.find((subject) => subject === searchParams.get('subject')),
    chapter: searchParams.get('chapter') ?? undefined,
    page: 1,
    limit: 20,
  }));
  const [selectedQuestionId, setSelectedQuestionId] = useState<string | null>(null);
  const [linkedQuestionId, setLinkedQuestionId] = useState(() => searchParams.get('question'));
  const [quarantineNotice, setQuarantineNotice] = useState<string | null>(null);

  const questionsQuery = useQuestions(filters);
  const items = questionsQuery.data?.items ?? [];
  const activeQuestionId =
    selectedQuestionId && items.some((item) => item.id === selectedQuestionId)
      ? selectedQuestionId
      : (linkedQuestionId ?? items[0]?.id ?? null);

  const detailQuery = useQuestion(activeQuestionId);

  const currentPage = questionsQuery.data?.page ?? filters.page ?? 1;
  const pageLimit = questionsQuery.data?.limit ?? filters.limit ?? 20;
  const totalCount = questionsQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageLimit));

  const changePage = (page: number) => {
    setLinkedQuestionId(null);
    setFilters((prev) => ({ ...prev, page }));
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Practice
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Solve verified JEE Advanced problems across Physics, Chemistry, and Mathematics.
          </p>
        </div>
      </div>

      <StatsBar user={user} onOpenAuth={onOpenAuth} />

      <FilterBar
        filters={filters}
        onChange={(next) => {
          setQuarantineNotice(null);
          setLinkedQuestionId(null);
          setFilters(next);
        }}
      />

      {quarantineNotice && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-200"
        >
          <span>{quarantineNotice}</span>
          <button
            type="button"
            onClick={() => setQuarantineNotice(null)}
            className="text-xs font-semibold text-amber-800 underline dark:text-amber-300"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Question list sidebar */}
        <aside aria-label="Published question list" className="space-y-3 lg:col-span-4">
          <div className="flex items-center justify-between px-1">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
              Problems ({totalCount})
            </h2>
            {questionsQuery.isFetching && !questionsQuery.isLoading && (
              <span className="text-xs text-slate-400 dark:text-slate-500">Refreshing…</span>
            )}
          </div>

          {questionsQuery.isLoading ? (
            <div className="space-y-2.5">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="h-24 animate-pulse rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
                />
              ))}
            </div>
          ) : questionsQuery.isError ? (
            <div
              role="alert"
              className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
            >
              {questionsQuery.error instanceof Error
                ? questionsQuery.error.message
                : 'Failed to load published questions.'}
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-6 text-center dark:border-slate-700 dark:bg-slate-900">
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                No published questions match
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Try clearing filters or selecting another chapter.
              </p>
            </div>
          ) : (
            <ul className="space-y-2.5">
              {items.map((item) => {
                const isSelected = item.id === activeQuestionId;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedQuestionId(item.id)}
                      aria-current={isSelected ? 'true' : undefined}
                      className={`w-full rounded-2xl border p-4 text-left transition ${
                        isSelected
                          ? 'border-indigo-600 bg-indigo-50/60 ring-1 ring-indigo-600/20 shadow-xs dark:border-indigo-500 dark:bg-indigo-950/50 dark:ring-indigo-500/30'
                          : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/70 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700 dark:hover:bg-slate-800/70'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="text-xs font-semibold text-indigo-700 dark:text-indigo-400">
                          {item.subject} · {item.chapter}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {item.has_diagram && (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                              Diagram
                            </span>
                          )}
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                            {item.question_type.replace('_', ' ')}
                          </span>
                        </div>
                      </div>
                      <div className="mt-2 line-clamp-2 text-xs text-slate-700 dark:text-slate-300">
                        <MathText text={item.statement} inline />
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {totalPages > 1 && (
            <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900">
              <button
                type="button"
                disabled={currentPage <= 1}
                onClick={() => changePage(currentPage - 1)}
                className="rounded-md border border-slate-300 px-2.5 py-1 font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Previous
              </button>
              <span className="font-medium text-slate-600 dark:text-slate-400">
                Page {currentPage} of {totalPages}
              </span>
              <button
                type="button"
                disabled={currentPage >= totalPages}
                onClick={() => changePage(currentPage + 1)}
                className="rounded-md border border-slate-300 px-2.5 py-1 font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Next
              </button>
            </div>
          )}
        </aside>

        {/* Active problem card */}
        <section aria-label="Active question workspace" className="lg:col-span-8">
          {!activeQuestionId ? (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
              Select a published question from the list to begin solving.
            </div>
          ) : detailQuery.isLoading ? (
            <div className="h-96 animate-pulse rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900" />
          ) : detailQuery.isError ? (
            <div
              role="alert"
              className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-sm text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
            >
              {detailQuery.error instanceof Error
                ? detailQuery.error.message
                : 'Unable to load question details.'}
            </div>
          ) : detailQuery.data ? (
            <QuestionCard
              key={detailQuery.data.id}
              question={detailQuery.data}
              user={user}
              onRequireAuth={onOpenAuth}
              onAutoQuarantined={() => {
                setSelectedQuestionId(null);
                setLinkedQuestionId(null);
                setQuarantineNotice(
                  'That question reached 2 active flags, was auto-quarantined by the database trigger, and has been hidden from the practice queue.',
                );
              }}
            />
          ) : null}
        </section>
      </div>
    </div>
  );
}
