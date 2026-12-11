import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  MAX_REPAIR_ATTEMPTS,
} from '@jeelab/shared';

const PipelineEnvSchema = z.object({
  GEMINI_API_KEY: z.string().trim().optional(),
  GEMINI_GENERATOR_MODEL: z.string().trim().min(1).default('gemini-2.5-pro'),
  GEMINI_SOLVER_A_MODEL: z.string().trim().min(1).default('gemini-2.5-pro'),
  GEMINI_SOLVER_B_MODEL: z.string().trim().min(1).default('gemini-2.5-flash'),
  GEMINI_VLM_MODEL: z.string().trim().min(1).default('gemini-2.5-flash'),
  GEMINI_JUDGE_MODEL: z.string().trim().min(1).default('gemini-2.5-pro'),
  GEMINI_EMBEDDING_MODEL: z.literal(EMBEDDING_MODEL).default(EMBEDDING_MODEL),
  GEMINI_EMBEDDING_DIMENSIONS: z.literal(EMBEDDING_DIMENSIONS).default(EMBEDDING_DIMENSIONS),
  REDIS_URL: z.string().trim().min(1).default('redis://127.0.0.1:6379'),
  DATABASE_URL: z.string().trim().min(1).optional(),
  PER_QUESTION_MAX_TOKENS: z.coerce.number().int().positive().default(120_000),
  PER_QUESTION_MAX_COST_USD: z.coerce.number().positive().default(0.5),
  BATCH_MAX_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0.5),
  BATCH_MAX_COST_USD: z.coerce.number().positive().default(10.0),
  MAX_REPAIR_ATTEMPTS: z.literal(MAX_REPAIR_ATTEMPTS).default(MAX_REPAIR_ATTEMPTS),
});

export type PipelineEnv = z.infer<typeof PipelineEnvSchema>;

let dotenvLoaded = false;

export function loadPipelineEnv(
  rawEnv: NodeJS.ProcessEnv = process.env,
  options: { loadDotenvFile?: boolean } = {},
): PipelineEnv {
  if (options.loadDotenvFile && !dotenvLoaded) {
    loadDotenv({ quiet: true } as Parameters<typeof loadDotenv>[0]);
    dotenvLoaded = true;
  }

  return PipelineEnvSchema.parse({
    GEMINI_API_KEY: rawEnv.GEMINI_API_KEY || undefined,
    GEMINI_GENERATOR_MODEL: rawEnv.GEMINI_GENERATOR_MODEL || undefined,
    GEMINI_SOLVER_A_MODEL: rawEnv.GEMINI_SOLVER_A_MODEL || undefined,
    GEMINI_SOLVER_B_MODEL: rawEnv.GEMINI_SOLVER_B_MODEL || undefined,
    GEMINI_VLM_MODEL: rawEnv.GEMINI_VLM_MODEL || undefined,
    GEMINI_JUDGE_MODEL: rawEnv.GEMINI_JUDGE_MODEL || undefined,
    GEMINI_EMBEDDING_MODEL: rawEnv.GEMINI_EMBEDDING_MODEL || undefined,
    GEMINI_EMBEDDING_DIMENSIONS: rawEnv.GEMINI_EMBEDDING_DIMENSIONS
      ? Number(rawEnv.GEMINI_EMBEDDING_DIMENSIONS)
      : undefined,
    REDIS_URL: rawEnv.REDIS_URL || undefined,
    DATABASE_URL: rawEnv.DATABASE_URL || undefined,
    PER_QUESTION_MAX_TOKENS: rawEnv.PER_QUESTION_MAX_TOKENS || undefined,
    PER_QUESTION_MAX_COST_USD: rawEnv.PER_QUESTION_MAX_COST_USD || undefined,
    BATCH_MAX_FAILURE_RATE: rawEnv.BATCH_MAX_FAILURE_RATE || undefined,
    BATCH_MAX_COST_USD: rawEnv.BATCH_MAX_COST_USD || undefined,
    MAX_REPAIR_ATTEMPTS: rawEnv.MAX_REPAIR_ATTEMPTS
      ? Number(rawEnv.MAX_REPAIR_ATTEMPTS)
      : undefined,
  });
}

const PLACEHOLDER_API_KEYS = new Set([
  '',
  'your_gemini_api_key_here',
  'replace_me',
  'changeme',
]);

/**
 * Validates that a single live GEMINI_API_KEY is present and non-placeholder.
 * Never logs or includes the key value in error messages.
 */
export function requireGeminiApiKey(apiKey: string | undefined): string {
  const trimmed = apiKey?.trim() ?? '';
  if (trimmed.length === 0 || PLACEHOLDER_API_KEYS.has(trimmed.toLowerCase())) {
    throw new Error(
      'GEMINI_API_KEY is required for live Google GenAI calls and must not be empty or a placeholder',
    );
  }
  return trimmed;
}
