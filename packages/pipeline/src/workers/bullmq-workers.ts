import {
  UnrecoverableError,
  Worker,
  type ConnectionOptions,
  type Job,
  type WorkerOptions,
} from 'bullmq';
import {
  PipelineJobPayloadSchema,
  type PipelineJobPayload,
} from '@jeelab/shared';
import { loadPipelineEnv } from '../config/env.js';
import {
  DEFAULT_QUEUE_CONCURRENCY,
  PIPELINE_QUEUE_NAMES,
  buildBullmqConnectionOptions,
  isTransientError,
  type PipelineQueueName,
} from '../config/queues.js';

export const DEFAULT_WORKER_LOCK_DURATION_MS = 240_000;
export const DEFAULT_WORKER_STALLED_INTERVAL_MS = 60_000;
export const DEFAULT_WORKER_MAX_STALLED_COUNT = 1;

export type PipelineStageHandler = (
  job: Job<PipelineJobPayload>,
) => Promise<unknown>;

export type PipelineStageHandlers = Partial<
  Record<PipelineQueueName, PipelineStageHandler>
>;

export type PipelineWorkerMap = Partial<
  Record<PipelineQueueName, Worker<PipelineJobPayload>>
>;

export interface CreatePipelineWorkersOptions {
  handlers: PipelineStageHandlers;
  stages?: readonly PipelineQueueName[];
  redisUrl?: string;
  connection?: ConnectionOptions;
  prefix?: string;
  defaultConcurrency?: number;
  concurrencyByQueue?: Partial<Record<PipelineQueueName, number>>;
  workerOptions?: Omit<WorkerOptions, 'connection' | 'concurrency' | 'prefix'>;
}

export interface PipelineWorkerPool {
  readonly workers: PipelineWorkerMap;
  ready(): Promise<void>;
  close(force?: boolean): Promise<void>;
}

/**
 * Wraps a stage handler so payloads are Zod-validated, transient errors (429/5xx/network)
 * trigger BullMQ exponential backoff retries, and deterministic errors fail immediately
 * via `UnrecoverableError`.
 */
export function wrapTransientAwareHandler(
  stage: PipelineQueueName,
  handler: PipelineStageHandler,
): (job: Job<PipelineJobPayload>) => Promise<unknown> {
  return async (job: Job<PipelineJobPayload>) => {
    const parsed = PipelineJobPayloadSchema.safeParse(job.data);
    if (!parsed.success) {
      throw new UnrecoverableError(
        `Invalid payload for stage "${stage}" (jobId=${job.id ?? 'unknown'}): ${parsed.error.message}`,
      );
    }

    try {
      return await handler(job);
    } catch (error) {
      if (isTransientError(error)) {
        throw error;
      }
      if (error instanceof UnrecoverableError) {
        throw error;
      }
      const message =
        error instanceof Error ? error.message : 'Non-transient pipeline stage failure';
      throw new UnrecoverableError(message);
    }
  };
}

/**
 * Creates independent BullMQ `Worker` pools per pipeline queue stage.
 */
export function createPipelineWorkers(
  options: CreatePipelineWorkersOptions,
): PipelineWorkerPool {
  const connection = options.connection ?? buildBullmqConnectionOptions(options.redisUrl);
  const activeStages = options.stages ?? PIPELINE_QUEUE_NAMES;
  const fallbackConcurrency =
    options.defaultConcurrency ?? loadPipelineEnv().PIPELINE_WORKER_CONCURRENCY;

  const entries = activeStages.map((stage) => {
    const registeredHandler =
      options.handlers[stage] ??
      (async () => {
        throw new UnrecoverableError(`No worker handler registered for stage "${stage}"`);
      });

    const stageConcurrency =
      options.concurrencyByQueue?.[stage] ??
      fallbackConcurrency ??
      DEFAULT_QUEUE_CONCURRENCY[stage];

    const worker = new Worker<PipelineJobPayload>(
      stage,
      wrapTransientAwareHandler(stage, registeredHandler),
      {
        lockDuration: DEFAULT_WORKER_LOCK_DURATION_MS,
        stalledInterval: DEFAULT_WORKER_STALLED_INTERVAL_MS,
        maxStalledCount: DEFAULT_WORKER_MAX_STALLED_COUNT,
        ...options.workerOptions,
        connection,
        prefix: options.prefix,
        concurrency: stageConcurrency,
      },
    );

    return [stage, worker] as const;
  });

  const workers = Object.fromEntries(entries) as PipelineWorkerMap;

  return {
    workers,
    async ready() {
      await Promise.all(
        Object.values(workers).map((worker) => worker.waitUntilReady()),
      );
    },
    async close(force = false) {
      await Promise.all(Object.values(workers).map((worker) => worker.close(force)));
    },
  };
}
