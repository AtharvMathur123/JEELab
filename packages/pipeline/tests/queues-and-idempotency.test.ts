import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueueEvents } from 'bullmq';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  PIPELINE_QUEUE_NAMES,
  buildBullmqConnectionOptions,
  buildDeterministicJobId,
  closePipelineQueues,
  computeExponentialBackoffMs,
  createPipelineQueues,
  createPipelineWorkers,
  createRedisConnection,
  enqueueBatchStageJobs,
  enqueueStageJob,
  isTransientError,
  loadPipelineEnv,
  type PipelineQueueMap,
  type PipelineWorkerPool,
} from '../src/index.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const PIPELINE_SRC_DIR = resolve(THIS_DIR, '../src');

function collectTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsFiles(full, acc);
    } else if (entry.name.endsWith('.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

describe('BullMQ queues, exponential backoff, and idempotent workers', () => {
  const env = loadPipelineEnv();
  const activeQueues: PipelineQueueMap[] = [];
  const activePools: PipelineWorkerPool[] = [];
  const activeEvents: QueueEvents[] = [];

  afterEach(async () => {
    await Promise.all(activePools.map((pool) => pool.close()));
    activePools.length = 0;

    await Promise.all(activeEvents.map((qe) => qe.close()));
    activeEvents.length = 0;

    for (const qMap of activeQueues) {
      await Promise.all(
        Object.values(qMap).map((q) => q.obliterate({ force: true }).catch(() => undefined)),
      );
      await closePipelineQueues(qMap);
    }
    activeQueues.length = 0;
  });

  afterAll(async () => {
    const redis = createRedisConnection(env.REDIS_URL);
    try {
      await redis.ping();
    } finally {
      await redis.quit();
    }
  });

  it('connects to live Redis 7 and exposes all 7 separate stage queues with exponential backoff', async () => {
    const redis = createRedisConnection(env.REDIS_URL);
    try {
      expect(await redis.ping()).toBe('PONG');
    } finally {
      await redis.quit();
    }

    const prefix = `jeelab_t1_${randomUUID().slice(0, 8)}`;
    const queues = createPipelineQueues({ redisUrl: env.REDIS_URL, prefix });
    activeQueues.push(queues);

    expect(Object.keys(queues)).toEqual([
      'ideation',
      'generation',
      'verification',
      'diagram',
      'validation',
      'repair',
      'publish',
    ]);

    for (const queueName of PIPELINE_QUEUE_NAMES) {
      const queue = queues[queueName];
      expect(queue.name).toBe(queueName);
      expect(queue.defaultJobOptions.attempts).toBeGreaterThanOrEqual(3);
      expect(queue.defaultJobOptions.backoff).toEqual({
        type: 'exponential',
        delay: 1_000,
      });
    }
  });

  it('generates deterministic, colon-free idempotent jobIds and classifies transient vs non-transient errors', async () => {
    const batchId = '20000001-0001-4000-8000-000000000001';
    const questionId = '10000001-0001-4000-8000-000000000001';

    const id1 = buildDeterministicJobId({ stage: 'generation', batchId, questionId });
    const id2 = buildDeterministicJobId({ stage: 'generation', batchId, questionId });
    const idRepair1 = buildDeterministicJobId({
      stage: 'repair',
      batchId,
      questionId,
      repairAttempt: 1,
    });
    const idRepair2 = buildDeterministicJobId({
      stage: 'repair',
      batchId,
      questionId,
      repairAttempt: 2,
    });

    expect(id1).toBe(id2);
    expect(id1).not.toContain(':');
    expect(idRepair1).not.toBe(id1);
    expect(idRepair1).not.toBe(idRepair2);

    // Enqueueing a repair job enforces attempts: 1 so BullMQ cannot run a second 3-attempt repair loop
    const mockAdd = vi.fn(async (_name: string, _data: unknown, opts: Record<string, unknown>) => ({
      id: String(opts.jobId),
      opts,
    }));
    const repairEnqueueRes = (await enqueueStageJob(
      { add: mockAdd } as never,
      {
        batchId,
        questionId,
        stage: 'repair',
        sub_branch: 'physics',
        repairAttempt: 1,
        data: {},
      },
    )) as unknown as { opts: { attempts?: number } };
    expect(repairEnqueueRes.opts.attempts).toBe(1);

    expect(computeExponentialBackoffMs(1, 1000)).toBe(1000);
    expect(computeExponentialBackoffMs(2, 1000)).toBe(2000);
    expect(computeExponentialBackoffMs(3, 1000)).toBe(4000);
    expect(computeExponentialBackoffMs(10, 1000, 32000)).toBe(32000);

    expect(isTransientError({ status: 429, message: 'RESOURCE_EXHAUSTED' })).toBe(true);
    expect(isTransientError({ statusCode: 503, message: 'Service Unavailable' })).toBe(true);
    expect(isTransientError({ code: 'ECONNRESET', message: 'socket hang up' })).toBe(true);
    expect(isTransientError(new TypeError('fetch failed'))).toBe(true);
    expect(
      isTransientError(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('Headers Timeout Error'), {
            code: 'UND_ERR_HEADERS_TIMEOUT',
          }),
        }),
      ),
    ).toBe(true);
    expect(isTransientError({ code: 'UND_ERR_HEADERS_TIMEOUT' })).toBe(true);
    expect(isTransientError({ status: 400, retryable: false, message: 'Invalid schema' })).toBe(
      false,
    );
  });

  it('deduplicates duplicate enqueues with the same deterministic jobId in live BullMQ', async () => {
    const prefix = `jeelab_t2_${randomUUID().slice(0, 8)}`;
    const queues = createPipelineQueues({ redisUrl: env.REDIS_URL, prefix });
    activeQueues.push(queues);

    const executedIds: string[] = [];
    const pool = createPipelineWorkers({
      redisUrl: env.REDIS_URL,
      prefix,
      stages: ['generation'],
      handlers: {
        generation: async (job) => {
          executedIds.push(job.data.questionId);
          return { generated: true };
        },
      },
    });
    activePools.push(pool);
    await pool.ready();
    expect(pool.workers.generation?.opts.concurrency).toBe(3);
    expect(pool.workers.generation?.opts.lockDuration).toBe(240_000);
    expect(pool.workers.generation?.opts.maxStalledCount).toBe(1);

    const queueEvents = new QueueEvents('generation', {
      connection: buildBullmqConnectionOptions(env.REDIS_URL),
      prefix,
    });
    activeEvents.push(queueEvents);
    await queueEvents.waitUntilReady();

    const batchId = randomUUID();
    const questionId = randomUUID();
    const payload = {
      batchId,
      questionId,
      stage: 'generation' as const,
      sub_branch: 'physics' as const,
      repairAttempt: 0,
      data: {},
    };

    const firstJob = await enqueueStageJob(queues.generation, payload);
    await firstJob.waitUntilFinished(queueEvents, 10_000);

    // Enqueue identical job a second time: BullMQ retains jobId and deduplicates it.
    const secondJob = await enqueueStageJob(queues.generation, payload);
    expect(secondJob.id).toBe(firstJob.id);

    // Give worker a brief window to confirm no duplicate execution occurs.
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
    expect(executedIds).toEqual([questionId]);
  });

  it('retries transient 429 errors with exponential backoff and fails immediately on permanent errors', async () => {
    const prefix = `jeelab_t3_${randomUUID().slice(0, 8)}`;
    const queues = createPipelineQueues({
      redisUrl: env.REDIS_URL,
      prefix,
      attempts: 4,
      baseDelayMs: 60,
    });
    activeQueues.push(queues);

    const attemptTimestamps: number[] = [];
    let transientCalls = 0;
    let permanentCalls = 0;

    const pool = createPipelineWorkers({
      redisUrl: env.REDIS_URL,
      prefix,
      stages: ['validation', 'repair'],
      handlers: {
        validation: async () => {
          transientCalls += 1;
          attemptTimestamps.push(Date.now());
          if (transientCalls < 3) {
            throw Object.assign(new Error('Gemini 429 RESOURCE_EXHAUSTED'), { status: 429 });
          }
          return { ok: true, attempts: transientCalls };
        },
        repair: async () => {
          permanentCalls += 1;
          throw Object.assign(new Error('Budget cap reached'), {
            status: 400,
            retryable: false,
          });
        },
      },
    });
    activePools.push(pool);
    await pool.ready();
    expect(pool.workers.validation?.opts.concurrency).toBe(3);
    expect(pool.workers.validation?.opts.lockDuration).toBe(240_000);
    expect(pool.workers.validation?.opts.maxStalledCount).toBe(1);

    const validationEvents = new QueueEvents('validation', {
      connection: buildBullmqConnectionOptions(env.REDIS_URL),
      prefix,
    });
    const repairEvents = new QueueEvents('repair', {
      connection: buildBullmqConnectionOptions(env.REDIS_URL),
      prefix,
    });
    activeEvents.push(validationEvents, repairEvents);
    await Promise.all([validationEvents.waitUntilReady(), repairEvents.waitUntilReady()]);

    const batchId = randomUUID();
    const transientJob = await enqueueStageJob(queues.validation, {
      batchId,
      questionId: randomUUID(),
      stage: 'validation',
      sub_branch: 'math',
      repairAttempt: 0,
      data: {},
    });

    const result = await transientJob.waitUntilFinished(validationEvents, 10_000);
    expect(result).toEqual({ ok: true, attempts: 3 });
    expect(transientCalls).toBe(3);
    expect(attemptTimestamps).toHaveLength(3);
    // Attempt 1->2 backoff (~60ms) and attempt 2->3 backoff (~120ms)
    expect(attemptTimestamps[2]! - attemptTimestamps[0]!).toBeGreaterThanOrEqual(130);

    const permanentJob = await enqueueStageJob(queues.repair, {
      batchId,
      questionId: randomUUID(),
      stage: 'repair',
      sub_branch: 'physics',
      repairAttempt: 1,
      data: {},
    });

    await expect(
      permanentJob.waitUntilFinished(repairEvents, 10_000),
    ).rejects.toThrow(/Budget cap reached/);
    expect(permanentCalls).toBe(1);
  });

  it('supports bulk async fan-out across independent worker pools without synchronous generation for-loops', async () => {
    const prefix = `jeelab_t4_${randomUUID().slice(0, 8)}`;
    const queues = createPipelineQueues({ redisUrl: env.REDIS_URL, prefix });
    activeQueues.push(queues);

    const seen: string[] = [];
    const pool = createPipelineWorkers({
      redisUrl: env.REDIS_URL,
      prefix,
      handlers: {
        ideation: async (job) => {
          seen.push(job.data.questionId);
          return { id: job.data.questionId };
        },
      },
    });
    activePools.push(pool);
    expect(Object.keys(pool.workers)).toEqual([...PIPELINE_QUEUE_NAMES]);
    await pool.ready();

    const events = new QueueEvents('ideation', {
      connection: buildBullmqConnectionOptions(env.REDIS_URL),
      prefix,
    });
    activeEvents.push(events);
    await events.waitUntilReady();

    const batchId = randomUUID();
    const payloads = [randomUUID(), randomUUID(), randomUUID()].map((questionId) => ({
      batchId,
      questionId,
      stage: 'ideation' as const,
      sub_branch: 'organic_chem' as const,
      repairAttempt: 0,
      data: {},
    }));

    const jobs = await enqueueBatchStageJobs(queues.ideation, payloads);
    await Promise.all(jobs.map((j) => j.waitUntilFinished(events, 10_000)));
    expect(new Set(seen)).toEqual(new Set(payloads.map((p) => p.questionId)));

    // Static Section 5 Rule 6 guard: pipeline source must not execute `for (...) { await ... }`
    const srcFiles = collectTsFiles(PIPELINE_SRC_DIR);
    for (const file of srcFiles) {
      const content = readFileSync(file, 'utf8');
      expect(content).not.toMatch(/for\s*\([^)]*\)\s*\{[^}]*\bawait\b/);
    }
  });
});
