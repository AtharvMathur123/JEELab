import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createTestPool } from './helpers/db.js';

async function createPublishedQuestion(pool: Pool, statement: string): Promise<string> {
  const ins = await pool.query<{ id: string }>(
    `INSERT INTO public.questions (
       statement,
       options,
       correct_answer,
       question_type,
       solution,
       verification_route,
       subject,
       sub_branch,
       chapter
     ) VALUES (
       $1,
       '["A","B","C","D"]'::jsonb,
       '"B"'::jsonb,
       'single_choice',
       'Derived analytically.',
       'sympy',
       'Mathematics',
       'math',
       'Complex Numbers'
     )
     RETURNING id`,
    [statement],
  );
  const questionId = ins.rows[0]!.id;

  await pool.query(
    `INSERT INTO public.validation_gate_logs (
       question_id, gate_name, passed, solver_a_assumptions, solver_b_assumptions, details
     ) VALUES
       ($1, 'subject_verifier', true, NULL, NULL, '{"route":"sympy"}'::jsonb),
       ($1, 'dual_solver', true,
        ARRAY['z lies on unit circle |z| = 1'],
        ARRAY['Argument principal branch in (-pi, pi]'],
        '{"agreement":"unanimous"}'::jsonb),
       ($1, 'pyq_similarity', true, NULL, NULL, '{"max_similarity":0.31}'::jsonb),
       ($1, 'syllabus_check', true, NULL, NULL, '{"in_syllabus":true}'::jsonb)`,
    [questionId],
  );

  await pool.query(
    `UPDATE public.questions
     SET status = 'auto_validated',
         verification_script = 'import sympy as sp\nans = sp.Integer(2)',
         verification_output = '{"ans":2}'::jsonb,
         distractors_verified = true,
         solver_a_model = 'gemini-2.5-pro',
         solver_b_model = 'gemini-2.5-flash',
         solver_agreement_type = 'unanimous',
         syllabus_verified = true,
         quality_score = 9.0,
         pyq_similarity_score = 0.3100
     WHERE id = $1`,
    [questionId],
  );

  await pool.query(`UPDATE public.questions SET status = 'published' WHERE id = $1`, [
    questionId,
  ]);

  return questionId;
}

describe('Phase 1 Auto-Quarantine Triggers on question_flags', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('auto-quarantines a published question immediately when active flags reach 2 and logs the transition', async () => {
    const questionIds: string[] = [];
    const userIds: string[] = [];
    const suffix = randomUUID().slice(0, 8);

    try {
      for (const label of ['a', 'b']) {
        const userRes = await pool.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash, display_name)
           VALUES ($1, 'hash', $2)
           RETURNING id`,
          [`quarantine-${label}-${suffix}@example.com`, `Student ${label}`],
        );
        userIds.push(userRes.rows[0]!.id);
      }

      const questionId = await createPublishedQuestion(
        pool,
        'Published question for 2-flag quarantine test',
      );
      questionIds.push(questionId);

      // Flag 1 ('open'): question must remain published
      const flag1 = await pool.query<{ id: string; updated_at: Date }>(
        `INSERT INTO public.question_flags (
           question_id, user_id, reason, details, updated_at
         ) VALUES ($1, $2, 'wrong_answer', 'Sign error in denominator', now() - interval '5 minutes')
         RETURNING id, updated_at`,
        [questionId, userIds[0]!],
      );

      const afterFirstFlag = await pool.query<{ status: string }>(
        `SELECT status::text FROM public.questions WHERE id = $1`,
        [questionId],
      );
      expect(afterFirstFlag.rows[0]!.status).toBe('published');

      // Moving Flag 1 from 'open' to 'investigating' bumps updated_at and still keeps status = published (count = 1)
      const flag1Updated = await pool.query<{ updated_at: Date }>(
        `UPDATE public.question_flags
         SET status = 'investigating'
         WHERE id = $1
         RETURNING updated_at`,
        [flag1.rows[0]!.id],
      );
      expect(flag1Updated.rows[0]!.updated_at.getTime()).toBeGreaterThan(
        flag1.rows[0]!.updated_at.getTime(),
      );

      const afterInvestigating = await pool.query<{ status: string }>(
        `SELECT status::text FROM public.questions WHERE id = $1`,
        [questionId],
      );
      expect(afterInvestigating.rows[0]!.status).toBe('published');

      // Flag 2 ('open') by second student reaches active count = 2 -> immediate quarantine
      await pool.query(
        `INSERT INTO public.question_flags (question_id, user_id, reason, details)
         VALUES ($1, $2, 'ambiguous', 'Branch cut not specified')`,
        [questionId, userIds[1]!],
      );

      const afterSecondFlag = await pool.query<{ status: string }>(
        `SELECT status::text FROM public.questions WHERE id = $1`,
        [questionId],
      );
      expect(afterSecondFlag.rows[0]!.status).toBe('quarantined');

      const transitions = await pool.query<{
        from_status: string | null;
        to_status: string;
        reason: string;
      }>(
        `SELECT from_status::text, to_status::text, reason
         FROM public.question_status_transitions
         WHERE question_id = $1
         ORDER BY created_at ASC, id ASC`,
        [questionId],
      );
      expect(transitions.rows).toHaveLength(4);
      expect(transitions.rows[3]).toMatchObject({
        from_status: 'published',
        to_status: 'quarantined',
      });
      expect(transitions.rows[3]!.reason).toMatch(/auto-quarantined: 2 active flags/i);
    } finally {
      if (questionIds.length > 0) {
        await pool.query(`DELETE FROM public.questions WHERE id = ANY($1::uuid[])`, [
          questionIds,
        ]);
      }
      if (userIds.length > 0) {
        await pool.query(`DELETE FROM public.app_users WHERE id = ANY($1::uuid[])`, [
          userIds,
        ]);
      }
    }
  });

  it('ignores non-active flags until an UPDATE moves a second flag into open/investigating', async () => {
    const questionIds: string[] = [];
    const userIds: string[] = [];
    const suffix = randomUUID().slice(0, 8);

    try {
      for (const label of ['x', 'y', 'z']) {
        const userRes = await pool.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash)
           VALUES ($1, 'hash') RETURNING id`,
          [`inactive-flag-${label}-${suffix}@example.com`],
        );
        userIds.push(userRes.rows[0]!.id);
      }

      const questionId = await createPublishedQuestion(
        pool,
        'Published question with dismissed and resolved flags',
      );
      questionIds.push(questionId);

      // 1 active ('open') + 2 non-active ('dismissed', 'resolved') must keep question published
      await pool.query(
        `INSERT INTO public.question_flags (question_id, user_id, reason, status)
         VALUES ($1, $2, 'typo', 'open')`,
        [questionId, userIds[0]!],
      );
      const dismissedFlag = await pool.query<{ id: string }>(
        `INSERT INTO public.question_flags (question_id, user_id, reason, status)
         VALUES ($1, $2, 'diagram_error', 'dismissed')
         RETURNING id`,
        [questionId, userIds[1]!],
      );
      await pool.query(
        `INSERT INTO public.question_flags (question_id, user_id, reason, status)
         VALUES ($1, $2, 'wrong_answer', 'resolved')`,
        [questionId, userIds[2]!],
      );

      const beforeReopen = await pool.query<{ status: string }>(
        `SELECT status::text FROM public.questions WHERE id = $1`,
        [questionId],
      );
      expect(beforeReopen.rows[0]!.status).toBe('published');

      // Re-opening dismissed flag via UPDATE -> AFTER UPDATE trigger sees 2 active flags -> quarantines
      await pool.query(
        `UPDATE public.question_flags SET status = 'investigating' WHERE id = $1`,
        [dismissedFlag.rows[0]!.id],
      );

      const afterReopen = await pool.query<{ status: string }>(
        `SELECT status::text FROM public.questions WHERE id = $1`,
        [questionId],
      );
      expect(afterReopen.rows[0]!.status).toBe('quarantined');
    } finally {
      if (questionIds.length > 0) {
        await pool.query(`DELETE FROM public.questions WHERE id = ANY($1::uuid[])`, [
          questionIds,
        ]);
      }
      if (userIds.length > 0) {
        await pool.query(`DELETE FROM public.app_users WHERE id = ANY($1::uuid[])`, [
          userIds,
        ]);
      }
    }
  });

  it('does not quarantine or error when 2+ active flags are attached to non-published questions', async () => {
    const questionIds: string[] = [];
    const userIds: string[] = [];
    const suffix = randomUUID().slice(0, 8);

    try {
      for (const label of ['m', 'n']) {
        const userRes = await pool.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash)
           VALUES ($1, 'hash') RETURNING id`,
          [`draft-flagger-${label}-${suffix}@example.com`],
        );
        userIds.push(userRes.rows[0]!.id);
      }

      const draftRes = await pool.query<{ id: string }>(
        `INSERT INTO public.questions (
           statement, question_type, verification_route, subject, sub_branch, chapter
         ) VALUES ('Draft question flagged twice', 'numerical', 'sympy', 'Math', 'math', 'Vectors')
         RETURNING id`,
      );
      const draftId = draftRes.rows[0]!.id;
      questionIds.push(draftId);

      await pool.query(
        `INSERT INTO public.question_flags (question_id, user_id, reason)
         VALUES ($1, $2, 'typo'), ($1, $3, 'ambiguous')`,
        [draftId, userIds[0]!, userIds[1]!],
      );

      const qAfter = await pool.query<{ status: string }>(
        `SELECT status::text FROM public.questions WHERE id = $1`,
        [draftId],
      );
      expect(qAfter.rows[0]!.status).toBe('draft');
    } finally {
      if (questionIds.length > 0) {
        await pool.query(`DELETE FROM public.questions WHERE id = ANY($1::uuid[])`, [
          questionIds,
        ]);
      }
      if (userIds.length > 0) {
        await pool.query(`DELETE FROM public.app_users WHERE id = ANY($1::uuid[])`, [
          userIds,
        ]);
      }
    }
  });
});
