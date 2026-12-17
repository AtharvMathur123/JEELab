import { SaveMockTestResponseRequestSchema } from '@jeelab/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { UuidIdParamsSchema, parseWithSchema } from '../plugins/error-handler.js';
import { MockTestsService } from '../services/tests.service.js';

export interface TestsRoutesDeps {
  testsService: MockTestsService;
}

const TestAttemptParamsSchema = z.object({
  id: z.uuid(),
  attemptId: z.uuid(),
});

const ROUTE_PREFIXES = ['/api/tests', '/api/v1/tests'] as const;

export async function registerTestRoutes(
  app: FastifyInstance,
  deps: TestsRoutesDeps,
): Promise<void> {
  const { testsService } = deps;

  for (const prefix of ROUTE_PREFIXES) {
    app.get(
      prefix,
      { preHandler: [app.resolveOptionalAuth] },
      async (request, reply) => {
        const result = await testsService.listMockTests(request.user?.id ?? null);
        return reply.status(200).send(result);
      },
    );

    app.post(
      `${prefix}/:id/start`,
      { preHandler: [app.authenticate] },
      async (request, reply) => {
        const params = parseWithSchema(UuidIdParamsSchema, request.params);
        const result = await testsService.startOrResumeAttempt(request.user!.id, params.id);
        return reply.status(200).send(result);
      },
    );

    app.get(
      `${prefix}/:id/attempts/:attemptId`,
      { preHandler: [app.authenticate] },
      async (request, reply) => {
        const params = parseWithSchema(TestAttemptParamsSchema, request.params);
        const result = await testsService.getAttemptDetail(
          request.user!.id,
          params.id,
          params.attemptId,
        );
        return reply.status(200).send(result);
      },
    );

    app.patch(
      `${prefix}/:id/attempts/:attemptId/response`,
      { preHandler: [app.authenticate] },
      async (request, reply) => {
        const params = parseWithSchema(TestAttemptParamsSchema, request.params);
        const body = parseWithSchema(SaveMockTestResponseRequestSchema, request.body);
        const result = await testsService.saveAttemptResponse(
          request.user!.id,
          params.id,
          params.attemptId,
          body,
        );
        return reply.status(200).send(result);
      },
    );

    app.post(
      `${prefix}/:id/attempts/:attemptId/submit`,
      { preHandler: [app.authenticate] },
      async (request, reply) => {
        const params = parseWithSchema(TestAttemptParamsSchema, request.params);
        const result = await testsService.submitAttempt(
          request.user!.id,
          params.id,
          params.attemptId,
        );
        return reply.status(200).send(result);
      },
    );
  }
}
