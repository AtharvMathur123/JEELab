import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import type { ApiEnv } from '../config/env.js';
import { AppError } from './error-handler.js';

export interface RateLimitPluginOptions {
  max?: number;
  timeWindow?: number;
}

export async function registerRateLimitPlugin(
  app: FastifyInstance,
  env: Pick<ApiEnv, 'RATE_LIMIT_MAX' | 'RATE_LIMIT_WINDOW_MS'>,
  overrides: RateLimitPluginOptions = {},
): Promise<void> {
  await app.register(rateLimit, {
    global: true,
    max: overrides.max ?? env.RATE_LIMIT_MAX,
    timeWindow: overrides.timeWindow ?? env.RATE_LIMIT_WINDOW_MS,
    addHeadersOnExceeding: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
    },
    addHeaders: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
      'retry-after': true,
    },
    errorResponseBuilder: (_request, context) => {
      const retrySeconds = Math.max(1, Math.ceil(context.ttl / 1000));
      return new AppError(
        context.statusCode,
        'RATE_LIMIT_EXCEEDED',
        `Rate limit exceeded. Retry in ${retrySeconds} seconds.`,
      );
    },
  });
}
