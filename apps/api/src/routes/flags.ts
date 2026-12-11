import { CreateFlagRequestSchema } from '@jeelab/shared';
import type { FastifyInstance } from 'fastify';
import { UuidIdParamsSchema, parseWithSchema } from '../plugins/error-handler.js';
import { FlagService } from '../services/flag.service.js';

export interface FlagRoutesDeps {
  flagService: FlagService;
}

export async function registerFlagRoutes(
  app: FastifyInstance,
  deps: FlagRoutesDeps,
): Promise<void> {
  const { flagService } = deps;

  app.post(
    '/api/v1/questions/:id/flag',
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const params = parseWithSchema(UuidIdParamsSchema, request.params);
      const body = parseWithSchema(CreateFlagRequestSchema, request.body);
      const response = await flagService.createFlag(request.user!.id, params.id, body);
      return reply.status(201).send(response);
    },
  );
}
