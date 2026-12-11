import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import {
  AuthSessionResponseSchema,
  AuthUserSchema,
  type AuthSessionResponse,
  type AuthUser,
  type LoginRequest,
  type OAuthRequest,
  type SignupRequest,
} from '@jeelab/shared';
import { z } from 'zod';
import type { ApiEnv } from '../config/env.js';
import type { SqlQueryable } from '../db/pool.js';
import {
  ConflictError,
  UnauthorizedError,
} from '../plugins/error-handler.js';

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LEN = 64;
// Precomputed dummy scrypt hash used to keep failed-login timing uniform when an email is absent.
const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$00112233445566778899aabbccddeeff$' +
  '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff' +
  '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

interface AppUserRow {
  id: string;
  email: string;
  password_hash?: string | null;
  oauth_provider?: string | null;
  oauth_subject?: string | null;
  display_name: string | null;
  created_at: Date | string;
}

export interface VerifiedSessionClaims {
  userId: string;
  email: string;
}

export interface VerifiedSupabaseJwt {
  sub: string;
  email: string | null;
  provider: 'google' | 'github' | 'email' | null;
  displayName: string | null;
  role: string | null;
}

export type SupabaseTokenRemoteVerifier = (
  token: string,
) => Promise<VerifiedSupabaseJwt | null>;

const UuidSchema = z.uuid();
const EmailSchema = z.email();

function scryptAsync(
  password: string,
  salt: string,
  keylen: number,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const saltHex = randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, saltHex, SCRYPT_KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${saltHex}$${derived.toString('hex')}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const expectedHex = parts[5];

  if (
    !Number.isInteger(n) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    n <= 1 ||
    r <= 0 ||
    p <= 0 ||
    !saltHex ||
    !expectedHex ||
    expectedHex.length % 2 !== 0
  ) {
    return false;
  }

  try {
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const derivedBuf = await scryptAsync(password, saltHex, expectedBuf.length, {
      N: n,
      r,
      p,
    });
    if (derivedBuf.length !== expectedBuf.length) {
      return false;
    }
    return timingSafeEqual(derivedBuf, expectedBuf);
  } catch {
    return false;
  }
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function mapUserRow(row: AppUserRow): AuthUser {
  const createdAt =
    row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
  return AuthUserSchema.parse({
    id: row.id,
    email: row.email,
    display_name: row.display_name,
    created_at: createdAt,
  });
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const decoded = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function verifyHs256Signature(
  signingInput: string,
  signatureSegment: string,
  secret: string,
): boolean {
  try {
    const provided = Buffer.from(signatureSegment, 'base64url');
    const expected = createHmac('sha256', secret).update(signingInput).digest();
    if (provided.length === 0 || provided.length !== expected.length) {
      return false;
    }
    return timingSafeEqual(provided, expected);
  } catch {
    return false;
  }
}

function parseJwtSegments(token: string): {
  headerSeg: string;
  payloadSeg: string;
  sigSeg: string;
  header: Record<string, unknown>;
} | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [headerSeg, payloadSeg, sigSeg] = parts;
  if (!headerSeg || !payloadSeg || !sigSeg) {
    return null;
  }
  const header = decodeBase64UrlJson(headerSeg);
  if (!header) {
    return null;
  }
  return { headerSeg, payloadSeg, sigSeg, header };
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (authorizationHeader === undefined) {
    return null;
  }
  const trimmed = authorizationHeader.trim();
  if (trimmed.length === 0) {
    throw new UnauthorizedError('Empty Authorization header');
  }
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match?.[1]) {
    throw new UnauthorizedError('Authorization header must use Bearer scheme');
  }
  return match[1];
}

export function signSessionToken(
  user: Pick<AuthUser, 'id' | 'email'>,
  secret: string,
  ttlSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString(
    'base64url',
  );
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id,
      email: user.email,
      kind: 'bff_session',
      iat: nowSeconds,
      exp: nowSeconds + ttlSeconds,
    }),
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64url');
  return `${signingInput}.${signature}`;
}

export function verifySessionToken(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): VerifiedSessionClaims | null {
  const parsedJwt = parseJwtSegments(token);
  if (!parsedJwt) {
    return null;
  }
  const { headerSeg, payloadSeg, sigSeg, header } = parsedJwt;
  if (header.alg !== 'HS256' || header.typ !== 'JWT') {
    return null;
  }

  if (!verifyHs256Signature(`${headerSeg}.${payloadSeg}`, sigSeg, secret)) {
    return null;
  }

  const payload = decodeBase64UrlJson(payloadSeg);
  if (!payload || payload.kind !== 'bff_session') {
    return null;
  }

  const subParsed = UuidSchema.safeParse(payload.sub);
  const emailParsed = EmailSchema.safeParse(payload.email);
  if (!subParsed.success || !emailParsed.success) {
    return null;
  }

  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    return null;
  }
  if (nowSeconds >= payload.exp) {
    return null;
  }
  if (typeof payload.nbf === 'number' && nowSeconds < payload.nbf) {
    return null;
  }

  return {
    userId: subParsed.data,
    email: normalizeEmail(emailParsed.data),
  };
}

function normalizeSupabaseClaims(
  payload: Record<string, unknown>,
  expectedAud: string,
): VerifiedSupabaseJwt | null {
  const subParsed = UuidSchema.safeParse(payload.sub);
  if (!subParsed.success) {
    return null;
  }

  // Never allow Supabase anon or service_role API keys to authenticate as a student
  const role = typeof payload.role === 'string' ? payload.role : null;
  if (role === 'anon' || role === 'service_role') {
    return null;
  }
  if (role !== null && role !== 'authenticated') {
    return null;
  }

  const aud = payload.aud;
  const audMatches =
    aud === expectedAud ||
    (Array.isArray(aud) && aud.some((entry) => entry === expectedAud));
  if (!audMatches) {
    return null;
  }

  let email: string | null = null;
  if (typeof payload.email === 'string' && payload.email.trim().length > 0) {
    const parsedEmail = EmailSchema.safeParse(payload.email.trim());
    if (!parsedEmail.success) {
      return null;
    }
    email = normalizeEmail(parsedEmail.data);
  }

  const appMetadata =
    payload.app_metadata &&
    typeof payload.app_metadata === 'object' &&
    !Array.isArray(payload.app_metadata)
      ? (payload.app_metadata as Record<string, unknown>)
      : null;

  const rawProvider = appMetadata?.provider;
  const provider =
    rawProvider === 'google' || rawProvider === 'github' || rawProvider === 'email'
      ? rawProvider
      : null;

  const userMetadata =
    payload.user_metadata &&
    typeof payload.user_metadata === 'object' &&
    !Array.isArray(payload.user_metadata)
      ? (payload.user_metadata as Record<string, unknown>)
      : null;

  const rawName = userMetadata?.full_name ?? userMetadata?.name;
  const displayName =
    typeof rawName === 'string' && rawName.trim().length > 0
      ? rawName.trim().slice(0, 80)
      : null;

  return {
    sub: subParsed.data,
    email,
    provider,
    displayName,
    role,
  };
}

export async function verifySupabaseJwt(
  token: string,
  env: Pick<
    ApiEnv,
    'SUPABASE_JWT_SECRET' | 'SUPABASE_JWT_AUD' | 'SUPABASE_JWT_ISSUER' | 'SUPABASE_URL' | 'SUPABASE_SERVICE_ROLE_KEY'
  >,
  options: {
    nowSeconds?: number;
    remoteVerifier?: SupabaseTokenRemoteVerifier;
  } = {},
): Promise<VerifiedSupabaseJwt> {
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const parsedJwt = parseJwtSegments(token);
  if (!parsedJwt) {
    throw new UnauthorizedError('Invalid authentication token');
  }
  const { headerSeg, payloadSeg, sigSeg, header } = parsedJwt;
  if (typeof header.alg !== 'string' || header.alg.toLowerCase() === 'none') {
    throw new UnauthorizedError('Invalid authentication token header');
  }

  if (header.alg === 'HS256' && env.SUPABASE_JWT_SECRET) {
    if (!verifyHs256Signature(`${headerSeg}.${payloadSeg}`, sigSeg, env.SUPABASE_JWT_SECRET)) {
      throw new UnauthorizedError('Invalid authentication token signature');
    }

    const payload = decodeBase64UrlJson(payloadSeg);
    if (!payload) {
      throw new UnauthorizedError('Invalid authentication token payload');
    }

    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || nowSeconds >= payload.exp) {
      throw new UnauthorizedError('Authentication token has expired');
    }

    if (typeof payload.nbf === 'number' && nowSeconds < payload.nbf) {
      throw new UnauthorizedError('Authentication token is not yet active');
    }

    if (env.SUPABASE_JWT_ISSUER && payload.iss !== env.SUPABASE_JWT_ISSUER) {
      throw new UnauthorizedError('Authentication token issuer mismatch');
    }

    const normalized = normalizeSupabaseClaims(payload, env.SUPABASE_JWT_AUD);
    if (!normalized) {
      throw new UnauthorizedError('Invalid authentication token claims');
    }
    return normalized;
  }

  if (options.remoteVerifier) {
    const verified = await options.remoteVerifier(token);
    if (!verified) {
      throw new UnauthorizedError('Invalid authentication token');
    }
    return verified;
  }

  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    try {
      const response = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        },
        signal: AbortSignal.timeout(3_000),
      });

      if (!response.ok) {
        throw new UnauthorizedError('Invalid authentication token');
      }

      const body = (await response.json()) as Record<string, unknown>;
      const normalized = normalizeSupabaseClaims(
        {
          sub: body.id,
          email: body.email,
          aud: body.aud ?? env.SUPABASE_JWT_AUD,
          role: body.role ?? 'authenticated',
          app_metadata: body.app_metadata,
          user_metadata: body.user_metadata,
        },
        env.SUPABASE_JWT_AUD,
      );

      if (!normalized) {
        throw new UnauthorizedError('Invalid Supabase user payload');
      }
      return normalized;
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        throw err;
      }
      throw new UnauthorizedError('Failed to verify authentication token');
    }
  }

  throw new UnauthorizedError('Invalid or unverifiable authentication token');
}

function isPgUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

export class AuthService {
  private readonly db: SqlQueryable;
  private readonly env: Pick<
    ApiEnv,
    | 'SESSION_SECRET'
    | 'SESSION_TTL_SECONDS'
    | 'SUPABASE_JWT_SECRET'
    | 'SUPABASE_JWT_AUD'
    | 'SUPABASE_JWT_ISSUER'
    | 'SUPABASE_URL'
    | 'SUPABASE_SERVICE_ROLE_KEY'
  >;

  constructor(
    db: SqlQueryable,
    env: Pick<
      ApiEnv,
      | 'SESSION_SECRET'
      | 'SESSION_TTL_SECONDS'
      | 'SUPABASE_JWT_SECRET'
      | 'SUPABASE_JWT_AUD'
      | 'SUPABASE_JWT_ISSUER'
      | 'SUPABASE_URL'
      | 'SUPABASE_SERVICE_ROLE_KEY'
    >,
  ) {
    this.db = db;
    this.env = env;
  }

  createSessionToken(user: AuthUser): string {
    return signSessionToken(user, this.env.SESSION_SECRET, this.env.SESSION_TTL_SECONDS);
  }

  formatSessionResponse(user: AuthUser): AuthSessionResponse {
    return AuthSessionResponseSchema.parse({ user });
  }

  async signup(input: SignupRequest): Promise<{ user: AuthUser; sessionToken: string }> {
    const email = normalizeEmail(input.email);
    const passwordHash = await hashPassword(input.password);
    const displayName = input.display_name?.trim() || null;

    try {
      const res = await this.db.query<AppUserRow>(
        `INSERT INTO public.app_users (email, password_hash, display_name)
         VALUES ($1, $2, $3)
         RETURNING id, email, display_name, created_at`,
        [email, passwordHash, displayName],
      );
      const user = mapUserRow(res.rows[0]!);
      return {
        user,
        sessionToken: this.createSessionToken(user),
      };
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictError('An account with this email already exists', 'EMAIL_EXISTS');
      }
      throw error;
    }
  }

  async login(input: LoginRequest): Promise<{ user: AuthUser; sessionToken: string }> {
    const email = normalizeEmail(input.email);
    const res = await this.db.query<AppUserRow>(
      `SELECT id, email, password_hash, display_name, created_at
       FROM public.app_users
       WHERE lower(email) = $1
       LIMIT 1`,
      [email],
    );

    const row = res.rows[0];
    if (!row || !row.password_hash) {
      await verifyPassword(input.password, DUMMY_PASSWORD_HASH);
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const valid = await verifyPassword(input.password, row.password_hash);
    if (!valid) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const user = mapUserRow(row);
    return {
      user,
      sessionToken: this.createSessionToken(user),
    };
  }

  async authenticateWithOAuth(
    input: OAuthRequest,
    preferredUserId?: string,
  ): Promise<{ user: AuthUser; sessionToken: string }> {
    const email = normalizeEmail(input.email);
    const displayName = input.display_name?.trim() || null;

    const existingOAuth = await this.db.query<AppUserRow>(
      `SELECT id, email, oauth_provider, oauth_subject, display_name, created_at
       FROM public.app_users
       WHERE oauth_provider = $1 AND oauth_subject = $2
       LIMIT 1`,
      [input.provider, input.oauth_subject],
    );

    if (existingOAuth.rows[0]) {
      let row = existingOAuth.rows[0];
      if (!row.display_name && displayName) {
        const updated = await this.db.query<AppUserRow>(
          `UPDATE public.app_users
           SET display_name = COALESCE(display_name, $2)
           WHERE id = $1
           RETURNING id, email, display_name, created_at`,
          [row.id, displayName],
        );
        row = updated.rows[0] ?? row;
      }
      const user = mapUserRow(row);
      return { user, sessionToken: this.createSessionToken(user) };
    }

    const existingByEmail = await this.db.query<AppUserRow>(
      `SELECT id, email, oauth_provider, oauth_subject, display_name, created_at
       FROM public.app_users
       WHERE lower(email) = $1
       LIMIT 1`,
      [email],
    );

    if (existingByEmail.rows[0]) {
      const existing = existingByEmail.rows[0];
      if (
        existing.oauth_provider &&
        existing.oauth_subject &&
        (existing.oauth_provider !== input.provider ||
          existing.oauth_subject !== input.oauth_subject)
      ) {
        throw new ConflictError(
          'Email is already associated with another OAuth identity',
          'OAUTH_CONFLICT',
        );
      }

      const linked = await this.db.query<AppUserRow>(
        `UPDATE public.app_users
         SET oauth_provider = $2,
             oauth_subject = $3,
             display_name = COALESCE(display_name, $4)
         WHERE id = $1
         RETURNING id, email, display_name, created_at`,
        [existing.id, input.provider, input.oauth_subject, displayName],
      );
      const user = mapUserRow(linked.rows[0]!);
      return { user, sessionToken: this.createSessionToken(user) };
    }

    try {
      const inserted = preferredUserId
        ? await this.db.query<AppUserRow>(
            `INSERT INTO public.app_users (id, email, oauth_provider, oauth_subject, display_name)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, email, display_name, created_at`,
            [preferredUserId, email, input.provider, input.oauth_subject, displayName],
          )
        : await this.db.query<AppUserRow>(
            `INSERT INTO public.app_users (email, oauth_provider, oauth_subject, display_name)
             VALUES ($1, $2, $3, $4)
             RETURNING id, email, display_name, created_at`,
            [email, input.provider, input.oauth_subject, displayName],
          );

      const user = mapUserRow(inserted.rows[0]!);
      return { user, sessionToken: this.createSessionToken(user) };
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        const retry = await this.db.query<AppUserRow>(
          `SELECT id, email, oauth_provider, oauth_subject, display_name, created_at
           FROM public.app_users
           WHERE (oauth_provider = $1 AND oauth_subject = $2) OR lower(email) = $3
           LIMIT 1`,
          [input.provider, input.oauth_subject, email],
        );
        const found = retry.rows[0];
        if (
          found &&
          found.oauth_provider === input.provider &&
          found.oauth_subject === input.oauth_subject
        ) {
          const user = mapUserRow(found);
          return { user, sessionToken: this.createSessionToken(user) };
        }
        throw new ConflictError('OAuth identity conflict', 'OAUTH_CONFLICT');
      }
      throw error;
    }
  }

  async resolveOrProvisionSupabaseUser(claims: VerifiedSupabaseJwt): Promise<AuthUser> {
    const byId = await this.db.query<AppUserRow>(
      `SELECT id, email, display_name, created_at
       FROM public.app_users
       WHERE id = $1
       LIMIT 1`,
      [claims.sub],
    );
    if (byId.rows[0]) {
      return mapUserRow(byId.rows[0]);
    }

    if (claims.provider === 'google' || claims.provider === 'github') {
      const byOAuth = await this.db.query<AppUserRow>(
        `SELECT id, email, display_name, created_at
         FROM public.app_users
         WHERE oauth_provider = $1 AND oauth_subject = $2
         LIMIT 1`,
        [claims.provider, claims.sub],
      );
      if (byOAuth.rows[0]) {
        return mapUserRow(byOAuth.rows[0]);
      }
    }

    if (!claims.email) {
      throw new UnauthorizedError('Authenticated token is missing an email claim');
    }

    if (claims.provider === 'google' || claims.provider === 'github') {
      const oauthRes = await this.authenticateWithOAuth(
        {
          provider: claims.provider,
          oauth_subject: claims.sub,
          email: claims.email,
          display_name: claims.displayName ?? undefined,
        },
        claims.sub,
      );
      return oauthRes.user;
    }

    const byEmail = await this.db.query<AppUserRow>(
      `SELECT id, email, display_name, created_at
       FROM public.app_users
       WHERE lower(email) = $1
       LIMIT 1`,
      [claims.email],
    );
    if (byEmail.rows[0]) {
      return mapUserRow(byEmail.rows[0]);
    }

    try {
      const inserted = await this.db.query<AppUserRow>(
        `INSERT INTO public.app_users (id, email, display_name)
         VALUES ($1, $2, $3)
         RETURNING id, email, display_name, created_at`,
        [claims.sub, claims.email, claims.displayName],
      );
      return mapUserRow(inserted.rows[0]!);
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        const retry = await this.db.query<AppUserRow>(
          `SELECT id, email, display_name, created_at
           FROM public.app_users
           WHERE id = $1 OR lower(email) = $2
           LIMIT 1`,
          [claims.sub, claims.email],
        );
        if (retry.rows[0]) {
          return mapUserRow(retry.rows[0]);
        }
      }
      throw error;
    }
  }

  async findUserById(userId: string): Promise<AuthUser | null> {
    if (!UuidSchema.safeParse(userId).success) {
      return null;
    }
    const res = await this.db.query<AppUserRow>(
      `SELECT id, email, display_name, created_at
       FROM public.app_users
       WHERE id = $1
       LIMIT 1`,
      [userId],
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }
}
