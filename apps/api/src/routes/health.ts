import type { FastifyInstance } from 'fastify';
import { checkDatabaseHealth, type SqlQueryable } from '../db/pool.js';

export interface HealthRouteDeps {
  db: SqlQueryable;
}

export async function registerHealthRoutes(
  app: FastifyInstance,
  deps: HealthRouteDeps,
): Promise<void> {
  app.get('/health', async (_request, reply) => {
    const dbHealth = await checkDatabaseHealth(deps.db);
    const statusCode = dbHealth.ok ? 200 : 503;

    return reply.status(statusCode).send({
      status: dbHealth.ok ? 'ok' : 'degraded',
      service: 'jeelab-api',
      database: dbHealth.ok ? 'up' : 'down',
      latency_ms: dbHealth.latencyMs,
      timestamp: new Date().toISOString(),
    });
  });
}
