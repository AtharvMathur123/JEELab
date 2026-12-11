import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createTestPool } from './helpers/db.js';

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
});
