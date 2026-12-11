import {
  ApiErrorResponseSchema,
  LeaderboardResponseSchema,
  UserStatsSchema,
} from '@jeelab/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createAuthenticatedStudent,
  createBffTestContext,
  insertQuestionFixture,
  type BffTestContext,
} from './helpers/test-app.js';

describe('Task 4.5: Materialized-view user_stats & leaderboard endpoints', () => {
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

  it('serves GET /api/v1/stats/me strictly from user_stats and computes zero-stats fallback before refresh', async () => {
    const ctx = await createBffTestContext({ statsRefreshDebounceMs: 20 });
    contexts.push(ctx);

    const alice = await createAuthenticatedStudent(ctx, {
      emailPrefix: 'stats-alice',
      displayName: 'Alice Iyer',
    });
    const bob = await createAuthenticatedStudent(ctx, {
      emailPrefix: 'stats-bob',
      displayName: 'Bob Nair',
    });
    createdUserIds.push(alice.id, bob.id);

    // Before any refresh, a newly signed-up student receives valid zero-initialized stats
    const freshStatsRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/stats/me',
      headers: { cookie: alice.cookieHeader },
    });
    expect(freshStatsRes.statusCode).toBe(200);
    const freshStats = UserStatsSchema.parse(freshStatsRes.json());
    expect(freshStats).toMatchObject({
      user_id: alice.id,
      display_name: 'Alice Iyer',
      total_solved: 0,
      correct_count: 0,
      xp: 0,
      accuracy_pct: 0,
    });
    expect(freshStats.global_rank).toBeGreaterThanOrEqual(1);

    const q1 = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'numerical',
      options: null,
      correct_answer: 10,
      numerical_tolerance: { min: 9.9, max: 10.1 },
      status: 'published',
    });
    const q2 = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'multi_correct',
      correct_answer: ['A', 'B'],
      status: 'published',
    });
    createdQuestionIds.push(q1, q2);

    // Alice gets +4 and +1 partial => xp=5, total=2, correct=1, accuracy=50%
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${q1}/submit`,
      headers: { cookie: alice.cookieHeader },
      payload: { selected_answer: 10, time_spent_seconds: 30 },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${q2}/submit`,
      headers: { cookie: alice.cookieHeader },
      payload: { selected_answer: ['A'], time_spent_seconds: 25 },
    });

    // Bob gets -2 (net negative) => XP floors at 0.00 in user_stats materialized view
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${q2}/submit`,
      headers: { cookie: bob.cookieHeader },
      payload: { selected_answer: ['C'], time_spent_seconds: 20 },
    });

    await ctx.app.statsRefreshJob.flush();

    const aliceStatsRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/stats/me',
      headers: { cookie: alice.cookieHeader },
    });
    expect(aliceStatsRes.statusCode).toBe(200);
    const aliceStats = UserStatsSchema.parse(aliceStatsRes.json());
    expect(aliceStats).toMatchObject({
      user_id: alice.id,
      display_name: 'Alice Iyer',
      total_solved: 2,
      correct_count: 1,
      xp: 5,
      accuracy_pct: 50,
    });

    const bobStatsRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/stats/me',
      headers: { cookie: bob.cookieHeader },
    });
    expect(bobStatsRes.statusCode).toBe(200);
    const bobStats = UserStatsSchema.parse(bobStatsRes.json());
    expect(bobStats).toMatchObject({
      user_id: bob.id,
      display_name: 'Bob Nair',
      total_solved: 1,
      correct_count: 0,
      xp: 0,
      accuracy_pct: 0,
    });
    expect(aliceStats.global_rank).toBeLessThan(bobStats.global_rank);
  });

  it('serves GET /api/v1/leaderboard ordered by DENSE_RANK and validates limit query', async () => {
    const ctx = await createBffTestContext({ statsRefreshDebounceMs: 20 });
    contexts.push(ctx);

    const uTop = await createAuthenticatedStudent(ctx, {
      emailPrefix: 'lb-top',
      displayName: 'Top Scorer',
    });
    const uMidA = await createAuthenticatedStudent(ctx, {
      emailPrefix: 'lb-mida',
      displayName: 'Mid Tied A',
    });
    const uMidB = await createAuthenticatedStudent(ctx, {
      emailPrefix: 'lb-midb',
      displayName: 'Mid Tied B',
    });
    const uLow = await createAuthenticatedStudent(ctx, {
      emailPrefix: 'lb-low',
      displayName: 'Lower Accuracy',
    });
    createdUserIds.push(uTop.id, uMidA.id, uMidB.id, uLow.id);

    const qNum = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'numerical',
      options: null,
      correct_answer: 9,
      numerical_tolerance: { min: 8.9, max: 9.1 },
      status: 'published',
    });
    const qSingle = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'single_choice',
      correct_answer: 'A',
      status: 'published',
    });
    const qMulti = await insertQuestionFixture(ctx.adminPool, {
      question_type: 'multi_correct',
      correct_answer: ['A', 'B'],
      status: 'published',
    });
    createdQuestionIds.push(qNum, qSingle, qMulti);

    // Top: +4 + +4 => XP 8, accuracy 100%
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${qNum}/submit`,
      headers: { cookie: uTop.cookieHeader },
      payload: { selected_answer: 9, time_spent_seconds: 20 },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${qMulti}/submit`,
      headers: { cookie: uTop.cookieHeader },
      payload: { selected_answer: ['A', 'B'], time_spent_seconds: 25 },
    });

    // MidA & MidB: +3 => XP 3, accuracy 100% (same DENSE_RANK)
    for (const student of [uMidA, uMidB]) {
      await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/questions/${qSingle}/submit`,
        headers: { cookie: student.cookieHeader },
        payload: { selected_answer: 'A', time_spent_seconds: 20 },
      });
    }

    // Low: +4 -1 => XP 3, accuracy 50% (same XP as Mid, lower accuracy -> ranked below Mid)
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${qNum}/submit`,
      headers: { cookie: uLow.cookieHeader },
      payload: { selected_answer: 9, time_spent_seconds: 20 },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/questions/${qSingle}/submit`,
      headers: { cookie: uLow.cookieHeader },
      payload: { selected_answer: 'B', time_spent_seconds: 20 },
    });

    await ctx.app.statsRefreshJob.flush();

    const lbRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/leaderboard?limit=50',
      headers: { cookie: uTop.cookieHeader },
    });
    expect(lbRes.statusCode).toBe(200);
    const lb = LeaderboardResponseSchema.parse(lbRes.json());

    const byId = new Map(lb.entries.map((entry) => [entry.user_id, entry]));
    const topEntry = byId.get(uTop.id);
    const midAEntry = byId.get(uMidA.id);
    const midBEntry = byId.get(uMidB.id);
    const lowEntry = byId.get(uLow.id);

    expect(topEntry).toBeDefined();
    expect(midAEntry).toBeDefined();
    expect(midBEntry).toBeDefined();
    expect(lowEntry).toBeDefined();

    expect(topEntry!.xp).toBe(8);
    expect(midAEntry!.global_rank).toBe(midBEntry!.global_rank);
    expect(topEntry!.global_rank).toBeLessThan(midAEntry!.global_rank);
    expect(midAEntry!.global_rank).toBeLessThan(lowEntry!.global_rank);
    expect(lowEntry!.xp).toBe(3);
    expect(lowEntry!.accuracy_pct).toBe(50);

    // Limit parameter is respected
    const limitedRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/leaderboard?limit=2',
      headers: { cookie: uTop.cookieHeader },
    });
    expect(limitedRes.statusCode).toBe(200);
    expect(LeaderboardResponseSchema.parse(limitedRes.json()).entries.length).toBeLessThanOrEqual(
      2,
    );

    // Invalid limit rejected with 400 VALIDATION_ERROR
    for (const badLimit of ['0', '101', 'abc']) {
      const badRes = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/leaderboard?limit=${badLimit}`,
        headers: { cookie: uTop.cookieHeader },
      });
      expect(badRes.statusCode).toBe(400);
      expect(ApiErrorResponseSchema.parse(badRes.json()).error.code).toBe('VALIDATION_ERROR');
    }
  });
});
