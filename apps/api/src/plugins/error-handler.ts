import { ApiErrorResponseSchema, type ApiErrorResponse } from '@jeelab/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, type ZodError } from 'zod';

export const UuidIdParamsSchema = z.object({
  id: z.uuid(),
});

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly publicMessage: string;

  constructor(statusCode: number, code: string, publicMessage: string) {
    super(publicMessage);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.publicMessage = publicMessage;
  }
}

export class BadRequestError extends AppError {
  constructor(message = 'Invalid request', code = 'BAD_REQUEST') {
    super(400, code, message);
    this.name = 'BadRequestError';
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required', code = 'UNAUTHORIZED') {
    super(401, code, message);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Access denied', code = 'FORBIDDEN') {
    super(403, code, message);
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', code = 'NOT_FOUND') {
    super(404, code, message);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Resource conflict', code = 'CONFLICT') {
    super(409, code, message);
    this.name = 'ConflictError';
  }
}

export class TooManyRequestsError extends AppError {
  constructor(
    message = 'Too many requests. Please try again later.',
    code = 'RATE_LIMIT_EXCEEDED',
  ) {
    super(429, code, message);
    this.name = 'TooManyRequestsError';
  }
}

export function formatZodIssues(error: ZodError): string {
  const first = error.issues[0];
  if (!first) {
    return 'Request validation failed';
  }
  const path = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `${path}${first.message}`;
}

export function parseWithSchema<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new BadRequestError(formatZodIssues(parsed.error), 'VALIDATION_ERROR');
  }
  return parsed.data;
}

export function buildErrorPayload(code: string, message: string): ApiErrorResponse {
  return ApiErrorResponseSchema.parse({
    error: {
      code,
      message,
    },
  });
}

function sendErrorResponse(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.status(statusCode).send(buildErrorPayload(code, message));
}

/**
 * Registers Fastify-wide error and 404 handlers adhering to Rule 7:
 * never expose raw SQL errors, stack traces, or internal configuration details.
 */
export function registerErrorHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((_request: FastifyRequest, reply: FastifyReply) => {
    return sendErrorResponse(reply, 404, 'NOT_FOUND', 'Route not found');
  });

  app.setErrorHandler((error: FastifyError | Error, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof AppError) {
      return sendErrorResponse(reply, error.statusCode, error.code, error.publicMessage);
    }

    const fastifyErr = error as FastifyError;
    if (fastifyErr.statusCode === 429) {
      return sendErrorResponse(
        reply,
        429,
        'RATE_LIMIT_EXCEEDED',
        fastifyErr.message || 'Too many requests. Please try again later.',
      );
    }

    if (fastifyErr.validation || fastifyErr.statusCode === 400) {
      return sendErrorResponse(reply, 400, 'BAD_REQUEST', 'Invalid request payload');
    }

    request.log.error({ err: error }, 'Unhandled BFF API error');
    return sendErrorResponse(
      reply,
      500,
      'INTERNAL_SERVER_ERROR',
      'An unexpected internal error occurred',
    );
  });
}
