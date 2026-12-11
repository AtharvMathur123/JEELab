import { randomUUID } from 'node:crypto';
import { ApiErrorResponseSchema, AuthSessionResponseSchema } from '@jeelab/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { signSessionToken } from '../src/index.js';
import {
  TEST_SESSION_SECRET,
  TEST_SUPABASE_JWT_SECRET,
  createBffTestContext,
  extractCookieValue,
  signTestHs256Jwt,
  uniqueTestEmail,
  type BffTestContext,
} from './helpers/test-app.js';

describe('Task 4.2: BFF Auth endpoints, HTTP-only signed cookie sessions & Supabase JWT verification', () => {
  const contexts: BffTestContext[] = [];
  const createdUserIds: string[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop();
      if (ctx) {
        if (createdUserIds.length > 0) {
          await ctx.adminPool.query('DELETE FROM public.app_users WHERE id = ANY($1::uuid[])', [
            createdUserIds.splice(0, createdUserIds.length),
          ]);
        }
        await ctx.close();
      }
    }
  });

  it('signs up with scrypt password hashing, issues HttpOnly SameSite=Lax cookie, and rejects duplicate emails', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const email = uniqueTestEmail('signup');
    const signupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/signup',
      payload: {
        email: email.toUpperCase(),
        password: 'StrongPassword123!',
        display_name: 'Aarav Sharma',
      },
    });

    expect(signupRes.statusCode).toBe(201);
    const parsed = AuthSessionResponseSchema.parse(signupRes.json());
    createdUserIds.push(parsed.user.id);
    expect(parsed.user.email).toBe(email);
    expect(parsed.user.display_name).toBe('Aarav Sharma');
    expect('password_hash' in parsed.user).toBe(false);

    const setCookie = signupRes.headers['set-cookie'];
    const rawSetCookie = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie);
    expect(rawSetCookie).toContain('jeelab_session=');
    expect(rawSetCookie).toContain('HttpOnly');
    expect(rawSetCookie).toContain('SameSite=Lax');
    expect(rawSetCookie).toContain('Path=/');

    const cookieVal = extractCookieValue(setCookie);
    expect(cookieVal).toBeTruthy();

    // Verify password in DB is scrypt-hashed and never plaintext
    const dbRow = await ctx.adminPool.query<{ password_hash: string | null }>(
      'SELECT password_hash FROM public.app_users WHERE id = $1',
      [parsed.user.id],
    );
    expect(dbRow.rows[0]?.password_hash).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]+\$[0-9a-f]+$/);
    expect(dbRow.rows[0]?.password_hash).not.toContain('StrongPassword123!');

    // GET /api/v1/auth/me works with the signed HTTP-only cookie
    const meRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        cookie: `jeelab_session=${encodeURIComponent(cookieVal!)}`,
      },
    });
    expect(meRes.statusCode).toBe(200);
    expect(AuthSessionResponseSchema.parse(meRes.json()).user.id).toBe(parsed.user.id);

    // Duplicate email (case-insensitive) fails with 409 CONFLICT
    const dupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/signup',
      payload: {
        email,
        password: 'AnotherPassword123!',
      },
    });
    expect(dupRes.statusCode).toBe(409);
    expect(ApiErrorResponseSchema.parse(dupRes.json()).error.code).toBe('EMAIL_EXISTS');

    // Invalid payload fails Zod validation with 400
    const invalidRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/signup',
      payload: {
        email: 'not-an-email',
        password: 'short',
      },
    });
    expect(invalidRes.statusCode).toBe(400);
    expect(ApiErrorResponseSchema.parse(invalidRes.json()).error.code).toBe('VALIDATION_ERROR');
  });

  it('logs in existing users, rejects bad credentials, and clears session cookie on logout', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const email = uniqueTestEmail('login');
    const signupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/signup',
      payload: {
        email,
        password: 'CorrectHorseBattery99',
        display_name: 'Meera Iyer',
      },
    });
    createdUserIds.push(AuthSessionResponseSchema.parse(signupRes.json()).user.id);

    const badPassRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email,
        password: 'WrongPassword',
      },
    });
    expect(badPassRes.statusCode).toBe(401);
    expect(ApiErrorResponseSchema.parse(badPassRes.json()).error.code).toBe('INVALID_CREDENTIALS');

    const unknownEmailRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: uniqueTestEmail('missing'),
        password: 'WrongPassword',
      },
    });
    expect(unknownEmailRes.statusCode).toBe(401);
    expect(ApiErrorResponseSchema.parse(unknownEmailRes.json()).error.code).toBe(
      'INVALID_CREDENTIALS',
    );

    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: email.toUpperCase(),
        password: 'CorrectHorseBattery99',
      },
    });
    expect(loginRes.statusCode).toBe(200);
    const loginSession = AuthSessionResponseSchema.parse(loginRes.json());
    expect(loginSession.user.email).toBe(email);

    const cookieVal = extractCookieValue(loginRes.headers['set-cookie']);
    expect(cookieVal).toBeTruthy();

    // Tampered cookie is rejected with 401
    const tamperedCookie = `${cookieVal!.slice(0, -4)}xxxx`;
    const tamperedRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        cookie: `jeelab_session=${encodeURIComponent(tamperedCookie)}`,
      },
    });
    expect(tamperedRes.statusCode).toBe(401);

    // Expired session token is rejected with 401
    const expiredCookie = signSessionToken(
      loginSession.user,
      TEST_SESSION_SECRET,
      60,
      Math.floor(Date.now() / 1000) - 3600,
    );
    const expiredRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        cookie: `jeelab_session=${encodeURIComponent(expiredCookie)}`,
      },
    });
    expect(expiredRes.statusCode).toBe(401);

    // Logout clears cookie
    const logoutRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {
        cookie: `jeelab_session=${encodeURIComponent(cookieVal!)}`,
      },
    });
    expect(logoutRes.statusCode).toBe(200);
    const clearedSetCookie = String(logoutRes.headers['set-cookie']);
    expect(clearedSetCookie).toContain('jeelab_session=');
    expect(clearedSetCookie).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);

    const unauthMe = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
    });
    expect(unauthMe.statusCode).toBe(401);
  });

  it('supports OAuth callback payload and idempotent linking while rejecting OAuth identity conflicts', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const email = uniqueTestEmail('oauth');
    const subject = `google-${randomUUID()}`;

    const firstOAuth = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/oauth',
      payload: {
        provider: 'google',
        oauth_subject: subject,
        email,
        display_name: 'Rohan Verma',
      },
    });
    expect(firstOAuth.statusCode).toBe(200);
    const firstSession = AuthSessionResponseSchema.parse(firstOAuth.json());
    createdUserIds.push(firstSession.user.id);
    expect(firstSession.user.email).toBe(email);
    expect(extractCookieValue(firstOAuth.headers['set-cookie'])).toBeTruthy();

    // OAuth-only user cannot authenticate with password login
    const pwdLoginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email,
        password: 'SomePassword123',
      },
    });
    expect(pwdLoginRes.statusCode).toBe(401);

    // Idempotent repeat OAuth login returns the same user ID
    const secondOAuth = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/oauth',
      payload: {
        provider: 'google',
        oauth_subject: subject,
        email,
      },
    });
    expect(secondOAuth.statusCode).toBe(200);
    expect(AuthSessionResponseSchema.parse(secondOAuth.json()).user.id).toBe(
      firstSession.user.id,
    );

    // Different OAuth provider/subject claiming the same email is rejected with 409
    const conflictOAuth = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/oauth',
      payload: {
        provider: 'github',
        oauth_subject: `github-${randomUUID()}`,
        email,
      },
    });
    expect(conflictOAuth.statusCode).toBe(409);
    expect(ApiErrorResponseSchema.parse(conflictOAuth.json()).error.code).toBe('OAUTH_CONFLICT');
  });

  it('verifies Supabase JWTs for OAuth exchange and Bearer-authenticated /me while rejecting expired/tampered/anon JWTs', async () => {
    const ctx = await createBffTestContext();
    contexts.push(ctx);

    const supabaseUserId = randomUUID();
    const email = uniqueTestEmail('supajwt');
    const nowSec = Math.floor(Date.now() / 1000);

    const validSupabaseJwt = signTestHs256Jwt({
      sub: supabaseUserId,
      email,
      aud: 'authenticated',
      role: 'authenticated',
      iat: nowSec,
      exp: nowSec + 3600,
      app_metadata: { provider: 'google' },
      user_metadata: { full_name: 'Kavya Nair' },
    });

    // 1. Exchange Supabase JWT via POST /api/v1/auth/oauth -> issues BFF HTTP-only cookie
    const oauthExchangeRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/oauth',
      payload: {
        access_token: validSupabaseJwt,
      },
    });
    expect(oauthExchangeRes.statusCode).toBe(200);
    const exchanged = AuthSessionResponseSchema.parse(oauthExchangeRes.json());
    createdUserIds.push(exchanged.user.id);
    expect(exchanged.user.id).toBe(supabaseUserId);
    expect(exchanged.user.email).toBe(email);
    expect(exchanged.user.display_name).toBe('Kavya Nair');
    expect(extractCookieValue(oauthExchangeRes.headers['set-cookie'])).toBeTruthy();

    // 2. Authenticate directly to GET /api/v1/auth/me using a verified Supabase Bearer JWT
    const secondUserId = randomUUID();
    const secondEmail = uniqueTestEmail('supabearer');
    const bearerJwt = signTestHs256Jwt({
      sub: secondUserId,
      email: secondEmail,
      aud: 'authenticated',
      role: 'authenticated',
      iat: nowSec,
      exp: nowSec + 3600,
      app_metadata: { provider: 'email' },
      user_metadata: { name: 'Siddharth Rao' },
    });

    const bearerMeRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        authorization: `Bearer ${bearerJwt}`,
      },
    });
    expect(bearerMeRes.statusCode).toBe(200);
    const bearerSession = AuthSessionResponseSchema.parse(bearerMeRes.json());
    createdUserIds.push(bearerSession.user.id);
    expect(bearerSession.user.id).toBe(secondUserId);
    expect(bearerSession.user.email).toBe(secondEmail);

    // 3. Reject expired Supabase JWT
    const expiredJwt = signTestHs256Jwt({
      sub: secondUserId,
      email: secondEmail,
      aud: 'authenticated',
      role: 'authenticated',
      iat: nowSec - 7200,
      exp: nowSec - 10,
    });
    const expiredRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${expiredJwt}` },
    });
    expect(expiredRes.statusCode).toBe(401);

    // 4. Reject Supabase JWT signed with wrong secret
    const wrongSigJwt = signTestHs256Jwt(
      {
        sub: secondUserId,
        email: secondEmail,
        aud: 'authenticated',
        role: 'authenticated',
        exp: nowSec + 3600,
      },
      'wrong-secret-must-not-verify-ever-at-all-123456',
    );
    const wrongSigRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${wrongSigJwt}` },
    });
    expect(wrongSigRes.statusCode).toBe(401);

    // 5. Reject Supabase anon/service_role JWTs even when signed with the project JWT secret
    const anonJwt = signTestHs256Jwt(
      {
        iss: 'supabase-demo',
        role: 'anon',
        aud: 'authenticated',
        sub: randomUUID(),
        exp: nowSec + 3600,
      },
      TEST_SUPABASE_JWT_SECRET,
    );
    const anonRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${anonJwt}` },
    });
    expect(anonRes.statusCode).toBe(401);

    // 6. Reject claim mismatch on /oauth when body email/subject spoofs a different identity
    const spoofRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/oauth',
      headers: { authorization: `Bearer ${validSupabaseJwt}` },
      payload: {
        provider: 'google',
        oauth_subject: supabaseUserId,
        email: 'victim@example.com',
      },
    });
    expect(spoofRes.statusCode).toBe(401);

    // 7. Supports remote Supabase verification path (e.g., asymmetric ES256/RS256 tokens)
    const remoteUserId = randomUUID();
    const remoteEmail = uniqueTestEmail('remotejwt');
    const es256FakeHeader = Buffer.from(
      JSON.stringify({ alg: 'ES256', typ: 'JWT' }),
    ).toString('base64url');
    const es256FakePayload = Buffer.from(
      JSON.stringify({ sub: remoteUserId, email: remoteEmail }),
    ).toString('base64url');
    const asymmetricJwt = `${es256FakeHeader}.${es256FakePayload}.fakesig`;

    const remoteCtx = await createBffTestContext({
      supabaseRemoteVerifier: async (token) => {
        if (token !== asymmetricJwt) {
          return null;
        }
        return {
          sub: remoteUserId,
          email: remoteEmail,
          provider: 'github',
          displayName: 'Remote Verified User',
          role: 'authenticated',
        };
      },
    });
    contexts.push(remoteCtx);

    const remoteMeRes = await remoteCtx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${asymmetricJwt}` },
    });
    expect(remoteMeRes.statusCode).toBe(200);
    const remoteSession = AuthSessionResponseSchema.parse(remoteMeRes.json());
    createdUserIds.push(remoteSession.user.id);
    expect(remoteSession.user.id).toBe(remoteUserId);
    expect(remoteSession.user.display_name).toBe('Remote Verified User');

    const badRemoteMeRes = await remoteCtx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${es256FakeHeader}.${es256FakePayload}.tampered` },
    });
    expect(badRemoteMeRes.statusCode).toBe(401);
  });

  it('enforces stricter rate limiting on auth routes', async () => {
    const ctx = await createBffTestContext({
      rateLimit: { max: 50, authMax: 2, timeWindow: 60_000 },
    });
    contexts.push(ctx);

    const payload = {
      email: uniqueTestEmail('ratelimit'),
      password: 'WrongPassword123',
    };

    const a1 = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload });
    expect(a1.statusCode).toBe(401);

    const a2 = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload });
    expect(a2.statusCode).toBe(401);

    const a3 = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload });
    expect(a3.statusCode).toBe(429);
    expect(ApiErrorResponseSchema.parse(a3.json()).error.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});
