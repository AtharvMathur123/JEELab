import {
  AUTO_QUARANTINE_FLAG_THRESHOLD,
  CreateFlagResponseSchema,
  QuestionStatusSchema,
  type CreateFlagRequest,
  type CreateFlagResponse,
  type FlagStatus,
  type QuestionStatus,
} from '@jeelab/shared';
import type { SqlQueryable } from '../db/pool.js';
import { ConflictError, NotFoundError } from '../plugins/error-handler.js';

interface InsertedFlagRow {
  id: string;
  question_id: string;
  flag_status: FlagStatus;
}

interface PostFlagStatusRow {
  visible_question_status: string | null;
  active_flag_count: number | string;
}

function isPgUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

/**
 * Persists student quality flags into `public.question_flags` and surfaces
 * the Phase 1 trigger-enforced auto-quarantine state (`>= 2` active flags).
 */
export class FlagService {
  private readonly db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.db = db;
  }

  async createFlag(
    userId: string,
    questionId: string,
    input: CreateFlagRequest,
  ): Promise<CreateFlagResponse> {
    const publishedRes = await this.db.query<{ id: string }>(
      `SELECT id
       FROM public.questions
       WHERE id = $1 AND status = 'published'
       LIMIT 1`,
      [questionId],
    );

    if (!publishedRes.rows[0]) {
      throw new NotFoundError('Published question not found', 'QUESTION_NOT_FOUND');
    }

    const details =
      input.details && input.details.trim().length > 0 ? input.details.trim() : null;

    let insertedFlag: InsertedFlagRow | undefined;
    try {
      const insertRes = await this.db.query<InsertedFlagRow>(
        `INSERT INTO public.question_flags (
           question_id,
           user_id,
           reason,
           details
         ) VALUES (
           $1,
           $2,
           $3::public.flag_reason,
           $4
         )
         RETURNING id, question_id, status::text AS flag_status`,
        [questionId, userId, input.reason, details],
      );
      insertedFlag = insertRes.rows[0];
    } catch (error: unknown) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictError(
          'You already have an active flag on this question',
          'DUPLICATE_ACTIVE_FLAG',
        );
      }
      throw error;
    }

    if (!insertedFlag) {
      throw new Error('Failed to create question flag');
    }

    // Under jeelab_bff RLS (`status = 'published'`), a newly auto-quarantined question
    // becomes invisible to SELECT on `public.questions`; verify together with active flag count.
    const statusRes = await this.db.query<PostFlagStatusRow>(
      `SELECT
         (SELECT q.status::text FROM public.questions q WHERE q.id = $1 LIMIT 1) AS visible_question_status,
         (
           SELECT COUNT(*)::int
           FROM public.question_flags qf
           WHERE qf.question_id = $1
             AND qf.status IN ('open', 'investigating')
         ) AS active_flag_count`,
      [questionId],
    );

    const statusRow = statusRes.rows[0];
    const visibleQuestionStatus = statusRow?.visible_question_status ?? null;
    const activeFlagCount = Number(statusRow?.active_flag_count ?? 0);

    const autoQuarantined =
      visibleQuestionStatus === 'quarantined' ||
      (visibleQuestionStatus === null && activeFlagCount >= AUTO_QUARANTINE_FLAG_THRESHOLD);

    const questionStatus: QuestionStatus =
      visibleQuestionStatus !== null
        ? QuestionStatusSchema.parse(visibleQuestionStatus)
        : 'quarantined';

    return CreateFlagResponseSchema.parse({
      flag_id: insertedFlag.id,
      question_id: insertedFlag.question_id,
      flag_status: insertedFlag.flag_status,
      question_status: questionStatus,
      auto_quarantined: autoQuarantined,
    });
  }
}
