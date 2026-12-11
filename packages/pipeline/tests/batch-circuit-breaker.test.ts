import { randomUUID } from 'node:crypto';
import { QueueEvents } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMBEDDING_DIMENSIONS, ValidationGateLogSchema } from '@jeelab/shared';
import {
  BatchCircuitBreakerError,
  PublishValidationError,
  assertBatchHealthy,
  buildBullmqConnectionOptions,
  closePipelineQueues,
  createDeterministicEmbedding,
  createInMemoryBatchRepository,
  createInMemoryInventoryDataSource,
  createInMemoryPublisherStore,
  createPipelineQueues,
  createPipelineWorkers,
  createPostgresBatchRepository,
  createPostgresInventoryDataSource,
  createPostgresPublisherStore,
  enqueueBatchStageJobs,
  evaluateAndTripBatchCircuitBreaker,
  evaluateBatchThresholds,
  formatInventoryKey,
  loadPipelineEnv,
  publishValidatedQuestion,
  runInventoryCronTick,
  startInventoryCronDaemon,
  type PipelineQueueMap,
  type PipelineWorkerPool,
} from '../src/index.js';
import type { SqlQueryable } from '../src/stage1/atomic-concept-sampler.js';
import { createMockQuestionDraft } from './helpers/mock-factories.js';

function createPassingGateLogs(questionId: string, includeVlm = false) {
  const logs = [
    ValidationGateLogSchema.parse({
      question_id: questionId,
      gate_name: 'subject_verifier',
      passed: true,
      details: { route: 'sympy' },
    }),
    ValidationGateLogSchema.parse({
      question_id: questionId,
      gate_name: 'dual_solver',
      passed: true,
      solver_a_assumptions: ['Frictionless contact surface'],
      solver_b_assumptions: ['Quasi-static equilibrium'],
      details: { agreement_type: 'unanimous' },
    }),
    ValidationGateLogSchema.parse({
      question_id: questionId,
      gate_name: 'pyq_similarity',
      passed: true,
      details: { pyq_similarity_score: 0.35 },
    }),
    ValidationGateLogSchema.parse({
      question_id: questionId,
      gate_name: 'syllabus_check',
      passed: true,
      details: { syllabus_verified: true },
    }),
  ];

  if (includeVlm) {
    logs.push(
      ValidationGateLogSchema.parse({
        question_id: questionId,
        gate_name: 'vlm',
        passed: true,
        details: { labels_match: true },
      }),
    );
  }
  return logs;
}

describe('Task 3.10 (circuit breaker & Stage 5): Publisher, Batch Circuit Breaker & Cron Scheduler', () => {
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
        Object.values(qMap).map((q) =>
          q
            .resume()
            .catch(() => undefined)
            .then(() => q.obliterate({ force: true }).catch(() => undefined)),
        ),
      );
      await closePipelineQueues(qMap);
    }
    activeQueues.length = 0;
  });

  it('writes complete gate proofs and enforces auto_validated -> published transitions in publisher.ts', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft({
      diagram_source:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>',
    });
    const embedding = createDeterministicEmbedding('publisher-test', EMBEDDING_DIMENSIONS);
    const store = createInMemoryPublisherStore();

    // Missing VLM proof when diagram is present must fail hard
    await expect(
      publishValidatedQuestion(
        {
          questionId,
          currentStatus: 'draft',
          draft,
          gateLogs: createPassingGateLogs(questionId, false),
          vlmVerified: true,
          solverAModel: 'gemini-2.5-pro',
          solverBModel: 'gemini-2.5-flash',
          solverAgreementType: 'unanimous',
          qualityScore: 8.5,
          syllabusVerified: true,
          pyqSimilarityScore: 0.35,
          duplicateSimilarityScore: 0.12,
          embedding,
          repairAttempts: 0,
          totalTokensUsed: 4500,
          estimatedCostUsd: 0.015,
        },
        store,
      ),
    ).rejects.toBeInstanceOf(PublishValidationError);

    // Complete proofs transition draft -> auto_validated -> published
    const res = await publishValidatedQuestion(
      {
        questionId,
        currentStatus: 'draft',
        draft,
        gateLogs: createPassingGateLogs(questionId, true),
        vlmVerified: true,
        solverAModel: 'gemini-2.5-pro',
        solverBModel: 'gemini-2.5-flash',
        solverAgreementType: 'unanimous',
        qualityScore: 8.8,
        syllabusVerified: true,
        pyqSimilarityScore: 0.35,
        duplicateSimilarityScore: 0.12,
        embedding,
        repairAttempts: 0,
        totalTokensUsed: 4500,
        estimatedCostUsd: 0.015,
      },
      store,
    );

    expect(res.status).toBe('published');
    expect(res.gateLogsPersisted).toBe(5);
    expect(res.transitions.map((t) => `${t.fromStatus}->${t.toStatus}`)).toEqual([
      'draft->auto_validated',
      'auto_validated->published',
    ]);

    // Verify Postgres publisher SQL calls
    const sqlLog: string[] = [];
    const mockDb: SqlQueryable = {
      async query(sql) {
        sqlLog.push(sql);
        if (sql.includes('INSERT INTO public.validation_gate_logs')) {
          return { rows: [{ id: '1' }, { id: '2' }] };
        }
        return { rows: [] };
      },
    };
    const pgStore = createPostgresPublisherStore(mockDb);
    const pgRes = await publishValidatedQuestion(
      {
        questionId,
        currentStatus: 'auto_validated',
        draft: createMockQuestionDraft({ diagram_source: null }),
        gateLogs: createPassingGateLogs(questionId, false),
        vlmVerified: false,
        solverAModel: 'gemini-2.5-pro',
        solverBModel: 'gemini-2.5-flash',
        solverAgreementType: 'symbolic_tiebreak',
        qualityScore: 9.0,
        syllabusVerified: true,
        pyqSimilarityScore: 0.4,
        duplicateSimilarityScore: 0.1,
        embedding,
        repairAttempts: 1,
        totalTokensUsed: 6000,
        estimatedCostUsd: 0.02,
      },
      pgStore,
    );

    expect(pgRes.status).toBe('published');
    expect(pgRes.transitions.map((t) => `${t.fromStatus}->${t.toStatus}`)).toEqual([
      'auto_validated->published',
    ]);
    expect(sqlLog.some((s) => s.includes('INSERT INTO public.validation_gate_logs'))).toBe(
      true,
    );
    expect(sqlLog.some((s) => s.includes("SET status = 'published'"))).toBe(true);
  });

  it('trips circuit_breaker_tripped=true on failure rate > max_failure_rate and pauses remaining BullMQ batch jobs', async () => {
    const prefix = `jeelab_cb_fail_${randomUUID().slice(0, 8)}`;
    const queues = createPipelineQueues({ redisUrl: env.REDIS_URL, prefix });
    activeQueues.push(queues);

    const batchRepo = createInMemoryBatchRepository();
    const batch = await batchRepo.createBatch({
      enqueued: 6,
      maxCostUsd: 10,
      maxFailureRate: 0.5,
    });

    // 1 failure out of 6 enqueued does NOT prematurely trip circuit breaker
    await batchRepo.incrementCounters(batch.id, { failed: 1, costUsd: 0.05 });
    const earlyCheck = await evaluateAndTripBatchCircuitBreaker({
      batchId: batch.id,
      batchRepository: batchRepo,
      queues,
    });
    expect(earlyCheck.tripped).toBe(false);
    expect(earlyCheck.batch.circuit_breaker_tripped).toBe(false);
    expect(await queues.generation.isPaused()).toBe(false);

    // Enqueue remaining 4 jobs onto generation queue while worker is paused/slow
    const processedIds: string[] = [];
    const remainingQuestionIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await enqueueBatchStageJobs(
      queues.generation,
      remainingQuestionIds.map((qId) => ({
        batchId: batch.id,
        questionId: qId,
        stage: 'generation' as const,
        sub_branch: 'physics' as const,
        repairAttempt: 0,
        data: {},
      })),
    );

    // Trip at 4 failed / 6 enqueued (66.7% > 50%) BEFORE starting workers
    await batchRepo.incrementCounters(batch.id, { failed: 3, costUsd: 0.15 });
    const trippedCheck = await evaluateAndTripBatchCircuitBreaker({
      batchId: batch.id,
      batchRepository: batchRepo,
      queues,
    });

    expect(trippedCheck.tripped).toBe(true);
    expect(trippedCheck.newlyTripped).toBe(true);
    expect(trippedCheck.evaluation.breachType).toBe('failure_rate');
    expect(trippedCheck.batch.circuit_breaker_tripped).toBe(true);
    expect(trippedCheck.batch.status).toBe('tripped');
    expect(trippedCheck.batch.tripped_reason).toContain('failure rate');
    expect(await queues.ideation.isPaused()).toBe(true);
    expect(await queues.generation.isPaused()).toBe(true);
    expect(await queues.validation.isPaused()).toBe(true);

    // Start BullMQ worker AFTER trip: paused queue prevents remaining jobs from running
    const pool = createPipelineWorkers({
      redisUrl: env.REDIS_URL,
      prefix,
      stages: ['generation'],
      handlers: {
        generation: async (job) => {
          processedIds.push(job.data.questionId);
          return { ok: true };
        },
      },
    });
    activePools.push(pool);
    await pool.ready();

    await new Promise((r) => setTimeout(r, 250));
    expect(processedIds).toEqual([]);
    const counts = await queues.generation.getJobCounts('paused', 'waiting');
    expect((counts.paused ?? 0) + (counts.waiting ?? 0)).toBe(4);

    await expect(assertBatchHealthy(batch.id, batchRepo)).rejects.toBeInstanceOf(
      BatchCircuitBreakerError,
    );
  });

  it('trips on spend breach (total_cost_usd > max_cost_usd), optionally cancels batch jobs, and formats Postgres batch SQL', async () => {
    const prefix = `jeelab_cb_cost_${randomUUID().slice(0, 8)}`;
    const queues = createPipelineQueues({ redisUrl: env.REDIS_URL, prefix });
    activeQueues.push(queues);

    const batchRepo = createInMemoryBatchRepository();
    const batch = await batchRepo.createBatch({
      enqueued: 5,
      maxCostUsd: 0.5,
      maxFailureRate: 0.5,
    });

    const jobPayloads = [randomUUID(), randomUUID(), randomUUID()].map((questionId) => ({
      batchId: batch.id,
      questionId,
      stage: 'validation' as const,
      sub_branch: 'math' as const,
      repairAttempt: 0,
      data: {},
    }));
    await enqueueBatchStageJobs(queues.validation, jobPayloads);

    // Spend exceeds $0.50 cap while failure rate is 0%
    await batchRepo.incrementCounters(batch.id, { published: 2, costUsd: 0.62 });
    const evalThresholds = evaluateBatchThresholds(
      (await batchRepo.getBatch(batch.id))!,
    );
    expect(evalThresholds.shouldTrip).toBe(true);
    expect(evalThresholds.breachType).toBe('spend');

    const tripped = await evaluateAndTripBatchCircuitBreaker({
      batchId: batch.id,
      batchRepository: batchRepo,
      queues,
      options: {
        pauseQueuesOnTrip: true,
        removeBatchJobsOnTrip: true,
      },
    });

    expect(tripped.tripped).toBe(true);
    expect(tripped.batch.circuit_breaker_tripped).toBe(true);
    expect(tripped.batch.status).toBe('tripped');
    expect(tripped.batch.tripped_reason).toContain('max_cost_usd');
    expect(tripped.cancelledJobIds).toHaveLength(3);

    // Verify Postgres BatchRepository SQL & numeric coercion
    const batchId = randomUUID();
    const sqlQueries: string[] = [];
    const mockDb: SqlQueryable = {
      async query(sql) {
        sqlQueries.push(sql);
        return {
          rows: [
            {
              id: batchId,
              status: sql.includes("status = 'tripped'") ? 'tripped' : 'running',
              enqueued: 5,
              generated: 2,
              repaired: 0,
              published: 1,
              failed: 3,
              total_cost_usd: '1.250000',
              max_cost_usd: '1.000000',
              max_failure_rate: '0.500',
              circuit_breaker_tripped: sql.includes('circuit_breaker_tripped = true'),
              tripped_reason: sql.includes('circuit_breaker_tripped = true')
                ? 'spend exceeded'
                : null,
              created_at: new Date(),
              completed_at: null,
            },
          ],
        };
      },
    };
    const pgBatchRepo = createPostgresBatchRepository(mockDb);
    const created = await pgBatchRepo.createBatch({
      id: batchId,
      enqueued: 5,
      maxCostUsd: 1.0,
      maxFailureRate: 0.5,
    });
    expect(created.total_cost_usd).toBe(1.25);
    expect(created.max_failure_rate).toBe(0.5);

    const trippedPg = await pgBatchRepo.tripCircuitBreaker(batchId, 'spend exceeded');
    expect(trippedPg.circuit_breaker_tripped).toBe(true);
    expect(trippedPg.status).toBe('tripped');
    expect(sqlQueries.some((s) => s.includes('INSERT INTO public.generation_batches'))).toBe(
      true,
    );
    expect(sqlQueries.some((s) => s.includes('circuit_breaker_tripped = true'))).toBe(true);
  });

  it('plans syllabus-locked inventory deficits and bulk-enqueues ideation jobs in cron-scheduler.ts', async () => {
    const prefix = `jeelab_cron_${randomUUID().slice(0, 8)}`;
    const queues = createPipelineQueues({ redisUrl: env.REDIS_URL, prefix });
    activeQueues.push(queues);

    const batchRepo = createInMemoryBatchRepository();
    const inventorySource = createInMemoryInventoryDataSource({
      [formatInventoryKey('physics', 'Rotational Motion')]: 3,
      [formatInventoryKey('math', 'Definite Integration')]: 5, // already meets target 5
    });

    const tick = await runInventoryCronTick({
      targets: [
        { sub_branch: 'physics', chapter: 'Rotational Motion', targetCount: 5 },
        { sub_branch: 'math', chapter: 'Definite Integration', targetCount: 5 },
        { sub_branch: 'inorganic_chem', chapter: 'Coordination Compounds', targetCount: 1 },
      ],
      inventoryDataSource: inventorySource,
      batchRepository: batchRepo,
      queues,
      maxJobsPerTick: 10,
      maxCostUsd: 2.5,
      maxFailureRate: 0.5,
    });

    expect(tick.enqueuedCount).toBe(3); // 2 physics + 0 math + 1 inorganic
    expect(tick.jobIds).toHaveLength(3);
    expect(tick.batch?.enqueued).toBe(3);
    expect(tick.batch?.status).toBe('running');

    const waiting = await queues.ideation.getWaiting();
    expect(waiting).toHaveLength(3);

    // Rejects out-of-syllabus cron targets
    await expect(
      runInventoryCronTick({
        targets: [
          { sub_branch: 'math', chapter: 'Elliptic Integrals', targetCount: 2 },
        ],
        inventoryDataSource: inventorySource,
        batchRepository: batchRepo,
        queues,
      }),
    ).rejects.toThrow(/syllabus|allowed chapters/i);

    // Verify Postgres inventory query format
    const pgInv = createPostgresInventoryDataSource({
      async query(sql) {
        expect(sql).toContain("WHERE status = 'published'");
        return {
          rows: [
            { sub_branch: 'physics', chapter: 'Electrostatics', count: 4 },
          ],
        };
      },
    });
    const pgCounts = await pgInv.getPublishedCounts();
    expect(pgCounts.get('physics::Electrostatics')).toBe(4);

    // Verify daemon trigger & stop lifecycle
    const ticks: number[] = [];
    const daemon = startInventoryCronDaemon({
      intervalMs: 60_000,
      targets: [],
      inventoryDataSource: inventorySource,
      batchRepository: batchRepo,
      queues,
      onTickComplete: (r) => ticks.push(r.enqueuedCount),
    });
    expect(daemon.isRunning()).toBe(true);
    const manualTick = await daemon.triggerNow();
    expect(manualTick.enqueuedCount).toBe(0);
    expect(ticks).toEqual([0]);
    daemon.stop();
    expect(daemon.isRunning()).toBe(false);
  });
});
