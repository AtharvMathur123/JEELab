import { createHash } from 'node:crypto';
import {
  Queue,
  UnrecoverableError,
  type ConnectionOptions,
  type DefaultJobOptions,
  type JobsOptions,
} from 'bullmq';
import { Redis } from 'ioredis';
import {
  PIPELINE_QUEUE_STAGES,
  PipelineJobPayloadSchema,
  type PipelineJobPayload,
  type PipelineQueueStage,
} from '@jeelab/shared';

export const PIPELINE_QUEUE_NAMES = PIPELINE_QUEUE_STAGES;
export type PipelineQueueName = PipelineQueueStage;

export const QUEUE_NAMES = {
  IDEATION: 'ideation',
  GENERATION: 'generation',
  VERIFICATION: 'verification',
  DIAGRAM: 'diagram',
  VALIDATION: 'validation',
  REPAIR: 'repair',
  PUBLISH: 'publish',
} as const satisfies Record<string, PipelineQueueName>;

export const DEFAULT_PIPELINE_WORKER_CONCURRENCY = 3;

export const DEFAULT_QUEUE_CONCURRENCY: Record<PipelineQueueName, number> = {
  ideation: DEFAULT_PIPELINE_WORKER_CONCURRENCY,
  generation: DEFAULT_PIPELINE_WORKER_CONCURRENCY,
  verification: DEFAULT_PIPELINE_WORKER_CONCURRENCY,
  diagram: DEFAULT_PIPELINE_WORKER_CONCURRENCY,
  validation: DEFAULT_PIPELINE_WORKER_CONCURRENCY,
  repair: DEFAULT_PIPELINE_WORKER_CONCURRENCY,
  publish: DEFAULT_PIPELINE_WORKER_CONCURRENCY,
};

export const TRANSIENT_HTTP_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_NODE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const TRANSIENT_MESSAGE_RE =
  /\b(429|500|502|503|504|RESOURCE_EXHAUSTED|UNAVAILABLE|RATE_LIMIT|ECONNRESET|ETIMEDOUT|ECONNABORTED|EPIPE|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b|fetch failed|headers timeout|socket hang up/i;

export const DEFAULT_TRANSIENT_BACKOFF_DELAY_MS = 1_000;
export const DEFAULT_MAX_BACKOFF_DELAY_MS = 32_000;
export const DEFAULT_JOB_MAX_ATTEMPTS = 5;

export function createDefaultJobOptions(options: {
  attempts?: number;
  baseDelayMs?: number;
  removeOnComplete?: DefaultJobOptions['removeOnComplete'];
  removeOnFail?: DefaultJobOptions['removeOnFail'];
} = {}): DefaultJobOptions {
  return {
    attempts: options.attempts ?? DEFAULT_JOB_MAX_ATTEMPTS,
    backoff: {
      type: 'exponential',
      delay: options.baseDelayMs ?? DEFAULT_TRANSIENT_BACKOFF_DELAY_MS,
    },
    removeOnComplete: options.removeOnComplete ?? { count: 1_000 },
    removeOnFail: options.removeOnFail ?? { count: 1_000 },
  };
}

/**
 * Compute deterministic exponential backoff delay in milliseconds:
 * attempt 1 -> baseDelayMs, attempt 2 -> 2 * baseDelayMs, attempt 3 -> 4 * baseDelayMs, capped at maxDelayMs.
 */
export function computeExponentialBackoffMs(
  attemptsMade: number,
  baseDelayMs = DEFAULT_TRANSIENT_BACKOFF_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_BACKOFF_DELAY_MS,
): number {
  const exponent = Math.max(0, attemptsMade - 1);
  return Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
}

/**
 * Classifies Gemini API rate limits (429 / RESOURCE_EXHAUSTED), 5xx server failures,
 * and transient socket/network errors as retryable. Deterministic validation, schema,
 * or budget cap errors return false so workers fail fast via `UnrecoverableError`.
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof UnrecoverableError) {
    return false;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }

  const record = error as Record<string, unknown>;
  if (record.retryable === false) {
    return false;
  }
  if (record.retryable === true) {
    return true;
  }

  const seen = new Set<object>();
  let current: unknown = error;
  let depth = 0;

  while (current && typeof current === 'object' && depth <= 4) {
    if (seen.has(current)) {
      break;
    }
    seen.add(current);

    const node = current as Record<string, unknown>;
    const statusCandidate = node.status ?? node.statusCode;
    if (typeof statusCandidate === 'number' && TRANSIENT_HTTP_STATUS_CODES.has(statusCandidate)) {
      return true;
    }

    const codeCandidate = node.code;
    if (typeof codeCandidate === 'string' && TRANSIENT_NODE_ERROR_CODES.has(codeCandidate)) {
      return true;
    }

    const message = typeof node.message === 'string' ? node.message : '';
    if (TRANSIENT_MESSAGE_RE.test(message)) {
      return true;
    }

    current = node.cause;
    depth += 1;
  }

  return false;
}

/**
 * Parse a Redis URL into BullMQ-compatible ConnectionOptions with
 * `maxRetriesPerRequest: null` (required by BullMQ workers).
 */
export function buildBullmqConnectionOptions(
  redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const dbPath = parsed.pathname.replace(/^\//, '');
  const db = dbPath.length > 0 ? Number(dbPath) : 0;

  return {
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port ? Number(parsed.port) : 6379,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: Number.isInteger(db) && db >= 0 ? db : 0,
    tls: parsed.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
}

export function createRedisConnection(
  redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
}

function sanitizeJobIdSegment(segment: string): string {
  // BullMQ forbids ':' in custom job IDs; normalize into safe hyphen/underscore tokens.
  const cleaned = segment.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned : 'empty';
}

export interface DeterministicJobIdParams {
  stage: PipelineQueueName;
  batchId: string;
  questionId: string;
  repairAttempt?: number;
  variantKey?: string;
}

/**
 * Produces a deterministic, colon-free, BullMQ-safe idempotent `jobId` so
 * duplicate enqueue attempts for the same pipeline job collapse to a single job.
 */
export function buildDeterministicJobId(params: DeterministicJobIdParams): string {
  const repairAttempt = params.repairAttempt ?? 0;
  const parts = [
    params.stage,
    sanitizeJobIdSegment(params.batchId),
    sanitizeJobIdSegment(params.questionId),
    `r${repairAttempt}`,
  ];
  if (params.variantKey) {
    parts.push(sanitizeJobIdSegment(params.variantKey));
  }

  const rawId = parts.join('__');
  if (rawId.length <= 160) {
    return rawId;
  }

  const digest = createHash('sha256').update(rawId).digest('hex').slice(0, 24);
  return `${params.stage}__${digest}__r${repairAttempt}`;
}

export type PipelineQueueMap = Record<PipelineQueueName, Queue<PipelineJobPayload>>;

export interface CreatePipelineQueuesOptions {
  redisUrl?: string;
  connection?: ConnectionOptions;
  prefix?: string;
  attempts?: number;
  baseDelayMs?: number;
  removeOnComplete?: DefaultJobOptions['removeOnComplete'];
  removeOnFail?: DefaultJobOptions['removeOnFail'];
}

export function createPipelineQueues(
  options: CreatePipelineQueuesOptions = {},
): PipelineQueueMap {
  const connection = options.connection ?? buildBullmqConnectionOptions(options.redisUrl);
  const defaultJobOptions = createDefaultJobOptions({
    attempts: options.attempts,
    baseDelayMs: options.baseDelayMs,
    removeOnComplete: options.removeOnComplete,
    removeOnFail: options.removeOnFail,
  });

  const entries = PIPELINE_QUEUE_NAMES.map((queueName) => {
    const queue = new Queue<PipelineJobPayload>(queueName, {
      connection,
      prefix: options.prefix,
      defaultJobOptions,
    });
    return [queueName, queue] as const;
  });

  return Object.fromEntries(entries) as PipelineQueueMap;
}

export async function enqueueStageJob(
  queue: Queue<PipelineJobPayload>,
  payload: PipelineJobPayload,
  jobOptions: Omit<JobsOptions, 'jobId'> & { variantKey?: string } = {},
) {
  const validated = PipelineJobPayloadSchema.parse(payload);
  const { variantKey, ...restOptions } = jobOptions;
  const jobId = buildDeterministicJobId({
    stage: validated.stage,
    batchId: validated.batchId,
    questionId: validated.questionId,
    repairAttempt: validated.repairAttempt,
    variantKey,
  });

  return queue.add(validated.stage, validated, {
    ...(validated.stage === 'repair' ? { attempts: 1 } : {}),
    ...restOptions,
    jobId,
  });
}

/**
 * Enqueues a batch of stage jobs in one Redis bulk command rather than
 * sequentially awaiting inside a synchronous `for` loop (Section 5 Rule 6).
 */
export async function enqueueBatchStageJobs(
  queue: Queue<PipelineJobPayload>,
  payloads: readonly PipelineJobPayload[],
  jobOptions: Omit<JobsOptions, 'jobId'> = {},
) {
  const bulkItems = payloads.map((payload) => {
    const validated = PipelineJobPayloadSchema.parse(payload);
    const jobId = buildDeterministicJobId({
      stage: validated.stage,
      batchId: validated.batchId,
      questionId: validated.questionId,
      repairAttempt: validated.repairAttempt,
    });
    return {
      name: validated.stage,
      data: validated,
      opts: {
        ...jobOptions,
        jobId,
      },
    };
  });

  return queue.addBulk(bulkItems);
}

export async function closePipelineQueues(queues: PipelineQueueMap): Promise<void> {
  await Promise.all(Object.values(queues).map((queue) => queue.close()));
}
