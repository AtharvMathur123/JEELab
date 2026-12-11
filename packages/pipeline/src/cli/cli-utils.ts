import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { Pool } from 'pg';
import { loadPipelineEnv, type PipelineEnv } from '../config/env.js';

export const DEFAULT_LOCAL_DATABASE_URL =
  'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DIR = resolve(THIS_DIR, '../../../..');

/**
 * Loads the repository root `.env` file (without overriding already-set vars
 * such as `node --env-file=.env` or shell overrides) and parses `PipelineEnv`.
 */
export function loadCliEnv(rawEnv: NodeJS.ProcessEnv = process.env): PipelineEnv {
  const candidatePaths = [
    resolve(REPO_ROOT_DIR, '.env'),
    resolve(process.cwd(), '.env'),
  ];

  const seen = new Set<string>();
  for (const envPath of candidatePaths) {
    if (seen.has(envPath)) {
      continue;
    }
    seen.add(envPath);
    if (existsSync(envPath)) {
      loadDotenv({
        path: envPath,
        override: false,
        quiet: true,
      } as Parameters<typeof loadDotenv>[0]);
    }
  }

  return loadPipelineEnv(rawEnv);
}

/**
 * Creates a verified PostgreSQL connection pool for pipeline CLI commands.
 */
export async function createCliPgPool(env: PipelineEnv): Promise<Pool> {
  const connectionString = env.DATABASE_URL ?? DEFAULT_LOCAL_DATABASE_URL;
  const pool = new Pool({ connectionString });
  try {
    await pool.query('SELECT 1');
    return pool;
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw new Error(
      `Failed to connect to Postgres (${connectionString.replace(/:[^:@/]+@/, ':***@')}): ${(error as Error).message}`,
      { cause: error },
    );
  }
}

export type CliFlagValue = string | boolean;

/**
 * Parses `--flag=value`, `--flag value`, and boolean `--flag` CLI arguments.
 */
export function parseCliFlags(argv: readonly string[]): Map<string, CliFlagValue> {
  const flags = new Map<string, CliFlagValue>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      continue;
    }
    if (token === '-h' || token === '--help') {
      flags.set('help', true);
      continue;
    }
    if (!token.startsWith('--')) {
      continue;
    }

    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      const key = token.slice(2, eqIdx).trim();
      const val = token.slice(eqIdx + 1);
      if (key.length > 0) {
        flags.set(key, val);
      }
      continue;
    }

    const key = token.slice(2).trim();
    if (key.length === 0) {
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && next !== '--' && !next.startsWith('-')) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }

  return flags;
}

export function getStringFlag(
  flags: Map<string, CliFlagValue>,
  name: string,
): string | undefined {
  const val = flags.get(name);
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

export function getPositiveIntFlag(
  flags: Map<string, CliFlagValue>,
  name: string,
  defaultValue: number,
): number {
  const raw = getStringFlag(flags, name);
  if (raw === undefined) {
    return defaultValue;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Flag --${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

export function getPositiveNumberFlag(
  flags: Map<string, CliFlagValue>,
  name: string,
  defaultValue: number,
): number {
  const raw = getStringFlag(flags, name);
  if (raw === undefined) {
    return defaultValue;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Flag --${name} must be a positive finite number, got "${raw}"`);
  }
  return parsed;
}

export function isDirectCliExecution(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return pathToFileURL(resolve(entry)).href === metaUrl;
}
