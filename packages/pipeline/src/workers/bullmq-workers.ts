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
import {
  DEFAULT_QUEUE_CONCURRENCY,
  PIPELINE_QUEUE_NAMES,
  buildBullmqConnectionOptions,
  isTransientError,
  type PipelineQueueName,
} from '../config/queues.js';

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
  concurrencyByQueue?: Partial<Record<PipelineQueueName, number>>;
  workerOptions?: Omit<WorkerOptions, 'connection' | 'concurrency' | 'prefix'>;
}

export interface PipelineWorkerPool {
  readonly workers: PipelineWorkerMap;
  ready(): Promise<void>;
  close(): Promise<void>;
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

  const entries = activeStages.map((stage) => {
    const registeredHandler =
      options.handlers[stage] ??
      (async () => {
        throw new UnrecoverableError(`No worker handler registered for stage "${stage}"`);
      });

    const worker = new Worker<PipelineJobPayload>(
      stage,
      wrapTransientAwareHandler(stage, registeredHandler),
      {
        ...options.workerOptions,
        connection,
        prefix: options.prefix,
        concurrency:
          options.concurrencyByQueue?.[stage] ?? DEFAULT_QUEUE_CONCURRENCY[stage],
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
    async close() {
      await Promise.all(Object.values(workers).map((worker) => worker.close()));
    },
  };
}
