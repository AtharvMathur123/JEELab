import { QuestionListQuerySchema } from '@jeelab/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseWithSchema } from '../plugins/error-handler.js';
import { QuestionService } from '../services/question.service.js';

export interface QuestionRoutesDeps {
  questionService: QuestionService;
}

const QuestionIdParamsSchema = z.object({
  id: z.uuid(),
});

const OPTIONAL_STRING_QUERY_KEYS = [
  'q',
  'subject',
  'sub_branch',
  'chapter',
  'difficulty',
  'question_type',
] as const;

function normalizeListQueryInput(rawQuery: unknown): Record<string, unknown> {
  if (!rawQuery || typeof rawQuery !== 'object' || Array.isArray(rawQuery)) {
    return {};
  }
  const normalized: Record<string, unknown> = { ...(rawQuery as Record<string, unknown>) };
  for (const key of OPTIONAL_STRING_QUERY_KEYS) {
    const value = normalized[key];
    if (typeof value === 'string' && value.trim() === '') {
      normalized[key] = undefined;
    }
  }
  return normalized;
}

export async function registerQuestionRoutes(
  app: FastifyInstance,
  deps: QuestionRoutesDeps,
): Promise<void> {
  const { questionService } = deps;

  app.get(
    '/api/v1/questions',
    { preHandler: [app.resolveOptionalAuth] },
    async (request, reply) => {
      const query = parseWithSchema(
        QuestionListQuerySchema,
        normalizeListQueryInput(request.query),
      );
      const response = await questionService.listPublishedQuestions(query);
      return reply.status(200).send(response);
    },
  );

  app.get(
    '/api/v1/questions/:id',
    { preHandler: [app.resolveOptionalAuth] },
    async (request, reply) => {
      const params = parseWithSchema(QuestionIdParamsSchema, request.params);
      const detail = await questionService.getPublishedQuestionById(params.id);
      return reply.status(200).send(detail);
    },
  );

  app.get(
    '/api/v1/questions/:id/solution',
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const params = parseWithSchema(QuestionIdParamsSchema, request.params);
      const solution = await questionService.getPublishedQuestionSolution(params.id);
      return reply.status(200).send(solution);
    },
  );
}
