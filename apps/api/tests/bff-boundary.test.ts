import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiErrorResponseSchema } from '@jeelab/shared';
import type { QueryResult, QueryResultRow } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/index.js';
import {
  TEST_SESSION_SECRET,
  TEST_SUPABASE_JWT_SECRET,
  createTestEnv,
  createBffTestContext,
  insertQuestionFixture,
  signTestHs256Jwt,
  type BffTestContext,
} from './helpers/test-app.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const API_ROOT = resolve(THIS_DIR, '..');
const API_SRC_ROOT = join(API_ROOT, 'src');
const REPO_ROOT = resolve(API_ROOT, '../..');

function collectTsFiles(dir: string, acc: string[] = []): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.vitest') {
      continue;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsFiles(fullPath, acc);
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      acc.push(fullPath);
    }
  }
  return acc;
}

function findSrcTestsDirectories(dir: string, acc: string[] = []): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.vitest') {
      continue;
    }
    const fullPath = join(dir, entry.name);
    const relPath = relative(REPO_ROOT, fullPath).replace(/\\/g, '/');
    if (relPath === 'src/tests' || relPath.endsWith('/src/tests')) {
      acc.push(relPath);
    }
    findSrcTestsDirectories(fullPath, acc);
  }
  return acc;
}

describe('Task 4.5: BFF Boundary Audit (Section 5 Rules 7 & 10)', () => {
  const contexts: BffTestContext[] = [];
  const createdQuestionIds: string[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop();
      if (ctx) {
        if (createdQuestionIds.length > 0) {
          await ctx.adminPool.query('DELETE FROM public.questions WHERE id = ANY($1::uuid[])', [
            createdQuestionIds.splice(0, createdQuestionIds.length),
          ]);
        }
        await ctx.close();
      }
    }
  });

  it('rejects unauthenticated requests and Supabase anon/service_role keys across all protected BFF endpoints with 401', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const questionId = await insertQuestionFixture(ctx.adminPool, { status: 'published' });
    createdQuestionIds.push(questionId);

    const protectedEndpoints: Array<{
      method: 'GET' | 'POST';
      url: string;
      payload?: Record<string, unknown>;
    }> = [
      { method: 'GET', url: '/api/v1/auth/me' },
      { method: 'GET', url: `/api/v1/questions/${questionId}/solution` },
      {
        method: 'POST',
        url: `/api/v1/questions/${questionId}/submit`,
        payload: { selected_answer: 'A', time_spent_seconds: 10 },
      },
      { method: 'GET', url: '/api/v1/stats/me' },
      { method: 'GET', url: '/api/v1/progress' },
      { method: 'GET', url: '/api/v1/leaderboard' },
      {
        method: 'POST',
        url: `/api/v1/questions/${questionId}/flag`,
        payload: { reason: 'typo' },
      },
    ];

    const nowSec = Math.floor(Date.now() / 1000);
    const anonJwt = signTestHs256Jwt(
      {
        iss: 'supabase',
        role: 'anon',
        aud: 'authenticated',
        sub: randomUUID(),
        exp: nowSec + 3600,
      },
      TEST_SUPABASE_JWT_SECRET,
    );
    const serviceRoleJwt = signTestHs256Jwt(
      {
        iss: 'supabase',
        role: 'service_role',
        aud: 'authenticated',
        sub: randomUUID(),
        exp: nowSec + 3600,
      },
      TEST_SUPABASE_JWT_SECRET,
    );

    for (const endpoint of protectedEndpoints) {
      // 1. Completely unauthenticated
      const noAuthRes = await ctx.app.inject({
        method: endpoint.method,
        url: endpoint.url,
        payload: endpoint.payload,
      });
      expect(noAuthRes.statusCode).toBe(401);
      expect(ApiErrorResponseSchema.parse(noAuthRes.json()).error.code).toBe('UNAUTHORIZED');

      // 2. Forged/anon/service_role Bearer JWT
      for (const forbiddenJwt of [anonJwt, serviceRoleJwt, 'not.a.valid.jwt']) {
        const badJwtRes = await ctx.app.inject({
          method: endpoint.method,
          url: endpoint.url,
          headers: { authorization: `Bearer ${forbiddenJwt}` },
          payload: endpoint.payload,
        });
        expect(badJwtRes.statusCode).toBe(401);
        expect(ApiErrorResponseSchema.parse(badJwtRes.json()).error.code).toBe('UNAUTHORIZED');
      }

      // 3. Forged session cookie
      const badCookieRes = await ctx.app.inject({
        method: endpoint.method,
        url: endpoint.url,
        headers: { cookie: `${ctx.env.SESSION_COOKIE_NAME}=forged-cookie-payload` },
        payload: endpoint.payload,
      });
      expect(badCookieRes.statusCode).toBe(401);
    }
  });

  it('never leaks raw SQL errors, stack traces, DB credentials, or secrets in HTTP responses', async () => {
    const secretUserId = randomUUID();
    const secretEmail = 'boundary-user@example.com';
    const leakedDbPassword = 'SuperSecretDbPassword_987654';
    const leakedServiceRoleKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.leaked_service_role_secret';

    const env = createTestEnv({
      SESSION_SECRET: TEST_SESSION_SECRET,
      SUPABASE_SERVICE_ROLE_KEY: leakedServiceRoleKey,
      DATABASE_URL: `postgresql://postgres:${leakedDbPassword}@127.0.0.1:54322/postgres`,
    });

    const failingApp = await buildApp({
      env,
      db: {
        async query<T extends QueryResultRow = QueryResultRow>(
          sql: string,
        ): Promise<QueryResult<T>> {
          if (sql.includes('FROM public.app_users') && sql.includes('WHERE id = $1')) {
            return {
              rows: [
                {
                  id: secretUserId,
                  email: secretEmail,
                  display_name: 'Boundary Tester',
                  created_at: new Date().toISOString(),
                },
              ] as unknown as T[],
              rowCount: 1,
              command: 'SELECT',
              oid: 0,
              fields: [],
            };
          }
          throw new Error(
            `FATAL: password authentication failed for postgresql://postgres:${leakedDbPassword}@127.0.0.1:54322/postgres; ` +
              `SUPABASE_SERVICE_ROLE_KEY=${leakedServiceRoleKey}; SESSION_SECRET=${TEST_SESSION_SECRET}; ` +
              `SELECT correct_answer, verification_script FROM public.questions`,
          );
        },
      },
    });

    try {
      const token = signTestHs256Jwt(
        {
          sub: secretUserId,
          email: secretEmail,
          kind: 'bff_session',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        TEST_SESSION_SECRET,
      );
      const cookieHeader = `${env.SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
      const qId = randomUUID();

      const requests = [
        failingApp.inject({ method: 'GET', url: '/health' }),
        failingApp.inject({ method: 'GET', url: '/api/v1/questions' }),
        failingApp.inject({ method: 'GET', url: `/api/v1/questions/${qId}` }),
        failingApp.inject({
          method: 'POST',
          url: `/api/v1/questions/${qId}/submit`,
          headers: { cookie: cookieHeader },
          payload: { selected_answer: 'A', time_spent_seconds: 10 },
        }),
        failingApp.inject({
          method: 'GET',
          url: '/api/v1/stats/me',
          headers: { cookie: cookieHeader },
        }),
        failingApp.inject({
          method: 'GET',
          url: '/api/v1/leaderboard',
          headers: { cookie: cookieHeader },
        }),
        failingApp.inject({
          method: 'POST',
          url: `/api/v1/questions/${qId}/flag`,
          headers: { cookie: cookieHeader },
          payload: { reason: 'typo' },
        }),
      ];

      const responses = await Promise.all(requests);
      for (const res of responses) {
        expect([500, 503]).toContain(res.statusCode);
        if (res.statusCode === 500) {
          expect(ApiErrorResponseSchema.parse(res.json())).toEqual({
            error: {
              code: 'INTERNAL_SERVER_ERROR',
              message: 'An unexpected internal error occurred',
            },
          });
        }
        expect(res.body).not.toContain(leakedDbPassword);
        expect(res.body).not.toContain(leakedServiceRoleKey);
        expect(res.body).not.toContain(TEST_SESSION_SECRET);
        expect(res.body).not.toContain('verification_script');
        expect(res.body).not.toContain('password authentication failed');
        expect(res.body).not.toContain('SUPABASE_ANON_KEY');
      }
    } finally {
      await failingApp.close();
    }
  });

  it('audits strict apps/api/ isolation, @jeelab/shared Zod validation, and zero src/tests/ directories', () => {
    // 1. Rule 10: zero src/tests/ directories anywhere in the repository
    expect(existsSync(join(API_SRC_ROOT, 'tests'))).toBe(false);
    expect(findSrcTestsDirectories(REPO_ROOT)).toEqual([]);

    // 2. Verify apps/api/package.json isolation and @jeelab/shared + zod dependencies
    const pkgJson = JSON.parse(readFileSync(join(API_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = {
      ...(pkgJson.dependencies ?? {}),
      ...(pkgJson.devDependencies ?? {}),
    };
    expect(allDeps['@jeelab/shared']).toBeDefined();
    expect(allDeps['zod']).toBeDefined();

    const forbiddenApiDeps = [
      '@jeelab/pipeline',
      '@jeelab/sandbox-orchestrator',
      '@jeelab/web',
      '@supabase/supabase-js',
      '@google/genai',
      'bullmq',
      'ioredis',
      'react',
    ];
    for (const dep of forbiddenApiDeps) {
      expect(allDeps[dep]).toBeUndefined();
    }

    // 3. Scan every file in apps/api/src for boundary violations
    const srcFiles = collectTsFiles(API_SRC_ROOT);
    expect(srcFiles.length).toBeGreaterThanOrEqual(10);

    const forbiddenImportOrSecretPatterns = [
      /@jeelab\/pipeline/,
      /@jeelab\/sandbox-orchestrator/,
      /packages\/pipeline/,
      /apps\/web/,
      /sandboxes\//,
      /@supabase\/supabase-js/,
      /@google\/genai/,
      /SUPABASE_ANON_KEY/,
      /VITE_/,
      /from\s+['"]bullmq['"]/,
      /from\s+['"]ioredis['"]/,
    ];

    const internalFactoryTables = [
      'pyq_archive',
      'pyq_blueprints',
      'atomic_concepts',
      'inorganic_knowledge_base',
      'generation_batches',
      'validation_gate_logs',
      'validation_disagreements',
    ];

    for (const filePath of srcFiles) {
      const content = readFileSync(filePath, 'utf8');
      const rel = relative(API_ROOT, filePath);

      for (const pattern of forbiddenImportOrSecretPatterns) {
        expect(content, `${rel} must not match ${pattern}`).not.toMatch(pattern);
      }

      for (const table of internalFactoryTables) {
        expect(content, `${rel} must not query factory table ${table}`).not.toMatch(
          new RegExp(`\\b${table}\\b`),
        );
      }
    }

    // 4. Confirm routes and services import their Zod contracts from @jeelab/shared
    const routeExpectations: Array<[string, string[]]> = [
      ['src/routes/auth.ts', ['LoginRequestSchema', 'OAuthRequestSchema', 'SignupRequestSchema']],
      ['src/routes/questions.ts', ['QuestionListQuerySchema']],
      ['src/routes/submissions.ts', ['SubmitAnswerRequestSchema']],
      ['src/routes/stats.ts', ['LeaderboardQuerySchema']],
      ['src/routes/flags.ts', ['CreateFlagRequestSchema']],
      ['src/plugins/error-handler.ts', ['ApiErrorResponseSchema']],
      ['src/services/grading.service.ts', ['SubmitAnswerResponseSchema', 'JEE_MARKING_RULES']],
      ['src/services/stats.service.ts', ['UserStatsSchema', 'LeaderboardResponseSchema']],
      ['src/services/flag.service.ts', ['CreateFlagResponseSchema', 'AUTO_QUARANTINE_FLAG_THRESHOLD']],
    ];

    for (const [relPath, expectedSymbols] of routeExpectations) {
      const content = readFileSync(join(API_ROOT, relPath), 'utf8');
      expect(content).toContain("from '@jeelab/shared'");
      for (const symbol of expectedSymbols) {
        expect(content, `${relPath} must use ${symbol} from @jeelab/shared`).toContain(symbol);
      }
    }

    // 5. Confirm StatsService reads strictly from public.user_stats (never querying student_answers)
    const statsServiceContent = readFileSync(
      join(API_ROOT, 'src/services/stats.service.ts'),
      'utf8',
    );
    expect(statsServiceContent).toContain('FROM public.user_stats');
    expect(statsServiceContent).not.toMatch(/FROM\s+public\.student_answers/i);
  });
});
