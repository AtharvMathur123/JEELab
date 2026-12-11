import {
  PaginatedQuestionsResponseSchema,
  PublicQuestionDetailSchema,
  PublicQuestionSummarySchema,
  QuestionOptionsSchema,
  QuestionSolutionResponseSchema,
  type PaginatedQuestionsResponse,
  type PublicQuestionDetail,
  type PublicQuestionSummary,
  type QuestionListQuery,
  type QuestionOptionItem,
  type QuestionOptions,
  type QuestionSolutionResponse,
} from '@jeelab/shared';
import type { SqlQueryable } from '../db/pool.js';
import { NotFoundError } from '../plugins/error-handler.js';

interface QuestionSummaryRow {
  id: string;
  statement: string;
  question_type: PublicQuestionSummary['question_type'];
  subject: PublicQuestionSummary['subject'];
  sub_branch: PublicQuestionSummary['sub_branch'];
  chapter: string;
  topic: string | null;
  difficulty: PublicQuestionSummary['difficulty'];
  estimated_solve_time: number | null;
  has_diagram: boolean;
  status: 'published';
  created_at: Date | string;
}

interface QuestionDetailRow extends QuestionSummaryRow {
  options: unknown;
  numerical_tolerance: unknown;
  diagram_source: string | null;
  diagram_url: string | null;
}

interface QuestionSolutionRow {
  question_id: string;
  correct_answer: unknown;
  numerical_tolerance: unknown;
  solution: string;
  solution_steps: unknown;
  options: unknown;
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function escapeSqlLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

function stripOptionItemsMisconceptions(
  items: readonly QuestionOptionItem[],
): QuestionOptionItem[] {
  return items.map(({ key, text }) => ({ key, text }));
}

export function stripOptionMisconceptions(options: QuestionOptions): QuestionOptions {
  if (options === null) {
    return null;
  }

  if (Array.isArray(options)) {
    return stripOptionItemsMisconceptions(options);
  }

  if ('list_i' in options) {
    return {
      list_i: options.list_i,
      list_ii: options.list_ii,
      ...(options.choices
        ? { choices: stripOptionItemsMisconceptions(options.choices) }
        : {}),
    };
  }

  return {
    stem: options.stem,
    sub_questions: options.sub_questions.map((subQuestion) => ({
      ...subQuestion,
      ...(subQuestion.options
        ? { options: stripOptionItemsMisconceptions(subQuestion.options) }
        : {}),
    })),
  };
}

function mapSummaryRow(row: QuestionSummaryRow): PublicQuestionSummary {
  return PublicQuestionSummarySchema.parse({
    id: row.id,
    statement: row.statement,
    question_type: row.question_type,
    subject: row.subject,
    sub_branch: row.sub_branch,
    chapter: row.chapter,
    topic: row.topic,
    difficulty: row.difficulty,
    estimated_solve_time: row.estimated_solve_time,
    has_diagram: Boolean(row.has_diagram),
    status: row.status,
    created_at: toIsoTimestamp(row.created_at),
  });
}

export class QuestionService {
  private readonly db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.db = db;
  }

  async listPublishedQuestions(
    query: QuestionListQuery,
  ): Promise<PaginatedQuestionsResponse> {
    const conditions: string[] = [`status = 'published'`];
    const params: unknown[] = [];

    if (query.subject) {
      params.push(query.subject);
      conditions.push(`subject = $${params.length}`);
    }

    if (query.sub_branch) {
      params.push(query.sub_branch);
      conditions.push(`sub_branch = $${params.length}::public.sub_branch`);
    }

    if (query.chapter) {
      params.push(query.chapter);
      conditions.push(`lower(chapter) = lower($${params.length})`);
    }

    if (query.difficulty) {
      params.push(query.difficulty);
      conditions.push(`difficulty = $${params.length}`);
    }

    if (query.question_type) {
      params.push(query.question_type);
      conditions.push(`question_type = $${params.length}::public.question_type`);
    }

    if (query.q) {
      params.push(`%${escapeSqlLikePattern(query.q)}%`);
      const pIdx = params.length;
      conditions.push(
        `(statement ILIKE $${pIdx} ESCAPE '\\' OR chapter ILIKE $${pIdx} ESCAPE '\\' OR COALESCE(topic, '') ILIKE $${pIdx} ESCAPE '\\')`,
      );
    }

    const whereClause = conditions.join(' AND ');
    const countRes = await this.db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM public.questions
       WHERE ${whereClause}`,
      params,
    );
    const total = countRes.rows[0]?.total ?? 0;

    const offset = (query.page - 1) * query.limit;
    const itemParams = [...params, query.limit, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const rowsRes = await this.db.query<QuestionSummaryRow>(
      `SELECT
         id,
         statement,
         question_type::text AS question_type,
         subject,
         sub_branch::text AS sub_branch,
         chapter,
         topic,
         difficulty,
         estimated_solve_time,
         (
           NULLIF(btrim(COALESCE(diagram_source, '')), '') IS NOT NULL
           OR NULLIF(btrim(COALESCE(diagram_url, '')), '') IS NOT NULL
         ) AS has_diagram,
         status::text AS status,
         created_at
       FROM public.questions
       WHERE ${whereClause}
       ORDER BY created_at DESC, id DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      itemParams,
    );

    const items = rowsRes.rows.map(mapSummaryRow);
    return PaginatedQuestionsResponseSchema.parse({
      items,
      page: query.page,
      limit: query.limit,
      total,
    });
  }

  async getPublishedQuestionById(questionId: string): Promise<PublicQuestionDetail> {
    // Strictly omit correct_answer, solution, and solution_steps from the SQL projection.
    const res = await this.db.query<QuestionDetailRow>(
      `SELECT
         id,
         statement,
         question_type::text AS question_type,
         subject,
         sub_branch::text AS sub_branch,
         chapter,
         topic,
         difficulty,
         estimated_solve_time,
         (
           NULLIF(btrim(COALESCE(diagram_source, '')), '') IS NOT NULL
           OR NULLIF(btrim(COALESCE(diagram_url, '')), '') IS NOT NULL
         ) AS has_diagram,
         status::text AS status,
         created_at,
         options,
         numerical_tolerance,
         diagram_source,
         diagram_url
       FROM public.questions
       WHERE id = $1 AND status = 'published'
       LIMIT 1`,
      [questionId],
    );

    const row = res.rows[0];
    if (!row) {
      throw new NotFoundError('Published question not found', 'QUESTION_NOT_FOUND');
    }

    const parsedOptions = QuestionOptionsSchema.parse(row.options ?? null);
    const sanitizedOptions = stripOptionMisconceptions(parsedOptions);

    return PublicQuestionDetailSchema.parse({
      id: row.id,
      statement: row.statement,
      question_type: row.question_type,
      subject: row.subject,
      sub_branch: row.sub_branch,
      chapter: row.chapter,
      topic: row.topic,
      difficulty: row.difficulty,
      estimated_solve_time: row.estimated_solve_time,
      has_diagram: Boolean(row.has_diagram),
      status: row.status,
      created_at: toIsoTimestamp(row.created_at),
      options: sanitizedOptions,
      numerical_tolerance: row.numerical_tolerance ?? null,
      diagram_source: row.diagram_source ?? null,
      diagram_url: row.diagram_url ?? null,
    });
  }

  async getPublishedQuestionSolution(
    questionId: string,
  ): Promise<QuestionSolutionResponse> {
    const res = await this.db.query<QuestionSolutionRow>(
      `SELECT
         id AS question_id,
         correct_answer,
         numerical_tolerance,
         solution,
         solution_steps,
         options
       FROM public.questions
       WHERE id = $1 AND status = 'published'
       LIMIT 1`,
      [questionId],
    );

    const row = res.rows[0];
    if (!row) {
      throw new NotFoundError('Published question not found', 'QUESTION_NOT_FOUND');
    }

    return QuestionSolutionResponseSchema.parse({
      question_id: row.question_id,
      correct_answer: row.correct_answer,
      numerical_tolerance: row.numerical_tolerance ?? null,
      solution: row.solution,
      solution_steps: Array.isArray(row.solution_steps) ? row.solution_steps : [],
      options: row.options ?? null,
    });
  }
}
