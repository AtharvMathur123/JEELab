import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createTestPool } from './helpers/db.js';

const ALL_APP_TABLES = [
  'atomic_concepts',
  'pyq_blueprints',
  'pyq_archive',
  'inorganic_knowledge_base',
  'chapter_pyq_weights',
  'generation_batches',
  'questions',
  'validation_gate_logs',
  'question_status_transitions',
  'validation_disagreements',
  'app_users',
  'student_answers',
  'question_flags',
] as const;

async function withRole<T>(
  pool: Pool,
  role: 'anon' | 'authenticated' | 'service_role' | 'jeelab_bff' | 'jeelab_worker',
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function makeBasisVector(axis: number, dims = 1536): string {
  const coords = new Array<string>(dims).fill('0');
  coords[axis] = '1';
  return `[${coords.join(',')}]`;
}

async function createPublishedAndDraftQuestions(pool: Pool): Promise<{
  publishedId: string;
  draftId: string;
}> {
  const draftRes = await pool.query<{ id: string }>(
    `INSERT INTO public.questions (
       statement, options, correct_answer, question_type, solution,
       verification_route, subject, sub_branch, chapter
     ) VALUES (
       'RLS hidden draft question',
       '["A","B","C","D"]'::jsonb,
       '"A"'::jsonb,
       'single_choice',
       'Hidden solution.',
       'sympy', 'Physics', 'physics', 'Mechanics'
     ) RETURNING id`,
  );

  const pubRes = await pool.query<{ id: string }>(
    `INSERT INTO public.questions (
       statement, options, correct_answer, question_type, solution,
       verification_route, subject, sub_branch, chapter
     ) VALUES (
       'RLS visible published question',
       '["A","B","C","D"]'::jsonb,
       '"B"'::jsonb,
       'single_choice',
       'Verified solution.',
       'sympy', 'Physics', 'physics', 'Electrostatics'
     ) RETURNING id`,
  );
  const publishedId = pubRes.rows[0]!.id;

  await pool.query(
    `INSERT INTO public.validation_gate_logs (
       question_id, gate_name, passed, solver_a_assumptions, solver_b_assumptions, details
     ) VALUES
       ($1, 'subject_verifier', true, NULL, NULL, '{"route":"sympy"}'::jsonb),
       ($1, 'dual_solver', true,
        ARRAY['Point charge is stationary in vacuum'],
        ARRAY['Gauss surface encloses total charge q'],
        '{"agreement":"unanimous"}'::jsonb),
       ($1, 'pyq_similarity', true, NULL, NULL, '{"max_similarity":0.22}'::jsonb),
       ($1, 'syllabus_check', true, NULL, NULL, '{"in_syllabus":true}'::jsonb)`,
    [publishedId],
  );

  await pool.query(
    `UPDATE public.questions
     SET status = 'auto_validated',
         verification_script = 'import sympy as sp\nans = sp.Integer(1)',
         verification_output = '{"ans":1}'::jsonb,
         distractors_verified = true,
         solver_a_model = 'gemini-2.5-pro',
         solver_b_model = 'gemini-2.5-flash',
         solver_agreement_type = 'unanimous',
         syllabus_verified = true,
         quality_score = 9.0,
         pyq_similarity_score = 0.2200
     WHERE id = $1`,
    [publishedId],
  );

  await pool.query(`UPDATE public.questions SET status = 'published' WHERE id = $1`, [
    publishedId,
  ]);

  return { publishedId, draftId: draftRes.rows[0]!.id };
}

describe('Phase 1 Strict RLS Policies, BFF/Worker Roles & Syllabus Seeds', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('enables RLS on every application table and revokes all client DML/RPC privileges from anon and authenticated', async () => {
    const rlsRes = await pool.query<{ tablename: string; rowsecurity: boolean }>(
      `SELECT tablename, rowsecurity
       FROM pg_tables
       WHERE schemaname = 'public'
         AND tablename = ANY($1::text[])
       ORDER BY tablename`,
      [ALL_APP_TABLES],
    );

    expect(rlsRes.rows).toHaveLength(ALL_APP_TABLES.length);
    for (const row of rlsRes.rows) {
      expect(row.rowsecurity).toBe(true);
    }

    const grantsRes = await pool.query<{
      table_name: string;
      grantee: string;
      privilege_type: string;
    }>(
      `SELECT table_name, grantee, privilege_type
       FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee IN ('anon', 'authenticated', 'PUBLIC')
         AND table_name = ANY($1::text[])`,
      [[...ALL_APP_TABLES, 'user_stats']],
    );
    expect(grantsRes.rows).toEqual([]);

    const funcPrivRes = await pool.query<{
      proname: string;
      rolname: string;
      can_exec: boolean;
    }>(
      `SELECT p.proname, r.rolname, has_function_privilege(r.oid, p.oid, 'EXECUTE') AS can_exec
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       CROSS JOIN pg_roles r
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'match_similar_questions',
           'max_pyq_similarity',
           'match_inorganic_facts',
           'refresh_user_stats'
         )
         AND r.rolname IN ('anon', 'authenticated')`,
    );
    expect(funcPrivRes.rows).toHaveLength(8);
    for (const row of funcPrivRes.rows) {
      expect(row.can_exec).toBe(false);
    }
  });

  it('denies anon and authenticated direct queries across all tables, user_stats, and RPCs with 42501', async () => {
    const vec = makeBasisVector(0);

    for (const role of ['anon', 'authenticated'] as const) {
      for (const table of ALL_APP_TABLES) {
        await expect(
          withRole(pool, role, (client) =>
            client.query(`SELECT 1 FROM public.${table} LIMIT 1`),
          ),
        ).rejects.toMatchObject({ code: '42501' });
      }

      await expect(
        withRole(pool, role, (client) =>
          client.query(
            `INSERT INTO public.app_users (email, password_hash)
             VALUES ('blocked@example.com', 'hash')`,
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        withRole(pool, role, (client) =>
          client.query(`SELECT 1 FROM public.user_stats LIMIT 1`),
        ),
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        withRole(pool, role, (client) =>
          client.query(`SELECT * FROM public.match_similar_questions($1::vector, 5)`, [
            vec,
          ]),
        ),
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        withRole(pool, role, (client) =>
          client.query(`SELECT public.max_pyq_similarity($1::vector)`, [vec]),
        ),
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        withRole(pool, role, (client) =>
          client.query(
            `SELECT * FROM public.match_inorganic_facts('Coordination Compounds', $1::vector, 3)`,
            [vec],
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        withRole(pool, role, (client) =>
          client.query(`SELECT public.refresh_user_stats()`),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('allows service_role full server-side queries, mutations, RPCs, and user_stats refresh', async () => {
    const suffix = randomUUID().slice(0, 8);
    const createdUserIds: string[] = [];
    const createdQuestionIds: string[] = [];

    try {
      const { publishedId, draftId } = await createPublishedAndDraftQuestions(pool);
      createdQuestionIds.push(publishedId, draftId);

      const userId = await withRole(pool, 'service_role', async (client) => {
        const conceptCount = await client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.atomic_concepts`,
        );
        expect(Number(conceptCount.rows[0]!.cnt)).toBeGreaterThanOrEqual(150);

        const qVis = await client.query<{ id: string }>(
          `SELECT id FROM public.questions WHERE id IN ($1, $2) ORDER BY id`,
          [publishedId, draftId],
        );
        expect(qVis.rows).toHaveLength(2);

        const uRes = await client.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash, display_name)
           VALUES ($1, 'hash', 'ServiceTester')
           RETURNING id`,
          [`service-${suffix}@example.com`],
        );
        const uid = uRes.rows[0]!.id;

        await client.query(
          `INSERT INTO public.student_answers (
             user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode
           ) VALUES ($1, $2, '"B"'::jsonb, true, 4.00, 30, 'practice')`,
          [uid, publishedId],
        );

        const maxSim = await client.query<{ max_pyq_similarity: number }>(
          `SELECT public.max_pyq_similarity($1::vector) AS max_pyq_similarity`,
          [makeBasisVector(5)],
        );
        expect(typeof maxSim.rows[0]!.max_pyq_similarity).toBe('number');

        return uid;
      });
      createdUserIds.push(userId);

      // Refresh concurrently as service_role (separate top-level call)
      await withRole(pool, 'service_role', async (client) => {
        await client.query(`SELECT public.refresh_user_stats()`);
        const stats = await client.query<{ xp: string }>(
          `SELECT xp::text FROM public.user_stats WHERE user_id = $1`,
          [userId],
        );
        expect(stats.rows[0]?.xp).toBe('4.00');
      });
    } finally {
      if (createdQuestionIds.length > 0) {
        await pool.query(`DELETE FROM public.questions WHERE id = ANY($1::uuid[])`, [
          createdQuestionIds,
        ]);
      }
      if (createdUserIds.length > 0) {
        await pool.query(`DELETE FROM public.app_users WHERE id = ANY($1::uuid[])`, [
          createdUserIds,
        ]);
      }
      await pool.query(`SELECT public.refresh_user_stats()`);
    }
  });

  it('enforces least-privilege separation for jeelab_bff and jeelab_worker roles', async () => {
    const suffix = randomUUID().slice(0, 8);
    const createdUserIds: string[] = [];
    const createdQuestionIds: string[] = [];
    const createdBatchIds: string[] = [];

    try {
      const { publishedId, draftId } = await createPublishedAndDraftQuestions(pool);
      createdQuestionIds.push(publishedId, draftId);

      // 1. BFF role can read published questions (hiding draft via RLS), create users/answers/flags, and auto-quarantine
      const bffUsers = await withRole(pool, 'jeelab_bff', async (client) => {
        const visible = await client.query<{ id: string }>(
          `SELECT id FROM public.questions WHERE id IN ($1, $2)`,
          [publishedId, draftId],
        );
        expect(visible.rows.map((r) => r.id)).toEqual([publishedId]);

        const u1 = await client.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash, display_name)
           VALUES ($1, 'hash', 'BffA') RETURNING id`,
          [`bff-a-${suffix}@example.com`],
        );
        const u2 = await client.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash, display_name)
           VALUES ($1, 'hash', 'BffB') RETURNING id`,
          [`bff-b-${suffix}@example.com`],
        );

        await client.query(
          `INSERT INTO public.student_answers (
             user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode
           ) VALUES ($1, $2, '"B"'::jsonb, true, 4.00, 40, 'practice')`,
          [u1.rows[0]!.id, publishedId],
        );

        // Two flags from BFF trigger auto-quarantine (published -> quarantined)
        await client.query(
          `INSERT INTO public.question_flags (question_id, user_id, reason)
           VALUES ($1, $2, 'typo'), ($1, $3, 'ambiguous')`,
          [publishedId, u1.rows[0]!.id, u2.rows[0]!.id],
        );

        return [u1.rows[0]!.id, u2.rows[0]!.id];
      });
      createdUserIds.push(...bffUsers);

      const qQuarantined = await pool.query<{ status: string }>(
        `SELECT status::text FROM public.questions WHERE id = $1`,
        [publishedId],
      );
      expect(qQuarantined.rows[0]!.status).toBe('quarantined');

      // BFF cannot access internal factory tables or mutate question content
      for (const restrictedTable of [
        'pyq_archive',
        'pyq_blueprints',
        'atomic_concepts',
        'inorganic_knowledge_base',
        'chapter_pyq_weights',
        'generation_batches',
        'validation_gate_logs',
        'validation_disagreements',
      ] as const) {
        await expect(
          withRole(pool, 'jeelab_bff', (client) =>
            client.query(`SELECT 1 FROM public.${restrictedTable} LIMIT 1`),
          ),
        ).rejects.toMatchObject({ code: '42501' });
      }

      await expect(
        withRole(pool, 'jeelab_bff', (client) =>
          client.query(`UPDATE public.questions SET status = 'retired' WHERE id = $1`, [
            publishedId,
          ]),
        ),
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        withRole(pool, 'jeelab_bff', (client) =>
          client.query(
            `INSERT INTO public.question_status_transitions (question_id, from_status, to_status)
             VALUES ($1, 'quarantined', 'published')`,
            [publishedId],
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' });

      // 2. Worker role can run factory queries/inserts and RPCs, but cannot access student tables
      const workerCreated = await withRole(pool, 'jeelab_worker', async (client) => {
        const batch = await client.query<{ id: string }>(
          `INSERT INTO public.generation_batches DEFAULT VALUES RETURNING id`,
        );
        const q = await client.query<{ id: string }>(
          `INSERT INTO public.questions (
             batch_id, statement, question_type, verification_route, subject, sub_branch, chapter
           ) VALUES ($1, 'Worker draft', 'numerical', 'sympy', 'Math', 'math', 'Vectors')
           RETURNING id`,
          [batch.rows[0]!.id],
        );
        const facts = await client.query<{ id: string }>(
          `SELECT id FROM public.match_inorganic_facts('Coordination Compounds', $1::vector, 2)`,
          [makeBasisVector(101)],
        );
        expect(facts.rows).toHaveLength(2);
        return { batchId: batch.rows[0]!.id, questionId: q.rows[0]!.id };
      });
      createdBatchIds.push(workerCreated.batchId);
      createdQuestionIds.push(workerCreated.questionId);

      for (const studentTable of [
        'app_users',
        'student_answers',
        'question_flags',
        'user_stats',
      ] as const) {
        await expect(
          withRole(pool, 'jeelab_worker', (client) =>
            client.query(`SELECT 1 FROM public.${studentTable} LIMIT 1`),
          ),
        ).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      if (createdQuestionIds.length > 0) {
        await pool.query(`DELETE FROM public.questions WHERE id = ANY($1::uuid[])`, [
          createdQuestionIds,
        ]);
      }
      if (createdBatchIds.length > 0) {
        await pool.query(
          `DELETE FROM public.generation_batches WHERE id = ANY($1::uuid[])`,
          [createdBatchIds],
        );
      }
      if (createdUserIds.length > 0) {
        await pool.query(`DELETE FROM public.app_users WHERE id = ANY($1::uuid[])`, [
          createdUserIds,
        ]);
      }
      await pool.query(`SELECT public.refresh_user_stats()`);
    }
  });

  it('loads syllabus-locked seed data across atomic_concepts, pyq_blueprints, and inorganic_knowledge_base', async () => {
    const conceptsRes = await pool.query<{
      sub_branch: string;
      concept_category: string;
      cnt: string;
    }>(
      `SELECT sub_branch::text, concept_category, count(*)::text AS cnt
       FROM public.atomic_concepts
       WHERE syllabus_year = 2026 AND is_active = true
       GROUP BY sub_branch, concept_category`,
    );

    const totalConcepts = conceptsRes.rows.reduce((acc, r) => acc + Number(r.cnt), 0);
    expect(totalConcepts).toBeGreaterThanOrEqual(150);
    expect(totalConcepts).toBeLessThanOrEqual(400);

    const branches = new Set(conceptsRes.rows.map((r) => r.sub_branch));
    expect(branches).toEqual(
      new Set(['physics', 'math', 'physical_chem', 'organic_chem', 'inorganic_chem']),
    );

    const categories = new Set(conceptsRes.rows.map((r) => r.concept_category));
    expect(categories).toEqual(
      new Set([
        'law',
        'theorem',
        'identity',
        'apparatus',
        'system',
        'math_object',
        'scaffold',
        'reagent',
      ]),
    );

    const blueprintsRes = await pool.query<{ sub_branch: string; cnt: string }>(
      `SELECT sub_branch::text, count(*)::text AS cnt
       FROM public.pyq_blueprints
       GROUP BY sub_branch`,
    );
    expect(new Set(blueprintsRes.rows.map((r) => r.sub_branch))).toEqual(
      new Set(['physics', 'math', 'physical_chem', 'organic_chem', 'inorganic_chem']),
    );

    const factsRes = await pool.query<{ source: string; cnt: string }>(
      `SELECT source, count(*)::text AS cnt
       FROM public.inorganic_knowledge_base
       GROUP BY source`,
    );
    expect(new Set(factsRes.rows.map((r) => r.source))).toEqual(
      new Set(['NCERT']),
    );
    const totalFacts = factsRes.rows.reduce((acc, r) => acc + Number(r.cnt), 0);
    expect(totalFacts).toBeGreaterThanOrEqual(25);
  });
});
