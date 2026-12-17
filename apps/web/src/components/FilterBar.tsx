import {
  ALLOWED_CHAPTERS_BY_SUB_BRANCH,
  DIFFICULTY_LEVELS,
  QUESTION_TYPES,
  SUBJECTS,
  SUBJECT_TO_SUB_BRANCHES,
  SUB_BRANCHES,
  type DifficultyLevel,
  type QuestionListQuery,
  type QuestionType,
  type SubBranch,
  type Subject,
} from '@jeelab/shared';
import { useMemo } from 'react';

const SUB_BRANCH_LABELS: Record<SubBranch, string> = {
  physics: 'Physics',
  math: 'Mathematics',
  physical_chem: 'Physical Chemistry',
  organic_chem: 'Organic Chemistry',
  inorganic_chem: 'Inorganic Chemistry',
};

const DIFFICULTY_LABELS: Record<DifficultyLevel, string> = {
  easy: 'Easy',
  medium: 'Medium',
  hard: 'Hard',
  rank_decider: 'Rank Decider',
};

const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  single_choice: 'Single Choice',
  multi_correct: 'Multiple Correct',
  numerical: 'Numerical',
  match_list: 'Match the List',
  paragraph: 'Paragraph Stem',
};

export interface FilterBarProps {
  filters: Partial<QuestionListQuery>;
  onChange: (next: Partial<QuestionListQuery>) => void;
}

export function FilterBar({ filters, onChange }: FilterBarProps) {
  const availableSubBranches = useMemo<readonly SubBranch[]>(() => {
    if (filters.subject) {
      return SUBJECT_TO_SUB_BRANCHES[filters.subject];
    }
    return SUB_BRANCHES;
  }, [filters.subject]);

  const availableChapters = useMemo<string[]>(() => {
    const branches = filters.sub_branch ? [filters.sub_branch] : availableSubBranches;
    const set = new Set<string>();
    for (const branch of branches) {
      for (const chapter of ALLOWED_CHAPTERS_BY_SUB_BRANCH[branch]) {
        set.add(chapter);
      }
    }
    return [...set];
  }, [availableSubBranches, filters.sub_branch]);

  const hasActiveFilters = Boolean(
    filters.q ||
      filters.subject ||
      filters.sub_branch ||
      filters.chapter ||
      filters.difficulty ||
      filters.question_type,
  );

  return (
    <section
      aria-label="Question filters"
      className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900"
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6">
        <div className="lg:col-span-2">
          <label
            htmlFor="filter-search"
            className="block text-xs font-medium text-slate-600 dark:text-slate-400"
          >
            Search statement, chapter, or topic
          </label>
          <input
            id="filter-search"
            type="search"
            value={filters.q ?? ''}
            onChange={(e) =>
              onChange({
                ...filters,
                q: e.target.value || undefined,
                page: 1,
              })
            }
            placeholder="e.g. rolling cylinder, SN2, Gauss…"
            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-600 focus:outline-2 focus:outline-indigo-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-indigo-400 dark:focus:outline-indigo-400/20"
          />
        </div>

        <div>
          <label
            htmlFor="filter-subject"
            className="block text-xs font-medium text-slate-600 dark:text-slate-400"
          >
            Subject
          </label>
          <select
            id="filter-subject"
            value={filters.subject ?? ''}
            onChange={(e) => {
              const nextSubject = (e.target.value || undefined) as Subject | undefined;
              const allowedBranches = nextSubject ? SUBJECT_TO_SUB_BRANCHES[nextSubject] : SUB_BRANCHES;
              const keepSubBranch =
                filters.sub_branch && allowedBranches.includes(filters.sub_branch)
                  ? filters.sub_branch
                  : undefined;

              const nextBranchList = keepSubBranch ? [keepSubBranch] : allowedBranches;
              const allowedChapters = new Set(
                nextBranchList.flatMap((b) => ALLOWED_CHAPTERS_BY_SUB_BRANCH[b]),
              );
              const keepChapter =
                filters.chapter && allowedChapters.has(filters.chapter)
                  ? filters.chapter
                  : undefined;

              onChange({
                ...filters,
                subject: nextSubject,
                sub_branch: keepSubBranch,
                chapter: keepChapter,
                page: 1,
              });
            }}
            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-2 focus:outline-indigo-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:focus:border-indigo-400 dark:focus:outline-indigo-400/20"
          >
            <option value="">All subjects</option>
            {SUBJECTS.map((subject) => (
              <option key={subject} value={subject}>
                {subject}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label
            htmlFor="filter-chapter"
            className="block text-xs font-medium text-slate-600 dark:text-slate-400"
          >
            Chapter
          </label>
          <select
            id="filter-chapter"
            value={filters.chapter ?? ''}
            onChange={(e) =>
              onChange({
                ...filters,
                chapter: e.target.value || undefined,
                page: 1,
              })
            }
            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-2 focus:outline-indigo-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:focus:border-indigo-400 dark:focus:outline-indigo-400/20"
          >
            <option value="">All chapters ({availableChapters.length})</option>
            {availableChapters.map((chapter) => (
              <option key={chapter} value={chapter}>
                {chapter}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label
            htmlFor="filter-difficulty"
            className="block text-xs font-medium text-slate-600 dark:text-slate-400"
          >
            Difficulty
          </label>
          <select
            id="filter-difficulty"
            value={filters.difficulty ?? ''}
            onChange={(e) =>
              onChange({
                ...filters,
                difficulty: (e.target.value || undefined) as DifficultyLevel | undefined,
                page: 1,
              })
            }
            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-2 focus:outline-indigo-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:focus:border-indigo-400 dark:focus:outline-indigo-400/20"
          >
            <option value="">Any difficulty</option>
            {DIFFICULTY_LEVELS.map((level) => (
              <option key={level} value={level}>
                {DIFFICULTY_LABELS[level]}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label
            htmlFor="filter-type"
            className="block text-xs font-medium text-slate-600 dark:text-slate-400"
          >
            Format
          </label>
          <select
            id="filter-type"
            value={filters.question_type ?? ''}
            onChange={(e) =>
              onChange({
                ...filters,
                question_type: (e.target.value || undefined) as QuestionType | undefined,
                page: 1,
              })
            }
            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-2 focus:outline-indigo-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:focus:border-indigo-400 dark:focus:outline-indigo-400/20"
          >
            <option value="">All formats</option>
            {QUESTION_TYPES.map((qType) => (
              <option key={qType} value={qType}>
                {QUESTION_TYPE_LABELS[qType]}
              </option>
            ))}
          </select>
        </div>
      </div>

      {(filters.subject === 'Chemistry' || hasActiveFilters) && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-1.5">
            {availableSubBranches.length > 1 && (
              <>
                <span className="mr-1 text-xs font-medium text-slate-500 dark:text-slate-400">
                  Branch:
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onChange({
                      ...filters,
                      sub_branch: undefined,
                      chapter: undefined,
                      page: 1,
                    })
                  }
                  className={`rounded-full px-2.5 py-1 text-xs font-medium transition ${
                    !filters.sub_branch
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                  }`}
                >
                  All
                </button>
                {availableSubBranches.map((branch) => {
                  const active = filters.sub_branch === branch;
                  return (
                    <button
                      key={branch}
                      type="button"
                      onClick={() => {
                        const allowedChapters = new Set(ALLOWED_CHAPTERS_BY_SUB_BRANCH[branch]);
                        onChange({
                          ...filters,
                          sub_branch: branch,
                          chapter:
                            filters.chapter && allowedChapters.has(filters.chapter)
                              ? filters.chapter
                              : undefined,
                          page: 1,
                        });
                      }}
                      className={`rounded-full px-2.5 py-1 text-xs font-medium transition ${
                        active
                          ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                      }`}
                    >
                      {SUB_BRANCH_LABELS[branch]}
                    </button>
                  );
                })}
              </>
            )}
          </div>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => onChange({ page: 1, limit: filters.limit ?? 20 })}
              className="text-xs font-semibold text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300"
            >
              Reset all filters
            </button>
          )}
        </div>
      )}
    </section>
  );
}
