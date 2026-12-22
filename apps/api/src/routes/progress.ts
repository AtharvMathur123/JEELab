import { StudentProgressQuerySchema } from '@jeelab/shared';
import type { FastifyInstance } from 'fastify';
import { parseWithSchema } from '../plugins/error-handler.js';
import type { ProgressService } from '../services/progress.service.js';

export interface ProgressRoutesDeps {
  progressService: ProgressService;
}

export async function registerProgressRoutes(
  app: FastifyInstance,
  deps: ProgressRoutesDeps,
): Promise<void> {
  const { progressService } = deps;

  app.get('/api/v1/coverage', async (_request, reply) => {
    return reply.status(200).send(await progressService.getCoverage());
  });

  app.get(
    '/api/v1/progress',
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const { tz } = parseWithSchema(StudentProgressQuerySchema, request.query ?? {});
      return reply.status(200).send(await progressService.getProgress(request.user!.id, tz));
    },
  );
}
