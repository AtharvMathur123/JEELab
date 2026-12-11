import { LeaderboardQuerySchema } from '@jeelab/shared';
import type { FastifyInstance } from 'fastify';
import { parseWithSchema } from '../plugins/error-handler.js';
import { StatsService } from '../services/stats.service.js';

export interface StatsRoutesDeps {
  statsService: StatsService;
}

function normalizeLeaderboardQuery(rawQuery: unknown): Record<string, unknown> {
  if (!rawQuery || typeof rawQuery !== 'object' || Array.isArray(rawQuery)) {
    return {};
  }
  const normalized: Record<string, unknown> = { ...(rawQuery as Record<string, unknown>) };
  if (typeof normalized.limit === 'string' && normalized.limit.trim() === '') {
    normalized.limit = undefined;
  }
  return normalized;
}

export async function registerStatsRoutes(
  app: FastifyInstance,
  deps: StatsRoutesDeps,
): Promise<void> {
  const { statsService } = deps;

  app.get(
    '/api/v1/stats/me',
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const stats = await statsService.getUserStats(request.user!);
      return reply.status(200).send(stats);
    },
  );

  app.get(
    '/api/v1/leaderboard',
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const query = parseWithSchema(
        LeaderboardQuerySchema,
        normalizeLeaderboardQuery(request.query),
      );
      const leaderboard = await statsService.getLeaderboard(query);
      return reply.status(200).send(leaderboard);
    },
  );
}
