import { randomUUID } from 'node:crypto';
import {
  ApiErrorResponseSchema,
  CreateFlagResponseSchema,
  PaginatedQuestionsResponseSchema,
} from '@jeelab/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createAuthenticatedStudent,
  createBffTestContext,
  insertQuestionFixture,
  type BffTestContext,
} from './helpers/test-app.js';

describe('Task 4.5: Question flagging & Phase 1 auto-quarantine trigger integration', () => {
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

  it('auto-quarantines a published question on the 2nd distinct active flag and hides it from GET /api/v1/questions', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const studentA = await createAuthenticatedStudent(ctx, { emailPrefix: 'flag-a' });
    const studentB = await createAuthenticatedStudent(ctx, { emailPrefix: 'flag-b' });
    const studentC = await createAuthenticatedStudent(ctx, { emailPrefix: 'flag-c' });
    createdUserIds.push(studentA.id, studentB.id, studentC.id);

    const tag = `flag_quarantine_${randomUUID().slice(0, 8)}`;
    const questionId = await insertQuestionFixture(ctx.adminPool, {
      statement: `Question subject to flagging ${tag}`,
      status: 'published',
    });
    createdQuestionIds.push(questionId);

    // 1st active flag by Student A -> question stays published
    const flag1Res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${questionId}/flag`,
      headers: { cookie: studentA.cookieHeader },
      payload: {
        reason: 'wrong_answer',
        details: 'Sign error in torque equation.',
      },
    });
    expect(flag1Res.statusCode).toBe(201);
    const flag1 = CreateFlagResponseSchema.parse(flag1Res.json());
    expect(flag1).toMatchObject({
      question_id: questionId,
      flag_status: 'open',
      question_status: 'published',
      auto_quarantined: false,
    });

    // Duplicate active flag by Student A -> 409 Conflict (uq_active_flag_per_user), no quarantine
    const dupFlagRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${questionId}/flag`,
      headers: { cookie: studentA.cookieHeader },
      payload: {
        reason: 'typo',
        details: 'Attempted second flag by same user.',
      },
    });
    expect(dupFlagRes.statusCode).toBe(409);
    expect(ApiErrorResponseSchema.parse(dupFlagRes.json()).error.code).toBe(
      'DUPLICATE_ACTIVE_FLAG',
    );

    // Question is still visible in listing before 2nd flag
    const listBeforeRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions?q=${encodeURIComponent(tag)}`,
    });
    expect(listBeforeRes.statusCode).toBe(200);
    expect(PaginatedQuestionsResponseSchema.parse(listBeforeRes.json()).total).toBe(1);

    // 2nd distinct active flag by Student B -> Phase 1 trigger auto-quarantines immediately
    const flag2Res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${questionId}/flag`,
      headers: { cookie: studentB.cookieHeader },
      payload: {
        reason: 'diagram_error',
        details: 'Pulley radius label contradicts stem.',
      },
    });
    expect(flag2Res.statusCode).toBe(201);
    const flag2 = CreateFlagResponseSchema.parse(flag2Res.json());
    expect(flag2).toMatchObject({
      question_id: questionId,
      flag_status: 'open',
      question_status: 'quarantined',
      auto_quarantined: true,
    });

    // Verify DB state and audit transition log created by Phase 1 triggers
    const dbState = await ctx.adminPool.query<{ status: string }>(
      'SELECT status::text FROM public.questions WHERE id = $1',
      [questionId],
    );
    expect(dbState.rows[0]?.status).toBe('quarantined');

    const transitions = await ctx.adminPool.query<{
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
    const lastTransition = transitions.rows[transitions.rows.length - 1];
    expect(lastTransition).toMatchObject({
      from_status: 'published',
      to_status: 'quarantined',
    });
    expect(lastTransition?.reason).toMatch(/auto-quarantined: 2 active flags/i);

    // Question is now completely hidden from list, detail, solution, submit, and further flagging
    const listAfterRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions?q=${encodeURIComponent(tag)}`,
    });
    expect(listAfterRes.statusCode).toBe(200);
    expect(PaginatedQuestionsResponseSchema.parse(listAfterRes.json()).total).toBe(0);

    const detailAfterRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/questions/${questionId}`,
    });
    expect(detailAfterRes.statusCode).toBe(404);

    const submitAfterRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${questionId}/submit`,
      headers: { cookie: studentC.cookieHeader },
      payload: { selected_answer: 'A', time_spent_seconds: 10 },
    });
    expect(submitAfterRes.statusCode).toBe(404);

    const flag3Res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${questionId}/flag`,
      headers: { cookie: studentC.cookieHeader },
      payload: { reason: 'ambiguous' },
    });
    expect(flag3Res.statusCode).toBe(404);
  });

  it('ignores dismissed/resolved historical flags when counting active flags and validates inputs', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const studentA = await createAuthenticatedStudent(ctx, { emailPrefix: 'hist-a' });
    const studentB = await createAuthenticatedStudent(ctx, { emailPrefix: 'hist-b' });
    const studentC = await createAuthenticatedStudent(ctx, { emailPrefix: 'hist-c' });
    createdUserIds.push(studentA.id, studentB.id, studentC.id);

    const questionId = await insertQuestionFixture(ctx.adminPool, {
      status: 'published',
    });
    const draftId = await insertQuestionFixture(ctx.adminPool, {
      status: 'draft',
    });
    createdQuestionIds.push(questionId, draftId);

    // Seed 2 non-active flags ('dismissed' and 'resolved') directly via adminPool
    await ctx.adminPool.query(
      `INSERT INTO public.question_flags (question_id, user_id, reason, status)
       VALUES ($1, $2, 'typo', 'dismissed'), ($1, $3, 'ambiguous', 'resolved')`,
      [questionId, studentA.id, studentB.id],
    );

    // Adding 1 active flag by Student C keeps active count at 1 -> published
    const activeRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${questionId}/flag`,
      headers: { cookie: studentC.cookieHeader },
      payload: { reason: 'wrong_answer' },
    });
    expect(activeRes.statusCode).toBe(201);
    expect(CreateFlagResponseSchema.parse(activeRes.json())).toMatchObject({
      question_status: 'published',
      auto_quarantined: false,
    });

    // Validation & auth failures
    const unauthRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${questionId}/flag`,
      payload: { reason: 'typo' },
    });
    expect(unauthRes.statusCode).toBe(401);

    const badReasonRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${questionId}/flag`,
      headers: { cookie: studentA.cookieHeader },
      payload: { reason: 'not_a_real_reason' },
    });
    expect(badReasonRes.statusCode).toBe(400);
    expect(ApiErrorResponseSchema.parse(badReasonRes.json()).error.code).toBe('VALIDATION_ERROR');

    const draftFlagRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${draftId}/flag`,
      headers: { cookie: studentA.cookieHeader },
      payload: { reason: 'typo' },
    });
    expect(draftFlagRes.statusCode).toBe(404);
  });
});
