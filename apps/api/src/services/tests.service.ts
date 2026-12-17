import {
  CorrectAnswerSchema,
  JEE_MARKING_RULES,
  ListMockTestsResponseSchema,
  MatchListOptionsSchema,
  MockTestAttemptDetailResponseSchema,
  MockTestQuestionItemSchema,
  MockTestQuestionResultSchema,
  MockTestScoreBreakdownSchema,
  NumericalToleranceSchema,
  ParagraphAnswerMapSchema,
  ParagraphOptionsSchema,
  QuestionOptionsSchema,
  QuestionTypeSchema,
  SaveMockTestResponseResultSchema,
  StartMockTestResponseSchema,
  SubmitMockTestResponseSchema,
  SubjectSchema,
  type CorrectAnswer,
  type ListMockTestsResponse,
  type MockTestAttemptDetailResponse,
  type MockTestChapterBreakdown,
  type MockTestMeta,
  type MockTestQuestionItem,
  type MockTestQuestionResult,
  type MockTestScoreBreakdown,
  type MockTestSectionBreakdown,
  type MockTestSummary,
  type QuestionOptions,
  type QuestionType,
  type SaveMockTestResponseRequest,
  type SaveMockTestResponseResult,
  type SolutionStep,
  type StartMockTestResponse,
  type Subject,
  type SubmitMockTestResponse,
} from '@jeelab/shared';
import type { SqlQueryable } from '../db/pool.js';
import type { StatsRefreshJob } from '../jobs/stats-refresh.job.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../plugins/error-handler.js';
import {
  gradeQuestionAnswer,
  normalizeSubmissionForQuestion,
} from './grading.service.js';
import { stripOptionMisconceptions } from './question.service.js';

const CANONICAL_SECTIONS: readonly Subject[] = ['Physics', 'Chemistry', 'Mathematics'];

interface SqlClientWithRelease extends SqlQueryable {
  release: () => void;
}

interface DbWithOptionalConnect extends SqlQueryable {
  connect?: () => Promise<SqlClientWithRelease>;
}

interface MockTestRow {
  id: string;
  title: string;
  description: string | null;
  duration_minutes: number;
  total_marks: string | number;
}

interface SectionCountRow {
  mock_test_id: string;
  section: Subject;
  question_count: number;
}

interface AttemptSummaryRow {
  id: string;
  mock_test_id: string;
  status: 'in_progress' | 'submitted' | 'expired';
  started_at: Date | string;
  expires_at: Date | string;
  submitted_at: Date | string | null;
  total_score: string | number | null;
  max_score: string | number | null;
}

interface AttemptFullRow {
  id: string;
  mock_test_id: string;
  user_id: string;
  started_at: Date | string;
  expires_at: Date | string;
  submitted_at: Date | string | null;
  responses: unknown;
  marked_for_review: unknown;
  visited: unknown;
  status: 'in_progress' | 'submitted' | 'expired';
  total_score: string | number | null;
  max_score: string | number | null;
  score_breakdown: unknown;
  db_now: Date | string;
}

interface TestQuestionPublicRow {
  question_id: string;
  section: Subject;
  position: number;
  statement: string;
  question_type: QuestionType;
  subject: Subject;
  sub_branch: MockTestQuestionItem['sub_branch'];
  chapter: string;
  topic: string | null;
  difficulty: MockTestQuestionItem['difficulty'];
  estimated_solve_time: number | null;
  options: unknown;
  numerical_tolerance: unknown;
  diagram_source: string | null;
  diagram_url: string | null;
}

interface TestQuestionGradingRow extends TestQuestionPublicRow {
  correct_answer: unknown;
  solution: string;
  solution_steps: unknown;
}

interface TestQuestionValidationRow {
  question_id: string;
  question_type: QuestionType;
  options: unknown;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toTimestampMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(String(value));
}

function computeRemainingSeconds(expiresAt: Date | string, nowValue: Date | string): number {
  const diffMs = toTimestampMs(expiresAt) - toTimestampMs(nowValue);
  return Math.max(0, Math.floor(diffMs / 1000));
}

function toPlainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return { ...(value as Record<string, unknown>) };
}

function toBooleanMap(value: unknown): Record<string, boolean> {
  const obj = toPlainObject(value);
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === true) {
      out[k] = true;
    }
  }
  return out;
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function mapTestMeta(row: MockTestRow): MockTestMeta {
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? null,
    duration_minutes: Number(row.duration_minutes),
    total_marks: Number(row.total_marks),
  };
}

function mapStrippedTestQuestion(row: TestQuestionPublicRow): MockTestQuestionItem {
  const questionType = QuestionTypeSchema.parse(row.question_type);
  const parsedOptions = QuestionOptionsSchema.parse(row.options ?? null);
  const sanitizedOptions = stripOptionMisconceptions(parsedOptions);
  const parsedTolerance =
    row.numerical_tolerance !== null && row.numerical_tolerance !== undefined
      ? NumericalToleranceSchema.parse(row.numerical_tolerance)
      : null;

  return MockTestQuestionItemSchema.parse({
    question_id: row.question_id,
    section: SubjectSchema.parse(row.section),
    position: Number(row.position),
    statement: row.statement,
    question_type: questionType,
    subject: SubjectSchema.parse(row.subject),
    sub_branch: row.sub_branch,
    chapter: row.chapter,
    topic: row.topic ?? null,
    difficulty: row.difficulty ?? null,
    estimated_solve_time:
      row.estimated_solve_time !== null && row.estimated_solve_time !== undefined
        ? Number(row.estimated_solve_time)
        : null,
    options: sanitizedOptions,
    numerical_tolerance: parsedTolerance,
    diagram_source: row.diagram_source ?? null,
    diagram_url: row.diagram_url ?? null,
    max_marks: JEE_MARKING_RULES[questionType].fullMarks,
  });
}

function normalizePartialResponseForSave(
  questionType: QuestionType,
  options: QuestionOptions,
  rawResponse: unknown,
): unknown | null {
  if (rawResponse === null) {
    return null;
  }

  if (questionType === 'single_choice' || questionType === 'numerical') {
    const parsed = CorrectAnswerSchema.safeParse(rawResponse);
    if (!parsed.success) {
      throw new BadRequestError('Invalid response format for question type', 'VALIDATION_ERROR');
    }
    return normalizeSubmissionForQuestion(questionType, options, parsed.data);
  }

  if (questionType === 'multi_correct') {
    if (Array.isArray(rawResponse) && rawResponse.length === 0) {
      return null;
    }
    const parsed = CorrectAnswerSchema.safeParse(rawResponse);
    if (!parsed.success) {
      throw new BadRequestError('Invalid multi_correct response format', 'VALIDATION_ERROR');
    }
    return normalizeSubmissionForQuestion(questionType, options, parsed.data);
  }

  if (questionType === 'match_list') {
    const parsedOpts = MatchListOptionsSchema.parse(options);
    if (parsedOpts.choices) {
      if (typeof rawResponse === 'string' && rawResponse.trim().length === 0) {
        return null;
      }
      const parsed = CorrectAnswerSchema.safeParse(rawResponse);
      if (!parsed.success) {
        throw new BadRequestError('Invalid match_list choice response', 'VALIDATION_ERROR');
      }
      return normalizeSubmissionForQuestion(questionType, options, parsed.data);
    }
    if (!rawResponse || typeof rawResponse !== 'object' || Array.isArray(rawResponse)) {
      throw new BadRequestError('match_list response must be an object map', 'VALIDATION_ERROR');
    }
    const entries = Object.entries(rawResponse as Record<string, unknown>);
    if (entries.length === 0) {
      return null;
    }
    const leftKeys = new Set(parsedOpts.list_i.map((item) => item.key));
    const rightKeys = new Set(parsedOpts.list_ii.map((item) => item.key));
    const normalized: Record<string, string | string[]> = {};
    for (const [leftKey, rawVal] of entries) {
      if (!leftKeys.has(leftKey)) {
        throw new BadRequestError(`Unknown List I key "${leftKey}"`, 'VALIDATION_ERROR');
      }
      if (typeof rawVal === 'string') {
        const trimmed = rawVal.trim();
        if (!trimmed) {
          continue;
        }
        if (!rightKeys.has(trimmed)) {
          throw new BadRequestError(`Unknown List II key "${trimmed}"`, 'VALIDATION_ERROR');
        }
        normalized[leftKey] = trimmed;
      } else if (Array.isArray(rawVal)) {
        const cleaned = [...new Set(rawVal.map((v) => String(v).trim()).filter(Boolean))];
        if (cleaned.length === 0) {
          continue;
        }
        for (const target of cleaned) {
          if (!rightKeys.has(target)) {
            throw new BadRequestError(`Unknown List II key "${target}"`, 'VALIDATION_ERROR');
          }
        }
        normalized[leftKey] = cleaned;
      } else {
        throw new BadRequestError('Invalid match_list mapping entry', 'VALIDATION_ERROR');
      }
    }
    return Object.keys(normalized).length > 0 ? normalized : null;
  }

  // paragraph: permit partial sub_question entries while in_progress
  const parsedParagraph = ParagraphOptionsSchema.parse(options);
  const parsedMap = ParagraphAnswerMapSchema.safeParse(rawResponse);
  if (!parsedMap.success) {
    if (
      rawResponse &&
      typeof rawResponse === 'object' &&
      !Array.isArray(rawResponse) &&
      Object.keys(rawResponse as Record<string, unknown>).length === 0
    ) {
      return null;
    }
    throw new BadRequestError(
      'paragraph response must be an object keyed by sub_question id',
      'VALIDATION_ERROR',
    );
  }
  const subById = new Map(parsedParagraph.sub_questions.map((sub) => [sub.id, sub]));
  const cleaned: Record<string, string | string[] | number> = {};
  for (const [subId, val] of Object.entries(parsedMap.data)) {
    const sub = subById.get(subId);
    if (!sub) {
      throw new BadRequestError(`Unknown paragraph sub_question "${subId}"`, 'VALIDATION_ERROR');
    }
    if (sub.question_type === 'numerical') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new BadRequestError(`sub_question "${subId}" requires a number`, 'VALIDATION_ERROR');
      }
      cleaned[subId] = val;
    } else if (sub.question_type === 'single_choice') {
      if (typeof val !== 'string' || val.trim().length === 0) {
        throw new BadRequestError(`sub_question "${subId}" requires an option key`, 'VALIDATION_ERROR');
      }
      const key = val.trim();
      if (sub.options && !sub.options.some((opt) => opt.key === key)) {
        throw new BadRequestError(`Unknown option key "${key}" in "${subId}"`, 'VALIDATION_ERROR');
      }
      cleaned[subId] = key;
    } else {
      if (!Array.isArray(val) || val.length === 0) {
        continue;
      }
      const keys = [...new Set(val.map((k) => String(k).trim()).filter(Boolean))];
      if (sub.options) {
        const valid = new Set(sub.options.map((opt) => opt.key));
        for (const k of keys) {
          if (!valid.has(k)) {
            throw new BadRequestError(`Unknown option key "${k}" in "${subId}"`, 'VALIDATION_ERROR');
          }
        }
      }
      if (keys.length > 0) {
        cleaned[subId] = keys;
      }
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

export class MockTestsService {
  private readonly db: DbWithOptionalConnect;
  private readonly statsRefreshJob?: StatsRefreshJob;

  constructor(db: DbWithOptionalConnect, statsRefreshJob?: StatsRefreshJob) {
    this.db = db;
    this.statsRefreshJob = statsRefreshJob;
  }

  /**
   * Executes database work inside a transaction with `jeelab.current_user_id`
   * set for the current BFF student so `jeelab_bff` RLS policies strictly
   * isolate `public.mock_test_attempts` per student.
   */
  private async withBffUser<T>(
    userId: string,
    fn: (tx: SqlQueryable, commitEarly: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    if (typeof this.db.connect === 'function') {
      const client = await this.db.connect();
      let committed = false;
      const commitEarly = async () => {
        if (!committed) {
          await client.query('COMMIT');
          committed = true;
        }
      };

      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('jeelab.current_user_id', $1, true)`, [userId]);
        const result = await fn(client, commitEarly);
        await commitEarly();
        return result;
      } catch (err) {
        if (!committed) {
          await client.query('ROLLBACK').catch(() => undefined);
        }
        throw err;
      } finally {
        client.release();
      }
    }

    return fn(this.db, async () => undefined);
  }

  private async fetchPublishedTestMeta(
    q: SqlQueryable,
    testId: string,
  ): Promise<MockTestRow> {
    const res = await q.query<MockTestRow>(
      `SELECT id, title, description, duration_minutes, total_marks
       FROM public.mock_tests
       WHERE id = $1 AND is_published = true
       LIMIT 1`,
      [testId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new NotFoundError('Mock test not found', 'MOCK_TEST_NOT_FOUND');
    }
    return row;
  }

  private async fetchAnswerStrippedQuestions(
    q: SqlQueryable,
    testId: string,
  ): Promise<MockTestQuestionItem[]> {
    // Strictly omit correct_answer, solution, and solution_steps from SQL projection.
    const res = await q.query<TestQuestionPublicRow>(
      `SELECT
         mtq.question_id,
         mtq.section,
         mtq.position,
         q.statement,
         q.question_type::text AS question_type,
         q.subject,
         q.sub_branch::text AS sub_branch,
         q.chapter,
         q.topic,
         q.difficulty,
         q.estimated_solve_time,
         q.options,
         q.numerical_tolerance,
         q.diagram_source,
         q.diagram_url
       FROM public.mock_test_questions mtq
       JOIN public.questions q
         ON q.id = mtq.question_id
        AND q.status = 'published'
       WHERE mtq.mock_test_id = $1
       ORDER BY mtq.position ASC`,
      [testId],
    );

    return res.rows.map(mapStrippedTestQuestion);
  }

  private async fetchGradingQuestions(
    q: SqlQueryable,
    testId: string,
  ): Promise<TestQuestionGradingRow[]> {
    const res = await q.query<TestQuestionGradingRow>(
      `SELECT
         mtq.question_id,
         mtq.section,
         mtq.position,
         q.statement,
         q.question_type::text AS question_type,
         q.subject,
         q.sub_branch::text AS sub_branch,
         q.chapter,
         q.topic,
         q.difficulty,
         q.estimated_solve_time,
         q.options,
         q.numerical_tolerance,
         q.diagram_source,
         q.diagram_url,
         q.correct_answer,
         q.solution,
         q.solution_steps
       FROM public.mock_test_questions mtq
       JOIN public.questions q
         ON q.id = mtq.question_id
        AND q.status = 'published'
       WHERE mtq.mock_test_id = $1
       ORDER BY mtq.position ASC`,
      [testId],
    );
    return res.rows;
  }

  private gradeAttemptQuestions(
    rows: readonly TestQuestionGradingRow[],
    responses: Record<string, unknown>,
  ): {
    totalScore: number;
    maxScore: number;
    breakdown: MockTestScoreBreakdown;
    questionResults: MockTestQuestionResult[];
    attemptedRowsForHistory: Array<{
      question_id: string;
      selected_answer: unknown;
      is_correct: boolean;
      marks_awarded: number;
    }>;
  } {
    const sectionBuckets = new Map<
      Subject,
      {
        score: number;
        max_score: number;
        total: number;
        attempted: number;
        correct: number;
        incorrect: number;
        unattempted: number;
      }
    >();
    for (const sec of CANONICAL_SECTIONS) {
      sectionBuckets.set(sec, {
        score: 0,
        max_score: 0,
        total: 0,
        attempted: 0,
        correct: 0,
        incorrect: 0,
        unattempted: 0,
      });
    }

    const chapterBuckets = new Map<string, MockTestChapterBreakdown>();
    const questionResults: MockTestQuestionResult[] = [];
    const attemptedRowsForHistory: Array<{
      question_id: string;
      selected_answer: unknown;
      is_correct: boolean;
      marks_awarded: number;
    }> = [];

    let totalScore = 0;
    let maxScore = 0;
    let attemptedCount = 0;
    let correctCount = 0;
    let incorrectCount = 0;
    let unattemptedCount = 0;

    for (const row of rows) {
      const questionType = QuestionTypeSchema.parse(row.question_type);
      const section = SubjectSchema.parse(row.section);
      const parsedOptions = QuestionOptionsSchema.parse(row.options ?? null);
      const parsedCorrectAnswer = CorrectAnswerSchema.parse(row.correct_answer);
      const parsedTolerance =
        row.numerical_tolerance !== null && row.numerical_tolerance !== undefined
          ? NumericalToleranceSchema.parse(row.numerical_tolerance)
          : null;
      const maxMarks = JEE_MARKING_RULES[questionType].fullMarks;

      const selectedRaw = Object.prototype.hasOwnProperty.call(responses, row.question_id)
        ? responses[row.question_id]
        : null;

      const grade = gradeQuestionAnswer({
        question_type: questionType,
        options: parsedOptions,
        correct_answer: parsedCorrectAnswer,
        numerical_tolerance: parsedTolerance,
        selected_answer: selectedRaw as CorrectAnswer | null | undefined,
      });

      totalScore += grade.marks_awarded;
      maxScore += maxMarks;

      const secBucket = sectionBuckets.get(section)!;
      secBucket.score += grade.marks_awarded;
      secBucket.max_score += maxMarks;
      secBucket.total += 1;

      const chKey = `${section}::${row.chapter}`;
      const chBucket = chapterBuckets.get(chKey) ?? {
        section,
        chapter: row.chapter,
        score: 0,
        max_score: 0,
        total: 0,
        attempted: 0,
        correct: 0,
        incorrect: 0,
        unattempted: 0,
      };
      chBucket.score += grade.marks_awarded;
      chBucket.max_score += maxMarks;
      chBucket.total += 1;

      if (grade.unattempted) {
        unattemptedCount += 1;
        secBucket.unattempted += 1;
        chBucket.unattempted += 1;
      } else {
        attemptedCount += 1;
        secBucket.attempted += 1;
        chBucket.attempted += 1;
        if (grade.is_correct) {
          correctCount += 1;
          secBucket.correct += 1;
          chBucket.correct += 1;
        } else {
          incorrectCount += 1;
          secBucket.incorrect += 1;
          chBucket.incorrect += 1;
        }

        attemptedRowsForHistory.push({
          question_id: row.question_id,
          selected_answer: selectedRaw,
          is_correct: grade.is_correct,
          marks_awarded: grade.marks_awarded,
        });
      }
      chapterBuckets.set(chKey, chBucket);

      const steps = Array.isArray(row.solution_steps)
        ? (row.solution_steps as SolutionStep[])
        : [];

      questionResults.push(
        MockTestQuestionResultSchema.parse({
          question_id: row.question_id,
          section,
          position: Number(row.position),
          statement: row.statement,
          question_type: questionType,
          subject: SubjectSchema.parse(row.subject),
          sub_branch: row.sub_branch,
          chapter: row.chapter,
          topic: row.topic ?? null,
          difficulty: row.difficulty ?? null,
          estimated_solve_time:
            row.estimated_solve_time !== null && row.estimated_solve_time !== undefined
              ? Number(row.estimated_solve_time)
              : null,
          options: parsedOptions,
          numerical_tolerance: parsedTolerance,
          diagram_source: row.diagram_source ?? null,
          diagram_url: row.diagram_url ?? null,
          max_marks: maxMarks,
          selected_answer: grade.unattempted ? null : selectedRaw,
          is_correct: grade.is_correct,
          unattempted: grade.unattempted,
          marks_awarded: roundScore(grade.marks_awarded),
          correct_answer: parsedCorrectAnswer,
          solution: row.solution,
          solution_steps: steps,
        }),
      );
    }

    const sections: MockTestSectionBreakdown[] = CANONICAL_SECTIONS.map((sec) => {
      const b = sectionBuckets.get(sec)!;
      return {
        section: sec,
        score: roundScore(b.score),
        max_score: roundScore(b.max_score),
        total: b.total,
        attempted: b.attempted,
        correct: b.correct,
        incorrect: b.incorrect,
        unattempted: b.unattempted,
      };
    });

    const chapters: MockTestChapterBreakdown[] = [...chapterBuckets.values()]
      .map((c) => ({
        ...c,
        score: roundScore(c.score),
        max_score: roundScore(c.max_score),
      }))
      .sort((a, b) => a.section.localeCompare(b.section) || a.chapter.localeCompare(b.chapter));

    const accuracyPct =
      attemptedCount > 0 ? roundScore((correctCount / attemptedCount) * 100) : 0;

    const breakdown = MockTestScoreBreakdownSchema.parse({
      total_score: roundScore(totalScore),
      max_score: roundScore(maxScore),
      total_questions: rows.length,
      attempted_count: attemptedCount,
      correct_count: correctCount,
      incorrect_count: incorrectCount,
      unattempted_count: unattemptedCount,
      accuracy_pct: accuracyPct,
      sections,
      chapters,
    });

    return {
      totalScore: roundScore(totalScore),
      maxScore: roundScore(maxScore),
      breakdown,
      questionResults,
      attemptedRowsForHistory,
    };
  }

  private async finalizeAttemptInTx(params: {
    tx: SqlQueryable;
    userId: string;
    testMeta: MockTestRow;
    attempt: AttemptFullRow;
    finalStatus: 'submitted' | 'expired';
    recordHistory: boolean;
  }): Promise<SubmitMockTestResponse> {
    const { tx, userId, testMeta, attempt, finalStatus, recordHistory } = params;
    const responses = toPlainObject(attempt.responses);
    const markedForReview = toBooleanMap(attempt.marked_for_review);
    const visited = toBooleanMap(attempt.visited);

    const gradingRows = await this.fetchGradingQuestions(tx, testMeta.id);
    const {
      totalScore,
      maxScore,
      breakdown,
      questionResults,
      attemptedRowsForHistory,
    } = this.gradeAttemptQuestions(gradingRows, responses);

    const updateRes = await tx.query<{ submitted_at: Date | string }>(
      `UPDATE public.mock_test_attempts
       SET status = $1::public.mock_test_attempt_status,
           submitted_at = COALESCE(submitted_at, now()),
           total_score = $2,
           max_score = $3,
           score_breakdown = $4::jsonb,
           updated_at = now()
       WHERE id = $5 AND user_id = $6
       RETURNING submitted_at`,
      [finalStatus, totalScore, maxScore, JSON.stringify(breakdown), attempt.id, userId],
    );

    const submittedAt = updateRes.rows[0]?.submitted_at ?? attempt.db_now;

    if (recordHistory && attemptedRowsForHistory.length > 0) {
      for (const item of attemptedRowsForHistory) {
        await tx.query(
          `INSERT INTO public.student_answers (
             user_id,
             question_id,
             selected_answer,
             is_correct,
             marks_awarded,
             time_spent_seconds,
             mode
           ) VALUES ($1, $2, $3::jsonb, $4, $5, 0, 'test_session'::public.answer_mode)`,
          [
            userId,
            item.question_id,
            JSON.stringify(item.selected_answer),
            item.is_correct,
            item.marks_awarded,
          ],
        );
      }
      this.statsRefreshJob?.enqueueRefresh();
    }

    return SubmitMockTestResponseSchema.parse({
      test: mapTestMeta(testMeta),
      attempt: {
        id: attempt.id,
        mock_test_id: attempt.mock_test_id,
        status: finalStatus,
        started_at: toIso(attempt.started_at),
        expires_at: toIso(attempt.expires_at),
        submitted_at: toIso(submittedAt),
        total_score: totalScore,
        max_score: maxScore,
        responses,
        marked_for_review: markedForReview,
        visited,
      },
      score_breakdown: breakdown,
      questions: questionResults,
    });
  }

  async listMockTests(userId: string | null): Promise<ListMockTestsResponse> {
    const testsRes = await this.db.query<MockTestRow>(
      `SELECT id, title, description, duration_minutes, total_marks
       FROM public.mock_tests
       WHERE is_published = true
       ORDER BY created_at DESC, id DESC`,
    );

    const testIds = testsRes.rows.map((r) => r.id);
    const countsRes =
      testIds.length > 0
        ? await this.db.query<SectionCountRow>(
            `SELECT mtq.mock_test_id, mtq.section, COUNT(*)::int AS question_count
             FROM public.mock_test_questions mtq
             JOIN public.questions q
               ON q.id = mtq.question_id
              AND q.status = 'published'
             WHERE mtq.mock_test_id = ANY($1::uuid[])
             GROUP BY mtq.mock_test_id, mtq.section`,
            [testIds],
          )
        : { rows: [] as SectionCountRow[] };

    const sectionCountsByTest = new Map<
      string,
      { Physics: number; Chemistry: number; Mathematics: number }
    >();
    for (const row of countsRes.rows) {
      const existing = sectionCountsByTest.get(row.mock_test_id) ?? {
        Physics: 0,
        Chemistry: 0,
        Mathematics: 0,
      };
      existing[row.section] = Number(row.question_count);
      sectionCountsByTest.set(row.mock_test_id, existing);
    }

    const attemptByTest = new Map<string, AttemptSummaryRow>();
    if (userId && testIds.length > 0) {
      const attempts = await this.withBffUser(userId, async (tx) => {
        const res = await tx.query<AttemptSummaryRow>(
          `SELECT DISTINCT ON (mock_test_id)
             id,
             mock_test_id,
             status::text AS status,
             started_at,
             expires_at,
             submitted_at,
             total_score,
             max_score
           FROM public.mock_test_attempts
           WHERE user_id = $1
             AND mock_test_id = ANY($2::uuid[])
           ORDER BY mock_test_id, started_at DESC`,
          [userId, testIds],
        );
        return res.rows;
      });
      for (const row of attempts) {
        attemptByTest.set(row.mock_test_id, row);
      }
    }

    const tests: MockTestSummary[] = testsRes.rows.map((row) => {
      const counts = sectionCountsByTest.get(row.id) ?? {
        Physics: 0,
        Chemistry: 0,
        Mathematics: 0,
      };
      const questionCount = counts.Physics + counts.Chemistry + counts.Mathematics;
      const latest = attemptByTest.get(row.id) ?? null;

      return {
        id: row.id,
        title: row.title,
        description: row.description ?? null,
        duration_minutes: Number(row.duration_minutes),
        total_marks: Number(row.total_marks),
        question_count: questionCount,
        section_counts: counts,
        latest_attempt: latest
          ? {
              id: latest.id,
              status: latest.status,
              started_at: toIso(latest.started_at),
              expires_at: toIso(latest.expires_at),
              submitted_at: latest.submitted_at ? toIso(latest.submitted_at) : null,
              total_score:
                latest.total_score !== null ? Number(latest.total_score) : null,
              max_score: latest.max_score !== null ? Number(latest.max_score) : null,
            }
          : null,
      };
    });

    return ListMockTestsResponseSchema.parse({ tests });
  }

  async startOrResumeAttempt(
    userId: string,
    testId: string,
  ): Promise<StartMockTestResponse> {
    return this.withBffUser(userId, async (tx) => {
      const testMeta = await this.fetchPublishedTestMeta(tx, testId);

      const activeRes = await tx.query<AttemptFullRow>(
        `SELECT
           id,
           mock_test_id,
           user_id,
           started_at,
           expires_at,
           submitted_at,
           responses,
           marked_for_review,
           visited,
           status::text AS status,
           total_score,
           max_score,
           score_breakdown,
           now() AS db_now
         FROM public.mock_test_attempts
         WHERE mock_test_id = $1
           AND user_id = $2
           AND status = 'in_progress'
         LIMIT 1
         FOR UPDATE`,
        [testId, userId],
      );

      let attemptRow = activeRes.rows[0];
      if (attemptRow && toTimestampMs(attemptRow.db_now) >= toTimestampMs(attemptRow.expires_at)) {
        await this.finalizeAttemptInTx({
          tx,
          userId,
          testMeta,
          attempt: attemptRow,
          finalStatus: 'expired',
          recordHistory: false,
        });
        attemptRow = undefined;
      }

      if (!attemptRow) {
        const insertRes = await tx.query<AttemptFullRow>(
          `INSERT INTO public.mock_test_attempts (
             mock_test_id,
             user_id,
             started_at,
             expires_at,
             status
           ) VALUES (
             $1,
             $2,
             now(),
             now() + make_interval(mins => $3),
             'in_progress'::public.mock_test_attempt_status
           )
           RETURNING
             id,
             mock_test_id,
             user_id,
             started_at,
             expires_at,
             submitted_at,
             responses,
             marked_for_review,
             visited,
             status::text AS status,
             total_score,
             max_score,
             score_breakdown,
             now() AS db_now`,
          [testId, userId, Number(testMeta.duration_minutes)],
        );
        attemptRow = insertRes.rows[0];
      }

      if (!attemptRow) {
        throw new Error('Failed to create mock test attempt');
      }

      const questions = await this.fetchAnswerStrippedQuestions(tx, testId);

      return StartMockTestResponseSchema.parse({
        test: mapTestMeta(testMeta),
        attempt: {
          id: attemptRow.id,
          mock_test_id: attemptRow.mock_test_id,
          status: 'in_progress',
          started_at: toIso(attemptRow.started_at),
          expires_at: toIso(attemptRow.expires_at),
          remaining_seconds: computeRemainingSeconds(
            attemptRow.expires_at,
            attemptRow.db_now,
          ),
          responses: toPlainObject(attemptRow.responses),
          marked_for_review: toBooleanMap(attemptRow.marked_for_review),
          visited: toBooleanMap(attemptRow.visited),
        },
        questions,
      });
    });
  }

  async saveAttemptResponse(
    userId: string,
    testId: string,
    attemptId: string,
    input: SaveMockTestResponseRequest,
  ): Promise<SaveMockTestResponseResult> {
    return this.withBffUser(userId, async (tx, commitEarly) => {
      const attemptRes = await tx.query<AttemptFullRow>(
        `SELECT
           id,
           mock_test_id,
           user_id,
           started_at,
           expires_at,
           submitted_at,
           responses,
           marked_for_review,
           visited,
           status::text AS status,
           total_score,
           max_score,
           score_breakdown,
           now() AS db_now
         FROM public.mock_test_attempts
         WHERE id = $1
           AND mock_test_id = $2
           AND user_id = $3
         LIMIT 1
         FOR UPDATE`,
        [attemptId, testId, userId],
      );

      const attempt = attemptRes.rows[0];
      if (!attempt) {
        throw new NotFoundError('Mock test attempt not found', 'ATTEMPT_NOT_FOUND');
      }

      if (attempt.status !== 'in_progress') {
        throw new ConflictError(
          `Mock test attempt is ${attempt.status} and cannot be modified`,
          'ATTEMPT_LOCKED',
        );
      }

      if (toTimestampMs(attempt.db_now) >= toTimestampMs(attempt.expires_at)) {
        await tx.query(
          `UPDATE public.mock_test_attempts
           SET status = 'expired'::public.mock_test_attempt_status,
               updated_at = now()
           WHERE id = $1 AND user_id = $2`,
          [attemptId, userId],
        );
        await commitEarly();
        throw new ConflictError('Mock test time has expired', 'ATTEMPT_EXPIRED');
      }

      const qRes = await tx.query<TestQuestionValidationRow>(
        `SELECT
           mtq.question_id,
           q.question_type::text AS question_type,
           q.options
         FROM public.mock_test_questions mtq
         JOIN public.questions q
           ON q.id = mtq.question_id
          AND q.status = 'published'
         WHERE mtq.mock_test_id = $1
           AND mtq.question_id = $2
         LIMIT 1`,
        [testId, input.question_id],
      );

      const qRow = qRes.rows[0];
      if (!qRow) {
        throw new BadRequestError(
          'Question does not belong to this mock test',
          'INVALID_TEST_QUESTION',
        );
      }

      const questionType = QuestionTypeSchema.parse(qRow.question_type);
      const parsedOptions = QuestionOptionsSchema.parse(qRow.options ?? null);

      const nextResponses = toPlainObject(attempt.responses);
      if (input.response !== undefined) {
        const normalized = normalizePartialResponseForSave(
          questionType,
          parsedOptions,
          input.response,
        );
        if (normalized === null) {
          delete nextResponses[input.question_id];
        } else {
          nextResponses[input.question_id] = normalized;
        }
      }

      const nextMarked = toBooleanMap(attempt.marked_for_review);
      if (input.marked_for_review === true) {
        nextMarked[input.question_id] = true;
      } else if (input.marked_for_review === false) {
        delete nextMarked[input.question_id];
      }

      const nextVisited = toBooleanMap(attempt.visited);
      if (
        input.visited === true ||
        input.response !== undefined ||
        input.marked_for_review !== undefined
      ) {
        nextVisited[input.question_id] = true;
      } else if (input.visited === false) {
        delete nextVisited[input.question_id];
      }

      await tx.query(
        `UPDATE public.mock_test_attempts
         SET responses = $1::jsonb,
             marked_for_review = $2::jsonb,
             visited = $3::jsonb,
             updated_at = now()
         WHERE id = $4 AND user_id = $5`,
        [
          JSON.stringify(nextResponses),
          JSON.stringify(nextMarked),
          JSON.stringify(nextVisited),
          attemptId,
          userId,
        ],
      );

      return SaveMockTestResponseResultSchema.parse({
        attempt_id: attemptId,
        status: 'in_progress',
        remaining_seconds: computeRemainingSeconds(attempt.expires_at, attempt.db_now),
        responses: nextResponses,
        marked_for_review: nextMarked,
        visited: nextVisited,
      });
    });
  }

  async submitAttempt(
    userId: string,
    testId: string,
    attemptId: string,
  ): Promise<SubmitMockTestResponse> {
    return this.withBffUser(userId, async (tx) => {
      const testMeta = await this.fetchPublishedTestMeta(tx, testId);

      const attemptRes = await tx.query<AttemptFullRow>(
        `SELECT
           id,
           mock_test_id,
           user_id,
           started_at,
           expires_at,
           submitted_at,
           responses,
           marked_for_review,
           visited,
           status::text AS status,
           total_score,
           max_score,
           score_breakdown,
           now() AS db_now
         FROM public.mock_test_attempts
         WHERE id = $1
           AND mock_test_id = $2
           AND user_id = $3
         LIMIT 1
         FOR UPDATE`,
        [attemptId, testId, userId],
      );

      const attempt = attemptRes.rows[0];
      if (!attempt) {
        throw new NotFoundError('Mock test attempt not found', 'ATTEMPT_NOT_FOUND');
      }

      if (
        attempt.status === 'submitted' ||
        (attempt.submitted_at !== null && attempt.score_breakdown !== null)
      ) {
        throw new ConflictError(
          'Mock test attempt has already been submitted',
          'ATTEMPT_LOCKED',
        );
      }

      const finalStatus: 'submitted' | 'expired' =
        attempt.status === 'expired' ||
        toTimestampMs(attempt.db_now) > toTimestampMs(attempt.expires_at)
          ? 'expired'
          : 'submitted';

      return this.finalizeAttemptInTx({
        tx,
        userId,
        testMeta,
        attempt,
        finalStatus,
        recordHistory: true,
      });
    });
  }

  async getAttemptDetail(
    userId: string,
    testId: string,
    attemptId: string,
  ): Promise<MockTestAttemptDetailResponse> {
    return this.withBffUser(userId, async (tx) => {
      const testMeta = await this.fetchPublishedTestMeta(tx, testId);

      const attemptRes = await tx.query<AttemptFullRow>(
        `SELECT
           id,
           mock_test_id,
           user_id,
           started_at,
           expires_at,
           submitted_at,
           responses,
           marked_for_review,
           visited,
           status::text AS status,
           total_score,
           max_score,
           score_breakdown,
           now() AS db_now
         FROM public.mock_test_attempts
         WHERE id = $1
           AND mock_test_id = $2
           AND user_id = $3
         LIMIT 1
         FOR UPDATE`,
        [attemptId, testId, userId],
      );

      const attempt = attemptRes.rows[0];
      if (!attempt) {
        throw new NotFoundError('Mock test attempt not found', 'ATTEMPT_NOT_FOUND');
      }

      if (
        attempt.status === 'in_progress' &&
        toTimestampMs(attempt.db_now) < toTimestampMs(attempt.expires_at)
      ) {
        const questions = await this.fetchAnswerStrippedQuestions(tx, testId);
        return MockTestAttemptDetailResponseSchema.parse({
          test: mapTestMeta(testMeta),
          attempt: {
            id: attempt.id,
            mock_test_id: attempt.mock_test_id,
            status: 'in_progress',
            started_at: toIso(attempt.started_at),
            expires_at: toIso(attempt.expires_at),
            remaining_seconds: computeRemainingSeconds(attempt.expires_at, attempt.db_now),
            responses: toPlainObject(attempt.responses),
            marked_for_review: toBooleanMap(attempt.marked_for_review),
            visited: toBooleanMap(attempt.visited),
          },
          questions,
        });
      }

      if (attempt.score_breakdown && attempt.submitted_at) {
        const gradingRows = await this.fetchGradingQuestions(tx, testId);
        const { questionResults } = this.gradeAttemptQuestions(
          gradingRows,
          toPlainObject(attempt.responses),
        );
        const breakdown = MockTestScoreBreakdownSchema.parse(attempt.score_breakdown);

        return MockTestAttemptDetailResponseSchema.parse({
          test: mapTestMeta(testMeta),
          attempt: {
            id: attempt.id,
            mock_test_id: attempt.mock_test_id,
            status: attempt.status === 'expired' ? 'expired' : 'submitted',
            started_at: toIso(attempt.started_at),
            expires_at: toIso(attempt.expires_at),
            submitted_at: toIso(attempt.submitted_at),
            total_score:
              attempt.total_score !== null ? Number(attempt.total_score) : breakdown.total_score,
            max_score:
              attempt.max_score !== null ? Number(attempt.max_score) : breakdown.max_score,
            responses: toPlainObject(attempt.responses),
            marked_for_review: toBooleanMap(attempt.marked_for_review),
            visited: toBooleanMap(attempt.visited),
          },
          score_breakdown: breakdown,
          questions: questionResults,
        });
      }

      return this.finalizeAttemptInTx({
        tx,
        userId,
        testMeta,
        attempt,
        finalStatus: 'expired',
        recordHistory: false,
      });
    });
  }
}
