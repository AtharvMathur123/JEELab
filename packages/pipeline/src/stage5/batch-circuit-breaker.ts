import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import {
  GenerationBatchSchema,
  type GenerationBatch,
  type PipelineJobPayload,
} from '@jeelab/shared';
import type { PipelineQueueMap, PipelineQueueName } from '../config/queues.js';
import type { SqlQueryable } from '../stage1/atomic-concept-sampler.js';

export const DEFAULT_MIN_SAMPLES_FOR_FAILURE_RATE = 15 as const;

export class BatchCircuitBreakerError extends Error {
  readonly retryable = false as const;
  readonly batchId: string;
  readonly reason: string;

  constructor(batchId: string, reason: string) {
    super(`Batch ${batchId} circuit breaker tripped: ${reason}`);
    this.name = 'BatchCircuitBreakerError';
    this.batchId = batchId;
    this.reason = reason;
  }
}

export interface CreateBatchInput {
  id?: string;
  enqueued?: number;
  maxCostUsd?: number;
  maxFailureRate?: number;
}

export interface BatchCounterDelta {
  enqueued?: number;
  generated?: number;
  repaired?: number;
  published?: number;
  failed?: number;
  costUsd?: number;
}

export interface BatchRepository {
  createBatch(input?: CreateBatchInput): Promise<GenerationBatch>;
  getBatch(batchId: string): Promise<GenerationBatch | null>;
  incrementCounters(
    batchId: string,
    delta: BatchCounterDelta,
  ): Promise<GenerationBatch>;
  tripCircuitBreaker(batchId: string, reason: string): Promise<GenerationBatch>;
  markBatchCompletedIfDone(batchId: string): Promise<GenerationBatch | null>;
}

export interface BatchCircuitBreakerOptions {
  minSamplesForFailureRate?: number;
  tripOnExactMaxCost?: boolean;
  pauseQueuesOnTrip?: boolean;
  removeBatchJobsOnTrip?: boolean;
}

export type BatchBreachType = 'spend' | 'failure_rate' | 'both' | null;

export interface BatchThresholdEvaluation {
  readonly shouldTrip: boolean;
  readonly breachType: BatchBreachType;
  readonly reason: string | null;
  readonly completedCount: number;
  readonly failureRate: number;
  readonly enqueuedFailureRate: number;
  readonly totalCostUsd: number;
  readonly maxCostUsd: number;
  readonly maxFailureRate: number;
}

export interface PauseRemainingJobsResult {
  readonly pausedQueues: readonly PipelineQueueName[];
  readonly cancelledJobIds: readonly string[];
}

export interface CircuitBreakerEvaluationResult {
  readonly tripped: boolean;
  readonly newlyTripped: boolean;
  readonly batch: GenerationBatch;
  readonly evaluation: BatchThresholdEvaluation;
  readonly pausedQueues: readonly PipelineQueueName[];
  readonly cancelledJobIds: readonly string[];
}

function toIsoStringOrUndefined(value: unknown): string | undefined {
  if (!value) {
    return undefined;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return undefined;
}

function mapRowToGenerationBatch(row: Record<string, unknown>): GenerationBatch {
  return GenerationBatchSchema.parse({
    id: String(row.id),
    status: row.status,
    enqueued: Number(row.enqueued ?? 0),
    generated: Number(row.generated ?? 0),
    repaired: Number(row.repaired ?? 0),
    published: Number(row.published ?? 0),
    failed: Number(row.failed ?? 0),
    total_cost_usd: Number(Number(row.total_cost_usd ?? 0).toFixed(6)),
    max_cost_usd: Number(Number(row.max_cost_usd ?? 10).toFixed(6)),
    max_failure_rate: Number(Number(row.max_failure_rate ?? 0.5).toFixed(3)),
    circuit_breaker_tripped: Boolean(row.circuit_breaker_tripped),
    tripped_reason:
      row.tripped_reason === undefined || row.tripped_reason === null
        ? null
        : String(row.tripped_reason),
    created_at: toIsoStringOrUndefined(row.created_at),
    completed_at: toIsoStringOrUndefined(row.completed_at) ?? null,
  });
}

/**
 * Postgres-backed repository for `public.generation_batches`.
 */
export function createPostgresBatchRepository(db: SqlQueryable): BatchRepository {
  return {
    async createBatch(input = {}) {
      const id = input.id ?? randomUUID();
      const res = await db.query(
        `INSERT INTO public.generation_batches (
           id,
           status,
           enqueued,
           max_cost_usd,
           max_failure_rate
         ) VALUES ($1, 'running', $2, $3, $4)
         RETURNING *`,
        [
          id,
          Math.max(0, Math.trunc(input.enqueued ?? 0)),
          input.maxCostUsd ?? 10.0,
          input.maxFailureRate ?? 0.5,
        ],
      );
      return mapRowToGenerationBatch(res.rows[0] as Record<string, unknown>);
    },

    async getBatch(batchId) {
      const res = await db.query(
        `SELECT * FROM public.generation_batches WHERE id = $1`,
        [batchId],
      );
      if (res.rows.length === 0) {
        return null;
      }
      return mapRowToGenerationBatch(res.rows[0] as Record<string, unknown>);
    },

    async incrementCounters(batchId, delta) {
      const res = await db.query(
        `UPDATE public.generation_batches
         SET enqueued = enqueued + $2,
             generated = generated + $3,
             repaired = repaired + $4,
             published = published + $5,
             failed = failed + $6,
             total_cost_usd = total_cost_usd + $7
         WHERE id = $1
         RETURNING *`,
        [
          batchId,
          Math.max(0, Math.trunc(delta.enqueued ?? 0)),
          Math.max(0, Math.trunc(delta.generated ?? 0)),
          Math.max(0, Math.trunc(delta.repaired ?? 0)),
          Math.max(0, Math.trunc(delta.published ?? 0)),
          Math.max(0, Math.trunc(delta.failed ?? 0)),
          Number(Math.max(0, delta.costUsd ?? 0).toFixed(6)),
        ],
      );
      if (res.rows.length === 0) {
        throw new Error(`generation_batches row "${batchId}" not found`);
      }
      return mapRowToGenerationBatch(res.rows[0] as Record<string, unknown>);
    },

    async tripCircuitBreaker(batchId, reason) {
      const res = await db.query(
        `UPDATE public.generation_batches
         SET circuit_breaker_tripped = true,
             status = 'tripped',
             tripped_reason = COALESCE(tripped_reason, $2),
             completed_at = COALESCE(completed_at, now())
         WHERE id = $1
         RETURNING *`,
        [batchId, reason],
      );
      if (res.rows.length === 0) {
        throw new Error(`generation_batches row "${batchId}" not found`);
      }
      return mapRowToGenerationBatch(res.rows[0] as Record<string, unknown>);
    },

    async markBatchCompletedIfDone(batchId) {
      const res = await db.query(
        `UPDATE public.generation_batches
         SET status = 'completed',
             completed_at = COALESCE(completed_at, now())
         WHERE id = $1
           AND status = 'running'
           AND circuit_breaker_tripped IS FALSE
           AND enqueued > 0
           AND (published + failed) >= enqueued
         RETURNING *`,
        [batchId],
      );
      if (res.rows.length === 0) {
        return null;
      }
      return mapRowToGenerationBatch(res.rows[0] as Record<string, unknown>);
    },
  };
}

/**
 * In-memory `generation_batches` repository for unit tests.
 */
export function createInMemoryBatchRepository(
  seedBatches: readonly GenerationBatch[] = [],
): BatchRepository {
  const store = new Map<string, GenerationBatch>();
  for (const batch of seedBatches) {
    const parsed = GenerationBatchSchema.parse(batch);
    store.set(parsed.id, parsed);
  }

  return {
    async createBatch(input = {}) {
      const batch = GenerationBatchSchema.parse({
        id: input.id ?? randomUUID(),
        status: 'running',
        enqueued: Math.max(0, Math.trunc(input.enqueued ?? 0)),
        generated: 0,
        repaired: 0,
        published: 0,
        failed: 0,
        total_cost_usd: 0,
        max_cost_usd: input.maxCostUsd ?? 10.0,
        max_failure_rate: input.maxFailureRate ?? 0.5,
        circuit_breaker_tripped: false,
        tripped_reason: null,
        created_at: new Date().toISOString(),
        completed_at: null,
      });
      store.set(batch.id, batch);
      return batch;
    },

    async getBatch(batchId) {
      return store.get(batchId) ?? null;
    },

    async incrementCounters(batchId, delta) {
      const existing = store.get(batchId);
      if (!existing) {
        throw new Error(`generation_batches row "${batchId}" not found`);
      }
      const updated = GenerationBatchSchema.parse({
        ...existing,
        enqueued: existing.enqueued + Math.max(0, Math.trunc(delta.enqueued ?? 0)),
        generated: existing.generated + Math.max(0, Math.trunc(delta.generated ?? 0)),
        repaired: existing.repaired + Math.max(0, Math.trunc(delta.repaired ?? 0)),
        published: existing.published + Math.max(0, Math.trunc(delta.published ?? 0)),
        failed: existing.failed + Math.max(0, Math.trunc(delta.failed ?? 0)),
        total_cost_usd: Number(
          (existing.total_cost_usd + Math.max(0, delta.costUsd ?? 0)).toFixed(6),
        ),
      });
      store.set(batchId, updated);
      return updated;
    },

    async tripCircuitBreaker(batchId, reason) {
      const existing = store.get(batchId);
      if (!existing) {
        throw new Error(`generation_batches row "${batchId}" not found`);
      }
      const updated = GenerationBatchSchema.parse({
        ...existing,
        circuit_breaker_tripped: true,
        status: 'tripped',
        tripped_reason: existing.tripped_reason ?? reason,
        completed_at: existing.completed_at ?? new Date().toISOString(),
      });
      store.set(batchId, updated);
      return updated;
    },

    async markBatchCompletedIfDone(batchId) {
      const existing = store.get(batchId);
      if (
        !existing ||
        existing.status !== 'running' ||
        existing.circuit_breaker_tripped ||
        existing.enqueued <= 0 ||
        existing.published + existing.failed < existing.enqueued
      ) {
        return null;
      }
      const updated = GenerationBatchSchema.parse({
        ...existing,
        status: 'completed',
        completed_at: existing.completed_at ?? new Date().toISOString(),
      });
      store.set(batchId, updated);
      return updated;
    },
  };
}

/**
 * Evaluates a `generation_batches` snapshot against its spend (`max_cost_usd`)
 * and failure-rate (`max_failure_rate`) circuit-breaker thresholds.
 */
export function evaluateBatchThresholds(
  batch: GenerationBatch,
  options: BatchCircuitBreakerOptions = {},
): BatchThresholdEvaluation {
  const parsed = GenerationBatchSchema.parse(batch);
  const completedCount = parsed.published + parsed.failed;
  const completedFailureRate = completedCount > 0 ? parsed.failed / completedCount : 0;
  const enqueuedFailureRate =
    parsed.enqueued > 0 ? parsed.failed / parsed.enqueued : 0;

  const minSamples = options.minSamplesForFailureRate ?? DEFAULT_MIN_SAMPLES_FOR_FAILURE_RATE;
  const effectiveMinSamples =
    parsed.enqueued > 0 ? Math.min(minSamples, parsed.enqueued) : minSamples;

  const spendBreached = options.tripOnExactMaxCost
    ? parsed.total_cost_usd >= parsed.max_cost_usd
    : parsed.total_cost_usd > parsed.max_cost_usd;

  const failureRateBreached =
    enqueuedFailureRate > parsed.max_failure_rate ||
    (completedCount >= effectiveMinSamples &&
      completedFailureRate > parsed.max_failure_rate);

  const reasons: string[] = [];
  if (failureRateBreached) {
    const reportedRate =
      completedCount >= effectiveMinSamples
        ? completedFailureRate
        : enqueuedFailureRate;
    reasons.push(
      `failure rate ${(reportedRate * 100).toFixed(1)}% (${parsed.failed} failed / ${completedCount >= effectiveMinSamples ? completedCount : parsed.enqueued} jobs) exceeded limit ${(parsed.max_failure_rate * 100).toFixed(1)}%`,
    );
  }
  if (spendBreached) {
    reasons.push(
      `spend $${parsed.total_cost_usd.toFixed(6)} exceeded max_cost_usd $${parsed.max_cost_usd.toFixed(6)}`,
    );
  }

  const breachType: BatchBreachType =
    spendBreached && failureRateBreached
      ? 'both'
      : spendBreached
        ? 'spend'
        : failureRateBreached
          ? 'failure_rate'
          : null;

  return {
    shouldTrip: spendBreached || failureRateBreached,
    breachType,
    reason: reasons.length > 0 ? reasons.join('; ') : null,
    completedCount,
    failureRate: Number(completedFailureRate.toFixed(4)),
    enqueuedFailureRate: Number(enqueuedFailureRate.toFixed(4)),
    totalCostUsd: parsed.total_cost_usd,
    maxCostUsd: parsed.max_cost_usd,
    maxFailureRate: parsed.max_failure_rate,
  };
}

/**
 * Pauses remaining BullMQ jobs on circuit-breaker trip.
 * Pauses every BullMQ queue so remaining waiting/delayed jobs halt in Redis
 * immediately, and optionally removes queued jobs for `batchId`.
 */
export async function pauseRemainingBatchJobs(
  batchId: string,
  queues: Partial<PipelineQueueMap> | Record<string, Queue<PipelineJobPayload>>,
  options: {
    pauseQueues?: boolean;
    removeBatchJobs?: boolean;
  } = {},
): Promise<PauseRemainingJobsResult> {
  const pauseQueues = options.pauseQueues ?? true;
  const removeBatchJobs = options.removeBatchJobs ?? false;
  const entries = Object.entries(queues).filter(
    (entry): entry is [string, Queue<PipelineJobPayload>] => Boolean(entry[1]),
  );

  const pausedQueues: PipelineQueueName[] = [];
  const cancelledJobIds: string[] = [];

  await Promise.all(
    entries.map(async ([name, queue]) => {
      if (pauseQueues) {
        await queue.pause();
        pausedQueues.push(name as PipelineQueueName);
      }

      if (removeBatchJobs) {
        const pendingJobs = await queue.getJobs([
          'waiting',
          'delayed',
          'prioritized',
          'paused',
        ]);
        const matching = pendingJobs.filter(
          (job) => job?.data?.batchId === batchId,
        );
        await Promise.all(
          matching.map(async (job) => {
            if (job.id) {
              cancelledJobIds.push(String(job.id));
            }
            await job.remove().catch(() => undefined);
          }),
        );
      }
    }),
  );

  return {
    pausedQueues,
    cancelledJobIds,
  };
}

/**
 * Evaluates batch health and, on failure-rate or spend breach, atomically marks
 * `circuit_breaker_tripped = true`, transitions `status = 'tripped'`, and pauses
 * remaining BullMQ jobs across the pipeline queues.
 */
export async function evaluateAndTripBatchCircuitBreaker(params: {
  batchId: string;
  batchRepository: BatchRepository;
  queues?: Partial<PipelineQueueMap> | Record<string, Queue<PipelineJobPayload>>;
  options?: BatchCircuitBreakerOptions;
}): Promise<CircuitBreakerEvaluationResult> {
  const currentBatch = await params.batchRepository.getBatch(params.batchId);
  if (!currentBatch) {
    throw new Error(`generation_batches row "${params.batchId}" not found`);
  }

  const evaluation = evaluateBatchThresholds(currentBatch, params.options);

  if (currentBatch.circuit_breaker_tripped || currentBatch.status === 'tripped') {
    const pauseRes = params.queues
      ? await pauseRemainingBatchJobs(params.batchId, params.queues, {
          pauseQueues: params.options?.pauseQueuesOnTrip ?? true,
          removeBatchJobs: params.options?.removeBatchJobsOnTrip ?? false,
        })
      : { pausedQueues: [], cancelledJobIds: [] };

    return {
      tripped: true,
      newlyTripped: false,
      batch: currentBatch,
      evaluation,
      pausedQueues: pauseRes.pausedQueues,
      cancelledJobIds: pauseRes.cancelledJobIds,
    };
  }

  if (!evaluation.shouldTrip) {
    return {
      tripped: false,
      newlyTripped: false,
      batch: currentBatch,
      evaluation,
      pausedQueues: [],
      cancelledJobIds: [],
    };
  }

  const reason = evaluation.reason ?? 'Batch threshold exceeded';
  const trippedBatch = await params.batchRepository.tripCircuitBreaker(
    params.batchId,
    reason,
  );

  const pauseRes = params.queues
    ? await pauseRemainingBatchJobs(params.batchId, params.queues, {
        pauseQueues: params.options?.pauseQueuesOnTrip ?? true,
        removeBatchJobs: params.options?.removeBatchJobsOnTrip ?? false,
      })
    : { pausedQueues: [], cancelledJobIds: [] };

  return {
    tripped: true,
    newlyTripped: true,
    batch: trippedBatch,
    evaluation,
    pausedQueues: pauseRes.pausedQueues,
    cancelledJobIds: pauseRes.cancelledJobIds,
  };
}

/**
 * Worker pre-flight guard: immediately halts execution if the batch's circuit
 * breaker has tripped or its status is no longer `running`.
 */
export async function assertBatchHealthy(
  batchId: string,
  batchRepository: BatchRepository,
): Promise<GenerationBatch> {
  const batch = await batchRepository.getBatch(batchId);
  if (!batch) {
    throw new BatchCircuitBreakerError(batchId, 'Batch record does not exist');
  }
  if (batch.circuit_breaker_tripped || batch.status === 'tripped') {
    throw new BatchCircuitBreakerError(
      batchId,
      batch.tripped_reason ?? 'circuit_breaker_tripped=true',
    );
  }
  if (batch.total_cost_usd > batch.max_cost_usd) {
    throw new BatchCircuitBreakerError(
      batchId,
      `spend $${batch.total_cost_usd.toFixed(6)} exceeded max_cost_usd $${batch.max_cost_usd.toFixed(6)}`,
    );
  }
  return batch;
}
