import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

const PLACEHOLDER_SESSION_SECRETS = new Set([
  '',
  'replace_with_a_secure_random_string_at_least_32_chars',
  'changeme',
  'secret',
]);

const ApiEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3001),
  DATABASE_URL: z
    .string()
    .trim()
    .min(1)
    .default('postgresql://postgres:postgres@127.0.0.1:54322/postgres'),
  BFF_DB_ROLE: z.string().trim().optional(),
  DB_POOL_MAX: z.coerce.number().int().positive().max(100).default(10),
  DB_POOL_IDLE_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(30_000),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  SESSION_SECRET: z
    .string()
    .trim()
    .min(32, 'SESSION_SECRET must be at least 32 characters'),
  SESSION_COOKIE_NAME: z.string().trim().min(1).default('jeelab_session'),
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(60 * 60 * 24 * 7),
  CORS_ORIGIN: z
    .string()
    .trim()
    .min(1)
    .default('http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:3000,http://localhost:3000')
    .transform((raw) =>
      raw
        .split(',')
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0),
    )
    .refine((origins) => origins.length > 0, {
      message: 'CORS_ORIGIN must include at least one allowed origin',
    }),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
  SUPABASE_URL: z.string().trim().url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().trim().min(1).optional(),
  SUPABASE_JWT_SECRET: z
    .string()
    .trim()
    .min(32, 'SUPABASE_JWT_SECRET must be at least 32 characters when configured')
    .optional(),
  SUPABASE_JWT_AUD: z.string().trim().min(1).default('authenticated'),
  SUPABASE_JWT_ISSUER: z.string().trim().min(1).optional(),
});

export type ApiEnv = z.infer<typeof ApiEnvSchema>;

let dotenvLoaded = false;

export function loadApiEnv(
  rawEnv: NodeJS.ProcessEnv = process.env,
  options: { loadDotenvFile?: boolean } = {},
): ApiEnv {
  if (options.loadDotenvFile && !dotenvLoaded) {
    loadDotenv({ quiet: true } as Parameters<typeof loadDotenv>[0]);
    dotenvLoaded = true;
  }

  const parsed = ApiEnvSchema.parse({
    NODE_ENV: rawEnv.NODE_ENV || undefined,
    HOST: rawEnv.HOST || undefined,
    PORT: rawEnv.PORT || undefined,
    DATABASE_URL: rawEnv.DATABASE_URL || undefined,
    BFF_DB_ROLE: rawEnv.BFF_DB_ROLE !== undefined ? rawEnv.BFF_DB_ROLE : undefined,
    DB_POOL_MAX: rawEnv.DB_POOL_MAX || undefined,
    DB_POOL_IDLE_TIMEOUT_MS: rawEnv.DB_POOL_IDLE_TIMEOUT_MS || undefined,
    DB_CONNECTION_TIMEOUT_MS: rawEnv.DB_CONNECTION_TIMEOUT_MS || undefined,
    SESSION_SECRET: rawEnv.SESSION_SECRET || undefined,
    SESSION_COOKIE_NAME: rawEnv.SESSION_COOKIE_NAME || undefined,
    SESSION_TTL_SECONDS: rawEnv.SESSION_TTL_SECONDS || undefined,
    CORS_ORIGIN: rawEnv.CORS_ORIGIN || undefined,
    RATE_LIMIT_MAX: rawEnv.RATE_LIMIT_MAX || undefined,
    RATE_LIMIT_WINDOW_MS: rawEnv.RATE_LIMIT_WINDOW_MS || undefined,
    AUTH_RATE_LIMIT_MAX: rawEnv.AUTH_RATE_LIMIT_MAX || undefined,
    SUPABASE_URL: rawEnv.SUPABASE_URL || undefined,
    SUPABASE_SERVICE_ROLE_KEY: rawEnv.SUPABASE_SERVICE_ROLE_KEY || undefined,
    SUPABASE_JWT_SECRET: rawEnv.SUPABASE_JWT_SECRET || undefined,
    SUPABASE_JWT_AUD: rawEnv.SUPABASE_JWT_AUD || undefined,
    SUPABASE_JWT_ISSUER: rawEnv.SUPABASE_JWT_ISSUER || undefined,
  });

  if (
    parsed.NODE_ENV === 'production' &&
    PLACEHOLDER_SESSION_SECRETS.has(parsed.SESSION_SECRET.toLowerCase())
  ) {
    throw new Error('SESSION_SECRET must not use a placeholder value in production');
  }

  return parsed;
}
