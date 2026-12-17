import { Pool, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';
import type { ApiEnv } from '../config/env.js';

export interface SqlQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<T>>;
}

export interface DatabaseHealth {
  ok: boolean;
  latencyMs: number;
}

const VALID_PG_ROLE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function quotePgRoleIdentifier(role: string): string {
  if (!VALID_PG_ROLE_IDENTIFIER.test(role)) {
    throw new Error(`Invalid BFF_DB_ROLE identifier: "${role}"`);
  }
  return `"${role}"`;
}

/**
 * Resolves the Postgres role assumed by BFF pool connections.
 * When connecting as `postgres` or Supabase pooler `postgres.<project-ref>`,
 * defaults to least-privilege `jeelab_bff` so Phase 1 RLS policies enforce
 * Rule 7 defense-in-depth at the database layer.
 */
export function resolveBffPostgresRole(
  databaseUrl: string,
  explicitRole?: string,
): string | null {
  if (explicitRole !== undefined) {
    const trimmed = explicitRole.trim();
    if (trimmed === '' || trimmed.toLowerCase() === 'none') {
      return null;
    }
    if (!VALID_PG_ROLE_IDENTIFIER.test(trimmed)) {
      throw new Error(`Invalid BFF_DB_ROLE identifier: "${trimmed}"`);
    }
    return trimmed;
  }

  try {
    const parsedUrl = new URL(databaseUrl);
    if (parsedUrl.username === '' || /^postgres(\.|$)/i.test(parsedUrl.username)) {
      return 'jeelab_bff';
    }
    return null;
  } catch {
    return null;
  }
}

export function createDbPool(
  env: Pick<
    ApiEnv,
    | 'DATABASE_URL'
    | 'BFF_DB_ROLE'
    | 'DB_POOL_MAX'
    | 'DB_POOL_IDLE_TIMEOUT_MS'
    | 'DB_CONNECTION_TIMEOUT_MS'
  >,
): Pool {
  const bffRole = resolveBffPostgresRole(env.DATABASE_URL, env.BFF_DB_ROLE);
  const config: PoolConfig = {
    connectionString: env.DATABASE_URL,
    max: env.DB_POOL_MAX,
    idleTimeoutMillis: env.DB_POOL_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: env.DB_CONNECTION_TIMEOUT_MS,
  };

  if (bffRole) {
    config.options = `-c role=${bffRole}`;
  }

  const pool = new Pool(config);
  pool.on('error', () => {
    // Prevent unhandled 'error' events on idle pool clients; queries surface failures directly.
  });

  if (bffRole) {
    const quotedRole = quotePgRoleIdentifier(bffRole);
    pool.on('connect', (client) => {
      // Supavisor (even on port 5432 Session Mode) ignores startup `options: "-c role=..."`.
      // Queue `SET ROLE` synchronously on connect so it runs ahead of any caller query on the client.
      void client.query(`SET ROLE ${quotedRole}`).catch(() => {
        const closable = client as unknown as {
          end?: (cb?: () => void) => void;
        };
        try {
          closable.end?.(() => {});
        } catch {
          // Ignore teardown errors during shutdown.
        }
      });
    });
  }

  return pool;
}

export async function checkDatabaseHealth(db: SqlQueryable): Promise<DatabaseHealth> {
  const start = performance.now();
  try {
    await db.query<{ ok: number }>('SELECT 1 AS ok');
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - start),
    };
  } catch {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - start),
    };
  }
}
