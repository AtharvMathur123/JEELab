import {
  ALLOWED_CHAPTERS_BY_SUB_BRANCH,
  SUBJECTS,
  SUBJECT_TO_SUB_BRANCHES,
  type QuestionCoverageResponse,
  type StudentProgressResponse,
  type SubBranch,
  type Subject,
} from '@jeelab/shared';
import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

/** Past this many questions in one chapter, each bubble stands for several questions. */
const MAX_BUBBLES_PER_CHAPTER = 24;

const CHEMISTRY_BRANCH_LABELS: Partial<Record<SubBranch, string>> = {
  physical_chem: 'Physical',
  organic_chem: 'Organic',
  inorganic_chem: 'Inorganic',
};

export interface ChapterRow {
  subject: Subject;
  subBranch: SubBranch;
  chapter: string;
  total: number;
  correct: number;
  wrong: number;
}

export function practiceLink(
  row: Pick<ChapterRow, 'subject' | 'chapter'>,
  questionId?: string,
): string {
  const params = new URLSearchParams({ subject: row.subject, chapter: row.chapter });
  if (questionId) {
    params.set('question', questionId);
  }
  return `/practice?${params.toString()}`;
}

/** Joins question counts with the student's answers, in syllabus order. */
export function buildChapterRows(
  coverage: QuestionCoverageResponse,
  progress: StudentProgressResponse | undefined,
): ChapterRow[] {
  const answered = new Map(
    progress?.chapters.map((entry) => [`${entry.sub_branch}/${entry.chapter}`, entry]),
  );
  const syllabusIndex = (subBranch: SubBranch, chapter: string) => {
    const index = ALLOWED_CHAPTERS_BY_SUB_BRANCH[subBranch].indexOf(chapter);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };

  return SUBJECTS.flatMap((subject) =>
    SUBJECT_TO_SUB_BRANCHES[subject].flatMap((subBranch) =>
      coverage.chapters
        .filter((entry) => entry.sub_branch === subBranch)
        .sort(
          (a, b) =>
            syllabusIndex(subBranch, a.chapter) - syllabusIndex(subBranch, b.chapter) ||
            a.chapter.localeCompare(b.chapter),
        )
        .map((entry) => {
          const mine = answered.get(`${subBranch}/${entry.chapter}`);
          return {
            subject,
            subBranch,
            chapter: entry.chapter,
            total: entry.total,
            correct: mine?.correct ?? 0,
            wrong: mine?.wrong ?? 0,
          };
        }),
    ),
  );
}

type BubbleState = 'correct' | 'wrong' | 'empty';

export function Bubble({ state, order }: { state: BubbleState; order?: number }) {
  return (
    <svg
      viewBox="0 0 16 16"
      className="size-3.5 shrink-0"
      style={order === undefined ? undefined : ({ '--i': order } as CSSProperties)}
      aria-hidden="true"
    >
      {state === 'correct' ? (
        <circle cx="8" cy="8" r="7" className="bubble-mark fill-pen" />
      ) : state === 'wrong' ? (
        <g className="bubble-mark fill-none stroke-miss" strokeWidth="1.75" strokeLinecap="round">
          <circle cx="8" cy="8" r="6.1" />
          <path d="m5.6 5.6 4.8 4.8m0-4.8-4.8 4.8" />
        </g>
      ) : (
        <circle cx="8" cy="8" r="6.4" className="fill-none stroke-print-line" strokeWidth="1.2" />
      )}
    </svg>
  );
}

function bubbleStates(row: ChapterRow, questionsPerBubble: number): BubbleState[] {
  const count = Math.ceil(row.total / questionsPerBubble);
  const correct = Math.min(count, Math.ceil(row.correct / questionsPerBubble));
  const wrong = Math.min(count - correct, Math.ceil(row.wrong / questionsPerBubble));
  return Array.from({ length: count }, (_, i) =>
    i < correct ? 'correct' : i < correct + wrong ? 'wrong' : 'empty',
  );
}

export interface AnswerSheetProps {
  rows: ChapterRow[];
  /** Candidate details printed at the top of the sheet. */
  header?: ReactNode;
  /** False when nobody is signed in: the sheet then lists question counts, not a score of zero. */
  showScores: boolean;
}

export function AnswerSheet({ rows, header, showScores }: AnswerSheetProps) {
  const [openSubject, setOpenSubject] = useState<Subject>('Physics');
  const questionsPerBubble = Math.ceil(
    Math.max(1, ...rows.map((row) => row.total)) / MAX_BUBBLES_PER_CHAPTER,
  );
  const firstBubbleIndex = useMemo(() => {
    let filled = 0;
    return rows.map((row) => {
      const start = filled;
      filled += row.correct + row.wrong;
      return start;
    });
  }, [rows]);

  return (
    <section
      aria-label="Your answer sheet"
      className="overflow-hidden rounded-md border border-print-line bg-sheet"
    >
      {header}

      <div role="group" aria-label="Subject" className="flex border-b border-print-line lg:hidden">
        {SUBJECTS.map((subject) => (
          <button
            key={subject}
            type="button"
            aria-pressed={openSubject === subject}
            onClick={() => setOpenSubject(subject)}
            className={`min-h-11 flex-1 text-base font-semibold focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-pen ${
              openSubject === subject
                ? 'bg-print-tint text-print'
                : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            {subject === 'Mathematics' ? 'Maths' : subject}
          </button>
        ))}
      </div>

      <div className="grid lg:grid-cols-3 lg:divide-x lg:divide-print-line">
        {SUBJECTS.map((subject) => {
          const subjectRows = rows.filter((row) => row.subject === subject);
          const correct = subjectRows.reduce((sum, row) => sum + row.correct, 0);
          const total = subjectRows.reduce((sum, row) => sum + row.total, 0);
          return (
            <div key={subject} className={openSubject === subject ? '' : 'hidden lg:block'}>
              <div className="flex items-baseline justify-between bg-print-tint px-4 py-2.5 text-print">
                <h2 className="sr-only text-lg font-bold lg:not-sr-only">{subject}</h2>
                <p className="text-sm font-medium tabular-nums">
                  {showScores ? `${correct} of ${total} right` : `${total} questions`}
                </p>
              </div>
              {subjectRows.length === 0 && (
                <p className="px-4 py-6 text-sm text-slate-600 dark:text-slate-300">
                  No {subject} questions are published yet.
                </p>
              )}
              <ul className="py-1.5">
                {subjectRows.map((row, index) => {
                  const branchLabel =
                    row.subBranch !== subjectRows[index - 1]?.subBranch
                      ? CHEMISTRY_BRANCH_LABELS[row.subBranch]
                      : undefined;
                  const start = firstBubbleIndex[rows.indexOf(row)] ?? 0;
                  return (
                    <li key={`${row.subBranch}/${row.chapter}`}>
                      {branchLabel && (
                        <h3 className="px-4 pb-1 pt-3 text-sm font-semibold text-print">
                          {branchLabel}
                        </h3>
                      )}
                      <Link
                        to={practiceLink(row)}
                        aria-label={
                          showScores
                            ? `${row.chapter}: ${row.correct} right, ${row.wrong} wrong, ${
                                row.total - row.correct - row.wrong
                              } not answered`
                            : `${row.chapter}: ${row.total} questions`
                        }
                        className="group relative grid min-h-9 grid-cols-[minmax(0,1fr)_8.25rem_2.75rem] items-center gap-x-3 px-4 py-1.5 hover:bg-print-tint focus-visible:bg-print-tint focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-pen"
                      >
                        {/* Timing mark, as printed down the edge of an OMR sheet: shows the row you are on. */}
                        <span
                          aria-hidden="true"
                          className="absolute left-0 top-1/2 h-2 w-2.5 -translate-y-1/2 bg-slate-900 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 dark:bg-slate-100"
                        />
                        <span className="text-[0.9375rem] leading-tight text-slate-900 [font-stretch:88%] dark:text-slate-100">
                          {row.chapter}
                        </span>
                        <span className="flex flex-wrap gap-1">
                          {bubbleStates(row, questionsPerBubble).map((state, i) => (
                            <Bubble key={i} state={state} order={start + i} />
                          ))}
                        </span>
                        <span className="text-right text-sm tabular-nums text-slate-600 dark:text-slate-300">
                          {showScores ? `${row.correct}/${row.total}` : row.total}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 border-t border-print-line px-4 py-2.5 text-sm text-slate-600 dark:text-slate-300">
        <span className="flex items-center gap-1.5">
          <Bubble state="correct" /> Right
        </span>
        <span className="flex items-center gap-1.5">
          <Bubble state="wrong" /> Wrong last time
        </span>
        <span className="flex items-center gap-1.5">
          <Bubble state="empty" /> Not answered
        </span>
        <span>
          {questionsPerBubble === 1
            ? 'Each bubble is one question.'
            : `Each bubble is up to ${questionsPerBubble} questions.`}
        </span>
      </div>
    </section>
  );
}
