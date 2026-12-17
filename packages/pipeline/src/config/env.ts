import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  MAX_REPAIR_ATTEMPTS,
} from '@jeelab/shared';

function parseEnvBoolean(value: unknown): unknown {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === '') {
      return undefined;
    }
    if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
      return true;
    }
    if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
      return false;
    }
  }
  return value;
}

const PipelineEnvSchema = z.object({
  GEMINI_API_KEY: z.string().trim().optional(),
  GOOGLE_GENAI_USE_VERTEXAI: z.preprocess(parseEnvBoolean, z.boolean()).default(false),
  GOOGLE_CLOUD_PROJECT: z.string().trim().min(1).optional(),
  GOOGLE_CLOUD_LOCATION: z.string().trim().min(1).default('global'),
  GEMINI_GENERATOR_MODEL: z.string().trim().min(1).default('gemini-2.5-pro'),
  GEMINI_SOLVER_A_MODEL: z.string().trim().min(1).default('gemini-2.5-pro'),
  GEMINI_SOLVER_B_MODEL: z.string().trim().min(1).default('gemini-2.5-flash'),
  GEMINI_VLM_MODEL: z.string().trim().min(1).default('gemini-2.5-flash'),
  GEMINI_JUDGE_MODEL: z.string().trim().min(1).default('gemini-2.5-pro'),
  GEMINI_LIGHT_MODEL: z.string().trim().min(1).default('gemini-3.1-flash-lite'),
  GEMINI_EMBEDDING_MODEL: z.literal(EMBEDDING_MODEL).default(EMBEDDING_MODEL),
  GEMINI_EMBEDDING_DIMENSIONS: z.literal(EMBEDDING_DIMENSIONS).default(EMBEDDING_DIMENSIONS),
  REDIS_URL: z.string().trim().min(1).default('redis://127.0.0.1:6379'),
  DATABASE_URL: z.string().trim().min(1).optional(),
  PER_QUESTION_MAX_TOKENS: z.coerce.number().int().positive().default(120_000),
  PER_QUESTION_MAX_COST_USD: z.coerce.number().positive().default(0.5),
  PER_QUESTION_MAX_DURATION_MS: z.coerce.number().int().positive().optional(),
  PIPELINE_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(3),
  BATCH_MAX_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0.5),
  BATCH_MAX_COST_USD: z.coerce.number().positive().default(10.0),
  MAX_REPAIR_ATTEMPTS: z.literal(MAX_REPAIR_ATTEMPTS).default(MAX_REPAIR_ATTEMPTS),
  VERTEX_FLEX_PAYGO: z.preprocess(parseEnvBoolean, z.boolean()).default(false),
  VERTEX_FLEX_FALLBACK_STANDARD: z.preprocess(parseEnvBoolean, z.boolean()).default(false),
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
    GOOGLE_GENAI_USE_VERTEXAI:
      rawEnv.GOOGLE_GENAI_USE_VERTEXAI !== undefined
        ? rawEnv.GOOGLE_GENAI_USE_VERTEXAI
        : undefined,
    GOOGLE_CLOUD_PROJECT: rawEnv.GOOGLE_CLOUD_PROJECT?.trim() || undefined,
    GOOGLE_CLOUD_LOCATION: rawEnv.GOOGLE_CLOUD_LOCATION?.trim() || undefined,
    GEMINI_GENERATOR_MODEL: rawEnv.GEMINI_GENERATOR_MODEL || undefined,
    GEMINI_SOLVER_A_MODEL: rawEnv.GEMINI_SOLVER_A_MODEL || undefined,
    GEMINI_SOLVER_B_MODEL: rawEnv.GEMINI_SOLVER_B_MODEL || undefined,
    GEMINI_VLM_MODEL: rawEnv.GEMINI_VLM_MODEL || undefined,
    GEMINI_JUDGE_MODEL: rawEnv.GEMINI_JUDGE_MODEL || undefined,
    GEMINI_LIGHT_MODEL: rawEnv.GEMINI_LIGHT_MODEL || undefined,
    GEMINI_EMBEDDING_MODEL: rawEnv.GEMINI_EMBEDDING_MODEL || undefined,
    GEMINI_EMBEDDING_DIMENSIONS: rawEnv.GEMINI_EMBEDDING_DIMENSIONS
      ? Number(rawEnv.GEMINI_EMBEDDING_DIMENSIONS)
      : undefined,
    REDIS_URL: rawEnv.REDIS_URL || undefined,
    DATABASE_URL: rawEnv.DATABASE_URL || undefined,
    PER_QUESTION_MAX_TOKENS: rawEnv.PER_QUESTION_MAX_TOKENS || undefined,
    PER_QUESTION_MAX_COST_USD: rawEnv.PER_QUESTION_MAX_COST_USD || undefined,
    PER_QUESTION_MAX_DURATION_MS: rawEnv.PER_QUESTION_MAX_DURATION_MS || undefined,
    PIPELINE_WORKER_CONCURRENCY: rawEnv.PIPELINE_WORKER_CONCURRENCY || undefined,
    BATCH_MAX_FAILURE_RATE: rawEnv.BATCH_MAX_FAILURE_RATE || undefined,
    BATCH_MAX_COST_USD: rawEnv.BATCH_MAX_COST_USD || undefined,
    MAX_REPAIR_ATTEMPTS: rawEnv.MAX_REPAIR_ATTEMPTS
      ? Number(rawEnv.MAX_REPAIR_ATTEMPTS)
      : undefined,
    VERTEX_FLEX_PAYGO:
      rawEnv.VERTEX_FLEX_PAYGO !== undefined
        ? rawEnv.VERTEX_FLEX_PAYGO
        : undefined,
    VERTEX_FLEX_FALLBACK_STANDARD:
      rawEnv.VERTEX_FLEX_FALLBACK_STANDARD !== undefined
        ? rawEnv.VERTEX_FLEX_FALLBACK_STANDARD
        : undefined,
  });
}

const PLACEHOLDER_API_KEYS = new Set([
  '',
  'your_gemini_api_key_here',
  'replace_me',
  'changeme',
]);

const PLACEHOLDER_PROJECT_IDS = new Set([
  '',
  'your_gcp_project_id',
  'your-gcp-project-id',
  'your_google_cloud_project_id',
  'your_project_id',
  'replace_me',
  'changeme',
]);

export interface VertexAiConfig {
  project: string;
  location: string;
}

export interface OptionalVertexAiConfig {
  project: string | undefined;
  location: string;
}

export interface VertexConfigEnvInput {
  GOOGLE_GENAI_USE_VERTEXAI?: boolean;
  GOOGLE_CLOUD_PROJECT?: string;
  GOOGLE_CLOUD_LOCATION?: string;
}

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

/**
 * Validates Vertex AI configuration, requiring `GOOGLE_CLOUD_PROJECT` when
 * `GOOGLE_GENAI_USE_VERTEXAI=true`. Returns resolved `{ project, location }`.
 */
export function requireVertexConfig(
  env: Omit<VertexConfigEnvInput, 'GOOGLE_GENAI_USE_VERTEXAI'> & {
    GOOGLE_GENAI_USE_VERTEXAI: true;
  },
): VertexAiConfig;
export function requireVertexConfig(
  env: VertexConfigEnvInput,
): OptionalVertexAiConfig;
export function requireVertexConfig(
  env: VertexConfigEnvInput,
): OptionalVertexAiConfig {
  const location = env.GOOGLE_CLOUD_LOCATION?.trim() || 'global';
  const trimmedProject = env.GOOGLE_CLOUD_PROJECT?.trim() ?? '';
  const project =
    trimmedProject.length > 0 && !PLACEHOLDER_PROJECT_IDS.has(trimmedProject.toLowerCase())
      ? trimmedProject
      : undefined;

  if (!env.GOOGLE_GENAI_USE_VERTEXAI) {
    return { project, location };
  }

  if (!project) {
    throw new Error(
      'GOOGLE_CLOUD_PROJECT is required when GOOGLE_GENAI_USE_VERTEXAI=true and must not be empty or a placeholder',
    );
  }

  return { project, location };
}
