import { ApiErrorResponseSchema } from '@jeelab/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildApp,
  createDbPool,
  loadApiEnv,
  resolveBffPostgresRole,
} from '../src/index.js';
import {
  TEST_SESSION_SECRET,
  createBffTestContext,
  createTestEnv,
  type BffTestContext,
} from './helpers/test-app.js';

describe('Task 4.1: Fastify BFF bootstrap, DB pool, rate limiting, and /health', () => {
  const contexts: BffTestContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop();
      if (ctx) {
        await ctx.close();
      }
    }
  });

  it('validates API environment configuration and rejects weak/placeholder secrets', () => {
    const valid = loadApiEnv({
      NODE_ENV: 'development',
      SESSION_SECRET: TEST_SESSION_SECRET,
      CORS_ORIGIN: 'http://localhost:5173, https://app.jeelab.local',
    });
    expect(valid.PORT).toBe(3001);
    expect(valid.CORS_ORIGIN).toEqual(['http://localhost:5173', 'https://app.jeelab.local']);
    expect(valid.RATE_LIMIT_MAX).toBe(120);

    expect(() =>
      loadApiEnv({
        NODE_ENV: 'test',
        SESSION_SECRET: 'too-short',
      }),
    ).toThrow(/32 characters/i);

    expect(() =>
      loadApiEnv({
        NODE_ENV: 'production',
        SESSION_SECRET: 'replace_with_a_secure_random_string_at_least_32_chars',
      }),
    ).toThrow(/placeholder/i);
  });

  it('connects DB pool under least-privilege jeelab_bff role and enforces Rule 7 RLS', async () => {
    const env = createTestEnv();
    expect(resolveBffPostgresRole(env.DATABASE_URL)).toBe('jeelab_bff');
    expect(
      resolveBffPostgresRole(
        'postgresql://postgres.ivztfrcocrutjmgmqowb:pass@aws-0-ap-south-1.pooler.supabase.com:6543/postgres',
      ),
    ).toBe('jeelab_bff');
    expect(resolveBffPostgresRole('postgresql://custom_bff:pass@localhost:5432/db')).toBeNull();
    expect(resolveBffPostgresRole(env.DATABASE_URL, 'none')).toBeNull();

    const pool = createDbPool(env);
    try {
      const roleRes = await pool.query<{ current_user: string }>('SELECT current_user');
      expect(roleRes.rows[0]?.current_user).toBe('jeelab_bff');

      // Verify jeelab_bff cannot read factory-internal tables such as pyq_archive
      await expect(pool.query('SELECT 1 FROM public.pyq_archive LIMIT 1')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await pool.end();
    }
  });

  it('serves GET /health 200 when Postgres is reachable and 503 without leaking details when DB fails', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const healthyRes = await ctx.app.inject({
      method: 'GET',
      url: '/health',
    });
    expect(healthyRes.statusCode).toBe(200);
    const healthyBody = healthyRes.json();
    expect(healthyBody).toMatchObject({
      status: 'ok',
      service: 'jeelab-api',
      database: 'up',
    });
    expect(typeof healthyBody.latency_ms).toBe('number');
    expect(typeof healthyBody.timestamp).toBe('string');

    const degradedApp = await buildApp({
      env: createTestEnv(),
      db: {
        async query() {
          throw new Error('ECONNREFUSED postgres://postgres:supersecret@127.0.0.1:54322/postgres');
        },
      },
    });
    try {
      const degradedRes = await degradedApp.inject({
        method: 'GET',
        url: '/health',
      });
      expect(degradedRes.statusCode).toBe(503);
      expect(degradedRes.json()).toMatchObject({
        status: 'degraded',
        service: 'jeelab-api',
        database: 'down',
      });
      expect(degradedRes.body).not.toContain('supersecret');
      expect(degradedRes.body).not.toContain('ECONNREFUSED');
    } finally {
      await degradedApp.close();
    }
  });

  it('configures CORS credentials allowlist, safe 404/500 error formatting, and rate limiting', async () => {
    const ctx = await createBffTestContext({
      rateLimit: { max: 3, timeWindow: 60_000 },
      envOverrides: {
        CORS_ORIGIN: 'http://localhost:5173',
      },
    });
    contexts.push(ctx);

    ctx.app.get('/__test-boom', async () => {
      throw new Error('SELECT password_hash FROM app_users WHERE secret = "db_leak"');
    });

    const allowedCors = await ctx.app.inject({
      method: 'OPTIONS',
      url: '/health',
      headers: {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'GET',
      },
    });
    expect(allowedCors.statusCode).toBe(204);
    expect(allowedCors.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(allowedCors.headers['access-control-allow-credentials']).toBe('true');

    const disallowedCors = await ctx.app.inject({
      method: 'GET',
      url: '/health',
      headers: {
        origin: 'https://evil.example.com',
      },
    });
    expect(disallowedCors.statusCode).toBe(200);
    expect(disallowedCors.headers['access-control-allow-origin']).toBeUndefined();

    const notFoundRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/nonexistent',
    });
    expect(notFoundRes.statusCode).toBe(404);
    expect(ApiErrorResponseSchema.parse(notFoundRes.json())).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found',
      },
    });

    const boomRes = await ctx.app.inject({
      method: 'GET',
      url: '/__test-boom',
    });
    expect(boomRes.statusCode).toBe(500);
    expect(ApiErrorResponseSchema.parse(boomRes.json())).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected internal error occurred',
      },
    });
    expect(boomRes.body).not.toContain('password_hash');
    expect(boomRes.body).not.toContain('db_leak');

    // Note: 3 requests already used above? Actually OPTIONS + 3 GETs = 4 requests above!
    // Let's verify rate limiting explicitly on a fresh app with max=2.
    const limitedCtx = await createBffTestContext({
      rateLimit: { max: 2, timeWindow: 60_000 },
    });
    contexts.push(limitedCtx);

    const r1 = await limitedCtx.app.inject({ method: 'GET', url: '/health' });
    expect(r1.statusCode).toBe(200);
    expect(r1.headers['x-ratelimit-limit']).toBe('2');
    expect(r1.headers['x-ratelimit-remaining']).toBe('1');

    const r2 = await limitedCtx.app.inject({ method: 'GET', url: '/health' });
    expect(r2.statusCode).toBe(200);
    expect(r2.headers['x-ratelimit-remaining']).toBe('0');

    const r3 = await limitedCtx.app.inject({ method: 'GET', url: '/health' });
    expect(r3.statusCode).toBe(429);
    const errPayload = ApiErrorResponseSchema.parse(r3.json());
    expect(errPayload.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});
