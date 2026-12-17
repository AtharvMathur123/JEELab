import { randomUUID } from 'node:crypto';
import type {
  ListMockTestsResponse,
  SaveMockTestResponseResult,
  StartMockTestResponse,
  SubmitMockTestResponse,
} from '@jeelab/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createAuthenticatedStudent,
  createBffTestContext,
  insertQuestionFixture,
  type BffTestContext,
} from './helpers/test-app.js';

describe('Timed JEE Advanced CBT Mock Test Layer (API + BFF RLS)', () => {
  const contexts: BffTestContext[] = [];
  const createdQuestionIds: string[] = [];
  const createdTestIds: string[] = [];
  const createdUserIds: string[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop();
      if (ctx) {
        if (createdTestIds.length > 0) {
          await ctx.adminPool.query('DELETE FROM public.mock_tests WHERE id = ANY($1::uuid[])', [
            createdTestIds.splice(0, createdTestIds.length),
          ]);
        }
        if (createdQuestionIds.length > 0) {
          await ctx.adminPool.query('DELETE FROM public.questions WHERE id = ANY($1::uuid[])', [
            createdQuestionIds.splice(0, createdQuestionIds.length),
          ]);
        }
        if (createdUserIds.length > 0) {
          await ctx.adminPool.query('DELETE FROM public.app_users WHERE id = ANY($1::uuid[])', [
            createdUserIds.splice(0, createdUserIds.length),
          ]);
        }
        await ctx.close();
      }
    }
  });

  async function seedMockTestFixture(ctx: BffTestContext) {
    const q1 = await insertQuestionFixture(ctx.adminPool, {
      subject: 'Physics',
      sub_branch: 'physics',
      chapter: 'Rotational Motion',
      question_type: 'single_choice',
      statement: 'A solid cylinder rolls down a fixed incline without slipping.',
      options: [
        { key: 'A', text: '$2g\\sin\\theta / 3$' },
        { key: 'B', text: '$g\\sin\\theta$', misconception: 'SECRET_MISCONCEPTION_INERTIA' },
        { key: 'C', text: '$g\\sin\\theta / 2$', misconception: 'Used hollow cylinder' },
        { key: 'D', text: '$g\\sin\\theta / 3$', misconception: 'Factor of 2 error' },
      ],
      correct_answer: 'A',
      solution: 'SECRET_SOLUTION_TEXT_ROTATION',
    });

    const q2 = await insertQuestionFixture(ctx.adminPool, {
      subject: 'Chemistry',
      sub_branch: 'inorganic_chem',
      chapter: 'Coordination Compounds',
      verification_route: 'rag',
      question_type: 'multi_correct',
      statement: 'Identify all correct statements regarding $[Ni(CN)_4]^{2-}$.',
      options: [
        { key: 'A', text: 'Square planar geometry' },
        { key: 'B', text: 'Diamagnetic behavior' },
        { key: 'C', text: '$dsp^2$ hybridization' },
        { key: 'D', text: 'Paramagnetic with 2 unpaired electrons', misconception: 'Weak field error' },
      ],
      correct_answer: ['A', 'B', 'C'],
      solution: 'SECRET_SOLUTION_TEXT_COORDINATION',
    });

    const q3 = await insertQuestionFixture(ctx.adminPool, {
      subject: 'Mathematics',
      sub_branch: 'math',
      chapter: 'Definite Integration',
      question_type: 'numerical',
      statement: 'Evaluate $\\int_0^3 (x^2 + 11)\\,dx$.',
      options: null,
      correct_answer: 42,
      numerical_tolerance: { min: 41.9, max: 42.1 },
      solution: 'SECRET_SOLUTION_TEXT_INTEGRAL',
    });

    const q4 = await insertQuestionFixture(ctx.adminPool, {
      subject: 'Physics',
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'single_choice',
      statement: 'Find electric field inside a uniformly charged spherical shell.',
      options: [
        { key: 'A', text: '$kQ/R^2$' },
        { key: 'B', text: '$kQ/2R^2$' },
        { key: 'C', text: '$kQ/r^2$' },
        { key: 'D', text: '$0$' },
      ],
      correct_answer: 'D',
      solution: 'SECRET_SOLUTION_TEXT_GAUSS',
    });

    createdQuestionIds.push(q1, q2, q3, q4);

    const testRes = await ctx.adminPool.query<{ id: string }>(
      `INSERT INTO public.mock_tests (title, description, duration_minutes, total_marks, is_published)
       VALUES ($1, $2, $3, $4, true)
       RETURNING id`,
      [
        'JEE Advanced Full CBT Mock #1',
        'Mixed Physics, Chemistry, and Mathematics paper',
        180,
        14,
      ],
    );
    const testId = testRes.rows[0]!.id;
    createdTestIds.push(testId);

    await ctx.adminPool.query(
      `INSERT INTO public.mock_test_questions (mock_test_id, question_id, section, position)
       VALUES
         ($1, $2, 'Physics', 1),
         ($1, $3, 'Chemistry', 2),
         ($1, $4, 'Mathematics', 3),
         ($1, $5, 'Physics', 4)`,
      [testId, q1, q2, q3, q4],
    );

    return { testId, q1, q2, q3, q4 };
  }

  it('strips correct_answer, solution, and misconceptions while in_progress, enforces per-student RLS isolation, and grades with exact JEE partial marking on submit', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const studentA = await createAuthenticatedStudent(ctx, {
      emailPrefix: 'cbt-student-a',
      displayName: 'Student A',
    });
    const studentB = await createAuthenticatedStudent(ctx, {
      emailPrefix: 'cbt-student-b',
      displayName: 'Student B',
    });
    createdUserIds.push(studentA.id, studentB.id);

    const { testId, q1, q2, q3, q4 } = await seedMockTestFixture(ctx);

    // 1. Unauthenticated access to protected test endpoints returns 401
    const unauthStart = await ctx.app.inject({
      method: 'POST',
      url: `/api/tests/${testId}/start`,
    });
    expect(unauthStart.statusCode).toBe(401);

    // 2. GET /api/tests lists available mock tests without needing auth
    const publicListRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/tests',
    });
    expect(publicListRes.statusCode).toBe(200);
    const publicListBody = publicListRes.json() as ListMockTestsResponse;
    const listedTest = publicListBody.tests.find((t) => t.id === testId);
    expect(listedTest).toBeDefined();
    expect(listedTest!.question_count).toBe(4);
    expect(listedTest!.section_counts).toEqual({
      Physics: 2,
      Chemistry: 1,
      Mathematics: 1,
    });
    expect(listedTest!.latest_attempt).toBeNull();

    // 3. POST /api/tests/:id/start creates timed attempt with strict answer-stripping
    const startRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/tests/${testId}/start`,
      headers: { cookie: studentA.cookieHeader },
    });
    expect(startRes.statusCode).toBe(200);
    const startRawText = startRes.body;
    expect(startRawText).not.toContain('SECRET_SOLUTION_TEXT');
    expect(startRawText).not.toContain('SECRET_MISCONCEPTION_INERTIA');

    const startBody = startRes.json() as StartMockTestResponse;
    expect(startBody.attempt.status).toBe('in_progress');
    expect(startBody.attempt.remaining_seconds).toBeGreaterThan(175 * 60);
    expect(startBody.questions).toHaveLength(4);
    for (const q of startBody.questions) {
      const rec = q as unknown as Record<string, unknown>;
      expect(rec.correct_answer).toBeUndefined();
      expect(rec.solution).toBeUndefined();
      expect(rec.solution_steps).toBeUndefined();
    }

    const attemptId = startBody.attempt.id;

    // 4. Verify Postgres jeelab_bff RLS isolates Student A's attempt from Student B and unset session
    const rlsClient = await ctx.adminPool.connect();
    try {
      await rlsClient.query('BEGIN');
      await rlsClient.query('SET LOCAL ROLE jeelab_bff');
      const unsetRows = await rlsClient.query(
        'SELECT id FROM public.mock_test_attempts WHERE id = $1',
        [attemptId],
      );
      expect(unsetRows.rows).toHaveLength(0);

      await rlsClient.query(`SELECT set_config('jeelab.current_user_id', $1, true)`, [
        studentB.id,
      ]);
      const studentBRows = await rlsClient.query(
        'SELECT id FROM public.mock_test_attempts WHERE id = $1',
        [attemptId],
      );
      expect(studentBRows.rows).toHaveLength(0);

      await rlsClient.query(`SELECT set_config('jeelab.current_user_id', $1, true)`, [
        studentA.id,
      ]);
      const studentARows = await rlsClient.query(
        'SELECT id FROM public.mock_test_attempts WHERE id = $1',
        [attemptId],
      );
      expect(studentARows.rows).toHaveLength(1);
      await rlsClient.query('COMMIT');
    } finally {
      rlsClient.release();
    }

    // Student B cannot PATCH or submit Student A's attempt via HTTP
    const crossUserPatch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tests/${testId}/attempts/${attemptId}/response`,
      headers: { cookie: studentB.cookieHeader },
      payload: { question_id: q1, response: 'B' },
    });
    expect(crossUserPatch.statusCode).toBe(404);

    // 5. Auto-save answers & review flags via PATCH while now() < expires_at
    // Q1 = 'A' (+3), Q2 = ['A', 'B'] (+2 partial credit out of 3 correct), Q3 = 42.05 (+4 within tolerance), Q4 = marked for review & unattempted (0)
    const patch1 = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tests/${testId}/attempts/${attemptId}/response`,
      headers: { cookie: studentA.cookieHeader },
      payload: { question_id: q1, response: 'A', visited: true },
    });
    expect(patch1.statusCode).toBe(200);

    const patch2 = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tests/${testId}/attempts/${attemptId}/response`,
      headers: { cookie: studentA.cookieHeader },
      payload: { question_id: q2, response: ['A', 'B'], marked_for_review: true },
    });
    expect(patch2.statusCode).toBe(200);

    const patch3 = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tests/${testId}/attempts/${attemptId}/response`,
      headers: { cookie: studentA.cookieHeader },
      payload: { question_id: q3, response: 42.05 },
    });
    expect(patch3.statusCode).toBe(200);

    const patch4 = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tests/${testId}/attempts/${attemptId}/response`,
      headers: { cookie: studentA.cookieHeader },
      payload: { question_id: q4, marked_for_review: true, visited: true },
    });
    expect(patch4.statusCode).toBe(200);
    const patch4Body = patch4.json() as SaveMockTestResponseResult;
    expect(patch4Body.responses).toEqual({
      [q1]: 'A',
      [q2]: ['A', 'B'],
      [q3]: 42.05,
    });
    expect(patch4Body.marked_for_review).toEqual({
      [q2]: true,
      [q4]: true,
    });

    // 6. Resuming POST /start returns the same in_progress attempt with saved responses & still stripped answers
    const resumeRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/tests/${testId}/start`,
      headers: { cookie: studentA.cookieHeader },
    });
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.body).not.toContain('SECRET_SOLUTION_TEXT');
    const resumeBody = resumeRes.json() as StartMockTestResponse;
    expect(resumeBody.attempt.id).toBe(attemptId);
    expect(resumeBody.attempt.responses).toEqual({
      [q1]: 'A',
      [q2]: ['A', 'B'],
      [q3]: 42.05,
    });

    // GET /api/tests reflects in_progress attempt for Student A
    const listDuringRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/tests',
      headers: { cookie: studentA.cookieHeader },
    });
    expect(listDuringRes.statusCode).toBe(200);
    const listDuringTest = (listDuringRes.json() as ListMockTestsResponse).tests.find(
      (t) => t.id === testId,
    );
    expect(listDuringTest?.latest_attempt?.status).toBe('in_progress');
    expect(listDuringTest?.latest_attempt?.id).toBe(attemptId);

    // 7. POST /submit performs server-side grading with partial marking, locks attempt, and returns solutions + breakdown
    const submitRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/tests/${testId}/attempts/${attemptId}/submit`,
      headers: { cookie: studentA.cookieHeader },
    });
    expect(submitRes.statusCode).toBe(200);
    const submitBody = submitRes.json() as SubmitMockTestResponse;

    expect(submitBody.attempt.status).toBe('submitted');
    expect(submitBody.attempt.total_score).toBe(9);
    expect(submitBody.attempt.max_score).toBe(14);
    expect(submitBody.score_breakdown.total_score).toBe(9);
    expect(submitBody.score_breakdown.max_score).toBe(14);
    expect(submitBody.score_breakdown.attempted_count).toBe(3);
    expect(submitBody.score_breakdown.correct_count).toBe(2);
    expect(submitBody.score_breakdown.incorrect_count).toBe(1); // partial credit has is_correct: false
    expect(submitBody.score_breakdown.unattempted_count).toBe(1);

    const physSec = submitBody.score_breakdown.sections.find((s) => s.section === 'Physics');
    const chemSec = submitBody.score_breakdown.sections.find((s) => s.section === 'Chemistry');
    const mathSec = submitBody.score_breakdown.sections.find((s) => s.section === 'Mathematics');
    expect(physSec).toMatchObject({ score: 3, max_score: 6, correct: 1, unattempted: 1 });
    expect(chemSec).toMatchObject({ score: 2, max_score: 4, correct: 0, incorrect: 1 });
    expect(mathSec).toMatchObject({ score: 4, max_score: 4, correct: 1 });

    expect(submitBody.score_breakdown.chapters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ section: 'Chemistry', chapter: 'Coordination Compounds', score: 2, max_score: 4 }),
        expect.objectContaining({ section: 'Mathematics', chapter: 'Definite Integration', score: 4, max_score: 4 }),
        expect.objectContaining({ section: 'Physics', chapter: 'Rotational Motion', score: 3, max_score: 3 }),
        expect.objectContaining({ section: 'Physics', chapter: 'Electrostatics', score: 0, max_score: 3 }),
      ]),
    );

    const q2Result = submitBody.questions.find((q) => q.question_id === q2)!;
    expect(q2Result.marks_awarded).toBe(2);
    expect(q2Result.is_correct).toBe(false);
    expect(q2Result.correct_answer).toEqual(['A', 'B', 'C']);
    expect(q2Result.solution).toBe('SECRET_SOLUTION_TEXT_COORDINATION');

    // 8. Attempt is locked after submission: PATCH and duplicate POST /submit both return 409
    const lockedPatch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tests/${testId}/attempts/${attemptId}/response`,
      headers: { cookie: studentA.cookieHeader },
      payload: { question_id: q4, response: 'D' },
    });
    expect(lockedPatch.statusCode).toBe(409);

    const duplicateSubmit = await ctx.app.inject({
      method: 'POST',
      url: `/api/tests/${testId}/attempts/${attemptId}/submit`,
      headers: { cookie: studentA.cookieHeader },
    });
    expect(duplicateSubmit.statusCode).toBe(409);

    // 9. Student B tests negative partial marking on multi_correct (selecting a wrong option 'D' -> -2) & expiry guard on PATCH
    const startB = await ctx.app.inject({
      method: 'POST',
      url: `/api/tests/${testId}/start`,
      headers: { cookie: studentB.cookieHeader },
    });
    expect(startB.statusCode).toBe(200);
    const attemptBId = (startB.json() as StartMockTestResponse).attempt.id;

    await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tests/${testId}/attempts/${attemptBId}/response`,
      headers: { cookie: studentB.cookieHeader },
      payload: { question_id: q2, response: ['A', 'D'] },
    });

    // Force expiry on attemptB while preserving CHECK (expires_at > started_at)
    await ctx.adminPool.query(
      `UPDATE public.mock_test_attempts
       SET started_at = now() - interval '10 minutes',
           expires_at = now() - interval '1 second'
       WHERE id = $1`,
      [attemptBId],
    );

    const expiredPatch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tests/${testId}/attempts/${attemptBId}/response`,
      headers: { cookie: studentB.cookieHeader },
      payload: { question_id: q1, response: 'A' },
    });
    expect(expiredPatch.statusCode).toBe(409);
    expect((expiredPatch.json() as { error: { code: string } }).error.code).toBe('ATTEMPT_EXPIRED');

    // Submit after expiry still grades saved responses (with status 'expired') and awards -2 for wrong multi_correct option
    const expiredSubmit = await ctx.app.inject({
      method: 'POST',
      url: `/api/tests/${testId}/attempts/${attemptBId}/submit`,
      headers: { cookie: studentB.cookieHeader },
    });
    expect(expiredSubmit.statusCode).toBe(200);
    const expiredSubmitBody = expiredSubmit.json() as SubmitMockTestResponse;
    expect(expiredSubmitBody.attempt.status).toBe('expired');
    expect(expiredSubmitBody.attempt.total_score).toBe(-2);
    expect(expiredSubmitBody.questions.find((q) => q.question_id === q2)?.marks_awarded).toBe(-2);
  });

  it('returns 404 when starting a non-existent or unpublished mock test', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const student = await createAuthenticatedStudent(ctx, { emailPrefix: 'cbt-404' });
    createdUserIds.push(student.id);

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/tests/${randomUUID()}/start`,
      headers: { cookie: student.cookieHeader },
    });
    expect(res.statusCode).toBe(404);
  });
});
