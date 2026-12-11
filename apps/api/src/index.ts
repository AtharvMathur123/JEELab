import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp, type BuildAppOptions, type DbPoolLike } from './app.js';
import { loadApiEnv, type ApiEnv } from './config/env.js';
import {
  checkDatabaseHealth,
  createDbPool,
  resolveBffPostgresRole,
  type DatabaseHealth,
  type SqlQueryable,
} from './db/pool.js';
import {
  registerAuthPlugin,
  type AuthPluginOptions,
  type RequestAuthMethod,
} from './plugins/auth.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  TooManyRequestsError,
  UnauthorizedError,
  buildErrorPayload,
  formatZodIssues,
  parseWithSchema,
  registerErrorHandlers,
} from './plugins/error-handler.js';
import {
  registerRateLimitPlugin,
  type RateLimitPluginOptions,
} from './plugins/rate-limit.js';
import { registerAuthRoutes, type AuthRoutesDeps } from './routes/auth.js';
import { registerHealthRoutes, type HealthRouteDeps } from './routes/health.js';
import {
  registerQuestionRoutes,
  type QuestionRoutesDeps,
} from './routes/questions.js';
import {
  AuthService,
  extractBearerToken,
  hashPassword,
  normalizeEmail,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
  verifySupabaseJwt,
  type SupabaseTokenRemoteVerifier,
  type VerifiedSessionClaims,
  type VerifiedSupabaseJwt,
} from './services/auth.service.js';
import {
  QuestionService,
  stripOptionMisconceptions,
} from './services/question.service.js';

export {
  AppError,
  AuthService,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  QuestionService,
  TooManyRequestsError,
  UnauthorizedError,
  buildApp,
  buildErrorPayload,
  checkDatabaseHealth,
  createDbPool,
  extractBearerToken,
  formatZodIssues,
  hashPassword,
  loadApiEnv,
  normalizeEmail,
  parseWithSchema,
  registerAuthPlugin,
  registerAuthRoutes,
  registerErrorHandlers,
  registerHealthRoutes,
  registerQuestionRoutes,
  registerRateLimitPlugin,
  resolveBffPostgresRole,
  signSessionToken,
  stripOptionMisconceptions,
  verifyPassword,
  verifySessionToken,
  verifySupabaseJwt,
};

export type {
  ApiEnv,
  AuthPluginOptions,
  AuthRoutesDeps,
  BuildAppOptions,
  DatabaseHealth,
  DbPoolLike,
  HealthRouteDeps,
  QuestionRoutesDeps,
  RateLimitPluginOptions,
  RequestAuthMethod,
  SqlQueryable,
  SupabaseTokenRemoteVerifier,
  VerifiedSessionClaims,
  VerifiedSupabaseJwt,
};

export async function startServer(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const env = options.env ?? loadApiEnv(process.env, { loadDotenvFile: true });
  const app = await buildApp({ ...options, env });
  await app.listen({ host: env.HOST, port: env.PORT });
  return app;
}

function isExecutedDirectly(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }
  try {
    return realpathSync(entryPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  startServer({ logger: true }).catch((error: unknown) => {
    console.error('Failed to start JEELab BFF API server:', error);
    process.exitCode = 1;
  });
}
