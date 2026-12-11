import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createTestPool } from './helpers/db.js';

const VECTOR_DIMS = 1536;

/**
 * Builds a normalized 1536-dim vector whose non-zero components sit on two
 * chosen axes, allowing exact cosine similarity control:
 * cosine(unitAxis(axisA), unitInPlane(axisA, axisB, cosTheta)) === cosTheta.
 */
function makeUnitVectorInPlane(
  axisA: number,
  axisB: number,
  cosTheta: number,
  dims = VECTOR_DIMS,
): string {
  const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
  const coords = new Array<string>(dims).fill('0');
  coords[axisA] = cosTheta.toFixed(12);
  coords[axisB] = sinTheta.toFixed(12);
  return `[${coords.join(',')}]`;
}

function makeBasisVector(axis: number, dims = VECTOR_DIMS): string {
  const coords = new Array<string>(dims).fill('0');
  coords[axis] = '1';
  return `[${coords.join(',')}]`;
}

async function insertQuestionWithStatus(
  pool: Pool,
  params: {
    statement: string;
    status: 'draft' | 'auto_validated' | 'published' | 'quarantined';
    embedding: string | null;
  },
): Promise<string> {
  const insertRes = await pool.query<{ id: string }>(
    `INSERT INTO public.questions (
       statement,
       options,
       correct_answer,
       question_type,
       solution,
       verification_route,
       subject,
       sub_branch,
       chapter,
       embedding
     ) VALUES (
       $1,
       '["A","B","C","D"]'::jsonb,
       '"A"'::jsonb,
       'single_choice',
       'Derived via conservation laws.',
       'sympy',
       'Physics',
       'physics',
       'Rotational Motion',
       $2::vector
     )
     RETURNING id`,
    [params.statement, params.embedding],
  );
  const questionId = insertRes.rows[0]!.id;

  if (params.status === 'draft') {
    return questionId;
  }

  // Insert full gate proof rows so this fixture works cleanly once 0006 triggers are active
  await pool.query(
    `INSERT INTO public.validation_gate_logs (
       question_id, gate_name, passed, solver_a_assumptions, solver_b_assumptions, details
     ) VALUES
       ($1, 'subject_verifier', true, NULL, NULL, '{"route":"sympy"}'::jsonb),
       ($1, 'dual_solver', true,
        ARRAY['Rigid body rolls without slipping'],
        ARRAY['No external horizontal torque acts on system'],
        '{"agreement":"unanimous"}'::jsonb),
       ($1, 'pyq_similarity', true, NULL, NULL, '{"max_similarity":0.35}'::jsonb),
       ($1, 'syllabus_check', true, NULL, NULL, '{"in_syllabus":true}'::jsonb)`,
    [questionId],
  );

  await pool.query(
    `UPDATE public.questions
     SET status = 'auto_validated',
         verification_script = 'import sympy as sp\nans = sp.Integer(4)',
         verification_output = '{"answer": 4}'::jsonb,
         distractors_verified = true,
         solver_a_model = 'gemini-2.5-pro',
         solver_b_model = 'gemini-2.5-flash',
         solver_agreement_type = 'unanimous',
         syllabus_verified = true,
         quality_score = 9.0,
         pyq_similarity_score = 0.3500
     WHERE id = $1`,
    [questionId],
  );

  if (params.status === 'auto_validated') {
    return questionId;
  }

  await pool.query(
    `UPDATE public.questions SET status = 'published' WHERE id = $1`,
    [questionId],
  );

  if (params.status === 'quarantined') {
    await pool.query(
      `UPDATE public.questions SET status = 'quarantined' WHERE id = $1`,
      [questionId],
    );
  }

  return questionId;
}

describe('Phase 1 pgvector HNSW Indexes & Similarity RPCs', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('creates HNSW cosine indexes on questions, pyq_archive, and inorganic_knowledge_base', async () => {
    const res = await pool.query<{
      tablename: string;
      indexname: string;
      indexdef: string;
    }>(
      `SELECT tablename, indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename IN ('questions', 'pyq_archive', 'inorganic_knowledge_base')
         AND indexdef ILIKE '%USING hnsw%'
       ORDER BY tablename, indexname`,
    );

    expect(res.rows.map((r) => r.tablename)).toEqual([
      'inorganic_knowledge_base',
      'pyq_archive',
      'questions',
    ]);
    for (const row of res.rows) {
      expect(row.indexdef).toContain('USING hnsw');
      expect(row.indexdef).toContain('vector_cosine_ops');
    }
  });

  it('enforces 1536-dimensional vectors across tables and all similarity RPCs', async () => {
    // Table columns reject non-1536 dimensions with SQLSTATE 22000
    await expect(
      pool.query(
        `INSERT INTO public.questions (
           statement, question_type, verification_route, subject, sub_branch, chapter, embedding
         ) VALUES ('Dim test', 'numerical', 'sympy', 'Math', 'math', 'Calculus', '[1,0,0]'::vector)`,
      ),
    ).rejects.toMatchObject({ code: '22000' });

    await expect(
      pool.query(
        `INSERT INTO public.pyq_archive (subject, year, embedding)
         VALUES ('Physics', 2024, $1::vector)`,
        [makeBasisVector(0, 1535)],
      ),
    ).rejects.toMatchObject({ code: '22000' });

    await expect(
      pool.query(
        `INSERT INTO public.inorganic_knowledge_base (chapter, source, fact_text, embedding)
         VALUES ('p-Block', 'NCERT', 'Dim check', $1::vector)`,
        [makeBasisVector(0, 1537)],
      ),
    ).rejects.toMatchObject({ code: '22000' });

    // RPCs enforce 1536 dims even when target tables have no matching rows
    await expect(
      pool.query(`SELECT * FROM public.match_similar_questions('[1,0,0]'::vector, 5)`),
    ).rejects.toMatchObject({ code: '22000' });

    await expect(
      pool.query(`SELECT public.max_pyq_similarity($1::vector)`, [
        makeBasisVector(0, 768),
      ]),
    ).rejects.toMatchObject({ code: '22000' });

    await expect(
      pool.query(
        `SELECT * FROM public.match_inorganic_facts('p-Block', '[1,0,0]'::vector, 5)`,
      ),
    ).rejects.toMatchObject({ code: '22000' });

    // NULL query_embedding also rejected with 22000
    await expect(
      pool.query(`SELECT public.max_pyq_similarity(NULL::vector)`),
    ).rejects.toMatchObject({ code: '22000' });
  });

  it('orders match_similar_questions by exact cosine similarity over published/auto_validated only', async () => {
    const questionIds: string[] = [];
    const queryVec = makeBasisVector(0);

    try {
      const highPub = await insertQuestionWithStatus(pool, {
        statement: 'Q high published (0.95)',
        status: 'published',
        embedding: makeUnitVectorInPlane(0, 1, 0.95),
      });
      const midAuto = await insertQuestionWithStatus(pool, {
        statement: 'Q mid auto_validated (0.80)',
        status: 'auto_validated',
        embedding: makeUnitVectorInPlane(0, 2, 0.8),
      });
      const lowPub = await insertQuestionWithStatus(pool, {
        statement: 'Q low published (0.50)',
        status: 'published',
        embedding: makeUnitVectorInPlane(0, 3, 0.5),
      });
      const draftExact = await insertQuestionWithStatus(pool, {
        statement: 'Q draft exact (1.0 - must be excluded)',
        status: 'draft',
        embedding: makeBasisVector(0),
      });
      const quarantinedExact = await insertQuestionWithStatus(pool, {
        statement: 'Q quarantined exact (1.0 - must be excluded)',
        status: 'quarantined',
        embedding: makeBasisVector(0),
      });
      const nullEmbeddingPub = await insertQuestionWithStatus(pool, {
        statement: 'Q published null embedding (must be excluded)',
        status: 'published',
        embedding: null,
      });

      questionIds.push(
        highPub,
        midAuto,
        lowPub,
        draftExact,
        quarantinedExact,
        nullEmbeddingPub,
      );

      const allMatches = await pool.query<{
        question_id: string;
        cosine_similarity: number;
      }>(
        `SELECT question_id, cosine_similarity
         FROM public.match_similar_questions($1::vector, 10)`,
        [queryVec],
      );

      expect(allMatches.rows.map((r) => r.question_id)).toEqual([
        highPub,
        midAuto,
        lowPub,
      ]);
      expect(allMatches.rows[0]!.cosine_similarity).toBeCloseTo(0.95, 5);
      expect(allMatches.rows[1]!.cosine_similarity).toBeCloseTo(0.8, 5);
      expect(allMatches.rows[2]!.cosine_similarity).toBeCloseTo(0.5, 5);

      // Verify match_limit caps results while preserving top cosine order
      const top2 = await pool.query<{
        question_id: string;
        cosine_similarity: number;
      }>(
        `SELECT question_id, cosine_similarity
         FROM public.match_similar_questions($1::vector, 2)`,
        [queryVec],
      );
      expect(top2.rows.map((r) => r.question_id)).toEqual([highPub, midAuto]);

      // Verify HNSW index scan path works when seqscan is disabled
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        const indexMatches = await client.query<{ question_id: string }>(
          `SELECT question_id
           FROM public.match_similar_questions($1::vector, 2)`,
          [queryVec],
        );
        expect(indexMatches.rows.map((r) => r.question_id)).toEqual([
          highPub,
          midAuto,
        ]);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    } finally {
      if (questionIds.length > 0) {
        await pool.query(
          `DELETE FROM public.questions WHERE id = ANY($1::uuid[])`,
          [questionIds],
        );
      }
    }
  });

  it('detects max_pyq_similarity > 0.78 threshold violations and returns 0.0 when archive is empty', async () => {
    const pyqIds: string[] = [];
    const queryVec = makeBasisVector(10);

    try {
      // Baseline when no matching PYQ exists
      const emptyRes = await pool.query<{ max_pyq_similarity: number }>(
        `SELECT public.max_pyq_similarity($1::vector) AS max_pyq_similarity`,
        [queryVec],
      );
      expect(emptyRes.rows[0]!.max_pyq_similarity).toBe(0);

      // Insert PYQ below ceiling (0.65)
      const belowRes = await pool.query<{ id: string }>(
        `INSERT INTO public.pyq_archive (subject, year, embedding)
         VALUES ('Physics', 2019, $1::vector)
         RETURNING id`,
        [makeUnitVectorInPlane(10, 11, 0.65)],
      );
      pyqIds.push(belowRes.rows[0]!.id);

      const safeCheck = await pool.query<{ max_pyq_similarity: number }>(
        `SELECT public.max_pyq_similarity($1::vector) AS max_pyq_similarity`,
        [queryVec],
      );
      expect(safeCheck.rows[0]!.max_pyq_similarity).toBeCloseTo(0.65, 5);
      expect(safeCheck.rows[0]!.max_pyq_similarity).toBeLessThanOrEqual(0.78);

      // Insert PYQ right at 0.78 boundary
      const boundaryRes = await pool.query<{ id: string }>(
        `INSERT INTO public.pyq_archive (subject, year, embedding)
         VALUES ('Physics', 2021, $1::vector)
         RETURNING id`,
        [makeUnitVectorInPlane(10, 12, 0.78)],
      );
      pyqIds.push(boundaryRes.rows[0]!.id);

      const boundaryCheck = await pool.query<{ max_pyq_similarity: number }>(
        `SELECT public.max_pyq_similarity($1::vector) AS max_pyq_similarity`,
        [queryVec],
      );
      expect(boundaryCheck.rows[0]!.max_pyq_similarity).toBeCloseTo(0.78, 5);

      // Insert PYQ exceeding 0.78 ceiling (0.86)
      const violationRes = await pool.query<{ id: string }>(
        `INSERT INTO public.pyq_archive (subject, year, embedding)
         VALUES ('Physics', 2024, $1::vector)
         RETURNING id`,
        [makeUnitVectorInPlane(10, 13, 0.86)],
      );
      pyqIds.push(violationRes.rows[0]!.id);

      const violationCheck = await pool.query<{ max_pyq_similarity: number }>(
        `SELECT public.max_pyq_similarity($1::vector) AS max_pyq_similarity`,
        [queryVec],
      );
      expect(violationCheck.rows[0]!.max_pyq_similarity).toBeCloseTo(0.86, 5);
      expect(violationCheck.rows[0]!.max_pyq_similarity).toBeGreaterThan(0.78);
    } finally {
      if (pyqIds.length > 0) {
        await pool.query(
          `DELETE FROM public.pyq_archive WHERE id = ANY($1::uuid[])`,
          [pyqIds],
        );
      }
    }
  });

  it('filters match_inorganic_facts by chapter and orders grounded NCERT/JD_Lee chunks by cosine similarity', async () => {
    const factIds: string[] = [];
    const queryVec = makeBasisVector(20);

    try {
      const insertFact = async (
        chapter: string,
        source: 'NCERT' | 'JD_Lee',
        factText: string,
        embedding: string,
      ): Promise<string> => {
        const res = await pool.query<{ id: string }>(
          `INSERT INTO public.inorganic_knowledge_base (chapter, source, fact_text, embedding)
           VALUES ($1, $2, $3, $4::vector)
           RETURNING id`,
          [chapter, source, factText, embedding],
        );
        return res.rows[0]!.id;
      };

      const coordHigh = await insertFact(
        'Coordination Compounds',
        'NCERT',
        'CN- is a strong field ligand causing low-spin d6 complexes.',
        makeUnitVectorInPlane(20, 21, 0.92),
      );
      const coordMid = await insertFact(
        'Coordination Compounds',
        'JD_Lee',
        'Jahn-Teller distortion occurs strongly in octahedral d9 Cu(II) complexes.',
        makeUnitVectorInPlane(20, 22, 0.74),
      );
      const coordLow = await insertFact(
        'Coordination Compounds',
        'NCERT',
        'Linkage isomerism arises with ambidentate ligands such as NO2- and SCN-.',
        makeUnitVectorInPlane(20, 23, 0.4),
      );
      const pBlockExact = await insertFact(
        'p-Block Elements',
        'NCERT',
        'XeF4 adopts a square planar geometry with two lone pairs.',
        makeBasisVector(20),
      );

      factIds.push(coordHigh, coordMid, coordLow, pBlockExact);

      const chapterMatches = await pool.query<{
        id: string;
        chapter: string;
        source: string;
        fact_text: string;
        cosine_similarity: number;
      }>(
        `SELECT id, chapter, source, fact_text, cosine_similarity
         FROM public.match_inorganic_facts('Coordination Compounds', $1::vector, 2)`,
        [queryVec],
      );

      expect(chapterMatches.rows.map((r) => r.id)).toEqual([coordHigh, coordMid]);
      expect(chapterMatches.rows[0]).toMatchObject({
        id: coordHigh,
        chapter: 'Coordination Compounds',
        source: 'NCERT',
      });
      expect(chapterMatches.rows[1]).toMatchObject({
        id: coordMid,
        chapter: 'Coordination Compounds',
        source: 'JD_Lee',
      });
      expect(chapterMatches.rows[0]!.cosine_similarity).toBeCloseTo(0.92, 5);
      expect(chapterMatches.rows[1]!.cosine_similarity).toBeCloseTo(0.74, 5);

      // NULL target_chapter searches across all chapters
      const crossChapter = await pool.query<{ id: string }>(
        `SELECT id
         FROM public.match_inorganic_facts(NULL, $1::vector, 1)`,
        [queryVec],
      );
      expect(crossChapter.rows.map((r) => r.id)).toEqual([pBlockExact]);
    } finally {
      if (factIds.length > 0) {
        await pool.query(
          `DELETE FROM public.inorganic_knowledge_base WHERE id = ANY($1::uuid[])`,
          [factIds],
        );
      }
    }
  });
});
