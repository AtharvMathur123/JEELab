import { createHmac, randomUUID } from 'node:crypto';
import type {
  CorrectAnswer,
  DifficultyLevel,
  NumericalTolerance,
  QuestionOptions,
  QuestionStatus,
  QuestionType,
  SolutionStep,
  SubBranch,
  Subject,
  VerificationRoute,
} from '@jeelab/shared';
import type { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { buildApp, type BuildAppOptions } from '../../src/app.js';
import { loadApiEnv, type ApiEnv } from '../../src/config/env.js';

export const TEST_SESSION_SECRET =
  'test_session_secret_jeelab_v2_bff_at_least_64_chars_long_1234567890';
export const TEST_SUPABASE_JWT_SECRET =
  'super-secret-jwt-token-with-at-least-32-characters-long';
export const TEST_DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

export function createTestEnv(overrides: Record<string, string | undefined> = {}): ApiEnv {
  return loadApiEnv({
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DATABASE_URL,
    SESSION_SECRET: TEST_SESSION_SECRET,
    SUPABASE_JWT_SECRET: TEST_SUPABASE_JWT_SECRET,
    SUPABASE_JWT_AUD: 'authenticated',
    ...overrides,
  });
}

export function createTestAdminPool(): Pool {
  return new Pool({
    connectionString: TEST_DATABASE_URL,
  });
}

export interface BffTestContext {
  app: FastifyInstance;
  env: ApiEnv;
  adminPool: Pool;
  close: () => Promise<void>;
}

export async function createBffTestContext(
  options: Omit<BuildAppOptions, 'env'> & {
    envOverrides?: Record<string, string | undefined>;
  } = {},
): Promise<BffTestContext> {
  const { envOverrides, ...appOptions } = options;
  const env = createTestEnv(envOverrides);
  const adminPool = createTestAdminPool();
  const app = await buildApp({
    ...appOptions,
    env,
  });

  return {
    app,
    env,
    adminPool,
    async close() {
      await app.close();
      await adminPool.end();
    },
  };
}

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

export function signTestHs256Jwt(
  payload: Record<string, unknown>,
  secret: string = TEST_SUPABASE_JWT_SECRET,
): string {
  const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = toBase64Url(JSON.stringify(payload));
  const signature = toBase64Url(
    createHmac('sha256', secret).update(`${header}.${body}`).digest(),
  );
  return `${header}.${body}.${signature}`;
}

export function extractCookieValue(
  setCookieHeader: string | string[] | undefined,
  cookieName = 'jeelab_session',
): string | null {
  if (!setCookieHeader) {
    return null;
  }
  const cookies = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of cookies) {
    const firstPart = raw.split(';', 1)[0] ?? '';
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0) {
      const name = firstPart.slice(0, eqIdx).trim();
      if (name === cookieName) {
        return decodeURIComponent(firstPart.slice(eqIdx + 1));
      }
    }
  }
  return null;
}

export function uniqueTestEmail(prefix = 'student'): string {
  return `${prefix}-${randomUUID().slice(0, 8)}@example.com`;
}

export interface AuthenticatedTestStudent {
  id: string;
  email: string;
  display_name: string | null;
  cookieHeader: string;
}

export async function createAuthenticatedStudent(
  ctx: BffTestContext,
  options: { emailPrefix?: string; displayName?: string; password?: string } = {},
): Promise<AuthenticatedTestStudent> {
  const email = uniqueTestEmail(options.emailPrefix ?? 'student');
  const password = options.password ?? 'StrongPassword123!';
  const payload: Record<string, string> = {
    email,
    password,
  };
  if (options.displayName !== undefined) {
    payload.display_name = options.displayName;
  }

  const signupRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/signup',
    payload,
  });

  if (signupRes.statusCode !== 201) {
    throw new Error(
      `Expected 201 from signup helper, got ${signupRes.statusCode}: ${signupRes.body}`,
    );
  }

  const body = signupRes.json() as {
    user: { id: string; email: string; display_name: string | null };
  };
  const cookieVal = extractCookieValue(signupRes.headers['set-cookie'], ctx.env.SESSION_COOKIE_NAME);
  if (!cookieVal) {
    throw new Error('Signup helper did not receive session cookie');
  }

  return {
    id: body.user.id,
    email: body.user.email,
    display_name: body.user.display_name,
    cookieHeader: `${ctx.env.SESSION_COOKIE_NAME}=${encodeURIComponent(cookieVal)}`,
  };
}

export interface QuestionFixtureOverrides {
  statement?: string;
  options?: QuestionOptions;
  correct_answer?: CorrectAnswer;
  numerical_tolerance?: NumericalTolerance | null;
  question_type?: QuestionType;
  solution?: string;
  solution_steps?: SolutionStep[];
  diagram_source?: string | null;
  diagram_url?: string | null;
  verification_route?: VerificationRoute;
  subject?: Subject;
  sub_branch?: SubBranch;
  chapter?: string;
  topic?: string | null;
  difficulty?: DifficultyLevel;
  estimated_solve_time?: number | null;
  status?: 'draft' | 'published' | 'quarantined' | 'retired';
}

export async function insertQuestionFixture(
  adminPool: Pool,
  overrides: QuestionFixtureOverrides = {},
): Promise<string> {
  const targetStatus: QuestionStatus = overrides.status ?? 'published';
  const subBranch = overrides.sub_branch ?? 'physics';
  const subject = overrides.subject ?? 'Physics';
  const questionType = overrides.question_type ?? 'single_choice';
  const verificationRoute = overrides.verification_route ?? 'sympy';
  const options: QuestionOptions =
    overrides.options !== undefined
      ? overrides.options
      : [
          { key: 'A', text: '$2g/3$' },
          { key: 'B', text: '$g/2$', misconception: 'Ignored rotational inertia' },
          { key: 'C', text: '$g$', misconception: 'Ignored incline angle' },
          { key: 'D', text: '$g/3$', misconception: 'Dropped factor of 2' },
        ];
  const correctAnswer: CorrectAnswer =
    overrides.correct_answer !== undefined ? overrides.correct_answer : 'A';
  const solutionSteps: SolutionStep[] = overrides.solution_steps ?? [
    {
      step_number: 1,
      title: 'Apply rigid body equations',
      explanation: 'Combine translational and rotational dynamics.',
      latex: 'a = \\frac{2}{3} g \\sin\\theta',
    },
  ];

  const insertRes = await adminPool.query<{ id: string }>(
    `INSERT INTO public.questions (
       statement, options, correct_answer, numerical_tolerance, question_type,
       solution, solution_steps, diagram_source, diagram_url,
       verification_route, atomic_concepts, subject, sub_branch, chapter, topic,
       difficulty, estimated_solve_time
     ) VALUES (
       $1, $2::jsonb, $3::jsonb, $4::jsonb, $5::public.question_type,
       $6, $7::jsonb, $8, $9,
       $10::public.verification_route, $11::text[], $12, $13::public.sub_branch, $14, $15,
       $16, $17
     )
     RETURNING id`,
    [
      overrides.statement ?? `Test JEE Advanced question ${randomUUID().slice(0, 8)}`,
      JSON.stringify(options),
      JSON.stringify(correctAnswer),
      overrides.numerical_tolerance ? JSON.stringify(overrides.numerical_tolerance) : null,
      questionType,
      overrides.solution ?? 'Verified analytical derivation.',
      JSON.stringify(solutionSteps),
      overrides.diagram_source ?? null,
      overrides.diagram_url ?? null,
      verificationRoute,
      ['Conservation of Energy'],
      subject,
      subBranch,
      overrides.chapter ?? 'Rotational Motion',
      overrides.topic ?? 'Pure Rolling',
      overrides.difficulty ?? 'hard',
      overrides.estimated_solve_time ?? 180,
    ],
  );
  const questionId = insertRes.rows[0]!.id;

  if (targetStatus === 'draft') {
    return questionId;
  }

  const hasDiagram = Boolean(
    overrides.diagram_source?.trim() || overrides.diagram_url?.trim(),
  );

  await adminPool.query(
    `INSERT INTO public.validation_gate_logs (
       question_id, gate_name, passed, solver_a_assumptions, solver_b_assumptions, details
     ) VALUES
       ($1, 'subject_verifier', true, NULL, NULL, '{"ok":true}'::jsonb),
       ($1, 'dual_solver', true,
        ARRAY['Inertial reference frame'],
        ARRAY['Point mass / rigid body constraint holds'],
        '{"agreement":"unanimous"}'::jsonb),
       ($1, 'pyq_similarity', true, NULL, NULL, '{"max_similarity":0.18}'::jsonb),
       ($1, 'syllabus_check', true, NULL, NULL, '{"in_syllabus":true}'::jsonb)`,
    [questionId],
  );

  if (hasDiagram) {
    await adminPool.query(
      `INSERT INTO public.validation_gate_logs (question_id, gate_name, passed, details)
       VALUES ($1, 'vlm', true, '{"consistent":true}'::jsonb)`,
      [questionId],
    );
  }

  await adminPool.query(
    `UPDATE public.questions
     SET status = 'auto_validated',
         verification_script = 'import sympy as sp\nassert True',
         verification_output = '{"status":"passed"}'::jsonb,
         distractors_verified = true,
         vlm_verified = $2,
         solver_a_model = 'gemini-2.5-pro',
         solver_b_model = 'gemini-2.5-flash',
         solver_agreement_type = 'unanimous',
         syllabus_verified = true,
         quality_score = 9.0,
         pyq_similarity_score = 0.1800
     WHERE id = $1`,
    [questionId, hasDiagram],
  );

  await adminPool.query(`UPDATE public.questions SET status = 'published' WHERE id = $1`, [
    questionId,
  ]);

  if (targetStatus === 'quarantined' || targetStatus === 'retired') {
    await adminPool.query(
      `UPDATE public.questions SET status = $2::public.question_status WHERE id = $1`,
      [questionId, targetStatus],
    );
  }

  return questionId;
}
