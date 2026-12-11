import { randomUUID } from 'node:crypto';
import {
  ApiErrorResponseSchema,
  PublicQuestionDetailSchema,
  SubmitAnswerResponseSchema,
  type QuestionOptions,
} from '@jeelab/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { StatsRefreshJob, gradeQuestionAnswer } from '../src/index.js';
import {
  createAuthenticatedStudent,
  createBffTestContext,
  insertQuestionFixture,
  type BffTestContext,
} from './helpers/test-app.js';

describe('Task 4.4: JEE Advanced grading engine & answer submission endpoint', () => {
  const contexts: BffTestContext[] = [];
  const createdQuestionIds: string[] = [];
  const createdUserIds: string[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop();
      if (ctx) {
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
        await ctx.adminPool.query('SELECT public.refresh_user_stats()');
        await ctx.close();
      }
    }
  });

  describe('Pure deterministic JEE Advanced grading engine', () => {
    const mcqOptions: QuestionOptions = [
      { key: 'A', text: 'Option A' },
      { key: 'B', text: 'Option B', misconception: 'Sign error' },
      { key: 'C', text: 'Option C', misconception: 'Factor of 2' },
      { key: 'D', text: 'Option D', misconception: 'Wrong boundary condition' },
    ];

    it('grades single_choice with +3 full marks, -1 negative marking, and 0 unattempted', () => {
      expect(
        gradeQuestionAnswer({
          question_type: 'single_choice',
          options: mcqOptions,
          correct_answer: 'A',
          numerical_tolerance: null,
          selected_answer: 'A',
        }),
      ).toEqual({ is_correct: true, marks_awarded: 3, unattempted: false });

      expect(
        gradeQuestionAnswer({
          question_type: 'single_choice',
          options: mcqOptions,
          correct_answer: 'A',
          numerical_tolerance: null,
          selected_answer: 'B',
        }),
      ).toEqual({ is_correct: false, marks_awarded: -1, unattempted: false });

      expect(
        gradeQuestionAnswer({
          question_type: 'single_choice',
          options: mcqOptions,
          correct_answer: 'A',
          numerical_tolerance: null,
          selected_answer: null,
        }),
      ).toEqual({ is_correct: false, marks_awarded: 0, unattempted: true });
    });

    it('grades multi_correct using official JEE Advanced partial and negative marking', () => {
      // 3 correct options: ['A', 'B', 'C']
      expect(
        gradeQuestionAnswer({
          question_type: 'multi_correct',
          options: mcqOptions,
          correct_answer: ['A', 'B', 'C'],
          numerical_tolerance: null,
          selected_answer: ['C', 'A', 'B'],
        }),
      ).toMatchObject({
        is_correct: true,
        marks_awarded: 4,
        unattempted: false,
        correct_selected_count: 3,
        incorrect_selected_count: 0,
      });

      expect(
        gradeQuestionAnswer({
          question_type: 'multi_correct',
          options: mcqOptions,
          correct_answer: ['A', 'B', 'C'],
          numerical_tolerance: null,
          selected_answer: ['A', 'B'],
        }),
      ).toMatchObject({
        is_correct: false,
        marks_awarded: 2,
        unattempted: false,
        correct_selected_count: 2,
        incorrect_selected_count: 0,
      });

      expect(
        gradeQuestionAnswer({
          question_type: 'multi_correct',
          options: mcqOptions,
          correct_answer: ['A', 'B', 'C'],
          numerical_tolerance: null,
          selected_answer: ['B'],
        }),
      ).toMatchObject({
        is_correct: false,
        marks_awarded: 1,
        unattempted: false,
        correct_selected_count: 1,
        incorrect_selected_count: 0,
      });

      // Duplicate option keys must never double-count partial marks
      expect(
        gradeQuestionAnswer({
          question_type: 'multi_correct',
          options: mcqOptions,
          correct_answer: ['A', 'B', 'C'],
          numerical_tolerance: null,
          selected_answer: ['A', 'A'],
        }),
      ).toMatchObject({
        is_correct: false,
        marks_awarded: 1,
        correct_selected_count: 1,
        incorrect_selected_count: 0,
      });

      // Any wrong option selected -> -2 even if some correct options were also chosen
      expect(
        gradeQuestionAnswer({
          question_type: 'multi_correct',
          options: mcqOptions,
          correct_answer: ['A', 'B', 'C'],
          numerical_tolerance: null,
          selected_answer: ['A', 'B', 'D'],
        }),
      ).toMatchObject({
        is_correct: false,
        marks_awarded: -2,
        unattempted: false,
        correct_selected_count: 2,
        incorrect_selected_count: 1,
      });

      expect(
        gradeQuestionAnswer({
          question_type: 'multi_correct',
          options: mcqOptions,
          correct_answer: ['A', 'B', 'C'],
          numerical_tolerance: null,
          selected_answer: ['D'],
        }),
      ).toMatchObject({
        is_correct: false,
        marks_awarded: -2,
        unattempted: false,
      });

      // 4 correct options with 3 selected -> +3 partial
      expect(
        gradeQuestionAnswer({
          question_type: 'multi_correct',
          options: mcqOptions,
          correct_answer: ['A', 'B', 'C', 'D'],
          numerical_tolerance: null,
          selected_answer: ['A', 'C', 'D'],
        }),
      ).toMatchObject({
        is_correct: false,
        marks_awarded: 3,
      });

      // 1 correct option in multi_correct -> +4 full marks (not +1)
      expect(
        gradeQuestionAnswer({
          question_type: 'multi_correct',
          options: mcqOptions,
          correct_answer: ['B'],
          numerical_tolerance: null,
          selected_answer: ['B'],
        }),
      ).toMatchObject({
        is_correct: true,
        marks_awarded: 4,
      });
    });

    it('grades numerical and integer-valued questions strictly within inclusive numerical_tolerance bounds', () => {
      // Decimal tolerance window
      expect(
        gradeQuestionAnswer({
          question_type: 'numerical',
          options: null,
          correct_answer: 3.14,
          numerical_tolerance: { min: 3.12, max: 3.16 },
          selected_answer: 3.12,
        }),
      ).toEqual({ is_correct: true, marks_awarded: 4, unattempted: false });

      expect(
        gradeQuestionAnswer({
          question_type: 'numerical',
          options: null,
          correct_answer: 3.14,
          numerical_tolerance: { min: 3.12, max: 3.16 },
          selected_answer: 3.16,
        }),
      ).toEqual({ is_correct: true, marks_awarded: 4, unattempted: false });

      expect(
        gradeQuestionAnswer({
          question_type: 'numerical',
          options: null,
          correct_answer: 3.14,
          numerical_tolerance: { min: 3.12, max: 3.16 },
          selected_answer: 3.161,
        }),
      ).toEqual({ is_correct: false, marks_awarded: 0, unattempted: false });

      // Integer answer modeled via numerical + tight bounds
      expect(
        gradeQuestionAnswer({
          question_type: 'numerical',
          options: null,
          correct_answer: 7,
          numerical_tolerance: { min: 6.99, max: 7.01 },
          selected_answer: 7,
        }),
      ).toEqual({ is_correct: true, marks_awarded: 4, unattempted: false });

      expect(
        gradeQuestionAnswer({
          question_type: 'numerical',
          options: null,
          correct_answer: 7,
          numerical_tolerance: { min: 6.99, max: 7.01 },
          selected_answer: 8,
        }),
      ).toEqual({ is_correct: false, marks_awarded: 0, unattempted: false });
    });

    it('grades match_list (choice and matrix mapping) and paragraph comprehension stems', () => {
      const matrixOptions: QuestionOptions = {
        list_i: [
          { key: 'P', text: 'Row P' },
          { key: 'Q', text: 'Row Q' },
        ],
        list_ii: [
          { key: '1', text: 'Col 1' },
          { key: '2', text: 'Col 2' },
          { key: '3', text: 'Col 3' },
        ],
      };

      expect(
        gradeQuestionAnswer({
          question_type: 'match_list',
          options: matrixOptions,
          correct_answer: { P: '1', Q: ['2', '3'] },
          numerical_tolerance: null,
          selected_answer: { P: '1', Q: ['3', '2'] },
        }),
      ).toEqual({ is_correct: true, marks_awarded: 3, unattempted: false });

      expect(
        gradeQuestionAnswer({
          question_type: 'match_list',
          options: matrixOptions,
          correct_answer: { P: '1', Q: ['2', '3'] },
          numerical_tolerance: null,
          selected_answer: { P: '1', Q: ['2'] },
        }),
      ).toEqual({ is_correct: false, marks_awarded: -1, unattempted: false });

      const paragraphOptions: QuestionOptions = {
        stem: 'Ideal gas cycle stem.',
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Sub 1',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: 'Zero' },
              { key: 'B', text: 'Positive' },
            ],
          },
          {
            id: 'q2',
            prompt: 'Sub 2',
            question_type: 'numerical',
            numerical_tolerance: { min: 0.99, max: 1.01 },
          },
          {
            id: 'q3',
            prompt: 'Sub 3',
            question_type: 'multi_correct',
            options: mcqOptions,
          },
        ],
      };

      const paraPass = gradeQuestionAnswer({
        question_type: 'paragraph',
        options: paragraphOptions,
        correct_answer: { q1: 'A', q2: 1, q3: ['A', 'C'] },
        numerical_tolerance: null,
        selected_answer: { q1: 'A', q2: 1.005, q3: ['C', 'A'] },
      });
      expect(paraPass).toMatchObject({
        is_correct: true,
        marks_awarded: 3,
        unattempted: false,
      });
      expect(paraPass.sub_results?.every((sub) => sub.is_correct)).toBe(true);

      const paraFail = gradeQuestionAnswer({
        question_type: 'paragraph',
        options: paragraphOptions,
        correct_answer: { q1: 'A', q2: 1, q3: ['A', 'C'] },
        numerical_tolerance: null,
        selected_answer: { q1: 'A', q2: 1.2, q3: ['A', 'C'] },
      });
      expect(paraFail).toMatchObject({
        is_correct: false,
        marks_awarded: -1,
        unattempted: false,
      });
      expect(paraFail.sub_results?.find((s) => s.sub_question_id === 'q2')?.is_correct).toBe(
        false,
      );
    });
  });

  it('persists attempts across all 5 formats, enforces pre-submission solution hiding, and returns solution + distractor breakdown after submit', async () => {
    const ctx = await createBffTestContext({ statsRefreshDebounceMs: 25 });
    contexts.push(ctx);

    const student = await createAuthenticatedStudent(ctx, {
      emailPrefix: 'submitter',
      displayName: 'Ananya Verma',
    });
    createdUserIds.push(student.id);

    const qSingleId = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'single_choice',
      correct_answer: 'A',
      solution: 'Apply rolling constraint without slipping.',
      status: 'published',
    });
    const qMultiId = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'multi_correct',
      subject: 'Chemistry',
      sub_branch: 'inorganic_chem',
      verification_route: 'rag',
      chapter: 'Coordination Compounds',
      correct_answer: ['A', 'B', 'C'],
      solution: 'CN- is strong field while Cl- is weak field.',
      status: 'published',
    });
    const qNumId = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'numerical',
      subject: 'Mathematics',
      sub_branch: 'math',
      chapter: 'Definite Integration',
      options: null,
      correct_answer: 5,
      numerical_tolerance: { min: 4.98, max: 5.02 },
      solution: 'Evaluate integral to get 5.',
      status: 'published',
    });
    const qMatchId = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'match_list',
      subject: 'Chemistry',
      sub_branch: 'organic_chem',
      verification_route: 'rdkit',
      chapter: 'Haloalkanes and Haloarenes',
      options: {
        list_i: [
          { key: 'P', text: 'SN2' },
          { key: 'Q', text: 'E2' },
        ],
        list_ii: [
          { key: '1', text: 'Inversion' },
          { key: '2', text: 'Anti-periplanar elimination' },
        ],
      },
      correct_answer: { P: '1', Q: '2' },
      solution: 'SN2 proceeds with inversion; E2 is anti-periplanar.',
      status: 'published',
    });
    const qParaId = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'paragraph',
      subject: 'Chemistry',
      sub_branch: 'physical_chem',
      chapter: 'Chemical Thermodynamics',
      options: {
        stem: 'One mole of monoatomic ideal gas undergoes reversible isothermal expansion.',
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Internal energy change?',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: 'Zero' },
              { key: 'B', text: 'Positive', misconception: 'Forgot U depends only on T' },
            ],
          },
          {
            id: 'q2',
            prompt: 'Ratio W/(RT) when V2 = e * V1?',
            question_type: 'numerical',
            numerical_tolerance: { min: 0.99, max: 1.01 },
          },
        ],
      },
      correct_answer: { q1: 'A', q2: 1 },
      solution: 'Isothermal ideal gas has dU = 0 and W = RT ln(e) = RT.',
      status: 'published',
    });
    createdQuestionIds.push(qSingleId, qMultiId, qNumId, qMatchId, qParaId);

    // Pre-submission GET /questions/:id must hide answer, solution, and misconception breakdown
    const detailBefore = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions/${qSingleId}`,
    });
    expect(detailBefore.statusCode).toBe(200);
    const detailBody = detailBefore.json();
    PublicQuestionDetailSchema.parse(detailBody);
    expect('correct_answer' in detailBody).toBe(false);
    expect('solution' in detailBody).toBe(false);
    expect('solution_steps' in detailBody).toBe(false);
    expect(detailBefore.body).not.toContain('Ignored rotational inertia');

    // 1. Wrong single_choice (-1)
    const singleWrongRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${qSingleId}/submit`,
      headers: { cookie: student.cookieHeader },
      payload: {
        selected_answer: 'B',
        time_spent_seconds: 42,
        mode: 'practice',
      },
    });
    expect(singleWrongRes.statusCode).toBe(201);
    const singleWrong = SubmitAnswerResponseSchema.parse(singleWrongRes.json());
    expect(singleWrong.is_correct).toBe(false);
    expect(singleWrong.marks_awarded).toBe(-1);
    expect(singleWrong.correct_answer).toBe('A');
    expect(singleWrong.solution).toContain('rolling constraint');
    expect(singleWrong.solution_steps.length).toBeGreaterThan(0);
    expect(Array.isArray(singleWrong.options)).toBe(true);
    if (Array.isArray(singleWrong.options)) {
      expect(singleWrong.options.find((o) => o.key === 'B')?.misconception).toBe(
        'Ignored rotational inertia',
      );
    }

    // 2. Partial multi_correct (+2 for 2/3 correct options, 0 wrong)
    const multiPartialRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${qMultiId}/submit`,
      headers: { cookie: student.cookieHeader },
      payload: {
        selected_answer: ['A', 'C'],
        time_spent_seconds: 65,
        mode: 'test_session',
      },
    });
    expect(multiPartialRes.statusCode).toBe(201);
    const multiPartial = SubmitAnswerResponseSchema.parse(multiPartialRes.json());
    expect(multiPartial.is_correct).toBe(false);
    expect(multiPartial.marks_awarded).toBe(2);
    expect(multiPartial.correct_answer).toEqual(['A', 'B', 'C']);

    // 3. Numerical inside tolerance (+4)
    const numOkRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${qNumId}/submit`,
      headers: { cookie: student.cookieHeader },
      payload: {
        selected_answer: 5.02,
        time_spent_seconds: 80,
      },
    });
    expect(numOkRes.statusCode).toBe(201);
    const numOk = SubmitAnswerResponseSchema.parse(numOkRes.json());
    expect(numOk.is_correct).toBe(true);
    expect(numOk.marks_awarded).toBe(4);
    expect(numOk.numerical_tolerance).toEqual({ min: 4.98, max: 5.02 });

    // 4. Match list exact mapping (+3)
    const matchRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${qMatchId}/submit`,
      headers: { cookie: student.cookieHeader },
      payload: {
        selected_answer: { P: '1', Q: '2' },
        time_spent_seconds: 55,
      },
    });
    expect(matchRes.statusCode).toBe(201);
    const matchParsed = SubmitAnswerResponseSchema.parse(matchRes.json());
    expect(matchParsed.is_correct).toBe(true);
    expect(matchParsed.marks_awarded).toBe(3);

    // 5. Paragraph comprehension (+3)
    const paraRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${qParaId}/submit`,
      headers: { cookie: student.cookieHeader },
      payload: {
        selected_answer: { q1: 'A', q2: 1.005 },
        time_spent_seconds: 95,
      },
    });
    expect(paraRes.statusCode).toBe(201);
    const paraParsed = SubmitAnswerResponseSchema.parse(paraRes.json());
    expect(paraParsed.is_correct).toBe(true);
    expect(paraParsed.marks_awarded).toBe(3);

    // Verify rows persisted accurately in public.student_answers
    const dbAttempts = await ctx.adminPool.query<{
      question_id: string;
      is_correct: boolean;
      marks_awarded: string;
      time_spent_seconds: number;
      mode: string;
    }>(
      `SELECT question_id, is_correct, marks_awarded::text, time_spent_seconds, mode::text
       FROM public.student_answers
       WHERE user_id = $1
       ORDER BY created_at ASC`,
      [student.id],
    );
    expect(dbAttempts.rows).toHaveLength(5);
    expect(dbAttempts.rows.map((r) => [r.question_id, r.is_correct, r.marks_awarded])).toEqual([
      [qSingleId, false, '-1.00'],
      [qMultiId, false, '2.00'],
      [qNumId, true, '4.00'],
      [qMatchId, true, '3.00'],
      [qParaId, true, '3.00'],
    ]);

    // Flush background stats refresh job and confirm user_stats reflects persisted marks
    await ctx.app.statsRefreshJob.flush();
    const statsRes = await ctx.adminPool.query<{
      total_solved: number;
      correct_count: number;
      xp: string;
    }>(
      `SELECT total_solved, correct_count, xp::text
       FROM public.user_stats
       WHERE user_id = $1`,
      [student.id],
    );
    expect(statsRes.rows[0]).toEqual({
      total_solved: 5,
      correct_count: 3,
      xp: '11.00',
    });
  });

  it('rejects unauthenticated, invalid-format, and unpublished question submissions', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const student = await createAuthenticatedStudent(ctx, { emailPrefix: 'valsubmit' });
    createdUserIds.push(student.id);

    const publishedSingleId = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'single_choice',
      status: 'published',
    });
    const quarantinedId = await insertQuestionFixture(ctx.adminPool, {
      status: 'quarantined',
    });
    createdQuestionIds.push(publishedSingleId, quarantinedId);

    // Unauthenticated
    const unauthRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${publishedSingleId}/submit`,
      payload: { selected_answer: 'A', time_spent_seconds: 10 },
    });
    expect(unauthRes.statusCode).toBe(401);

    // Wrong selected_answer type for single_choice
    const badTypeRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${publishedSingleId}/submit`,
      headers: { cookie: student.cookieHeader },
      payload: { selected_answer: 42, time_spent_seconds: 10 },
    });
    expect(badTypeRes.statusCode).toBe(400);
    expect(ApiErrorResponseSchema.parse(badTypeRes.json()).error.code).toBe('VALIDATION_ERROR');

    // Unknown option key
    const badOptionRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${publishedSingleId}/submit`,
      headers: { cookie: student.cookieHeader },
      payload: { selected_answer: 'Z', time_spent_seconds: 10 },
    });
    expect(badOptionRes.statusCode).toBe(400);
    expect(ApiErrorResponseSchema.parse(badOptionRes.json()).error.code).toBe('VALIDATION_ERROR');

    // Choice-based match_list + paragraph missing sub-question validation
    const matchChoiceId = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'match_list',
      subject: 'Chemistry',
      sub_branch: 'organic_chem',
      verification_route: 'rdkit',
      options: {
        list_i: [
          { key: 'P', text: 'NaI / acetone' },
          { key: 'Q', text: 'OsO4 / NaHSO3' },
        ],
        list_ii: [
          { key: '1', text: 'SN2 inversion' },
          { key: '2', text: 'Syn diol' },
        ],
        choices: [
          { key: 'A', text: 'P-1, Q-2' },
          { key: 'B', text: 'P-2, Q-1', misconception: 'Swapped stereochemical pathways' },
        ],
      },
      correct_answer: 'A',
      status: 'published',
    });
    const twoSubParaId = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'paragraph',
      options: {
        stem: 'Passage with two sub-questions.',
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Sub 1',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: 'Yes' },
              { key: 'B', text: 'No' },
            ],
          },
          {
            id: 'q2',
            prompt: 'Sub 2',
            question_type: 'numerical',
            numerical_tolerance: { min: 1.9, max: 2.1 },
          },
        ],
      },
      correct_answer: { q1: 'A', q2: 2 },
      status: 'published',
    });
    createdQuestionIds.push(matchChoiceId, twoSubParaId);

    const matchChoiceWrongRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${matchChoiceId}/submit`,
      headers: { cookie: student.cookieHeader },
      payload: { selected_answer: 'B', time_spent_seconds: 22 },
    });
    expect(matchChoiceWrongRes.statusCode).toBe(201);
    const matchChoiceWrong = SubmitAnswerResponseSchema.parse(matchChoiceWrongRes.json());
    expect(matchChoiceWrong.is_correct).toBe(false);
    expect(matchChoiceWrong.marks_awarded).toBe(-1);

    const incompleteParaRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${twoSubParaId}/submit`,
      headers: { cookie: student.cookieHeader },
      payload: { selected_answer: { q1: 'A' }, time_spent_seconds: 12 },
    });
    expect(incompleteParaRes.statusCode).toBe(400);
    expect(ApiErrorResponseSchema.parse(incompleteParaRes.json()).error.code).toBe(
      'VALIDATION_ERROR',
    );

    // Quarantined & missing question IDs return 404
    for (const missingId of [quarantinedId, randomUUID()]) {
      const hiddenRes = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/questions/${missingId}/submit`,
        headers: { cookie: student.cookieHeader },
        payload: { selected_answer: 'A', time_spent_seconds: 10 },
      });
      expect(hiddenRes.statusCode).toBe(404);
      expect(ApiErrorResponseSchema.parse(hiddenRes.json()).error.code).toBe(
        'QUESTION_NOT_FOUND',
      );
    }
  });

  it('enqueues debounced background user_stats refresh without blocking POST /submit', async () => {
    let refreshCalls = 0;
    let releaseRefresh!: () => void;
    const slowRefreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const slowRefreshJob = new StatsRefreshJob(
      {
        async query(sql: string) {
          if (sql.includes('refresh_user_stats')) {
            refreshCalls += 1;
            await slowRefreshGate;
          }
          return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
        },
      },
      { debounceMs: 5 },
    );

    const ctx = await createBffTestContext({ statsRefreshJob: slowRefreshJob });
    contexts.push(ctx);

    const student = await createAuthenticatedStudent(ctx, { emailPrefix: 'nonblock' });
    createdUserIds.push(student.id);

    const qId = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'single_choice',
      correct_answer: 'A',
      status: 'published',
    });
    createdQuestionIds.push(qId);

    const startedAt = performance.now();
    // Submit twice rapidly while refresh is intentionally stalled on slowRefreshGate
    const [r1, r2] = await Promise.all([
      ctx.app.inject({
        method: 'POST',
        url: `/api/v1/questions/${qId}/submit`,
        headers: { cookie: student.cookieHeader },
        payload: { selected_answer: 'A', time_spent_seconds: 15 },
      }),
      ctx.app.inject({
        method: 'POST',
        url: `/api/v1/questions/${qId}/submit`,
        headers: { cookie: student.cookieHeader },
        payload: { selected_answer: 'B', time_spent_seconds: 15 },
      }),
    ]);
    const elapsedMs = performance.now() - startedAt;

    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(201);
    // Response returned without waiting for slow background refresh
    expect(elapsedMs).toBeLessThan(1_000);

    // Wait for debounce timer to fire once
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(refreshCalls).toBe(1);
    expect(slowRefreshJob.getSnapshot().isRunning).toBe(true);

    // Enqueue once more mid-flight -> coalesces into a single follow-up refresh
    slowRefreshJob.enqueueRefresh();
    releaseRefresh();
    await slowRefreshJob.flush();

    expect(refreshCalls).toBe(2);

    await slowRefreshJob.stop();
    expect(slowRefreshJob.getSnapshot().stopped).toBe(true);
  });
});
