import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { loadApiEnv, type ApiEnv } from './config/env.js';
import { createDbPool, type SqlQueryable } from './db/pool.js';
import { registerAuthPlugin } from './plugins/auth.js';
import { registerErrorHandlers } from './plugins/error-handler.js';
import {
  registerRateLimitPlugin,
  type RateLimitPluginOptions,
} from './plugins/rate-limit.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerQuestionRoutes } from './routes/questions.js';
import {
  AuthService,
  type SupabaseTokenRemoteVerifier,
} from './services/auth.service.js';
import { QuestionService } from './services/question.service.js';

export interface DbPoolLike extends SqlQueryable {
  end?: () => Promise<void>;
}

export interface BuildAppOptions {
  env?: ApiEnv;
  db?: DbPoolLike;
  rateLimit?: RateLimitPluginOptions & { authMax?: number };
  supabaseRemoteVerifier?: SupabaseTokenRemoteVerifier;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const env = options.env ?? loadApiEnv(process.env, { loadDotenvFile: true });
  const ownsDbPool = !options.db;
  const db: DbPoolLike = options.db ?? createDbPool(env);

  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: true,
  });

  if (ownsDbPool && typeof db.end === 'function') {
    app.addHook('onClose', async () => {
      await db.end!();
    });
  }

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

  return app;
}
