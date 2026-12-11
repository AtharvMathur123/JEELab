import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createTestPool } from './helpers/db.js';

function makeVectorLiteral(dims = 1536, activeIndex = 0): string {
  const values = Array.from({ length: dims }, (_, i) =>
    i === activeIndex ? '1' : '0',
  );
  return `[${values.join(',')}]`;
}

describe('Phase 1 Schema', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  describe('extensions and enums', () => {
    it('enables pgvector (vector) and pgcrypto extensions', async () => {
      const result = await pool.query<{ extname: string }>(
        `SELECT extname
         FROM pg_extension
         WHERE extname IN ('vector', 'pgcrypto')
         ORDER BY extname`,
      );

      expect(result.rows.map((row) => row.extname)).toEqual([
        'pgcrypto',
        'vector',
      ]);

      // Confirm vector(1536) type casts cleanly (matching gemini-embedding-001 dimensionality)
      const vecCheck = await pool.query<{ dims: number }>(
        `SELECT vector_dims(('[' || repeat('0,', 1535) || '0]')::vector(1536)) AS dims`,
      );
      expect(vecCheck.rows[0]?.dims).toBe(1536);
    });

    it('creates all required domain enums with exact expected values', async () => {
      const expectedEnums: Record<string, string[]> = {
        question_status: [
          'draft',
          'repairing',
          'auto_validated',
          'published',
          'quarantined',
          'fixed',
          'retired',
        ],
        question_type: [
          'single_choice',
          'multi_correct',
          'numerical',
          'match_list',
          'paragraph',
        ],
        sub_branch: [
          'physics',
          'math',
          'physical_chem',
          'organic_chem',
          'inorganic_chem',
        ],
        verification_route: ['sympy', 'rdkit', 'rag'],
        solver_agreement_type: ['unanimous', 'symbolic_tiebreak'],
        flag_reason: ['wrong_answer', 'diagram_error', 'typo', 'ambiguous'],
        flag_status: [
          'open',
          'investigating',
          'confirmed',
          'dismissed',
          'resolved',
        ],
        answer_mode: ['practice', 'test_session'],
        batch_status: ['running', 'completed', 'tripped', 'failed'],
      };

      const result = await pool.query<{
        enum_name: string;
        enum_value: string;
      }>(
        `SELECT t.typname AS enum_name, e.enumlabel AS enum_value
         FROM pg_type t
         JOIN pg_enum e ON t.oid = e.enumtypid
         JOIN pg_namespace n ON n.oid = t.typnamespace
         WHERE n.nspname = 'public'
           AND t.typname = ANY($1::text[])
         ORDER BY t.typname, e.enumsortorder`,
        [Object.keys(expectedEnums)],
      );

      const actualEnums = new Map<string, string[]>();
      for (const row of result.rows) {
        const list = actualEnums.get(row.enum_name) ?? [];
        list.push(row.enum_value);
        actualEnums.set(row.enum_name, list);
      }

      expect(Object.fromEntries(actualEnums)).toEqual(expectedEnums);
    });

    it('rejects invalid enum casts with Postgres 22P02', async () => {
      await expect(
        pool.query(`SELECT 'invalid_status'::public.question_status`),
      ).rejects.toMatchObject({ code: '22P02' });
    });
  });

  describe('ideation and grounding tables', () => {
    it('creates all ideation and grounding tables with expected columns and Rule 1 pyq_archive isolation', async () => {
      const result = await pool.query<{
        table_name: string;
        column_name: string;
      }>(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name IN (
             'atomic_concepts',
             'pyq_blueprints',
             'pyq_archive',
             'inorganic_knowledge_base'
           )
         ORDER BY table_name, column_name`,
      );

      const columnsByTable = new Map<string, string[]>();
      for (const row of result.rows) {
        const cols = columnsByTable.get(row.table_name) ?? [];
        cols.push(row.column_name);
        columnsByTable.set(row.table_name, cols);
      }

      expect(columnsByTable.get('atomic_concepts')).toEqual([
        'chapter',
        'concept_category',
        'concept_name',
        'created_at',
        'id',
        'is_active',
        'sub_branch',
        'syllabus_year',
      ]);

      expect(columnsByTable.get('pyq_blueprints')).toEqual([
        'abstract_pattern',
        'chapter',
        'created_at',
        'id',
        'sub_branch',
        'subject',
        'usage_count',
      ]);

      // Rule 1: strictly no raw problem statement or solution column on pyq_archive
      expect(columnsByTable.get('pyq_archive')).toEqual([
        'created_at',
        'embedding',
        'id',
        'subject',
        'year',
      ]);

      expect(columnsByTable.get('inorganic_knowledge_base')).toEqual([
        'chapter',
        'created_at',
        'embedding',
        'fact_text',
        'id',
        'source',
      ]);
    });

    it('enforces atomic_concepts category CHECK constraint and defaults', async () => {
      const categories = [
        'law',
        'theorem',
        'identity',
        'apparatus',
        'system',
        'math_object',
        'scaffold',
        'reagent',
      ] as const;
      const createdIds: string[] = [];

      try {
        for (const category of categories) {
          const res = await pool.query<{ id: string; is_active: boolean }>(
            `INSERT INTO public.atomic_concepts
               (sub_branch, chapter, concept_name, concept_category, syllabus_year)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, is_active`,
            ['physics', 'Rotational Motion', `concept-${category}`, category, 2026],
          );
          createdIds.push(res.rows[0]!.id);
          expect(res.rows[0]!.is_active).toBe(true);
        }

        await expect(
          pool.query(
            `INSERT INTO public.atomic_concepts
               (sub_branch, chapter, concept_name, concept_category, syllabus_year)
             VALUES ('physics', 'Optics', 'Bad Cat', 'cliche', 2026)`,
          ),
        ).rejects.toMatchObject({ code: '23514' });

        await expect(
          pool.query(
            `INSERT INTO public.atomic_concepts
               (sub_branch, chapter, concept_name, concept_category, syllabus_year)
             VALUES ('biology', 'Optics', 'Bad Branch', 'law', 2026)`,
          ),
        ).rejects.toMatchObject({ code: '22P02' });
      } finally {
        if (createdIds.length > 0) {
          await pool.query(
            `DELETE FROM public.atomic_concepts WHERE id = ANY($1::uuid[])`,
            [createdIds],
          );
        }
      }
    });

    it('enforces pyq_blueprints defaults, NOT NULLs, and non-negative usage_count', async () => {
      const createdIds: string[] = [];

      try {
        const res = await pool.query<{ id: string; usage_count: number }>(
          `INSERT INTO public.pyq_blueprints
             (subject, sub_branch, chapter, abstract_pattern)
           VALUES ($1, $2, $3, $4)
           RETURNING id, usage_count`,
          [
            'Physics',
            'physics',
            'Electrostatics',
            'Combine symmetry argument with Gauss law and energy minimization.',
          ],
        );
        createdIds.push(res.rows[0]!.id);
        expect(res.rows[0]!.usage_count).toBe(0);

        await expect(
          pool.query(
            `INSERT INTO public.pyq_blueprints
               (subject, sub_branch, chapter, abstract_pattern, usage_count)
             VALUES ('Physics', 'physics', 'Electrostatics', 'Pattern', -1)`,
          ),
        ).rejects.toMatchObject({ code: '23514' });

        await expect(
          pool.query(
            `INSERT INTO public.pyq_blueprints
               (subject, sub_branch, chapter, abstract_pattern)
             VALUES ('Physics', 'physics', 'Electrostatics', NULL)`,
          ),
        ).rejects.toMatchObject({ code: '23502' });
      } finally {
        if (createdIds.length > 0) {
          await pool.query(
            `DELETE FROM public.pyq_blueprints WHERE id = ANY($1::uuid[])`,
            [createdIds],
          );
        }
      }
    });

    it('stores 1536-dim embeddings in pyq_archive and inorganic_knowledge_base and enforces source check', async () => {
      const pyqIds: string[] = [];
      const factIds: string[] = [];
      const validVec = makeVectorLiteral(1536, 0);

      try {
        const pyqRes = await pool.query<{ id: string }>(
          `INSERT INTO public.pyq_archive (subject, year, embedding)
           VALUES ($1, $2, $3::vector)
           RETURNING id`,
          ['Mathematics', 2023, validVec],
        );
        pyqIds.push(pyqRes.rows[0]!.id);

        await expect(
          pool.query(
            `INSERT INTO public.pyq_archive (subject, year, embedding)
             VALUES ('Mathematics', 2023, '[1,0,0]'::vector)`,
          ),
        ).rejects.toMatchObject({ code: '22000' });

        for (const source of ['NCERT', 'JD_Lee'] as const) {
          const factRes = await pool.query<{ id: string }>(
            `INSERT INTO public.inorganic_knowledge_base
               (chapter, source, fact_text, embedding)
             VALUES ($1, $2, $3, $4::vector)
             RETURNING id`,
            [
              'Coordination Compounds',
              source,
              `Verified ${source} statement for coordination complexes.`,
              validVec,
            ],
          );
          factIds.push(factRes.rows[0]!.id);
        }

        await expect(
          pool.query(
            `INSERT INTO public.inorganic_knowledge_base
               (chapter, source, fact_text, embedding)
             VALUES ('p-Block', 'Blog', 'Unverified claim', $1::vector)`,
            [validVec],
          ),
        ).rejects.toMatchObject({ code: '23514' });
      } finally {
        if (pyqIds.length > 0) {
          await pool.query(
            `DELETE FROM public.pyq_archive WHERE id = ANY($1::uuid[])`,
            [pyqIds],
          );
        }
        if (factIds.length > 0) {
          await pool.query(
            `DELETE FROM public.inorganic_knowledge_base WHERE id = ANY($1::uuid[])`,
            [factIds],
          );
        }
      }
    });
  });

  describe('questions and validation tables', () => {
    it('creates all Phase 1 Task 1.3 tables and every Section 4A column on questions', async () => {
      const tableRes = await pool.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name IN (
             'generation_batches',
             'questions',
             'validation_gate_logs',
             'question_status_transitions',
             'validation_disagreements'
           )
         ORDER BY table_name`,
      );

      expect(tableRes.rows.map((r) => r.table_name)).toEqual([
        'generation_batches',
        'question_status_transitions',
        'questions',
        'validation_disagreements',
        'validation_gate_logs',
      ]);

      const colRes = await pool.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'questions'
         ORDER BY column_name`,
      );

      expect(colRes.rows.map((r) => r.column_name)).toEqual([
        'apparatus_or_object',
        'atomic_concepts',
        'batch_id',
        'blueprint_id',
        'chapter',
        'correct_answer',
        'created_at',
        'diagram_source',
        'diagram_url',
        'difficulty',
        'distractors_verified',
        'duplicate_similarity_score',
        'embedding',
        'estimated_cost_usd',
        'estimated_solve_time',
        'id',
        'numerical_tolerance',
        'options',
        'pyq_similarity_score',
        'quality_score',
        'question_type',
        'repair_attempts',
        'solution',
        'solution_steps',
        'solver_a_model',
        'solver_agreement_type',
        'solver_b_model',
        'statement',
        'status',
        'sub_branch',
        'subject',
        'syllabus_verified',
        'topic',
        'total_tokens_used',
        'updated_at',
        'verification_output',
        'verification_route',
        'verification_script',
        'vlm_verified',
      ]);
    });

    it('enforces defaults, foreign keys, and check constraints on generation_batches and questions', async () => {
      const batchIds: string[] = [];
      const blueprintIds: string[] = [];
      const questionIds: string[] = [];

      try {
        const batchRes = await pool.query<{
          id: string;
          status: string;
          circuit_breaker_tripped: boolean;
          enqueued: number;
        }>(
          `INSERT INTO public.generation_batches DEFAULT VALUES
           RETURNING id, status::text, circuit_breaker_tripped, enqueued`,
        );
        const batchId = batchRes.rows[0]!.id;
        batchIds.push(batchId);
        expect(batchRes.rows[0]).toMatchObject({
          status: 'running',
          circuit_breaker_tripped: false,
          enqueued: 0,
        });

        await expect(
          pool.query(
            `INSERT INTO public.generation_batches (max_failure_rate) VALUES (1.250)`,
          ),
        ).rejects.toMatchObject({ code: '23514' });

        await expect(
          pool.query(
            `INSERT INTO public.generation_batches (status) VALUES ('paused')`,
          ),
        ).rejects.toMatchObject({ code: '22P02' });

        const bpRes = await pool.query<{ id: string }>(
          `INSERT INTO public.pyq_blueprints (subject, sub_branch, chapter, abstract_pattern)
           VALUES ('Physics', 'physics', 'Mechanics', 'Lagrangian constraint + energy conservation')
           RETURNING id`,
        );
        const blueprintId = bpRes.rows[0]!.id;
        blueprintIds.push(blueprintId);

        const qRes = await pool.query<{
          id: string;
          status: string;
          vlm_verified: boolean;
          distractors_verified: boolean;
          syllabus_verified: boolean;
          repair_attempts: number;
        }>(
          `INSERT INTO public.questions (
             batch_id,
             blueprint_id,
             statement,
             options,
             correct_answer,
             numerical_tolerance,
             question_type,
             solution,
             solution_steps,
             verification_route,
             atomic_concepts,
             apparatus_or_object,
             subject,
             sub_branch,
             chapter,
             topic,
             difficulty,
             estimated_solve_time,
             repair_attempts,
             quality_score,
             pyq_similarity_score,
             embedding
           )
           VALUES (
             $1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb,
             'numerical', $7, $8::jsonb, 'sympy',
             ARRAY['Conservation of Angular Momentum', 'Rolling Without Slipping'],
             'Solid Cylinder on Moving Wedge',
             'Physics', 'physics', 'Rotational Motion', 'Rolling Dynamics', 'hard',
             240, 3, 9.5, 0.4200, $9::vector
           )
           RETURNING id, status::text, vlm_verified, distractors_verified, syllabus_verified, repair_attempts`,
          [
            batchId,
            blueprintId,
            'A solid cylinder rolls without slipping on a wedge of mass M...',
            JSON.stringify([]),
            JSON.stringify({ value: 4.5 }),
            JSON.stringify({ min: 4.45, max: 4.55 }),
            'Using conservation of horizontal momentum and mechanical energy...',
            JSON.stringify(['Write constraint equation', 'Apply energy conservation']),
            makeVectorLiteral(1536, 1),
          ],
        );
        questionIds.push(qRes.rows[0]!.id);
        expect(qRes.rows[0]).toMatchObject({
          status: 'draft',
          vlm_verified: false,
          distractors_verified: false,
          syllabus_verified: false,
          repair_attempts: 3,
        });

        // repair_attempts CHECK (BETWEEN 0 AND 3)
        await expect(
          pool.query(
            `INSERT INTO public.questions (
               statement, question_type, verification_route, subject, sub_branch, chapter, repair_attempts
             ) VALUES ('Test', 'numerical', 'sympy', 'Physics', 'physics', 'Kinematics', 4)`,
          ),
        ).rejects.toMatchObject({ code: '23514' });

        await expect(
          pool.query(
            `INSERT INTO public.questions (
               statement, question_type, verification_route, subject, sub_branch, chapter, repair_attempts
             ) VALUES ('Test', 'numerical', 'sympy', 'Physics', 'physics', 'Kinematics', -1)`,
          ),
        ).rejects.toMatchObject({ code: '23514' });

        // quality_score CHECK (BETWEEN 1 AND 10)
        await expect(
          pool.query(
            `INSERT INTO public.questions (
               statement, question_type, verification_route, subject, sub_branch, chapter, quality_score
             ) VALUES ('Test', 'numerical', 'sympy', 'Physics', 'physics', 'Kinematics', 0.5)`,
          ),
        ).rejects.toMatchObject({ code: '23514' });

        await expect(
          pool.query(
            `INSERT INTO public.questions (
               statement, question_type, verification_route, subject, sub_branch, chapter, quality_score
             ) VALUES ('Test', 'numerical', 'sympy', 'Physics', 'physics', 'Kinematics', 10.1)`,
          ),
        ).rejects.toMatchObject({ code: '23514' });

        // FK enforcement on batch_id and blueprint_id
        await expect(
          pool.query(
            `INSERT INTO public.questions (
               batch_id, statement, question_type, verification_route, subject, sub_branch, chapter
             ) VALUES ($1, 'Orphan batch', 'numerical', 'sympy', 'Physics', 'physics', 'Kinematics')`,
            [randomUUID()],
          ),
        ).rejects.toMatchObject({ code: '23503' });

        await expect(
          pool.query(
            `INSERT INTO public.questions (
               blueprint_id, statement, question_type, verification_route, subject, sub_branch, chapter
             ) VALUES ($1, 'Orphan blueprint', 'numerical', 'sympy', 'Physics', 'physics', 'Kinematics')`,
            [randomUUID()],
          ),
        ).rejects.toMatchObject({ code: '23503' });
      } finally {
        if (questionIds.length > 0) {
          await pool.query(
            `DELETE FROM public.questions WHERE id = ANY($1::uuid[])`,
            [questionIds],
          );
        }
        if (blueprintIds.length > 0) {
          await pool.query(
            `DELETE FROM public.pyq_blueprints WHERE id = ANY($1::uuid[])`,
            [blueprintIds],
          );
        }
        if (batchIds.length > 0) {
          await pool.query(
            `DELETE FROM public.generation_batches WHERE id = ANY($1::uuid[])`,
            [batchIds],
          );
        }
      }
    });

    it('records validation_gate_logs, question_status_transitions, and validation_disagreements with FKs', async () => {
      const batchIds: string[] = [];
      const questionIds: string[] = [];

      try {
        const batchRes = await pool.query<{ id: string }>(
          `INSERT INTO public.generation_batches DEFAULT VALUES RETURNING id`,
        );
        const batchId = batchRes.rows[0]!.id;
        batchIds.push(batchId);

        const qRes = await pool.query<{ id: string }>(
          `INSERT INTO public.questions (
             batch_id, statement, question_type, verification_route, subject, sub_branch, chapter
           ) VALUES ($1, 'Find eigenvalues of M', 'single_choice', 'sympy', 'Mathematics', 'math', 'Matrices')
           RETURNING id`,
          [batchId],
        );
        const questionId = qRes.rows[0]!.id;
        questionIds.push(questionId);

        const gateRes = await pool.query<{ id: string }>(
          `INSERT INTO public.validation_gate_logs (
             question_id, gate_name, passed, solver_a_assumptions, solver_b_assumptions, details
           ) VALUES (
             $1, 'dual_solver', true,
             ARRAY['Matrix M has real entries', 'Characteristic polynomial has distinct roots'],
             ARRAY['Real symmetric matrix implies orthogonal diagonalization'],
             '{"agreement":"unanimous"}'::jsonb
           )
           RETURNING id`,
          [questionId],
        );
        expect(gateRes.rows[0]?.id).toBeTruthy();

        const transRes = await pool.query<{ id: string }>(
          `INSERT INTO public.question_status_transitions (
             question_id, from_status, to_status, reason
           ) VALUES ($1, NULL, 'draft', 'initial insert'),
                    ($1, 'draft', 'repairing', 'solver mismatch')
           RETURNING id`,
          [questionId],
        );
        expect(transRes.rows).toHaveLength(2);

        const disagreeRes = await pool.query<{ id: string }>(
          `INSERT INTO public.validation_disagreements (
             question_id, batch_id, failure_stage, repair_attempts, total_tokens_used, estimated_cost_usd, traceback, solver_logs
           ) VALUES (
             $1, $2, 'dual_solver', 3, 24500, 0.042500,
             'AssertionError: solver disagreement on boundary condition',
             '{"solverA":"pi/2","solverB":"pi/4"}'::jsonb
           )
           RETURNING id`,
          [questionId, batchId],
        );
        expect(disagreeRes.rows[0]?.id).toBeTruthy();

        await expect(
          pool.query(
            `INSERT INTO public.validation_disagreements (
               question_id, failure_stage, repair_attempts
             ) VALUES ($1, 'sympy', 4)`,
            [questionId],
          ),
        ).rejects.toMatchObject({ code: '23514' });

        await expect(
          pool.query(
            `INSERT INTO public.validation_gate_logs (
               question_id, gate_name, passed
             ) VALUES ($1, 'structural', true)`,
            [randomUUID()],
          ),
        ).rejects.toMatchObject({ code: '23503' });
      } finally {
        if (questionIds.length > 0) {
          await pool.query(
            `DELETE FROM public.questions WHERE id = ANY($1::uuid[])`,
            [questionIds],
          );
        }
        if (batchIds.length > 0) {
          await pool.query(
            `DELETE FROM public.generation_batches WHERE id = ANY($1::uuid[])`,
            [batchIds],
          );
        }
      }
    });
  });

  describe('student answers and flags', () => {
    it('creates app_users, student_answers, and question_flags and enforces unique user identity', async () => {
      const userIds: string[] = [];
      const suffix = randomUUID().slice(0, 8);

      try {
        const pwUser = await pool.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash, display_name)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [`student-${suffix}@example.com`, 'scrypt$salt$hash', 'Aarav'],
        );
        userIds.push(pwUser.rows[0]!.id);

        const oauthUser = await pool.query<{ id: string }>(
          `INSERT INTO public.app_users (email, oauth_provider, oauth_subject, display_name)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [`oauth-${suffix}@example.com`, 'google', `sub-${suffix}`, 'Diya'],
        );
        userIds.push(oauthUser.rows[0]!.id);

        await expect(
          pool.query(
            `INSERT INTO public.app_users (email, password_hash)
             VALUES ($1, 'hash')`,
            [`student-${suffix}@example.com`],
          ),
        ).rejects.toMatchObject({ code: '23505' });

        await expect(
          pool.query(
            `INSERT INTO public.app_users (email, oauth_provider, oauth_subject)
             VALUES ($1, 'google', $2)`,
            [`oauth-dup-${suffix}@example.com`, `sub-${suffix}`],
          ),
        ).rejects.toMatchObject({ code: '23505' });
      } finally {
        if (userIds.length > 0) {
          await pool.query(
            `DELETE FROM public.app_users WHERE id = ANY($1::uuid[])`,
            [userIds],
          );
        }
      }
    });

    it('persists student_answers with negative JEE marking and enforces constraints and FKs', async () => {
      const userIds: string[] = [];
      const questionIds: string[] = [];
      const suffix = randomUUID().slice(0, 8);

      try {
        const userRes = await pool.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash, display_name)
           VALUES ($1, 'hash', 'Tester')
           RETURNING id`,
          [`answerer-${suffix}@example.com`],
        );
        const userId = userRes.rows[0]!.id;
        userIds.push(userId);

        const qRes = await pool.query<{ id: string }>(
          `INSERT INTO public.questions (
             statement, question_type, verification_route, subject, sub_branch, chapter
           ) VALUES ('Compute work done', 'multi_correct', 'sympy', 'Physics', 'physics', 'Thermodynamics')
           RETURNING id`,
        );
        const questionId = qRes.rows[0]!.id;
        questionIds.push(questionId);

        const ansRes = await pool.query<{
          id: string;
          marks_awarded: string;
          is_correct: boolean;
        }>(
          `INSERT INTO public.student_answers (
             user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode
           ) VALUES ($1, $2, '["A","C"]'::jsonb, false, -2.00, 0, 'practice')
           RETURNING id, marks_awarded, is_correct`,
          [userId, questionId],
        );
        expect(ansRes.rows[0]).toMatchObject({
          marks_awarded: '-2.00',
          is_correct: false,
        });

        // Negative time_spent_seconds rejected
        await expect(
          pool.query(
            `INSERT INTO public.student_answers (
               user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode
             ) VALUES ($1, $2, '["A"]'::jsonb, true, 4.00, -1, 'test_session')`,
            [userId, questionId],
          ),
        ).rejects.toMatchObject({ code: '23514' });

        // Invalid answer_mode enum rejected
        await expect(
          pool.query(
            `INSERT INTO public.student_answers (
               user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode
             ) VALUES ($1, $2, '["A"]'::jsonb, true, 4.00, 10, 'timed_blitz')`,
            [userId, questionId],
          ),
        ).rejects.toMatchObject({ code: '22P02' });

        // FK enforcement
        await expect(
          pool.query(
            `INSERT INTO public.student_answers (
               user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode
             ) VALUES ($1, $2, '["A"]'::jsonb, true, 4.00, 10, 'practice')`,
            [randomUUID(), questionId],
          ),
        ).rejects.toMatchObject({ code: '23503' });
      } finally {
        if (questionIds.length > 0) {
          await pool.query(
            `DELETE FROM public.questions WHERE id = ANY($1::uuid[])`,
            [questionIds],
          );
        }
        if (userIds.length > 0) {
          await pool.query(
            `DELETE FROM public.app_users WHERE id = ANY($1::uuid[])`,
            [userIds],
          );
        }
      }
    });

    it('enforces uq_active_flag_per_user partial unique index to block duplicate active flags per user', async () => {
      const userIds: string[] = [];
      const questionIds: string[] = [];
      const suffix = randomUUID().slice(0, 8);

      try {
        const indexRes = await pool.query<{ indexdef: string }>(
          `SELECT indexdef
           FROM pg_indexes
           WHERE schemaname = 'public'
             AND tablename = 'question_flags'
             AND indexname = 'uq_active_flag_per_user'`,
        );
        expect(indexRes.rows).toHaveLength(1);
        expect(indexRes.rows[0]!.indexdef).toContain('UNIQUE INDEX');

        const userARes = await pool.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash)
           VALUES ($1, 'hash') RETURNING id`,
          [`flagger-a-${suffix}@example.com`],
        );
        const userBRes = await pool.query<{ id: string }>(
          `INSERT INTO public.app_users (email, password_hash)
           VALUES ($1, 'hash') RETURNING id`,
          [`flagger-b-${suffix}@example.com`],
        );
        const userA = userARes.rows[0]!.id;
        const userB = userBRes.rows[0]!.id;
        userIds.push(userA, userB);

        const qRes = await pool.query<{ id: string }>(
          `INSERT INTO public.questions (
             statement, question_type, verification_route, subject, sub_branch, chapter
           ) VALUES ('Determine pH of buffer', 'numerical', 'sympy', 'Chemistry', 'physical_chem', 'Ionic Equilibrium')
           RETURNING id`,
        );
        const questionId = qRes.rows[0]!.id;
        questionIds.push(questionId);

        const flag1 = await pool.query<{ id: string; status: string }>(
          `INSERT INTO public.question_flags (question_id, user_id, reason, details)
           VALUES ($1, $2, 'wrong_answer', 'Missing temperature value')
           RETURNING id, status::text`,
          [questionId, userA],
        );
        const flag1Id = flag1.rows[0]!.id;
        expect(flag1.rows[0]!.status).toBe('open');

        // Duplicate active ('open') flag by same user on same question must fail with 23505
        await expect(
          pool.query(
            `INSERT INTO public.question_flags (question_id, user_id, reason, details)
             VALUES ($1, $2, 'typo', 'Another report from same user')`,
            [questionId, userA],
          ),
        ).rejects.toMatchObject({ code: '23505' });

        // Duplicate active ('investigating') flag by same user must also fail with 23505
        await pool.query(
          `UPDATE public.question_flags SET status = 'investigating' WHERE id = $1`,
          [flag1Id],
        );
        await expect(
          pool.query(
            `INSERT INTO public.question_flags (question_id, user_id, reason)
             VALUES ($1, $2, 'ambiguous')`,
            [questionId, userA],
          ),
        ).rejects.toMatchObject({ code: '23505' });

        // A second distinct user can still flag the same question
        const flagB = await pool.query<{ id: string }>(
          `INSERT INTO public.question_flags (question_id, user_id, reason)
           VALUES ($1, $2, 'diagram_error')
           RETURNING id`,
          [questionId, userB],
        );
        expect(flagB.rows[0]?.id).toBeTruthy();

        // Once userA's flag is resolved, userA may submit a new active flag
        await pool.query(
          `UPDATE public.question_flags
           SET status = 'resolved', resolution_action = 'Clarified constants'
           WHERE id = $1`,
          [flag1Id],
        );
        const flag1Retry = await pool.query<{ id: string }>(
          `INSERT INTO public.question_flags (question_id, user_id, reason)
           VALUES ($1, $2, 'typo')
           RETURNING id`,
          [questionId, userA],
        );
        expect(flag1Retry.rows[0]?.id).toBeTruthy();
      } finally {
        if (questionIds.length > 0) {
          await pool.query(
            `DELETE FROM public.questions WHERE id = ANY($1::uuid[])`,
            [questionIds],
          );
        }
        if (userIds.length > 0) {
          await pool.query(
            `DELETE FROM public.app_users WHERE id = ANY($1::uuid[])`,
            [userIds],
          );
        }
      }
    });
  });
});
