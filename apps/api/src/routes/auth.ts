import {
  LoginRequestSchema,
  OAuthRequestSchema,
  SignupRequestSchema,
  type OAuthRequest,
} from '@jeelab/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { ApiEnv } from '../config/env.js';
import {
  UnauthorizedError,
  parseWithSchema,
} from '../plugins/error-handler.js';
import {
  AuthService,
  extractBearerToken,
  normalizeEmail,
  verifySupabaseJwt,
  type SupabaseTokenRemoteVerifier,
} from '../services/auth.service.js';

export interface AuthRoutesDeps {
  env: ApiEnv;
  authService: AuthService;
  authRateLimitMax?: number;
  supabaseRemoteVerifier?: SupabaseTokenRemoteVerifier;
}

const SupabaseOAuthExchangeBodySchema = z.object({
  access_token: z.string().trim().min(1),
  provider: z.enum(['google', 'github']).optional(),
  oauth_subject: z.string().trim().min(1).optional(),
  email: z.email().optional(),
  display_name: z.string().trim().min(1).max(80).optional(),
});

function setSessionCookie(reply: FastifyReply, token: string, env: ApiEnv): void {
  reply.setCookie(env.SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: env.NODE_ENV === 'production',
    maxAge: env.SESSION_TTL_SECONDS,
  });
}

function clearSessionCookie(reply: FastifyReply, env: ApiEnv): void {
  reply.clearCookie(env.SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: env.NODE_ENV === 'production',
  });
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  deps: AuthRoutesDeps,
): Promise<void> {
  const { env, authService, supabaseRemoteVerifier } = deps;
  const authRateLimitConfig = {
    rateLimit: {
      max: deps.authRateLimitMax ?? env.AUTH_RATE_LIMIT_MAX,
      timeWindow: env.RATE_LIMIT_WINDOW_MS,
    },
  };

  app.post(
    '/api/v1/auth/signup',
    { config: authRateLimitConfig },
    async (request, reply) => {
      const body = parseWithSchema(SignupRequestSchema, request.body);
      const { user, sessionToken } = await authService.signup(body);
      setSessionCookie(reply, sessionToken, env);
      return reply.status(201).send(authService.formatSessionResponse(user));
    },
  );

  app.post(
    '/api/v1/auth/login',
    { config: authRateLimitConfig },
    async (request, reply) => {
      const body = parseWithSchema(LoginRequestSchema, request.body);
      const { user, sessionToken } = await authService.login(body);
      setSessionCookie(reply, sessionToken, env);
      return reply.status(200).send(authService.formatSessionResponse(user));
    },
  );

  app.post(
    '/api/v1/auth/oauth',
    { config: authRateLimitConfig },
    async (request, reply) => {
      const headerJwt = extractBearerToken(request.headers.authorization);
      const rawBody =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const hasBodyToken = 'access_token' in rawBody;
      const tokenBody = hasBodyToken
        ? parseWithSchema(SupabaseOAuthExchangeBodySchema, rawBody)
        : undefined;
      const jwtToken = headerJwt ?? tokenBody?.access_token ?? null;

      if (jwtToken) {
        const claims = await verifySupabaseJwt(jwtToken, env, {
          remoteVerifier: supabaseRemoteVerifier,
        });
        const fallbackBody =
          !hasBodyToken && Object.keys(rawBody).length > 0
            ? parseWithSchema(OAuthRequestSchema, rawBody)
            : undefined;

        const bodyProvider = tokenBody?.provider ?? fallbackBody?.provider;
        const claimProvider =
          claims.provider === 'google' || claims.provider === 'github'
            ? claims.provider
            : undefined;
        if (claimProvider && bodyProvider && claimProvider !== bodyProvider) {
          throw new UnauthorizedError('OAuth provider does not match verified token');
        }
        const provider = claimProvider ?? bodyProvider;
        if (!provider) {
          throw new UnauthorizedError('OAuth provider is required');
        }

        const bodySubject = tokenBody?.oauth_subject ?? fallbackBody?.oauth_subject;
        if (bodySubject && bodySubject !== claims.sub) {
          throw new UnauthorizedError('OAuth subject does not match verified token');
        }

        const bodyEmail = tokenBody?.email ?? fallbackBody?.email;
        if (claims.email && bodyEmail && claims.email !== normalizeEmail(bodyEmail)) {
          throw new UnauthorizedError('OAuth email does not match verified token');
        }

        const email = claims.email ?? (bodyEmail ? normalizeEmail(bodyEmail) : null);
        if (!email) {
          throw new UnauthorizedError('Verified OAuth token is missing email');
        }

        const oauthPayload: OAuthRequest = parseWithSchema(OAuthRequestSchema, {
          provider,
          oauth_subject: claims.sub,
          email,
          display_name:
            claims.displayName ??
            tokenBody?.display_name ??
            fallbackBody?.display_name,
        });

        const { user, sessionToken } = await authService.authenticateWithOAuth(
          oauthPayload,
          claims.sub,
        );
        setSessionCookie(reply, sessionToken, env);
        return reply.status(200).send(authService.formatSessionResponse(user));
      }

      const oauthBody = parseWithSchema(OAuthRequestSchema, request.body);
      const { user, sessionToken } = await authService.authenticateWithOAuth(oauthBody);
      setSessionCookie(reply, sessionToken, env);
      return reply.status(200).send(authService.formatSessionResponse(user));
    },
  );

  app.post('/api/v1/auth/logout', async (_request, reply) => {
    clearSessionCookie(reply, env);
    return reply.status(200).send({ success: true });
  });

  app.get(
    '/api/v1/auth/me',
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      return reply.status(200).send(authService.formatSessionResponse(request.user!));
    },
  );
}
