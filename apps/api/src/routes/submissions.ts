import { SubmitAnswerRequestSchema } from '@jeelab/shared';
import type { FastifyInstance } from 'fastify';
import { UuidIdParamsSchema, parseWithSchema } from '../plugins/error-handler.js';
import { GradingService } from '../services/grading.service.js';

export interface SubmissionRoutesDeps {
  gradingService: GradingService;
}

export async function registerSubmissionRoutes(
  app: FastifyInstance,
  deps: SubmissionRoutesDeps,
): Promise<void> {
  const { gradingService } = deps;

  app.post(
    '/api/v1/questions/:id/submit',
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const params = parseWithSchema(UuidIdParamsSchema, request.params);
      const body = parseWithSchema(SubmitAnswerRequestSchema, request.body);
      const result = await gradingService.submitAnswer(request.user!.id, params.id, body);
      return reply.status(201).send(result);
    },
  );
}
