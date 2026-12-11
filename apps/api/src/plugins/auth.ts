import type { AuthUser } from '@jeelab/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ApiEnv } from '../config/env.js';
import {
  AuthService,
  extractBearerToken,
  verifySessionToken,
  verifySupabaseJwt,
  type SupabaseTokenRemoteVerifier,
} from '../services/auth.service.js';
import { UnauthorizedError } from './error-handler.js';

export type RequestAuthMethod = 'cookie' | 'bearer_session' | 'supabase_jwt';

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
    authMethod: RequestAuthMethod | null;
  }

  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    resolveOptionalAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

export interface AuthPluginOptions {
  env: ApiEnv;
  authService: AuthService;
  supabaseRemoteVerifier?: SupabaseTokenRemoteVerifier;
}

export function registerAuthPlugin(
  app: FastifyInstance,
  options: AuthPluginOptions,
): void {
  const { env, authService, supabaseRemoteVerifier } = options;

  app.decorateRequest('user', null);
  app.decorateRequest('authMethod', null);

  async function resolveRequestAuth(request: FastifyRequest): Promise<void> {
    if (request.user !== null) {
      return;
    }

    const bearerToken = extractBearerToken(request.headers.authorization);
    if (bearerToken) {
      const sessionClaims = verifySessionToken(bearerToken, env.SESSION_SECRET);
      if (sessionClaims) {
        const user = await authService.findUserById(sessionClaims.userId);
        if (!user) {
          throw new UnauthorizedError('Session user no longer exists');
        }
        request.user = user;
        request.authMethod = 'bearer_session';
        return;
      }

      const supabaseClaims = await verifySupabaseJwt(bearerToken, env, {
        remoteVerifier: supabaseRemoteVerifier,
      });
      const user = await authService.resolveOrProvisionSupabaseUser(supabaseClaims);
      request.user = user;
      request.authMethod = 'supabase_jwt';
      return;
    }

    const cookieToken = request.cookies[env.SESSION_COOKIE_NAME];
    if (cookieToken !== undefined) {
      if (typeof cookieToken !== 'string' || cookieToken.trim().length === 0) {
        throw new UnauthorizedError('Invalid session cookie');
      }
      const claims = verifySessionToken(cookieToken, env.SESSION_SECRET);
      if (!claims) {
        throw new UnauthorizedError('Invalid or expired session');
      }
      const user = await authService.findUserById(claims.userId);
      if (!user) {
        throw new UnauthorizedError('Session user no longer exists');
      }
      request.user = user;
      request.authMethod = 'cookie';
    }
  }

  app.decorate(
    'resolveOptionalAuth',
    async (request: FastifyRequest): Promise<void> => {
      await resolveRequestAuth(request);
    },
  );

  app.decorate(
    'authenticate',
    async (request: FastifyRequest): Promise<void> => {
      await resolveRequestAuth(request);
      if (!request.user) {
        throw new UnauthorizedError('Authentication required');
      }
    },
  );
}
