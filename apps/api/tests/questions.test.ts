import { randomUUID } from 'node:crypto';
import {
  ApiErrorResponseSchema,
  PaginatedQuestionsResponseSchema,
  PublicQuestionDetailSchema,
  QuestionSolutionResponseSchema,
} from '@jeelab/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBffTestContext,
  extractCookieValue,
  insertQuestionFixture,
  signTestHs256Jwt,
  uniqueTestEmail,
  type BffTestContext,
} from './helpers/test-app.js';

describe('Task 4.3: Published question listing, filtering, search & solution-toggle endpoints', () => {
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
        await ctx.close();
      }
    }
  });

  it('lists only published questions with pagination, filters, and SQL-injection-safe search', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const uniqueTag = `tag_${randomUUID().slice(0, 8)}`;

    const qPhysicsId = await insertQuestionFixture(ctx.adminPool, {
      statement: `Rolling solid sphere ${uniqueTag} with 100% pure rolling.`,
      subject: 'Physics',
      sub_branch: 'physics',
      chapter: 'Rotational Motion',
      topic: 'Rolling Kinematics',
      difficulty: 'hard',
      question_type: 'single_choice',
      diagram_source: '<svg viewBox="0 0 10 10"></svg>',
      status: 'published',
    });
    const qMathId = await insertQuestionFixture(ctx.adminPool, {
      statement: `Evaluate definite integral ${uniqueTag} over unit interval.`,
      subject: 'Mathematics',
      sub_branch: 'math',
      chapter: 'Definite Integration',
      topic: 'Newton-Leibniz',
      difficulty: 'rank_decider',
      question_type: 'numerical',
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
      status: 'published',
    });
    const qChemId = await insertQuestionFixture(ctx.adminPool, {
      statement: `Select stereochemical outcomes ${uniqueTag} for SN2 inversion.`,
      subject: 'Chemistry',
      sub_branch: 'organic_chem',
      chapter: 'Haloalkanes and Haloarenes',
      topic: 'SN2 Inversion',
      difficulty: 'medium',
      question_type: 'multi_correct',
      verification_route: 'rdkit',
      correct_answer: ['A', 'B'],
      status: 'published',
    });

    // Non-published questions with the same uniqueTag MUST never appear
    const qDraftId = await insertQuestionFixture(ctx.adminPool, {
      statement: `Hidden draft ${uniqueTag}`,
      subject: 'Physics',
      sub_branch: 'physics',
      status: 'draft',
    });
    const qQuarantinedId = await insertQuestionFixture(ctx.adminPool, {
      statement: `Hidden quarantined ${uniqueTag}`,
      subject: 'Physics',
      sub_branch: 'physics',
      status: 'quarantined',
    });
    const qRetiredId = await insertQuestionFixture(ctx.adminPool, {
      statement: `Hidden retired ${uniqueTag}`,
      subject: 'Physics',
      sub_branch: 'physics',
      status: 'retired',
    });

    createdQuestionIds.push(
      qPhysicsId,
      qMathId,
      qChemId,
      qDraftId,
      qQuarantinedId,
      qRetiredId,
    );

    // Search scoped to uniqueTag returns exactly the 3 published questions
    const searchRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions?q=${encodeURIComponent(uniqueTag)}&limit=10&page=1`,
    });
    expect(searchRes.statusCode).toBe(200);
    const searchPayload = PaginatedQuestionsResponseSchema.parse(searchRes.json());
    expect(searchPayload.total).toBe(3);
    expect(searchPayload.items.map((item) => item.id).sort()).toEqual(
      [qPhysicsId, qMathId, qChemId].sort(),
    );

    for (const item of searchPayload.items) {
      expect(item.status).toBe('published');
      expect('correct_answer' in item).toBe(false);
      expect('solution' in item).toBe(false);
      expect('solution_steps' in item).toBe(false);
      expect('verification_script' in item).toBe(false);
      expect('pyq_similarity_score' in item).toBe(false);
    }

    // Verify diagram flag projection
    const physicsSummary = searchPayload.items.find((item) => item.id === qPhysicsId);
    const mathSummary = searchPayload.items.find((item) => item.id === qMathId);
    expect(physicsSummary?.has_diagram).toBe(true);
    expect(mathSummary?.has_diagram).toBe(false);

    // Verify pagination (limit=2, page=1 and page=2)
    const page1Res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions?q=${encodeURIComponent(uniqueTag)}&limit=2&page=1`,
    });
    const page2Res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions?q=${encodeURIComponent(uniqueTag)}&limit=2&page=2`,
    });
    const p1 = PaginatedQuestionsResponseSchema.parse(page1Res.json());
    const p2 = PaginatedQuestionsResponseSchema.parse(page2Res.json());
    expect(p1.total).toBe(3);
    expect(p1.items).toHaveLength(2);
    expect(p2.total).toBe(3);
    expect(p2.items).toHaveLength(1);
    const allPagedIds = [...p1.items, ...p2.items].map((item) => item.id);
    expect(new Set(allPagedIds)).toEqual(new Set([qPhysicsId, qMathId, qChemId]));

    // Verify multi-attribute filters
    const filteredRes = await ctx.app.inject({
      method: 'GET',
      url:
        `/api/v1/questions?q=${encodeURIComponent(uniqueTag)}` +
        `&subject=Chemistry&sub_branch=organic_chem&chapter=${encodeURIComponent('haloalkanes and haloarenes')}` +
        `&difficulty=medium&question_type=multi_correct`,
    });
    expect(filteredRes.statusCode).toBe(200);
    const filtered = PaginatedQuestionsResponseSchema.parse(filteredRes.json());
    expect(filtered.total).toBe(1);
    expect(filtered.items[0]?.id).toBe(qChemId);

    // Verify LIKE wildcard characters in `q` are escaped literally (no wildcard match)
    const literalPercentRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions?q=${encodeURIComponent('100% pure')}`,
    });
    const literalPercent = PaginatedQuestionsResponseSchema.parse(literalPercentRes.json());
    expect(literalPercent.items.some((item) => item.id === qPhysicsId)).toBe(true);
    expect(literalPercent.items.some((item) => item.id === qMathId)).toBe(false);

    // Empty filter strings normalize cleanly; invalid enum/limit rejects with 400
    const emptyFilterRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions?q=${encodeURIComponent(uniqueTag)}&subject=&difficulty=`,
    });
    expect(emptyFilterRes.statusCode).toBe(200);

    const invalidFilterRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/questions?subject=Biology&limit=999',
    });
    expect(invalidFilterRes.statusCode).toBe(400);
    expect(ApiErrorResponseSchema.parse(invalidFilterRes.json()).error.code).toBe(
      'VALIDATION_ERROR',
    );
  });

  it('returns published question detail without correct_answer, solution, or misconception spoilers', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const publishedId = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'paragraph',
      subject: 'Chemistry',
      sub_branch: 'physical_chem',
      chapter: 'Chemical Thermodynamics',
      options: {
        stem: 'One mole of monoatomic ideal gas undergoes isothermal expansion.',
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Change in internal energy?',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: 'Zero' },
              { key: 'B', text: 'Positive', misconception: 'Forgot ideal gas U(T)' },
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
      status: 'published',
    });
    const draftId = await insertQuestionFixture(ctx.adminPool, { status: 'draft' });
    const quarantinedId = await insertQuestionFixture(ctx.adminPool, { status: 'quarantined' });
    const retiredId = await insertQuestionFixture(ctx.adminPool, { status: 'retired' });
    createdQuestionIds.push(publishedId, draftId, quarantinedId, retiredId);

    const detailRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions/${publishedId}`,
    });
    expect(detailRes.statusCode).toBe(200);
    const detailJson = detailRes.json();
    const detail = PublicQuestionDetailSchema.parse(detailJson);
    expect(detail.id).toBe(publishedId);
    expect('correct_answer' in detailJson).toBe(false);
    expect('solution' in detailJson).toBe(false);
    expect('solution_steps' in detailJson).toBe(false);
    expect(detailRes.body).not.toContain('misconception');
    expect(detailRes.body).not.toContain('Forgot ideal gas U(T)');

    // Non-published and missing IDs return 404
    for (const hiddenId of [draftId, quarantinedId, retiredId, randomUUID()]) {
      const hiddenRes = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/questions/${hiddenId}`,
      });
      expect(hiddenRes.statusCode).toBe(404);
      expect(ApiErrorResponseSchema.parse(hiddenRes.json()).error.code).toBe(
        'QUESTION_NOT_FOUND',
      );
    }

    // Invalid UUID fails with 400
    const badUuidRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/questions/not-a-uuid',
    });
    expect(badUuidRes.statusCode).toBe(400);
    expect(ApiErrorResponseSchema.parse(badUuidRes.json()).error.code).toBe('VALIDATION_ERROR');
  });

  it('requires auth for GET /api/v1/questions/:id/solution and serves solution only for published questions', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const publishedId = await insertQuestionFixture(ctx.adminPool, {
      statement: 'A solid cylinder rolls down an incline.',
      correct_answer: 'A',
      solution: 'Torque balance about contact point yields 2g sin(theta)/3.',
      status: 'published',
    });
    const quarantinedId = await insertQuestionFixture(ctx.adminPool, {
      status: 'quarantined',
    });
    createdQuestionIds.push(publishedId, quarantinedId);

    // Unauthenticated access to solution endpoint must be rejected with 401
    const unauthSolRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions/${publishedId}/solution`,
    });
    expect(unauthSolRes.statusCode).toBe(401);

    // Sign up via BFF to obtain HTTP-only session cookie
    const signupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/signup',
      payload: {
        email: uniqueTestEmail('soluser'),
        password: 'StrongPassword123!',
      },
    });
    expect(signupRes.statusCode).toBe(201);
    createdUserIds.push(signupRes.json().user.id);
    const cookieVal = extractCookieValue(signupRes.headers['set-cookie']);

    const solRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions/${publishedId}/solution`,
      headers: {
        cookie: `jeelab_session=${encodeURIComponent(cookieVal!)}`,
      },
    });
    expect(solRes.statusCode).toBe(200);
    const sol = QuestionSolutionResponseSchema.parse(solRes.json());
    expect(sol.question_id).toBe(publishedId);
    expect(sol.correct_answer).toBe('A');
    expect(sol.solution).toContain('Torque balance');
    expect(sol.solution_steps.length).toBeGreaterThan(0);
    expect(Array.isArray(sol.options)).toBe(true);
    if (Array.isArray(sol.options)) {
      const optB = sol.options.find((o) => o.key === 'B');
      expect(optB?.misconception).toBe('Ignored rotational inertia');
    }

    // Supabase Bearer JWT also grants access to solution of published question
    const supaId = randomUUID();
    const nowSec = Math.floor(Date.now() / 1000);
    const supaJwt = signTestHs256Jwt({
      sub: supaId,
      email: uniqueTestEmail('supasol'),
      aud: 'authenticated',
      role: 'authenticated',
      iat: nowSec,
      exp: nowSec + 3600,
    });
    createdUserIds.push(supaId);

    const bearerSolRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions/${publishedId}/solution`,
      headers: {
        authorization: `Bearer ${supaJwt}`,
      },
    });
    expect(bearerSolRes.statusCode).toBe(200);
    expect(QuestionSolutionResponseSchema.parse(bearerSolRes.json()).question_id).toBe(
      publishedId,
    );

    // Quarantined question solution returns 404 even when authenticated
    const hiddenSolRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions/${quarantinedId}/solution`,
      headers: {
        cookie: `jeelab_session=${encodeURIComponent(cookieVal!)}`,
      },
    });
    expect(hiddenSolRes.statusCode).toBe(404);
  });
});
