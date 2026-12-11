import { randomUUID } from 'node:crypto';
import {
  ALLOWED_CHAPTERS_BY_SUB_BRANCH,
  PipelineJobPayloadSchema,
  isOutOfSyllabusTopic,
  type GenerationBatch,
  type PipelineJobPayload,
  type QuestionType,
  type SubBranch,
} from '@jeelab/shared';
import { enqueueBatchStageJobs, type PipelineQueueMap } from '../config/queues.js';
import type { SqlQueryable } from '../stage1/atomic-concept-sampler.js';
import type { BatchRepository } from './batch-circuit-breaker.js';

export interface InventoryTarget {
  readonly sub_branch: SubBranch;
  readonly chapter: string;
  readonly targetCount: number;
  readonly question_type?: QuestionType;
}

export interface InventoryDeficitItem {
  readonly sub_branch: SubBranch;
  readonly chapter: string;
  readonly currentPublished: number;
  readonly targetCount: number;
  readonly deficit: number;
  readonly enqueuedForTarget: number;
}

export interface InventoryDataSource {
  getPublishedCounts(): Promise<Map<string, number>>;
}

export interface CronTickOptions {
  targets: readonly InventoryTarget[];
  inventoryDataSource: InventoryDataSource;
  batchRepository: BatchRepository;
  queues: Pick<PipelineQueueMap, 'ideation'>;
  maxJobsPerTick?: number;
  maxCostUsd?: number;
  maxFailureRate?: number;
  enforceAllowedChapters?: boolean;
  correlationId?: string;
}

export interface CronTickResult {
  readonly batch: GenerationBatch | null;
  readonly enqueuedCount: number;
  readonly deficits: readonly InventoryDeficitItem[];
  readonly jobIds: readonly string[];
}

export interface CronDaemonOptions extends CronTickOptions {
  intervalMs: number;
  runImmediately?: boolean;
  onTickComplete?: (result: CronTickResult) => void;
  onTickError?: (error: unknown) => void;
}

export interface CronDaemonHandle {
  triggerNow(): Promise<CronTickResult>;
  stop(): void;
  isRunning(): boolean;
}

export function formatInventoryKey(subBranch: SubBranch, chapter: string): string {
  return `${subBranch}::${chapter}`;
}

/**
 * Postgres-backed published inventory counter reading strictly `status = 'published'`
 * grouped by `(sub_branch, chapter)`.
 */
export function createPostgresInventoryDataSource(
  db: SqlQueryable,
): InventoryDataSource {
  return {
    async getPublishedCounts() {
      const res = await db.query(
        `SELECT sub_branch::text AS sub_branch, chapter, COUNT(*)::int AS count
         FROM public.questions
         WHERE status = 'published'
         GROUP BY sub_branch, chapter`,
      );
      const counts = new Map<string, number>();
      for (const row of res.rows) {
        const subBranch = String(row.sub_branch) as SubBranch;
        const chapter = String(row.chapter);
        counts.set(formatInventoryKey(subBranch, chapter), Number(row.count ?? 0));
      }
      return counts;
    },
  };
}

/**
 * In-memory inventory counter for offline cron scheduler tests.
 */
export function createInMemoryInventoryDataSource(
  initialCounts: ReadonlyMap<string, number> | Record<string, number> = {},
): InventoryDataSource {
  const counts =
    initialCounts instanceof Map
      ? new Map(initialCounts)
      : new Map(Object.entries(initialCounts));

  return {
    async getPublishedCounts() {
      return new Map(counts);
    },
  };
}

/**
 * Computes syllabus-locked inventory deficits across configured targets and
 * constructs bulk Stage 1 `ideation` payloads capped by `maxJobsPerTick`.
 */
export function planInventoryReplenishment(params: {
  batchId: string;
  targets: readonly InventoryTarget[];
  publishedCounts: ReadonlyMap<string, number>;
  maxJobsPerTick?: number;
  enforceAllowedChapters?: boolean;
  correlationId?: string;
}): {
  deficits: InventoryDeficitItem[];
  payloads: PipelineJobPayload[];
} {
  const maxJobs = Math.max(1, Math.trunc(params.maxJobsPerTick ?? 25));
  const enforceChapters = params.enforceAllowedChapters ?? true;

  const deficits: InventoryDeficitItem[] = [];
  const payloads: PipelineJobPayload[] = [];
  let remainingBudget = maxJobs;

  for (const target of params.targets) {
    if (isOutOfSyllabusTopic(target.chapter, target.sub_branch)) {
      throw new Error(
        `Cron target chapter "${target.chapter}" is excluded from current JEE Advanced syllabus`,
      );
    }
    if (enforceChapters) {
      const allowed = ALLOWED_CHAPTERS_BY_SUB_BRANCH[target.sub_branch];
      if (!allowed.includes(target.chapter)) {
        throw new Error(
          `Cron target chapter "${target.chapter}" is not in allowed chapters for "${target.sub_branch}"`,
        );
      }
    }

    const currentPublished =
      params.publishedCounts.get(
        formatInventoryKey(target.sub_branch, target.chapter),
      ) ?? 0;
    const deficit = Math.max(0, Math.trunc(target.targetCount) - currentPublished);
    const toEnqueue = Math.min(deficit, remainingBudget);

    for (let i = 0; i < toEnqueue; i += 1) {
      payloads.push(
        PipelineJobPayloadSchema.parse({
          batchId: params.batchId,
          questionId: randomUUID(),
          stage: 'ideation',
          sub_branch: target.sub_branch,
          question_type: target.question_type,
          chapter: target.chapter,
          repairAttempt: 0,
          correlationId: params.correlationId,
          data: {},
        }),
      );
    }

    remainingBudget -= toEnqueue;
    if (deficit > 0) {
      deficits.push({
        sub_branch: target.sub_branch,
        chapter: target.chapter,
        currentPublished,
        targetCount: target.targetCount,
        deficit,
        enqueuedForTarget: toEnqueue,
      });
    }
  }

  return { deficits, payloads };
}

/**
 * Executes a single inventory cron tick:
 * 1. Measures current `published` inventory per `(sub_branch, chapter)`.
 * 2. Allocates a `generation_batches` telemetry row.
 * 3. Bulk-enqueues all deficit jobs onto the BullMQ `ideation` queue in one
 *    Redis command (`addBulk` via `enqueueBatchStageJobs`, zero synchronous loops).
 */
export async function runInventoryCronTick(
  options: CronTickOptions,
): Promise<CronTickResult> {
  const publishedCounts = await options.inventoryDataSource.getPublishedCounts();
  const batchId = randomUUID();

  const { deficits, payloads } = planInventoryReplenishment({
    batchId,
    targets: options.targets,
    publishedCounts,
    maxJobsPerTick: options.maxJobsPerTick,
    enforceAllowedChapters: options.enforceAllowedChapters,
    correlationId: options.correlationId,
  });

  if (payloads.length === 0) {
    return {
      batch: null,
      enqueuedCount: 0,
      deficits,
      jobIds: [],
    };
  }

  const batch = await options.batchRepository.createBatch({
    id: batchId,
    enqueued: payloads.length,
    maxCostUsd: options.maxCostUsd,
    maxFailureRate: options.maxFailureRate,
  });

  const jobs = await enqueueBatchStageJobs(options.queues.ideation, payloads);
  const jobIds = jobs
    .map((job) => (job.id ? String(job.id) : ''))
    .filter((id) => id.length > 0);

  return {
    batch,
    enqueuedCount: payloads.length,
    deficits,
    jobIds,
  };
}

/**
 * Starts a periodic inventory-replenishment cron daemon with overlap protection.
 */
export function startInventoryCronDaemon(
  options: CronDaemonOptions,
): CronDaemonHandle {
  let active = true;
  let inFlight: Promise<CronTickResult> | null = null;

  const triggerNow = async (): Promise<CronTickResult> => {
    if (inFlight) {
      return inFlight;
    }
    inFlight = runInventoryCronTick(options)
      .then((res) => {
        options.onTickComplete?.(res);
        return res;
      })
      .catch((err) => {
        options.onTickError?.(err);
        throw err;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  const timer = setInterval(() => {
    if (!active) {
      return;
    }
    void triggerNow().catch(() => undefined);
  }, Math.max(50, options.intervalMs));
  timer.unref?.();

  if (options.runImmediately) {
    void triggerNow().catch(() => undefined);
  }

  return {
    triggerNow,
    stop() {
      active = false;
      clearInterval(timer);
    },
    isRunning() {
      return active;
    },
  };
}
