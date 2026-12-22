import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { loadApiEnv, type ApiEnv } from './config/env.js';
import { createDbPool, type SqlQueryable } from './db/pool.js';
import { StatsRefreshJob } from './jobs/stats-refresh.job.js';
import { registerAuthPlugin } from './plugins/auth.js';
import { registerErrorHandlers } from './plugins/error-handler.js';
import {
  registerRateLimitPlugin,
  type RateLimitPluginOptions,
} from './plugins/rate-limit.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerFlagRoutes } from './routes/flags.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerProgressRoutes } from './routes/progress.js';
import { registerQuestionRoutes } from './routes/questions.js';
import { registerStatsRoutes } from './routes/stats.js';
import { registerSubmissionRoutes } from './routes/submissions.js';
import { registerTestRoutes } from './routes/tests.js';
import {
  AuthService,
  type SupabaseTokenRemoteVerifier,
} from './services/auth.service.js';
import { FlagService } from './services/flag.service.js';
import { GradingService } from './services/grading.service.js';
import { ProgressService } from './services/progress.service.js';
import { QuestionService } from './services/question.service.js';
import { StatsService } from './services/stats.service.js';
import { MockTestsService } from './services/tests.service.js';

declare module 'fastify' {
  interface FastifyInstance {
    statsRefreshJob: StatsRefreshJob;
  }
}

export interface DbPoolLike extends SqlQueryable {
  end?: () => Promise<void>;
}

export interface BuildAppOptions {
  env?: ApiEnv;
  db?: DbPoolLike;
  rateLimit?: RateLimitPluginOptions & { authMax?: number };
  supabaseRemoteVerifier?: SupabaseTokenRemoteVerifier;
  statsRefreshJob?: StatsRefreshJob;
  statsRefreshDebounceMs?: number;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const env = options.env ?? loadApiEnv(process.env, { loadDotenvFile: true });
  const ownsDbPool = !options.db;
  const db: DbPoolLike = options.db ?? createDbPool(env);
  const ownsStatsRefreshJob = !options.statsRefreshJob;
  const statsRefreshJob =
    options.statsRefreshJob ??
    new StatsRefreshJob(db, {
      debounceMs: options.statsRefreshDebounceMs,
    });

  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: true,
  });

  app.decorate('statsRefreshJob', statsRefreshJob);

  app.addHook('onClose', async () => {
    if (ownsStatsRefreshJob) {
      await statsRefreshJob.stop();
    }
    if (ownsDbPool && typeof db.end === 'function') {
      await db.end();
    }
  });

  await app.register(cookie, {
    secret: env.SESSION_SECRET,
  });

  const allowedOrigins = new Set(env.CORS_ORIGIN);
  await app.register(cors, {
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
  });

  registerErrorHandlers(app);
  await registerRateLimitPlugin(app, env, options.rateLimit);

  const authService = new AuthService(db, env);
  const questionService = new QuestionService(db);
  const gradingService = new GradingService(db, statsRefreshJob);
  const progressService = new ProgressService(db);
  const statsService = new StatsService(db);
  const flagService = new FlagService(db);
  const testsService = new MockTestsService(db, statsRefreshJob);

  registerAuthPlugin(app, {
    env,
    authService,
    supabaseRemoteVerifier: options.supabaseRemoteVerifier,
  });

  await registerHealthRoutes(app, { db });
  await registerAuthRoutes(app, {
    env,
    authService,
    authRateLimitMax: options.rateLimit?.authMax,
    supabaseRemoteVerifier: options.supabaseRemoteVerifier,
  });
  await registerQuestionRoutes(app, { questionService });
  await registerProgressRoutes(app, { progressService });
  await registerSubmissionRoutes(app, { gradingService });
  await registerStatsRoutes(app, { statsService });
  await registerFlagRoutes(app, { flagService });
  await registerTestRoutes(app, { testsService });

  return app;
}
