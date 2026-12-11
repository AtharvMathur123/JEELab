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
       '"A"'::jsonb,
       'multi_correct',
       'Derived analytically.',
       'sympy',
       'Physics',
       'physics',
       'Mechanics'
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
        ARRAY['Point mass approximation applies'],
        ARRAY['Inertial reference frame assumed'],
        '{"agreement":"unanimous"}'::jsonb),
       ($1, 'pyq_similarity', true, NULL, NULL, '{"max_similarity":0.25}'::jsonb),
       ($1, 'syllabus_check', true, NULL, NULL, '{"in_syllabus":true}'::jsonb)`,
    [questionId],
  );

  await pool.query(
    `UPDATE public.questions
     SET status = 'auto_validated',
         verification_script = 'import sympy as sp\nans = sp.Integer(4)',
         verification_output = '{"ans":4}'::jsonb,
         distractors_verified = true,
         solver_a_model = 'gemini-2.5-pro',
         solver_b_model = 'gemini-2.5-flash',
         solver_agreement_type = 'unanimous',
         syllabus_verified = true,
         quality_score = 9.0,
         pyq_similarity_score = 0.2500
     WHERE id = $1`,
    [questionId],
  );

  await pool.query(`UPDATE public.questions SET status = 'published' WHERE id = $1`, [
    questionId,
  ]);

  return questionId;
}

describe('Phase 1 user_stats Materialized View & Concurrent Refresh', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('creates unique index idx_user_stats_user_id on user_stats(user_id)', async () => {
    const res = await pool.query<{ indexdef: string }>(
      `SELECT indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'user_stats'
         AND indexname = 'idx_user_stats_user_id'`,
    );

    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]!.indexdef).toContain('UNIQUE INDEX');
    expect(res.rows[0]!.indexdef).toContain('(user_id)');
  });

  it('computes XP, accuracy_pct, DENSE_RANK global_rank, and refreshes concurrently via refresh_user_stats()', async () => {
    const userIds: string[] = [];
    const questionIds: string[] = [];
    const suffix = randomUUID().slice(0, 8);

    try {
      const insertUser = async (name: string): Promise<string> => {
        const res = await pool.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash, display_name)
           VALUES ($1, 'hash', $2)
           RETURNING id`,
          [`stats-${name.toLowerCase()}-${suffix}@example.com`, name],
        );
        return res.rows[0]!.id;
      };

      const alice = await insertUser('Alice');
      const bob = await insertUser('Bob');
      const carol = await insertUser('Carol');
      const dave = await insertUser('Dave');
      const eve = await insertUser('Eve');
      userIds.push(alice, bob, carol, dave, eve);

      const q1 = await createPublishedQuestion(pool, 'Stats Q1');
      const q2 = await createPublishedQuestion(pool, 'Stats Q2');
      const q3 = await createPublishedQuestion(pool, 'Stats Q3');
      questionIds.push(q1, q2, q3);

      // Alice: 2/2 correct (+4, +4 => xp=8.00, accuracy=100.00) -> rank 1
      await pool.query(
        `INSERT INTO public.student_answers
           (user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode)
         VALUES
           ($1, $2, '["A"]'::jsonb, true, 4.00, 45, 'practice'),
           ($1, $3, '["A"]'::jsonb, true, 4.00, 60, 'test_session')`,
        [alice, q1, q2],
      );

      // Bob: 1/2 correct (+4, -2 => xp=2.00, accuracy=50.00) -> rank 2 (tied XP with Carol, lower accuracy!)
      await pool.query(
        `INSERT INTO public.student_answers
           (user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode)
         VALUES
           ($1, $2, '["A"]'::jsonb, true, 4.00, 50, 'practice'),
           ($1, $3, '["B"]'::jsonb, false, -2.00, 30, 'practice')`,
        [bob, q1, q2],
      );

      // Carol: 2/3 correct (+1, +1, 0 => xp=2.00, accuracy=66.67) -> rank 2 beats Bob's accuracy, wait:
      // Actually Carol xp=2.00, acc=66.67 beats Bob xp=2.00, acc=50.00 -> Carol is rank 2, Bob is rank 3!
      // Dave: 2/3 correct (+1, +1, 0 => xp=2.00, accuracy=66.67) -> tied with Carol at rank 2 (DENSE_RANK -> Bob is rank 3!)
      await pool.query(
        `INSERT INTO public.student_answers
           (user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode)
         VALUES
           ($1, $2, '["A"]'::jsonb, true, 1.00, 40, 'practice'),
           ($1, $3, '["A"]'::jsonb, true, 1.00, 40, 'practice'),
           ($1, $4, '["C"]'::jsonb, false, 0.00, 40, 'practice'),
           ($5, $2, '["A"]'::jsonb, true, 1.00, 35, 'test_session'),
           ($5, $3, '["A"]'::jsonb, true, 1.00, 35, 'test_session'),
           ($5, $4, '["D"]'::jsonb, false, 0.00, 35, 'test_session')`,
        [carol, q1, q2, q3, dave],
      );

      // Eve: 0/1 correct (-2 => floored at xp=0.00, accuracy=0.00) -> rank 4
      await pool.query(
        `INSERT INTO public.student_answers
           (user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode)
         VALUES
           ($1, $2, '["B"]'::jsonb, false, -2.00, 20, 'practice')`,
        [eve, q1],
      );

      // Refresh concurrently using helper RPC
      await pool.query(`SELECT public.refresh_user_stats()`);

      const statsRes = await pool.query<{
        user_id: string;
        display_name: string;
        total_solved: number;
        correct_count: number;
        xp: string;
        accuracy_pct: string;
        global_rank: number;
      }>(
        `SELECT user_id, display_name, total_solved, correct_count, xp::text, accuracy_pct::text, global_rank
         FROM public.user_stats
         WHERE user_id = ANY($1::uuid[])
         ORDER BY global_rank ASC, display_name ASC`,
        [userIds],
      );

      expect(statsRes.rows).toEqual([
        {
          user_id: alice,
          display_name: 'Alice',
          total_solved: 2,
          correct_count: 2,
          xp: '8.00',
          accuracy_pct: '100.00',
          global_rank: 1,
        },
        {
          user_id: carol,
          display_name: 'Carol',
          total_solved: 3,
          correct_count: 2,
          xp: '2.00',
          accuracy_pct: '66.67',
          global_rank: 2,
        },
        {
          user_id: dave,
          display_name: 'Dave',
          total_solved: 3,
          correct_count: 2,
          xp: '2.00',
          accuracy_pct: '66.67',
          global_rank: 2,
        },
        {
          user_id: bob,
          display_name: 'Bob',
          total_solved: 2,
          correct_count: 1,
          xp: '2.00',
          accuracy_pct: '50.00',
          global_rank: 3,
        },
        {
          user_id: eve,
          display_name: 'Eve',
          total_solved: 1,
          correct_count: 0,
          xp: '0.00',
          accuracy_pct: '0.00',
          global_rank: 4,
        },
      ]);

      // Add a new user with 0 answers + give Eve a +4.00 answer and refresh concurrently again
      const frank = await insertUser('Frank');
      userIds.push(frank);

      await pool.query(
        `INSERT INTO public.student_answers
           (user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode)
         VALUES ($1, $2, '["A"]'::jsonb, true, 4.00, 25, 'practice')`,
        [eve, q2],
      );

      // Direct REFRESH MATERIALIZED VIEW CONCURRENTLY also works without blocking
      await pool.query(`REFRESH MATERIALIZED VIEW CONCURRENTLY public.user_stats`);

      const updatedRes = await pool.query<{
        user_id: string;
        total_solved: number;
        correct_count: number;
        xp: string;
        accuracy_pct: string;
        global_rank: number;
      }>(
        `SELECT user_id, total_solved, correct_count, xp::text, accuracy_pct::text, global_rank
         FROM public.user_stats
         WHERE user_id IN ($1, $2)
         ORDER BY global_rank ASC`,
        [eve, frank],
      );

      // Eve now has (-2 + 4 = +2.00 XP, 1/2 = 50.00% -> ties Bob at rank 3!)
      // Frank has 0 solved, 0.00 XP, 0.00% -> rank 4
      expect(updatedRes.rows).toEqual([
        {
          user_id: eve,
          total_solved: 2,
          correct_count: 1,
          xp: '2.00',
          accuracy_pct: '50.00',
          global_rank: 3,
        },
        {
          user_id: frank,
          total_solved: 0,
          correct_count: 0,
          xp: '0.00',
          accuracy_pct: '0.00',
          global_rank: 4,
        },
      ]);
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
      await pool.query(`SELECT public.refresh_user_stats()`);
    }
  });
});
