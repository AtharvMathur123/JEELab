import {
  ApiErrorResponseSchema,
  QuestionCoverageResponseSchema,
  StudentProgressResponseSchema,
} from '@jeelab/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createAuthenticatedStudent,
  createBffTestContext,
  insertQuestionFixture,
  type BffTestContext,
} from './helpers/test-app.js';

describe('Dashboard coverage and progress endpoints', () => {
  let ctx: BffTestContext;
  const questionIds: string[] = [];
  const userIds: string[] = [];

  beforeEach(async () => {
    ctx = await createBffTestContext({ statsRefreshDebounceMs: 20 });
  });

  afterEach(async () => {
    await ctx.adminPool.query('DELETE FROM public.questions WHERE id = ANY($1::uuid[])', [
      questionIds.splice(0),
    ]);
    await ctx.adminPool.query('DELETE FROM public.app_users WHERE id = ANY($1::uuid[])', [
      userIds.splice(0),
    ]);
    await ctx.close();
  });

  async function addQuestion(chapter: string, status: 'published' | 'draft' = 'published') {
    const id = await insertQuestionFixture(ctx.adminPool, { chapter, status });
    questionIds.push(id);
    return id;
  }

  async function addStudent(emailPrefix: string) {
    const student = await createAuthenticatedStudent(ctx, { emailPrefix });
    userIds.push(student.id);
    return student;
  }

  async function addAnswer(userId: string, questionId: string, isCorrect: boolean, at: string) {
    await ctx.adminPool.query(
      `INSERT INTO public.student_answers
         (user_id, question_id, selected_answer, is_correct, marks_awarded, time_spent_seconds, mode, created_at)
       VALUES ($1, $2, '"A"'::jsonb, $3, 0, 10, 'practice', ${at})`,
      [userId, questionId, isCorrect],
    );
  }

  async function readProgress(cookie: string, query = '') {
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/progress${query}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    return StudentProgressResponseSchema.parse(res.json());
  }

  it('counts only published questions per chapter, without a session', async () => {
    const readCount = async () => {
      const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/coverage' });
      expect(res.statusCode).toBe(200);
      const body = QuestionCoverageResponseSchema.parse(res.json());
      return {
        total: body.total,
        gravitation: body.chapters.find((c) => c.chapter === 'Gravitation')?.total ?? 0,
      };
    };

    const before = await readCount();
    await addQuestion('Gravitation');
    await addQuestion('Gravitation');
    await addQuestion('Gravitation', 'draft');
    const after = await readCount();

    expect(after.gravitation - before.gravitation).toBe(2);
    expect(after.total - before.total).toBe(2);
  });

  it('counts each question once by its latest answer and lists what is still wrong', async () => {
    const student = await addStudent('progress-latest');
    const other = await addStudent('progress-other');
    const fixed = await addQuestion('Gravitation');
    const olderMiss = await addQuestion('Gravitation');
    const newerMiss = await addQuestion('Kinematics');

    await addAnswer(student.id, fixed, false, "now() - interval '3 hours'");
    await addAnswer(student.id, fixed, true, "now() - interval '2 hours'");
    await addAnswer(student.id, olderMiss, false, "now() - interval '2 hours'");
    await addAnswer(student.id, newerMiss, true, "now() - interval '2 hours'");
    await addAnswer(student.id, newerMiss, false, "now() - interval '1 hour'");
    await addAnswer(other.id, fixed, false, 'now()');

    const progress = await readProgress(student.cookieHeader);
    expect(progress).toMatchObject({ correct: 1, wrong: 2 });
    expect(progress.chapters).toEqual([
      { sub_branch: 'physics', chapter: 'Gravitation', correct: 1, wrong: 1 },
      { sub_branch: 'physics', chapter: 'Kinematics', correct: 0, wrong: 1 },
    ]);
    expect(progress.redo.map((q) => q.question_id)).toEqual([newerMiss, olderMiss]);
  });

  it('returns 14 days in the requested time zone, including days with no answers', async () => {
    const student = await addStudent('progress-daily');
    const question = await addQuestion('Gravitation');
    await addAnswer(student.id, question, true, 'now()');
    await addAnswer(student.id, question, false, 'now()');
    await addAnswer(student.id, question, true, "now() - interval '40 days'");

    for (const tz of ['Asia/Kolkata', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const { daily } = await readProgress(student.cookieHeader, `?tz=${tz}`);
      expect(daily).toHaveLength(14);
      expect(daily.at(-1)).toEqual({
        date: new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date()),
        correct: 1,
        wrong: 1,
      });
      expect(daily.slice(0, -1).every((d) => d.correct === 0 && d.wrong === 0)).toBe(true);
    }
  });

  it('starts a new student at zero and rejects an unknown time zone', async () => {
    const student = await addStudent('progress-new');
    const progress = await readProgress(student.cookieHeader);
    expect(progress).toMatchObject({ correct: 0, wrong: 0, chapters: [], redo: [] });

    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/progress?tz=Mars/Base',
      headers: { cookie: student.cookieHeader },
    });
    expect(res.statusCode).toBe(400);
    expect(ApiErrorResponseSchema.parse(res.json()).error.code).toBe('VALIDATION_ERROR');
  });
});
