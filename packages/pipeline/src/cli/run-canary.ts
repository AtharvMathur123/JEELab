import { randomUUID } from 'node:crypto';
import {
  QuestionTypeSchema,
  SUB_BRANCHES,
  type QuestionType,
  type SubBranch,
  type ValidationGateLog,
} from '@jeelab/shared';
import { runRdkitSandbox, runSympySandbox } from '@jeelab/sandbox-orchestrator';
import { UnrecoverableError } from 'bullmq';
import type { Pool } from 'pg';
import {
  PIPELINE_QUEUE_NAMES,
  closePipelineQueues,
  createPipelineQueues,
  enqueueBatchStageJobs,
  type PipelineQueueMap,
  type PipelineQueueName,
} from '../config/queues.js';
import { createGeminiProviders } from '../llm/gemini-provider.js';
import type { LlmCallContext, LlmResponse, PipelineProviders } from '../llm/provider.js';
import { createPostgresIdeationDataSource } from '../stage1/atomic-concept-sampler.js';
import { createPostgresSimilarityDataSource } from '../stage4/similarity-gate.js';
import {
  createPostgresBatchRepository,
  type BatchRepository,
} from '../stage5/batch-circuit-breaker.js';
import type { PipelineStageHandlers } from '../workers/bullmq-workers.js';
import { createPipelineWorkers } from '../workers/bullmq-workers.js';
import {
  createPipelineJobHandlers,
  createPostgresPipelineQuestionStore,
  type PipelineQuestionStore,
} from '../workers/job-handlers.js';
import {
  createCliPgPool,
  getPositiveIntFlag,
  getPositiveNumberFlag,
  getStringFlag,
  isDirectCliExecution,
  loadCliEnv,
  parseCliFlags,
} from './cli-utils.js';

export interface CanaryCliOptions {
  readonly count: number;
  readonly subBranches: readonly SubBranch[];
  readonly maxCostUsd: number;
  readonly maxFailureRate: number;
  readonly perQuestionMaxCostUsd?: number;
  readonly questionType?: QuestionType;
  readonly chapter?: string;
  readonly timeoutMs: number;
  readonly minQualityScore?: number;
  readonly help: boolean;
}

const SUBJECT_ALIAS_MAP: Record<string, readonly SubBranch[]> = {
  physics: ['physics'],
  math: ['math'],
  mathematics: ['math'],
  physical_chem: ['physical_chem'],
  'physical-chem': ['physical_chem'],
  physical: ['physical_chem'],
  organic_chem: ['organic_chem'],
  'organic-chem': ['organic_chem'],
  organic: ['organic_chem'],
  inorganic_chem: ['inorganic_chem'],
  'inorganic-chem': ['inorganic_chem'],
  inorganic: ['inorganic_chem'],
  chemistry: ['physical_chem', 'organic_chem', 'inorganic_chem'],
  chem: ['physical_chem', 'organic_chem', 'inorganic_chem'],
  all: SUB_BRANCHES,
};

export function resolveCanarySubBranches(rawSubject: string): SubBranch[] {
  const parts = rawSubject
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);

  if (parts.length === 0) {
    return ['physics'];
  }

  const resolved: SubBranch[] = [];
  for (const part of parts) {
    const mapped = SUBJECT_ALIAS_MAP[part];
    if (!mapped) {
      throw new Error(
        `Unsupported --subject "${part}". Expected one of: ${Object.keys(SUBJECT_ALIAS_MAP).join(', ')}`,
      );
    }
    for (const branch of mapped) {
      if (!resolved.includes(branch)) {
        resolved.push(branch);
      }
    }
  }
  return resolved;
}

export function parseCanaryCliOptions(argv: readonly string[]): CanaryCliOptions {
  const flags = parseCliFlags(argv);
  if (flags.get('help') === true) {
    return {
      count: 1,
      subBranches: ['physics'],
      maxCostUsd: 1.0,
      maxFailureRate: 0.5,
      timeoutMs: 300_000,
      help: true,
    };
  }

  const count = getPositiveIntFlag(flags, 'count', 1);
  const rawSubject = getStringFlag(flags, 'subject') ?? 'physics';
  const subBranches = resolveCanarySubBranches(rawSubject);
  const maxCostUsd = getPositiveNumberFlag(flags, 'max-cost', 1.0);
  const maxFailureRateRaw = getStringFlag(flags, 'max-failure-rate');
  const maxFailureRate =
    maxFailureRateRaw !== undefined ? Number(maxFailureRateRaw) : 0.5;
  if (!Number.isFinite(maxFailureRate) || maxFailureRate < 0 || maxFailureRate > 1) {
    throw new Error(
      `Flag --max-failure-rate must be between 0 and 1, got "${maxFailureRateRaw}"`,
    );
  }

  const perQuestionRaw = getStringFlag(flags, 'per-question-max-cost');
  const perQuestionMaxCostUsd =
    perQuestionRaw !== undefined
      ? getPositiveNumberFlag(flags, 'per-question-max-cost', maxCostUsd)
      : undefined;

  const rawQuestionType = getStringFlag(flags, 'question-type');
  const questionType =
    rawQuestionType !== undefined ? QuestionTypeSchema.parse(rawQuestionType) : undefined;

  const chapter = getStringFlag(flags, 'chapter');
  const timeoutMs = getPositiveIntFlag(flags, 'timeout-ms', 300_000);

  const minQualityRaw = getStringFlag(flags, 'min-quality-score');
  const minQualityScore =
    minQualityRaw !== undefined ? Number(minQualityRaw) : undefined;
  if (
    minQualityScore !== undefined &&
    (!Number.isFinite(minQualityScore) || minQualityScore < 1 || minQualityScore > 10)
  ) {
    throw new Error(
      `Flag --min-quality-score must be within [1, 10], got "${minQualityRaw}"`,
    );
  }

  return {
    count,
    subBranches,
    maxCostUsd,
    maxFailureRate,
    perQuestionMaxCostUsd,
    questionType,
    chapter,
    timeoutMs,
    minQualityScore,
    help: false,
  };
}

function printCanaryUsage(): void {
  console.log(
    [
      'Usage: npm run canary -w @jeelab/pipeline -- [options]',
      '',
      'Options:',
      '  --count=<n>                  Number of Stage 1 jobs to enqueue (default: 1)',
      '  --subject=<branch|subject>   physics | math | physical_chem | organic_chem | inorganic_chem | chemistry | all (default: physics)',
      '  --max-cost=<usd>             Hard generation_batches.max_cost_usd cap (default: 1.00)',
      '  --max-failure-rate=<0..1>    Batch circuit-breaker failure rate threshold (default: 0.5)',
      '  --per-question-max-cost=<n>  Optional per-question USD cap override',
      '  --question-type=<type>       single_choice | multi_correct | numerical | match_list | paragraph',
      '  --chapter=<name>             Optional syllabus chapter filter',
      '  --min-quality-score=<1..10>  Optional Stage 4 quality threshold override',
      '  --timeout-ms=<ms>            Max wait before aborting canary (default: 300000)',
      '  --help, -h                   Show this help message',
    ].join('\n'),
  );
}

class StageCostLedger {
  private readonly questionTotals = new Map<string, number>();

  record(questionId: string | undefined, costUsd: number): void {
    if (!questionId) {
      return;
    }
    this.questionTotals.set(
      questionId,
      (this.questionTotals.get(questionId) ?? 0) + Math.max(0, costUsd),
    );
  }

  getQuestionTotal(questionId: string): number {
    return Number((this.questionTotals.get(questionId) ?? 0).toFixed(6));
  }
}

function wrapLlmCall<TInput, TData>(
  fn: (input: TInput, ctx?: LlmCallContext) => Promise<LlmResponse<TData>>,
  ledger: StageCostLedger,
): (input: TInput, ctx?: LlmCallContext) => Promise<LlmResponse<TData>> {
  return async (input, ctx) => {
    const res = await fn(input, ctx);
    ledger.record(ctx?.questionId, res.meta.estimatedCostUsd);
    console.log(
      `  [llm:${res.meta.role}] q=${ctx?.questionId ?? 'n/a'} model=${res.meta.model} stage=${res.meta.stage} tokens=${res.meta.usage.totalTokens} cost=$${res.meta.estimatedCostUsd.toFixed(6)} latency=${res.meta.latencyMs}ms`,
    );
    return res;
  };
}

function wrapProvidersWithLogging(
  providers: PipelineProviders,
  ledger: StageCostLedger,
): PipelineProviders {
  return {
    generator: {
      model: providers.generator.model,
      generateVerificationModel: wrapLlmCall(
        providers.generator.generateVerificationModel.bind(providers.generator),
        ledger,
      ),
      wrapVerifiedProblemProse: wrapLlmCall(
        providers.generator.wrapVerifiedProblemProse.bind(providers.generator),
        ledger,
      ),
      generateRagQuestion: wrapLlmCall(
        providers.generator.generateRagQuestion.bind(providers.generator),
        ledger,
      ),
      repairDraft: wrapLlmCall(
        providers.generator.repairDraft.bind(providers.generator),
        ledger,
      ),
    },
    solverA: {
      solverId: providers.solverA.solverId,
      model: providers.solverA.model,
      solveBlind: wrapLlmCall(
        providers.solverA.solveBlind.bind(providers.solverA),
        ledger,
      ),
    },
    solverB: {
      solverId: providers.solverB.solverId,
      model: providers.solverB.model,
      solveBlind: wrapLlmCall(
        providers.solverB.solveBlind.bind(providers.solverB),
        ledger,
      ),
    },
    vlm: {
      model: providers.vlm.model,
      verifyDiagramConsistency: wrapLlmCall(
        providers.vlm.verifyDiagramConsistency.bind(providers.vlm),
        ledger,
      ),
    },
    judge: {
      model: providers.judge.model,
      evaluateQualityAndSyllabus: wrapLlmCall(
        providers.judge.evaluateQualityAndSyllabus.bind(providers.judge),
        ledger,
      ),
      checkSolutionConsistency: wrapLlmCall(
        providers.judge.checkSolutionConsistency.bind(providers.judge),
        ledger,
      ),
      verifyInorganicFacts: wrapLlmCall(
        providers.judge.verifyInorganicFacts.bind(providers.judge),
        ledger,
      ),
    },
    embedder: {
      model: providers.embedder.model,
      dimensions: providers.embedder.dimensions,
      async embedText(text, ctx) {
        const res = await providers.embedder.embedText(text, ctx);
        ledger.record(ctx?.questionId, res.meta.estimatedCostUsd);
        console.log(
          `  [llm:embedder] q=${ctx?.questionId ?? 'n/a'} model=${res.meta.model} stage=${res.meta.stage} tokens=${res.meta.usage.totalTokens} cost=$${res.meta.estimatedCostUsd.toFixed(6)} latency=${res.meta.latencyMs}ms`,
        );
        return res;
      },
    },
  };
}

function summarizeGateDetails(log: ValidationGateLog): string {
  const d = log.details ?? {};
  const parts: string[] = [];
  if (typeof d.route === 'string') {
    parts.push(`route=${d.route}`);
  }
  if (typeof d.agreement_type === 'string') {
    parts.push(`agreement=${d.agreement_type}`);
  }
  if (typeof d.pyq_similarity_score === 'number') {
    parts.push(`pyq_sim=${d.pyq_similarity_score.toFixed(4)}`);
  }
  if (typeof d.duplicate_similarity_score === 'number') {
    parts.push(`dup_sim=${d.duplicate_similarity_score.toFixed(4)}`);
  }
  if (typeof d.quality_score === 'number') {
    parts.push(`quality=${d.quality_score}`);
  }
  if (typeof d.syllabus_verified === 'boolean') {
    parts.push(`syllabus=${d.syllabus_verified}`);
  }
  if (typeof d.critique === 'string' && d.critique.length > 0) {
    parts.push(`critique="${d.critique.slice(0, 120)}"`);
  }
  if (typeof d.rationale === 'string' && d.rationale.length > 0) {
    parts.push(`rationale="${d.rationale.slice(0, 120)}"`);
  }
  return parts.join(' ');
}

function wrapQuestionStoreWithLogging(store: PipelineQuestionStore): PipelineQuestionStore {
  return {
    ensureDraftQuestion: store.ensureDraftQuestion.bind(store),
    updateDraftSnapshot: store.updateDraftSnapshot.bind(store),
    repairStore: store.repairStore,
    publisherStore: store.publisherStore,
    async writeGateLog(log) {
      const status = log.passed ? 'PASS' : 'FAIL';
      const detailSummary = summarizeGateDetails(log);
      console.log(
        `  [gate:${log.gate_name}] q=${log.question_id} ${status}${detailSummary ? ` ${detailSummary}` : ''}`,
      );
      await store.writeGateLog(log);
    },
  };
}

function wrapBatchRepoWithLogging(repo: BatchRepository): BatchRepository {
  return {
    createBatch: repo.createBatch.bind(repo),
    getBatch: repo.getBatch.bind(repo),
    markBatchCompletedIfDone: repo.markBatchCompletedIfDone.bind(repo),
    async incrementCounters(batchId, delta) {
      const updated = await repo.incrementCounters(batchId, delta);
      if ((delta.costUsd ?? 0) > 0 || (delta.published ?? 0) > 0 || (delta.failed ?? 0) > 0) {
        console.log(
          `  [batch:${batchId.slice(0, 8)}] status=${updated.status} generated=${updated.generated} repaired=${updated.repaired} published=${updated.published} failed=${updated.failed} cost=$${updated.total_cost_usd.toFixed(6)}/$${updated.max_cost_usd.toFixed(2)}`,
        );
      }
      return updated;
    },
    async tripCircuitBreaker(batchId, reason) {
      const tripped = await repo.tripCircuitBreaker(batchId, reason);
      console.warn(
        `  [circuit-breaker] TRIPPED batch=${batchId} reason="${tripped.tripped_reason ?? reason}" total_cost=$${tripped.total_cost_usd.toFixed(6)}`,
      );
      return tripped;
    },
  };
}

function wrapHandlersWithStageLogging(
  handlers: PipelineStageHandlers,
  batchRepo: BatchRepository,
  ledger: StageCostLedger,
): PipelineStageHandlers {
  const wrapped: PipelineStageHandlers = {};

  for (const stage of PIPELINE_QUEUE_NAMES) {
    const inner = handlers[stage];
    if (!inner) {
      continue;
    }
    wrapped[stage] = async (job) => {
      const { questionId, batchId } = job.data;
      const attempt = job.data.repairAttempt ?? 0;
      const questionCostBefore = ledger.getQuestionTotal(questionId);
      const startedAt = Date.now();

      console.log(
        `[stage:${stage}] START q=${questionId} branch=${job.data.sub_branch} attempt=${attempt}`,
      );

      try {
        const result = await inner(job);
        const batchAfter = await batchRepo.getBatch(batchId);
        const stageCostUsd = Math.max(
          0,
          ledger.getQuestionTotal(questionId) - questionCostBefore,
        );
        const elapsedMs = Date.now() - startedAt;
        console.log(
          `[stage:${stage}] DONE q=${questionId} duration=${elapsedMs}ms stage_cost=$${stageCostUsd.toFixed(6)} batch_total=$${(batchAfter?.total_cost_usd ?? 0).toFixed(6)} result=${JSON.stringify(result)}`,
        );
        return result;
      } catch (error) {
        const stageCostUsd = Math.max(
          0,
          ledger.getQuestionTotal(questionId) - questionCostBefore,
        );
        const elapsedMs = Date.now() - startedAt;
        console.error(
          `[stage:${stage}] ERROR q=${questionId} duration=${elapsedMs}ms stage_cost=$${stageCostUsd.toFixed(6)} error=${(error as Error).message}`,
        );
        throw error;
      }
    };
  }

  return wrapped;
}

async function waitForCanarySettlement(params: {
  batchId: string;
  targetCount: number;
  batchRepo: BatchRepository;
  getTerminalCount: () => number;
  timeoutMs: number;
  abortSignal: AbortSignal;
}): Promise<{ timedOut: boolean; aborted: boolean }> {
  const deadline = Date.now() + params.timeoutMs;
  while (Date.now() < deadline) {
    if (params.abortSignal.aborted) {
      return { timedOut: false, aborted: true };
    }
    const batch = await params.batchRepo.getBatch(params.batchId);
    if (
      batch &&
      (batch.status !== 'running' ||
        batch.circuit_breaker_tripped ||
        batch.published + batch.failed >= batch.enqueued)
    ) {
      return { timedOut: false, aborted: false };
    }
    if (params.getTerminalCount() >= params.targetCount) {
      return { timedOut: false, aborted: false };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return { timedOut: true, aborted: false };
}

async function printCanaryReport(params: {
  dbPool: Pool;
  batchId: string;
  batchRepo: BatchRepository;
  workerErrors: readonly { stage: string; questionId: string; message: string }[];
}): Promise<{ publishedCount: number; tripped: boolean }> {
  const { dbPool, batchId, batchRepo, workerErrors } = params;
  const batch = await batchRepo.getBatch(batchId);

  console.log('\n==================== CANARY SUMMARY ====================');
  if (batch) {
    console.log(
      JSON.stringify(
        {
          batch_id: batch.id,
          status: batch.status,
          enqueued: batch.enqueued,
          generated: batch.generated,
          repaired: batch.repaired,
          published: batch.published,
          failed: batch.failed,
          total_cost_usd: batch.total_cost_usd,
          max_cost_usd: batch.max_cost_usd,
          circuit_breaker_tripped: batch.circuit_breaker_tripped,
          tripped_reason: batch.tripped_reason ?? null,
        },
        null,
        2,
      ),
    );
  }

  const questionsRes = await dbPool.query<{
    id: string;
    status: string;
    subject: string;
    sub_branch: string;
    chapter: string;
    question_type: string;
    difficulty: string | null;
    statement: string;
    options: unknown;
    correct_answer: unknown;
    numerical_tolerance: unknown;
    solution: string | null;
    diagram_source: string | null;
    vlm_verified: boolean;
    solver_a_model: string | null;
    solver_b_model: string | null;
    solver_agreement_type: string | null;
    quality_score: string | null;
    syllabus_verified: boolean;
    pyq_similarity_score: string | null;
    duplicate_similarity_score: string | null;
    repair_attempts: number;
    total_tokens_used: number;
    estimated_cost_usd: string;
  }>(
    `SELECT id, status::text, subject, sub_branch::text, chapter, question_type::text,
            difficulty, statement, options, correct_answer, numerical_tolerance,
            solution, diagram_source, vlm_verified, solver_a_model, solver_b_model,
            solver_agreement_type::text, quality_score::text, syllabus_verified,
            pyq_similarity_score::text, duplicate_similarity_score::text,
            repair_attempts, total_tokens_used, estimated_cost_usd::text
     FROM public.questions
     WHERE batch_id = $1
     ORDER BY created_at ASC`,
    [batchId],
  );

  const publishedRows = questionsRes.rows.filter((r) => r.status === 'published');
  console.log(`\nPublished Questions (${publishedRows.length}):`);
  for (const q of publishedRows) {
    console.log(
      JSON.stringify(
        {
          id: q.id,
          status: q.status,
          subject: q.subject,
          sub_branch: q.sub_branch,
          chapter: q.chapter,
          question_type: q.question_type,
          difficulty: q.difficulty,
          statement: q.statement,
          options: q.options,
          correct_answer: q.correct_answer,
          numerical_tolerance: q.numerical_tolerance,
          solution: q.solution,
          has_diagram_svg: Boolean(q.diagram_source),
          vlm_verified: q.vlm_verified,
          solver_a_model: q.solver_a_model,
          solver_b_model: q.solver_b_model,
          solver_agreement_type: q.solver_agreement_type,
          quality_score: q.quality_score ? Number(q.quality_score) : null,
          syllabus_verified: q.syllabus_verified,
          pyq_similarity_score: q.pyq_similarity_score
            ? Number(q.pyq_similarity_score)
            : null,
          duplicate_similarity_score: q.duplicate_similarity_score
            ? Number(q.duplicate_similarity_score)
            : null,
          repair_attempts: q.repair_attempts,
          total_tokens_used: q.total_tokens_used,
          estimated_cost_usd: Number(q.estimated_cost_usd),
        },
        null,
        2,
      ),
    );
  }

  const disagreementsRes = await dbPool.query<{
    question_id: string;
    failure_stage: string;
    repair_attempts: number;
    total_tokens_used: number;
    estimated_cost_usd: string;
    traceback: string | null;
    solver_logs: unknown;
  }>(
    `SELECT question_id, failure_stage, repair_attempts, total_tokens_used,
            estimated_cost_usd::text, traceback, solver_logs
     FROM public.validation_disagreements
     WHERE batch_id = $1
     ORDER BY created_at ASC`,
    [batchId],
  );

  if (disagreementsRes.rows.length > 0) {
    console.log(`\nRejections / Disagreements (${disagreementsRes.rows.length}):`);
    for (const d of disagreementsRes.rows) {
      console.log(
        JSON.stringify(
          {
            question_id: d.question_id,
            failure_stage: d.failure_stage,
            repair_attempts: d.repair_attempts,
            total_tokens_used: d.total_tokens_used,
            estimated_cost_usd: Number(d.estimated_cost_usd),
            traceback: d.traceback,
            solver_logs: d.solver_logs,
          },
          null,
          2,
        ),
      );
    }
  }

  if (workerErrors.length > 0) {
    console.log(`\nUnhandled Worker Failures (${workerErrors.length}):`);
    for (const err of workerErrors) {
      console.log(`  - [${err.stage}] q=${err.questionId}: ${err.message}`);
    }
  }
  console.log('========================================================\n');

  return {
    publishedCount: publishedRows.length,
    tripped: Boolean(batch?.circuit_breaker_tripped || batch?.status === 'tripped'),
  };
}

export interface CanaryQueueCleanupLike {
  pause(): Promise<void>;
  drain(delayed?: boolean): Promise<void>;
  obliterate(opts?: { force?: boolean }): Promise<void>;
}

/**
 * Pauses, drains pending/delayed jobs, and obliterates Redis keys for every queue
 * in an isolated canary queue prefix so timed-out runs never leave jobs behind.
 */
export async function drainCanaryQueues(
  queues: Record<string, CanaryQueueCleanupLike>,
): Promise<void> {
  await Promise.all(
    Object.values(queues).map(async (q) => {
      await q.pause().catch(() => undefined);
      await q.drain(true).catch(() => undefined);
      await q.obliterate({ force: true }).catch(() => undefined);
    }),
  );
}

/**
 * Transitions any non-terminal (`draft` / `repairing`) rows for `batchId` to
 * `'retired'` with transition reason `'canary_timeout'` (or provided reason).
 */
export async function retireStrandedCanaryQuestions(params: {
  dbPool: Pick<Pool, 'query'>;
  batchId: string;
  reason?: string;
}): Promise<string[]> {
  const reason = params.reason ?? 'canary_timeout';
  const res = await params.dbPool.query<{ id: string }>(
    `WITH cfg AS (
       SELECT set_config('jeelab.transition_reason', $1, true)
     )
     UPDATE public.questions q
     SET status = 'retired'
     FROM cfg
     WHERE q.batch_id = $2
       AND q.status IN ('draft', 'repairing')
     RETURNING q.id`,
    [reason, params.batchId],
  );
  return res.rows.map((row) => row.id);
}

export async function runCanary(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const opts = parseCanaryCliOptions(argv);
  if (opts.help) {
    printCanaryUsage();
    return 0;
  }

  const env = loadCliEnv();
  const perQuestionMaxCostUsd =
    opts.perQuestionMaxCostUsd ?? Math.min(env.PER_QUESTION_MAX_COST_USD, opts.maxCostUsd);

  const authSummary = env.GOOGLE_GENAI_USE_VERTEXAI
    ? `Vertex AI ADC (project=${env.GOOGLE_CLOUD_PROJECT ?? 'missing'}, location=${env.GOOGLE_CLOUD_LOCATION})`
    : 'Gemini Developer API (GEMINI_API_KEY)';

  console.log('[canary] Starting live pipeline canary...');
  console.log(`[canary] Auth mode: ${authSummary}`);
  console.log(
    `[canary] Models: generator=${env.GEMINI_GENERATOR_MODEL} solverA=${env.GEMINI_SOLVER_A_MODEL} solverB=${env.GEMINI_SOLVER_B_MODEL} vlm=${env.GEMINI_VLM_MODEL} judge=${env.GEMINI_JUDGE_MODEL} embedder=${env.GEMINI_EMBEDDING_MODEL}`,
  );
  console.log(
    `[canary] Config: count=${opts.count} subBranches=[${opts.subBranches.join(', ')}] max_cost_usd=$${opts.maxCostUsd.toFixed(2)} per_question_max_cost_usd=$${perQuestionMaxCostUsd.toFixed(2)} max_failure_rate=${opts.maxFailureRate}`,
  );

  const baseProviders = createGeminiProviders({ env });
  const dbPool = await createCliPgPool(env);
  const batchId = randomUUID();
  const prefix = `jeelab_canary_${batchId.slice(0, 8)}`;
  let queues: PipelineQueueMap | null = null;
  let workerPool: ReturnType<typeof createPipelineWorkers> | null = null;
  let workerPoolClosed = false;
  let queuesClosed = false;

  const abortController = new AbortController();
  const handleSignal = (sig: NodeJS.Signals) => {
    console.warn(`\n[canary] Received ${sig}, shutting down cleanly...`);
    abortController.abort();
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  try {
    queues = createPipelineQueues({
      redisUrl: env.REDIS_URL,
      prefix,
      attempts: 3,
      baseDelayMs: 1_000,
    });

    const ledger = new StageCostLedger();
    const providers = wrapProvidersWithLogging(baseProviders, ledger);
    const batchRepo = wrapBatchRepoWithLogging(createPostgresBatchRepository(dbPool));
    const questionStore = wrapQuestionStoreWithLogging(
      createPostgresPipelineQuestionStore(dbPool),
    );
    const ideationDataSource = createPostgresIdeationDataSource(dbPool);
    const similarityDataSource = createPostgresSimilarityDataSource(dbPool);

    const terminalQuestions = new Set<string>();
    const workerErrors: Array<{ stage: string; questionId: string; message: string }> = [];

    const coreHandlers = createPipelineJobHandlers({
      queues,
      providers,
      ideationDataSource,
      similarityDataSource,
      batchRepository: batchRepo,
      questionStore,
      sandboxExecutors: {
        runSympySandbox,
        runRdkitSandbox,
      },
      perQuestionMaxTokens: env.PER_QUESTION_MAX_TOKENS,
      perQuestionMaxCostUsd,
      perQuestionMaxDurationMs: env.PER_QUESTION_MAX_DURATION_MS,
      minQualityScore: opts.minQualityScore,
      onQuestionPublished: (res) => {
        terminalQuestions.add(res.questionId);
        console.log(`[canary] PUBLISHED q=${res.questionId} gateLogs=${res.gateLogsPersisted}`);
      },
      onQuestionFailed: (info) => {
        terminalQuestions.add(info.questionId);
        console.warn(`[canary] FAILED q=${info.questionId} stage=${info.stage}: ${info.error}`);
      },
    });

    const handlers = wrapHandlersWithStageLogging(coreHandlers, batchRepo, ledger);
    workerPool = createPipelineWorkers({
      redisUrl: env.REDIS_URL,
      prefix,
      handlers,
      defaultConcurrency: env.PIPELINE_WORKER_CONCURRENCY,
    });

    for (const [stage, worker] of Object.entries(workerPool.workers)) {
      worker?.on('failed', (job, err) => {
        const qId = job?.data?.questionId ?? 'unknown';
        const maxAttempts = job?.opts?.attempts ?? 1;
        const exhausted =
          err instanceof UnrecoverableError || (job?.attemptsMade ?? 0) >= maxAttempts;
        if (exhausted && !terminalQuestions.has(qId)) {
          terminalQuestions.add(qId);
          workerErrors.push({ stage, questionId: qId, message: err.message });
        }
      });
    }

    await workerPool.ready();

    await batchRepo.createBatch({
      id: batchId,
      enqueued: opts.count,
      maxCostUsd: opts.maxCostUsd,
      maxFailureRate: opts.maxFailureRate,
    });

    const balancedAllCycle: readonly SubBranch[] = [
      'physics',
      'math',
      'physical_chem',
      'physics',
      'math',
      'organic_chem',
      'physics',
      'math',
      'inorganic_chem',
    ];
    const jobs = Array.from({ length: opts.count }, (_, idx) => {
      const subBranch =
        opts.subBranches.length === 5
          ? balancedAllCycle[idx % balancedAllCycle.length]!
          : opts.subBranches[idx % opts.subBranches.length]!;
      return {
        batchId,
        questionId: randomUUID(),
        stage: 'ideation' as const,
        sub_branch: subBranch,
        ...(opts.questionType ? { question_type: opts.questionType } : {}),
        ...(opts.chapter ? { chapter: opts.chapter } : {}),
        repairAttempt: 0,
        data: {},
      };
    });

    await enqueueBatchStageJobs(queues.ideation, jobs);
    console.log(
      `[canary] Enqueued ${jobs.length} Stage 1 job(s) into batch=${batchId} (prefix=${prefix})`,
    );

    const settlement = await waitForCanarySettlement({
      batchId,
      targetCount: opts.count,
      batchRepo,
      getTerminalCount: () => terminalQuestions.size,
      timeoutMs: opts.timeoutMs,
      abortSignal: abortController.signal,
    });

    await new Promise((r) => setTimeout(r, 200));

    if (settlement.timedOut || settlement.aborted) {
      if (settlement.timedOut) {
        console.error(`[canary] Timed out after ${opts.timeoutMs}ms waiting for batch ${batchId}`);
      }
      if (workerPool && !workerPoolClosed) {
        await Promise.race([
          workerPool.close(true).catch((err) => {
            console.error('[canary] Error force-closing worker pool:', err);
          }),
          new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ]);
        workerPoolClosed = true;
      }
      if (queues && !queuesClosed) {
        await drainCanaryQueues(queues);
        await closePipelineQueues(queues).catch((err) => {
          console.error('[canary] Error closing BullMQ queues:', err);
        });
        queuesClosed = true;
      }
      const retiredIds = await retireStrandedCanaryQuestions({
        dbPool,
        batchId,
        reason: settlement.timedOut ? 'canary_timeout' : 'canary_aborted',
      });
      if (retiredIds.length > 0) {
        console.warn(
          `[canary] Retired ${retiredIds.length} stranded question(s) in batch ${batchId} with reason="canary_timeout"`,
        );
      }
    }

    const report = await printCanaryReport({
      dbPool,
      batchId,
      batchRepo,
      workerErrors,
    });

    if (settlement.timedOut || settlement.aborted || report.tripped || report.publishedCount === 0) {
      return 1;
    }
    return 0;
  } finally {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);

    if (workerPool && !workerPoolClosed) {
      await workerPool.close().catch((err) => {
        console.error('[canary] Error closing worker pool:', err);
      });
    }
    if (queues && !queuesClosed) {
      await drainCanaryQueues(queues);
      await closePipelineQueues(queues).catch((err) => {
        console.error('[canary] Error closing BullMQ queues:', err);
      });
    }
    await dbPool.end().catch((err) => {
      console.error('[canary] Error closing Postgres pool:', err);
    });
  }
}

if (isDirectCliExecution(import.meta.url)) {
  runCanary()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error('[canary] Fatal error:', err);
      process.exitCode = 1;
    });
}
