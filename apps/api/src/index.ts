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
  StatsRefreshJob,
  type StatsRefreshJobOptions,
  type StatsRefreshJobSnapshot,
} from './jobs/stats-refresh.job.js';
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
  UuidIdParamsSchema,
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
import { registerFlagRoutes, type FlagRoutesDeps } from './routes/flags.js';
import { registerHealthRoutes, type HealthRouteDeps } from './routes/health.js';
import {
  registerQuestionRoutes,
  type QuestionRoutesDeps,
} from './routes/questions.js';
import { registerStatsRoutes, type StatsRoutesDeps } from './routes/stats.js';
import {
  registerSubmissionRoutes,
  type SubmissionRoutesDeps,
} from './routes/submissions.js';
import { registerTestRoutes, type TestsRoutesDeps } from './routes/tests.js';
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
import { FlagService } from './services/flag.service.js';
import {
  GradingService,
  gradeQuestionAnswer,
  normalizeSubmissionForQuestion,
  type GradeQuestionInput,
  type GradeQuestionResult,
  type SubQuestionGradeBreakdown,
} from './services/grading.service.js';
import {
  QuestionService,
  stripOptionMisconceptions,
} from './services/question.service.js';
import { StatsService } from './services/stats.service.js';
import { MockTestsService } from './services/tests.service.js';

export {
  AppError,
  AuthService,
  BadRequestError,
  ConflictError,
  FlagService,
  ForbiddenError,
  GradingService,
  MockTestsService,
  NotFoundError,
  QuestionService,
  StatsRefreshJob,
  StatsService,
  TooManyRequestsError,
  UnauthorizedError,
  UuidIdParamsSchema,
  buildApp,
  buildErrorPayload,
  checkDatabaseHealth,
  createDbPool,
  extractBearerToken,
  formatZodIssues,
  gradeQuestionAnswer,
  hashPassword,
  loadApiEnv,
  normalizeEmail,
  normalizeSubmissionForQuestion,
  parseWithSchema,
  registerAuthPlugin,
  registerAuthRoutes,
  registerErrorHandlers,
  registerFlagRoutes,
  registerHealthRoutes,
  registerQuestionRoutes,
  registerRateLimitPlugin,
  registerStatsRoutes,
  registerSubmissionRoutes,
  registerTestRoutes,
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
  FlagRoutesDeps,
  GradeQuestionInput,
  GradeQuestionResult,
  HealthRouteDeps,
  QuestionRoutesDeps,
  RateLimitPluginOptions,
  RequestAuthMethod,
  SqlQueryable,
  StatsRefreshJobOptions,
  StatsRefreshJobSnapshot,
  StatsRoutesDeps,
  SubQuestionGradeBreakdown,
  SubmissionRoutesDeps,
  SupabaseTokenRemoteVerifier,
  TestsRoutesDeps,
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
