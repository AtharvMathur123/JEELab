import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createTestPool } from './helpers/db.js';

interface DraftOptions {
  statement?: string;
  questionType?: 'single_choice' | 'multi_correct' | 'numerical' | 'match_list' | 'paragraph';
  verificationRoute?: 'sympy' | 'rdkit' | 'rag';
  diagramSource?: string | null;
  diagramUrl?: string | null;
}

async function createDraftQuestion(
  pool: Pool,
  opts: DraftOptions = {},
): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO public.questions (
       statement,
       options,
       correct_answer,
       question_type,
       solution,
       verification_route,
       diagram_source,
       diagram_url,
       subject,
       sub_branch,
       chapter
     ) VALUES (
       $1,
       '["A","B","C","D"]'::jsonb,
       '"A"'::jsonb,
       $2,
       'Step-by-step derivation.',
       $3,
       $4,
       $5,
       'Physics',
       'physics',
       'Electrostatics'
     )
     RETURNING id`,
    [
      opts.statement ?? 'Find electric flux through the Gaussian surface.',
      opts.questionType ?? 'single_choice',
      opts.verificationRoute ?? 'sympy',
      opts.diagramSource ?? null,
      opts.diagramUrl ?? null,
    ],
  );
  return res.rows[0]!.id;
}

async function insertPassingGateLogs(
  pool: Pool,
  questionId: string,
  opts: {
    skipGate?: 'subject_verifier' | 'dual_solver' | 'pyq_similarity' | 'syllabus_check' | 'vlm';
    includeVlm?: boolean;
    dualSolverPassed?: boolean;
    solverAAssumptions?: string[] | null;
    solverBAssumptions?: string[] | null;
  } = {},
): Promise<void> {
  const specs: Array<{
    gateName: string;
    passed: boolean;
    a: string[] | null;
    b: string[] | null;
  }> = [];

  if (opts.skipGate !== 'subject_verifier') {
    specs.push({ gateName: 'subject_verifier', passed: true, a: null, b: null });
  }
  if (opts.skipGate !== 'dual_solver') {
    specs.push({
      gateName: 'dual_solver',
      passed: opts.dualSolverPassed ?? true,
      a:
        opts.solverAAssumptions !== undefined
          ? opts.solverAAssumptions
          : ['Quasi-static equilibrium holds at every instant'],
      b:
        opts.solverBAssumptions !== undefined
          ? opts.solverBAssumptions
          : ['Fringe electric field effects are negligible'],
    });
  }
  if (opts.skipGate !== 'pyq_similarity') {
    specs.push({ gateName: 'pyq_similarity', passed: true, a: null, b: null });
  }
  if (opts.skipGate !== 'syllabus_check') {
    specs.push({ gateName: 'syllabus_check', passed: true, a: null, b: null });
  }
  if (opts.includeVlm && opts.skipGate !== 'vlm') {
    specs.push({ gateName: 'vlm', passed: true, a: null, b: null });
  }

  for (const spec of specs) {
    await pool.query(
      `INSERT INTO public.validation_gate_logs (
         question_id, gate_name, passed, solver_a_assumptions, solver_b_assumptions, details
       ) VALUES ($1, $2, $3, $4, $5, '{"verified":true}'::jsonb)`,
      [questionId, spec.gateName, spec.passed, spec.a, spec.b],
    );
  }
}

async function applyValidValidationColumns(
  pool: Pool,
  questionId: string,
  overrides: {
    targetStatus?: 'auto_validated' | 'published';
    verificationScript?: string | null;
    verificationOutput?: Record<string, unknown> | null;
    distractorsVerified?: boolean;
    solverAModel?: string | null;
    solverBModel?: string | null;
    solverAgreementType?: 'unanimous' | 'symbolic_tiebreak' | null;
    syllabusVerified?: boolean;
    qualityScore?: number | null;
    pyqSimilarityScore?: number | null;
    vlmVerified?: boolean;
  } = {},
): Promise<void> {
  await pool.query(
    `UPDATE public.questions
     SET status = $2,
         verification_script = $3,
         verification_output = $4::jsonb,
         distractors_verified = $5,
         solver_a_model = $6,
         solver_b_model = $7,
         solver_agreement_type = $8,
         syllabus_verified = $9,
         quality_score = $10,
         pyq_similarity_score = $11,
         vlm_verified = $12
     WHERE id = $1`,
    [
      questionId,
      overrides.targetStatus ?? 'auto_validated',
      overrides.verificationScript !== undefined
        ? overrides.verificationScript
        : 'import sympy as sp\nans = sp.Rational(1, 2)',
      overrides.verificationOutput !== undefined
        ? overrides.verificationOutput === null
          ? null
          : JSON.stringify(overrides.verificationOutput)
        : JSON.stringify({ answer: '1/2' }),
      overrides.distractorsVerified ?? true,
      overrides.solverAModel !== undefined ? overrides.solverAModel : 'gemini-2.5-pro',
      overrides.solverBModel !== undefined ? overrides.solverBModel : 'gemini-2.5-flash',
      overrides.solverAgreementType !== undefined
        ? overrides.solverAgreementType
        : 'unanimous',
      overrides.syllabusVerified ?? true,
      overrides.qualityScore !== undefined ? overrides.qualityScore : 8.5,
      overrides.pyqSimilarityScore !== undefined ? overrides.pyqSimilarityScore : 0.42,
      overrides.vlmVerified ?? false,
    ],
  );
}

describe('Phase 1 Question State Machine Triggers', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('requires new questions to start in draft, logs initial insert, and bumps updated_at on UPDATE', async () => {
    const createdIds: string[] = [];

    try {
      // Direct insert into non-draft statuses must be rejected
      for (const badStatus of [
        'repairing',
        'auto_validated',
        'published',
        'quarantined',
        'fixed',
        'retired',
      ] as const) {
        await expect(
          pool.query(
            `INSERT INTO public.questions (
               statement, question_type, verification_route, subject, sub_branch, chapter, status
             ) VALUES ('Bypass insert', 'numerical', 'sympy', 'Physics', 'physics', 'Optics', $1)`,
            [badStatus],
          ),
        ).rejects.toThrow(/Illegal initial question status/i);
      }

      // Valid draft insert with older updated_at to verify UPDATE bump
      const ins = await pool.query<{
        id: string;
        status: string;
        updated_at: Date;
      }>(
        `INSERT INTO public.questions (
           statement, question_type, verification_route, subject, sub_branch, chapter, updated_at
         ) VALUES (
           'Compute focal length of thin biconvex lens.',
           'numerical', 'sympy', 'Physics', 'physics', 'Ray Optics',
           now() - interval '10 minutes'
         )
         RETURNING id, status::text, updated_at`,
      );
      const qId = ins.rows[0]!.id;
      createdIds.push(qId);
      expect(ins.rows[0]!.status).toBe('draft');

      // AFTER INSERT trigger logged initial status with valid FK
      const trans1 = await pool.query<{
        from_status: string | null;
        to_status: string;
        reason: string;
      }>(
        `SELECT from_status::text, to_status::text, reason
         FROM public.question_status_transitions
         WHERE question_id = $1
         ORDER BY created_at ASC`,
        [qId],
      );
      expect(trans1.rows).toEqual([
        { from_status: null, to_status: 'draft', reason: 'initial insert' },
      ]);

      // Updating a non-status field bumps updated_at and does NOT insert duplicate transition log
      const upd = await pool.query<{ updated_at: Date }>(
        `UPDATE public.questions
         SET topic = 'Lens Maker Formula'
         WHERE id = $1
         RETURNING updated_at`,
        [qId],
      );
      expect(upd.rows[0]!.updated_at.getTime()).toBeGreaterThan(
        ins.rows[0]!.updated_at.getTime(),
      );

      const trans2 = await pool.query(
        `SELECT id FROM public.question_status_transitions WHERE question_id = $1`,
        [qId],
      );
      expect(trans2.rows).toHaveLength(1);
    } finally {
      if (createdIds.length > 0) {
        await pool.query(`DELETE FROM public.questions WHERE id = ANY($1::uuid[])`, [
          createdIds,
        ]);
      }
    }
  });

  it('allows full valid lifecycle flows and records complete transition audit history', async () => {
    const createdIds: string[] = [];

    try {
      // Flow 1: draft -> auto_validated -> published -> retired (no diagram)
      const q1 = await createDraftQuestion(pool, {
        statement: 'Happy path question without diagram',
      });
      createdIds.push(q1);

      await insertPassingGateLogs(pool, q1);
      await applyValidValidationColumns(pool, q1, {
        targetStatus: 'auto_validated',
        pyqSimilarityScore: 0.85, // exact 0.85 ceiling is allowed
      });
      await pool.query(
        `UPDATE public.questions SET status = 'published' WHERE id = $1`,
        [q1],
      );
      await pool.query(
        `UPDATE public.questions SET status = 'retired' WHERE id = $1`,
        [q1],
      );

      const history1 = await pool.query<{
        from_status: string | null;
        to_status: string;
      }>(
        `SELECT from_status::text, to_status::text
         FROM public.question_status_transitions
         WHERE question_id = $1
         ORDER BY created_at ASC, id ASC`,
        [q1],
      );
      expect(history1.rows).toEqual([
        { from_status: null, to_status: 'draft' },
        { from_status: 'draft', to_status: 'auto_validated' },
        { from_status: 'auto_validated', to_status: 'published' },
        { from_status: 'published', to_status: 'retired' },
      ]);

      // Flow 2: draft -> repairing -> repairing (same-state) -> auto_validated -> published -> quarantined -> fixed -> published (with diagram + VLM)
      const q2 = await createDraftQuestion(pool, {
        statement: 'Diagram question entering repair loop',
        diagramSource: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>',
      });
      createdIds.push(q2);

      await pool.query(
        `UPDATE public.questions SET status = 'repairing', repair_attempts = 1 WHERE id = $1`,
        [q2],
      );
      // Staying in repairing (repair_attempts = 2) succeeds without spurious self-transition log
      await pool.query(
        `UPDATE public.questions SET status = 'repairing', repair_attempts = 2 WHERE id = $1`,
        [q2],
      );

      await insertPassingGateLogs(pool, q2, { includeVlm: true });
      await applyValidValidationColumns(pool, q2, {
        targetStatus: 'auto_validated',
        vlmVerified: true,
        solverAgreementType: 'symbolic_tiebreak',
      });
      await pool.query(
        `UPDATE public.questions SET status = 'published' WHERE id = $1`,
        [q2],
      );
      await pool.query(
        `UPDATE public.questions SET status = 'quarantined' WHERE id = $1`,
        [q2],
      );
      await pool.query(
        `UPDATE public.questions SET status = 'fixed' WHERE id = $1`,
        [q2],
      );
      await pool.query(
        `UPDATE public.questions SET status = 'published' WHERE id = $1`,
        [q2],
      );

      const history2 = await pool.query<{
        from_status: string | null;
        to_status: string;
      }>(
        `SELECT from_status::text, to_status::text
         FROM public.question_status_transitions
         WHERE question_id = $1
         ORDER BY created_at ASC, id ASC`,
        [q2],
      );
      expect(history2.rows).toEqual([
        { from_status: null, to_status: 'draft' },
        { from_status: 'draft', to_status: 'repairing' },
        { from_status: 'repairing', to_status: 'auto_validated' },
        { from_status: 'auto_validated', to_status: 'published' },
        { from_status: 'published', to_status: 'quarantined' },
        { from_status: 'quarantined', to_status: 'fixed' },
        { from_status: 'fixed', to_status: 'published' },
      ]);

      // Flow 3: quarantined -> published direct restore & fixed -> auto_validated -> published
      const q3 = await createDraftQuestion(pool, {
        statement: 'Quarantine restore and fixed re-validation flow',
        questionType: 'numerical',
        verificationRoute: 'rdkit',
      });
      createdIds.push(q3);
      await insertPassingGateLogs(pool, q3);
      await applyValidValidationColumns(pool, q3, {
        targetStatus: 'auto_validated',
        distractorsVerified: false, // allowed for rdkit + numerical
      });
      await pool.query(`UPDATE public.questions SET status = 'published' WHERE id = $1`, [
        q3,
      ]);
      await pool.query(`UPDATE public.questions SET status = 'quarantined' WHERE id = $1`, [
        q3,
      ]);
      await pool.query(`UPDATE public.questions SET status = 'published' WHERE id = $1`, [
        q3,
      ]);
      await pool.query(`UPDATE public.questions SET status = 'quarantined' WHERE id = $1`, [
        q3,
      ]);
      await pool.query(`UPDATE public.questions SET status = 'fixed' WHERE id = $1`, [q3]);
      await pool.query(`UPDATE public.questions SET status = 'auto_validated' WHERE id = $1`, [
        q3,
      ]);
      await pool.query(`UPDATE public.questions SET status = 'retired' WHERE id = $1`, [q3]);
    } finally {
      if (createdIds.length > 0) {
        await pool.query(`DELETE FROM public.questions WHERE id = ANY($1::uuid[])`, [
          createdIds,
        ]);
      }
    }
  });

  it('rejects all illegal state transitions including draft -> published and retired -> any', async () => {
    const createdIds: string[] = [];

    try {
      // 1. From draft (even with all gate fields & gate logs populated, draft -> published is illegal!)
      const qDraft = await createDraftQuestion(pool);
      createdIds.push(qDraft);
      await insertPassingGateLogs(pool, qDraft);

      for (const illegal of ['published', 'quarantined', 'fixed'] as const) {
        await expect(
          pool.query(
            `UPDATE public.questions
             SET status = $2,
                 verification_script = 'ans = 1',
                 verification_output = '{"ans":1}'::jsonb,
                 distractors_verified = true,
                 solver_a_model = 'gemini-2.5-pro',
                 solver_b_model = 'gemini-2.5-flash',
                 solver_agreement_type = 'unanimous',
                 syllabus_verified = true,
                 quality_score = 9.0,
                 pyq_similarity_score = 0.25
             WHERE id = $1`,
            [qDraft, illegal],
          ),
        ).rejects.toThrow(/Illegal question status transition: draft ->/i);
      }

      // 2. From repairing
      const qRepairing = await createDraftQuestion(pool);
      createdIds.push(qRepairing);
      await insertPassingGateLogs(pool, qRepairing);
      await pool.query(`UPDATE public.questions SET status = 'repairing' WHERE id = $1`, [
        qRepairing,
      ]);

      for (const illegal of ['draft', 'published', 'quarantined', 'fixed'] as const) {
        await expect(
          applyValidValidationColumns(pool, qRepairing, {
            targetStatus: illegal as 'published',
          }),
        ).rejects.toThrow(/Illegal question status transition: repairing ->/i);
      }

      // 3. From auto_validated
      const qAuto = await createDraftQuestion(pool);
      createdIds.push(qAuto);
      await insertPassingGateLogs(pool, qAuto);
      await applyValidValidationColumns(pool, qAuto, { targetStatus: 'auto_validated' });

      for (const illegal of ['draft', 'repairing', 'quarantined', 'fixed'] as const) {
        await expect(
          pool.query(`UPDATE public.questions SET status = $2 WHERE id = $1`, [
            qAuto,
            illegal,
          ]),
        ).rejects.toThrow(/Illegal question status transition: auto_validated ->/i);
      }

      // 4. From published
      await pool.query(`UPDATE public.questions SET status = 'published' WHERE id = $1`, [
        qAuto,
      ]);
      for (const illegal of ['draft', 'repairing', 'auto_validated', 'fixed'] as const) {
        await expect(
          pool.query(`UPDATE public.questions SET status = $2 WHERE id = $1`, [
            qAuto,
            illegal,
          ]),
        ).rejects.toThrow(/Illegal question status transition: published ->/i);
      }

      // 5. From quarantined
      await pool.query(`UPDATE public.questions SET status = 'quarantined' WHERE id = $1`, [
        qAuto,
      ]);
      for (const illegal of ['draft', 'repairing', 'auto_validated'] as const) {
        await expect(
          pool.query(`UPDATE public.questions SET status = $2 WHERE id = $1`, [
            qAuto,
            illegal,
          ]),
        ).rejects.toThrow(/Illegal question status transition: quarantined ->/i);
      }

      // 6. From fixed
      await pool.query(`UPDATE public.questions SET status = 'fixed' WHERE id = $1`, [
        qAuto,
      ]);
      for (const illegal of ['draft', 'repairing', 'quarantined'] as const) {
        await expect(
          pool.query(`UPDATE public.questions SET status = $2 WHERE id = $1`, [
            qAuto,
            illegal,
          ]),
        ).rejects.toThrow(/Illegal question status transition: fixed ->/i);
      }

      // 7. From retired (terminal)
      await pool.query(`UPDATE public.questions SET status = 'retired' WHERE id = $1`, [
        qAuto,
      ]);
      for (const illegal of [
        'draft',
        'repairing',
        'auto_validated',
        'published',
        'quarantined',
        'fixed',
      ] as const) {
        await expect(
          pool.query(`UPDATE public.questions SET status = $2 WHERE id = $1`, [
            qAuto,
            illegal,
          ]),
        ).rejects.toThrow(/Illegal question status transition: retired ->/i);
      }
    } finally {
      if (createdIds.length > 0) {
        await pool.query(`DELETE FROM public.questions WHERE id = ANY($1::uuid[])`, [
          createdIds,
        ]);
      }
    }
  });

  it('blocks auto_validated/published when PYQ similarity > 0.85, VLM proof is missing, or gate logs/assumptions are missing', async () => {
    const createdIds: string[] = [];

    try {
      // Case 1: pyq_similarity_score = 0.86 (exceeds 0.85 ceiling)
      const qPyq = await createDraftQuestion(pool);
      createdIds.push(qPyq);
      await insertPassingGateLogs(pool, qPyq);
      await expect(
        applyValidValidationColumns(pool, qPyq, { pyqSimilarityScore: 0.86 }),
      ).rejects.toThrow(/pyq_similarity_score/i);

      await expect(
        applyValidValidationColumns(pool, qPyq, { pyqSimilarityScore: null }),
      ).rejects.toThrow(/pyq_similarity_score/i);

      // Case 2: diagram_source present with vlm_verified = false
      const qDiagSrc = await createDraftQuestion(pool, {
        diagramSource: '<svg><line x1="0" y1="0" x2="10" y2="10"/></svg>',
      });
      createdIds.push(qDiagSrc);
      await insertPassingGateLogs(pool, qDiagSrc, { includeVlm: true });
      await expect(
        applyValidValidationColumns(pool, qDiagSrc, { vlmVerified: false }),
      ).rejects.toThrow(/vlm_verified/i);

      // Case 3: diagram_url present with vlm_verified = false
      const qDiagUrl = await createDraftQuestion(pool, {
        diagramUrl: 'https://storage.local/diagrams/circuit.svg',
      });
      createdIds.push(qDiagUrl);
      await insertPassingGateLogs(pool, qDiagUrl, { includeVlm: true });
      await expect(
        applyValidValidationColumns(pool, qDiagUrl, { vlmVerified: false }),
      ).rejects.toThrow(/vlm_verified/i);

      // Case 4: diagram present with vlm_verified = true, but missing passed 'vlm' row in validation_gate_logs
      const qMissingVlmLog = await createDraftQuestion(pool, {
        diagramSource: '<svg><rect width="10" height="10"/></svg>',
      });
      createdIds.push(qMissingVlmLog);
      await insertPassingGateLogs(pool, qMissingVlmLog, { includeVlm: false });
      await expect(
        applyValidValidationColumns(pool, qMissingVlmLog, { vlmVerified: true }),
      ).rejects.toThrow(/missing passed vlm row/i);

      // Case 5: missing dual_solver gate log completely
      const qNoDualLog = await createDraftQuestion(pool);
      createdIds.push(qNoDualLog);
      await insertPassingGateLogs(pool, qNoDualLog, { skipGate: 'dual_solver' });
      await expect(applyValidValidationColumns(pool, qNoDualLog)).rejects.toThrow(
        /dual_solver/i,
      );

      // Case 6: dual_solver log present with empty/blank solver_a_assumptions or solver_b_assumptions
      const qEmptyAssumpA = await createDraftQuestion(pool);
      createdIds.push(qEmptyAssumpA);
      await insertPassingGateLogs(pool, qEmptyAssumpA, {
        solverAAssumptions: [],
      });
      await expect(applyValidValidationColumns(pool, qEmptyAssumpA)).rejects.toThrow(
        /solver_a_assumptions/i,
      );

      const qBlankAssumpB = await createDraftQuestion(pool);
      createdIds.push(qBlankAssumpB);
      await insertPassingGateLogs(pool, qBlankAssumpB, {
        solverBAssumptions: ['   '],
      });
      await expect(applyValidValidationColumns(pool, qBlankAssumpB)).rejects.toThrow(
        /solver_b_assumptions/i,
      );

      const qFailedDualLog = await createDraftQuestion(pool);
      createdIds.push(qFailedDualLog);
      await insertPassingGateLogs(pool, qFailedDualLog, {
        dualSolverPassed: false,
      });
      await expect(applyValidValidationColumns(pool, qFailedDualLog)).rejects.toThrow(
        /dual_solver/i,
      );

      // Case 7: missing subject_verifier, pyq_similarity, or syllabus_check gate log
      for (const skipped of [
        'subject_verifier',
        'pyq_similarity',
        'syllabus_check',
      ] as const) {
        const qMissingGate = await createDraftQuestion(pool);
        createdIds.push(qMissingGate);
        await insertPassingGateLogs(pool, qMissingGate, { skipGate: skipped });
        await expect(applyValidValidationColumns(pool, qMissingGate)).rejects.toThrow(
          new RegExp(skipped, 'i'),
        );
      }

      // Case 8: missing required columns (verification_script, verification_output, distractors_verified, solver models, syllabus_verified, quality_score)
      const qCols = await createDraftQuestion(pool);
      createdIds.push(qCols);
      await insertPassingGateLogs(pool, qCols);

      await expect(
        applyValidValidationColumns(pool, qCols, { verificationScript: '   ' }),
      ).rejects.toThrow(/verification_script/i);

      await expect(
        applyValidValidationColumns(pool, qCols, { verificationOutput: null }),
      ).rejects.toThrow(/verification_output/i);

      await expect(
        applyValidValidationColumns(pool, qCols, { distractorsVerified: false }),
      ).rejects.toThrow(/distractors_verified/i);

      await expect(
        applyValidValidationColumns(pool, qCols, { solverAModel: null }),
      ).rejects.toThrow(/solver_a_model/i);

      await expect(
        applyValidValidationColumns(pool, qCols, { solverAgreementType: null }),
      ).rejects.toThrow(/solver_agreement_type/i);

      await expect(
        applyValidValidationColumns(pool, qCols, { syllabusVerified: false }),
      ).rejects.toThrow(/syllabus_verified/i);

      await expect(
        applyValidValidationColumns(pool, qCols, { qualityScore: null }),
      ).rejects.toThrow(/quality_score/i);

      // Case 9: Same-status tampering on already-published question is also blocked
      await applyValidValidationColumns(pool, qCols);
      await pool.query(`UPDATE public.questions SET status = 'published' WHERE id = $1`, [
        qCols,
      ]);
      await expect(
        pool.query(
          `UPDATE public.questions SET pyq_similarity_score = 0.86 WHERE id = $1`,
          [qCols],
        ),
      ).rejects.toThrow(/pyq_similarity_score/i);
    } finally {
      if (createdIds.length > 0) {
        await pool.query(`DELETE FROM public.questions WHERE id = ANY($1::uuid[])`, [
          createdIds,
        ]);
      }
    }
  });
});
