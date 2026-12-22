import {
  PROGRESS_ACTIVITY_DAYS,
  PROGRESS_REDO_LIMIT,
  QuestionCoverageResponseSchema,
  StudentProgressResponseSchema,
  type QuestionCoverageResponse,
  type StudentProgressResponse,
} from '@jeelab/shared';
import type { SqlQueryable } from '../db/pool.js';

/** The student's latest answer to each published question. Expects the user id as $1. */
const LATEST_ANSWERS_CTE = `
  WITH latest AS (
    SELECT DISTINCT ON (sa.question_id)
      sa.question_id,
      sa.is_correct,
      sa.created_at
    FROM public.student_answers sa
    WHERE sa.user_id = $1
    ORDER BY sa.question_id, sa.created_at DESC, sa.id DESC
  )`;

/**
 * Chapter-level progress for the dashboard. XP, rank and accuracy still come from
 * the `public.user_stats` view (StatsService). The queries here only ever read one
 * student's own answers, through idx_student_answers_user_created.
 */
export class ProgressService {
  private readonly db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.db = db;
  }

  async getCoverage(): Promise<QuestionCoverageResponse> {
    const res = await this.db.query<{ total: number }>(
      `SELECT subject, sub_branch, chapter, COUNT(*)::integer AS total
       FROM public.questions
       WHERE status = 'published'
       GROUP BY subject, sub_branch, chapter
       ORDER BY subject, sub_branch, chapter`,
    );
    return QuestionCoverageResponseSchema.parse({
      total: res.rows.reduce((sum, row) => sum + row.total, 0),
      chapters: res.rows,
    });
  }

  async getProgress(userId: string, timeZone: string): Promise<StudentProgressResponse> {
    const [chapters, daily, redo] = await Promise.all([
      this.db.query<{ correct: number; wrong: number }>(
        `${LATEST_ANSWERS_CTE}
         SELECT
           q.sub_branch,
           q.chapter,
           COUNT(*) FILTER (WHERE latest.is_correct)::integer AS correct,
           COUNT(*) FILTER (WHERE NOT latest.is_correct)::integer AS wrong
         FROM latest
         JOIN public.questions q ON q.id = latest.question_id
         WHERE q.status = 'published'
         GROUP BY q.sub_branch, q.chapter
         ORDER BY q.sub_branch, q.chapter`,
        [userId],
      ),
      this.db.query(
        `WITH days AS (
           SELECT (now() AT TIME ZONE $2)::date - back AS day
           FROM generate_series(0, $3::integer - 1) AS back
         ), answered AS (
           SELECT (created_at AT TIME ZONE $2)::date AS day, is_correct
           FROM public.student_answers
           WHERE user_id = $1
             AND created_at >= now() - make_interval(days => $3::integer + 1)
         )
         SELECT
           to_char(days.day, 'YYYY-MM-DD') AS date,
           COUNT(*) FILTER (WHERE answered.is_correct)::integer AS correct,
           COUNT(*) FILTER (WHERE NOT answered.is_correct)::integer AS wrong
         FROM days
         LEFT JOIN answered ON answered.day = days.day
         GROUP BY days.day
         ORDER BY days.day`,
        [userId, timeZone, PROGRESS_ACTIVITY_DAYS],
      ),
      this.db.query(
        `${LATEST_ANSWERS_CTE}
         SELECT q.id AS question_id, q.subject, q.chapter, q.statement
         FROM latest
         JOIN public.questions q ON q.id = latest.question_id
         WHERE q.status = 'published' AND NOT latest.is_correct
         ORDER BY latest.created_at DESC, q.id
         LIMIT $2`,
        [userId, PROGRESS_REDO_LIMIT],
      ),
    ]);

    return StudentProgressResponseSchema.parse({
      correct: chapters.rows.reduce((sum, row) => sum + row.correct, 0),
      wrong: chapters.rows.reduce((sum, row) => sum + row.wrong, 0),
      chapters: chapters.rows,
      daily: daily.rows,
      redo: redo.rows,
    });
  }
}
