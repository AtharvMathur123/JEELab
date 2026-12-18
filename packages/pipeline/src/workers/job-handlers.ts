import {
  MAX_REPAIR_ATTEMPTS,
  QuestionDraftSchema,
  ValidationGateLogSchema,
  type IdeationComposition,
  type QuestionCostBudget,
  type QuestionDraft,
  type QuestionStatus,
  type SolverAgreementType,
  type SubBranch,
  type ValidationDisagreement,
  type ValidationGateLog,
} from '@jeelab/shared';
import {
  runRdkitSandbox,
  runSympySandbox,
  type RdkitSandboxInput,
  type SandboxExecutionOptions,
} from '@jeelab/sandbox-orchestrator';
import { UnrecoverableError } from 'bullmq';
import { loadPipelineEnv } from '../config/env.js';
import {
  enqueueStageJob,
  isTransientError,
  type PipelineQueueMap,
} from '../config/queues.js';
import {
  DEFAULT_PER_QUESTION_MAX_COST_USD,
  DEFAULT_PER_QUESTION_MAX_DURATION_MS,
  DEFAULT_PER_QUESTION_MAX_TOKENS,
  QuestionBudgetExceededError,
  QuestionCostTracker,
  QuestionDeadlineExceededError,
} from '../llm/cost-tracker.js';
import {
  getParagraphCorrectAnswerMismatch,
  rollTargetAnswerLayout,
  type PipelineProviders,
  type VerificationModelSpec,
} from '../llm/provider.js';
import {
  RECENT_PUBLISHED_STEMS_LIMIT,
  RECENT_PUBLISHED_STEM_MAX_CHARS,
  loadChapterPyqWeightsFromDb,
  normalizePublishedStem,
  sampleIdeationComposition,
  type ChapterPyqWeight,
  type IdeationDataSource,
  type SqlQueryable,
} from '../stage1/atomic-concept-sampler.js';
import {
  enforceNcertInorganicComposition,
  verifyRagDraftFacts,
} from '../stage2/rag-fact-worker.js';
import {
  MAX_RDKIT_CIP_RECURSIVE_ITERATIONS,
  RdkitVerificationError,
  assertRdkitSandboxResultValid,
  buildRdkitSandboxInputFromPayload,
  executeRdkitModelVerificationAndWrapProse,
  extractDesignatedStemSmiles,
  resolveStemOnlyRdkitDiagramSvg,
} from '../stage2/rdkit-worker.js';
import {
  SympyVerificationError,
  executeSympyModelVerificationAndWrapProse,
} from '../stage2/sympy-worker.js';
import {
  isNonEmptyDiagramPrimitives,
  requiresQuestionDiagram,
  type RdkitDiagramSpec,
  type SympyDiagramPrimitivesSpec,
} from '../stage3/diagram-synthesizer.js';
import {
  VlmConsistencyGateError,
  assertVlmGatePassed,
  createPostgresGateLogWriter,
  executeStage3DiagramAndVlm,
  type ValidationGateLogWriter,
} from '../stage3/vlm-consistency-gate.js';
import {
  assertDualSolverGatePassed,
  runDualSolverGate,
} from '../stage4/dual-solver-gate.js';
import {
  createInMemoryRepairStateStore,
  createPostgresRepairStateStore,
  extractRepairFeedback,
  isDiagramOnlyVlmRepair,
  isDuplicateSimilarityRejection,
  runRepairLoop,
  type RepairFeedback,
  type RepairStateStore,
} from '../stage4/repair-loop.js';
import {
  assertSimilarityGatePassed,
  runSimilarityGate,
  type SimilarityDataSource,
} from '../stage4/similarity-gate.js';
import {
  assertSolutionConsistencyPassed,
  runSolutionConsistencyGate,
} from '../stage4/solution-consistency-gate.js';
import {
  assertStructuralValidationPassed,
  validateQuestionStructure,
} from '../stage4/structural-validator.js';
import {
  assertSyllabusQualityPassed,
  runSyllabusQualityGate,
} from '../stage4/syllabus-quality-gate.js';
import {
  BatchCircuitBreakerError,
  assertBatchHealthy,
  evaluateAndTripBatchCircuitBreaker,
  type BatchCircuitBreakerOptions,
  type BatchRepository,
} from '../stage5/batch-circuit-breaker.js';
import {
  createInMemoryPublisherStore,
  createPostgresPublisherStore,
  markQuestionAutoValidated,
  publishValidatedQuestion,
  type PgPoolLike,
  type PublishQuestionResult,
  type PublisherStore,
} from '../stage5/publisher.js';
import type { PipelineStageHandlers } from './bullmq-workers.js';

export interface PipelineQuestionStore extends ValidationGateLogWriter {
  ensureDraftQuestion(params: {
    questionId: string;
    batchId: string;
    composition: IdeationComposition;
  }): Promise<void>;
  updateDraftSnapshot(params: {
    questionId: string;
    draft: QuestionDraft;
    vlmVerified?: boolean;
    totalTokensUsed: number;
    estimatedCostUsd: number;
  }): Promise<void>;
  readonly repairStore: RepairStateStore;
  readonly publisherStore: PublisherStore;
}

export interface PipelineJobState {
  composition?: IdeationComposition;
  recentPublishedStems?: readonly string[];
  requiresDiagram?: boolean;
  modelSpec?: VerificationModelSpec;
  draft?: QuestionDraft;
  diagramPrimitives?: SympyDiagramPrimitivesSpec | null;
  rdkitSpec?: RdkitDiagramSpec | null;
  vlmVerified?: boolean;
  gateLogs?: ValidationGateLog[];
  dualSolverResult?: {
    solverAModel: string;
    solverBModel: string;
    solverAgreementType: SolverAgreementType;
    isRankDecider: boolean;
  };
  similarityResult?: {
    pyqSimilarityScore: number;
    duplicateSimilarityScore: number;
    embedding: number[];
  };
  qualityResult?: {
    qualityScore: number;
    syllabusVerified: boolean;
  };
  costSnapshot?: QuestionCostBudget;
  deadlineMs?: number;
  repairFeedback?: RepairFeedback;
  currentStatus?: QuestionStatus;
  seed?: number;
}

export interface PipelineJobHandlersDeps {
  queues: PipelineQueueMap;
  providers: PipelineProviders;
  ideationDataSource: IdeationDataSource;
  chapterWeightsDb?: SqlQueryable;
  loadChapterPyqWeights?: (params: {
    sub_branch: SubBranch;
  }) => Promise<readonly ChapterPyqWeight[]>;
  similarityDataSource: SimilarityDataSource;
  batchRepository: BatchRepository;
  questionStore: PipelineQuestionStore;
  sandboxExecutors?: {
    runSympySandbox?: typeof runSympySandbox;
    runRdkitSandbox?: typeof runRdkitSandbox;
  };
  sandboxOptions?: SandboxExecutionOptions;
  perQuestionMaxTokens?: number;
  perQuestionMaxCostUsd?: number;
  perQuestionMaxDurationMs?: number;
  minQualityScore?: number;
  circuitBreakerOptions?: BatchCircuitBreakerOptions;
  onQuestionPublished?: (result: PublishQuestionResult) => void;
  onQuestionFailed?: (info: {
    questionId: string;
    batchId: string;
    stage: string;
    error: string;
  }) => void;
}

/**
 * Creates a Postgres-backed `PipelineQuestionStore` wrapping Phase 1
 * `public.questions`, `validation_gate_logs`, `question_status_transitions`,
 * and `validation_disagreements`.
 */
export function createPostgresPipelineQuestionStore(
  db: PgPoolLike,
): PipelineQuestionStore {
  const gateWriter = createPostgresGateLogWriter(db);
  const repairStore = createPostgresRepairStateStore(db);
  const publisherStore = createPostgresPublisherStore(db);

  return {
    async ensureDraftQuestion({ questionId, batchId, composition }) {
      await db.query(
        `INSERT INTO public.questions (
           id,
           batch_id,
           statement,
           question_type,
           verification_route,
           atomic_concepts,
           apparatus_or_object,
           blueprint_id,
           subject,
           sub_branch,
           chapter,
           difficulty,
           status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'medium', 'draft')
         ON CONFLICT (id) DO NOTHING`,
        [
          questionId,
          batchId,
          `Pending Stage 2 synthesis for ${composition.chapter}`,
          composition.question_type,
          composition.verification_route,
          composition.selected_concepts.map((c) => c.concept_name),
          composition.apparatus_or_object?.concept_name ?? null,
          composition.blueprint.id,
          composition.subject,
          composition.sub_branch,
          composition.chapter,
        ],
      );
    },

    async updateDraftSnapshot({
      questionId,
      draft,
      vlmVerified,
      totalTokensUsed,
      estimatedCostUsd,
    }) {
      const parsed = QuestionDraftSchema.parse(draft);
      await db.query(
        `UPDATE public.questions
         SET statement = $1,
             options = $2::jsonb,
             correct_answer = $3::jsonb,
             numerical_tolerance = $4::jsonb,
             solution = $5,
             solution_steps = $6::jsonb,
             diagram_source = $7,
             diagram_url = $8,
             vlm_verified = COALESCE($9, vlm_verified),
             verification_script = $10,
             verification_output = $11::jsonb,
             distractors_verified = $12,
             difficulty = $13,
             estimated_solve_time = $14,
             total_tokens_used = $15,
             estimated_cost_usd = $16
         WHERE id = $17`,
        [
          parsed.statement,
          parsed.options === null ? null : JSON.stringify(parsed.options),
          JSON.stringify(parsed.correct_answer),
          parsed.numerical_tolerance ? JSON.stringify(parsed.numerical_tolerance) : null,
          parsed.solution,
          JSON.stringify(parsed.solution_steps),
          parsed.diagram_source ?? null,
          parsed.diagram_url ?? null,
          vlmVerified ?? null,
          parsed.verification_script,
          JSON.stringify(parsed.verification_output),
          parsed.distractors_verified,
          parsed.difficulty,
          parsed.estimated_solve_time ?? null,
          totalTokensUsed,
          estimatedCostUsd,
          questionId,
        ],
      );
    },

    writeGateLog(log) {
      return gateWriter.writeGateLog(log);
    },

    repairStore,
    publisherStore,
  };
}

/**
 * In-memory `PipelineQuestionStore` for unit tests without Postgres.
 */
export function createInMemoryPipelineQuestionStore(): PipelineQuestionStore & {
  getGateLogs(questionId?: string): readonly ValidationGateLog[];
  getPublishedQuestion(questionId: string): ReturnType<
    ReturnType<typeof createInMemoryPublisherStore>['getPublishedQuestion']
  >;
  getDisagreements(): readonly ValidationDisagreement[];
} {
  const gateLogs: ValidationGateLog[] = [];
  const drafts = new Map<string, QuestionDraft>();
  const repairStore = createInMemoryRepairStateStore();
  const publisherStore = createInMemoryPublisherStore();

  return {
    async ensureDraftQuestion({ questionId }) {
      void questionId;
    },

    async updateDraftSnapshot({ questionId, draft }) {
      drafts.set(questionId, QuestionDraftSchema.parse(draft));
    },

    async writeGateLog(rawLog) {
      gateLogs.push(ValidationGateLogSchema.parse(rawLog));
    },

    repairStore,
    publisherStore,

    getGateLogs(questionId) {
      return questionId
        ? gateLogs.filter((l) => l.question_id === questionId)
        : [...gateLogs];
    },

    getPublishedQuestion(questionId) {
      return publisherStore.getPublishedQuestion(questionId);
    },

    getDisagreements() {
      return repairStore.getDisagreements();
    },
  };
}

function sanitizeRecentPublishedStems(
  rawStems: readonly string[] | undefined,
): string[] {
  if (!rawStems || rawStems.length === 0) {
    return [];
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawStems) {
    const normalized = normalizePublishedStem(raw, RECENT_PUBLISHED_STEM_MAX_CHARS);
    if (!normalized) {
      continue;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(normalized);
    if (unique.length >= RECENT_PUBLISHED_STEMS_LIMIT) {
      break;
    }
  }
  return unique;
}

function resolveQuestionDeadlineMs(
  state: PipelineJobState,
  deps: PipelineJobHandlersDeps,
): number | undefined {
  if (typeof state.deadlineMs === 'number' && Number.isFinite(state.deadlineMs)) {
    return state.deadlineMs;
  }
  const maxDurationMs =
    deps.perQuestionMaxDurationMs ??
    loadPipelineEnv().PER_QUESTION_MAX_DURATION_MS ??
    DEFAULT_PER_QUESTION_MAX_DURATION_MS;
  return typeof maxDurationMs === 'number' && Number.isFinite(maxDurationMs) && maxDurationMs > 0
    ? Date.now() + maxDurationMs
    : undefined;
}

function assertQuestionWithinDeadline(params: {
  questionId: string;
  stage: string;
  deadlineMs?: number;
}): void {
  if (params.deadlineMs !== undefined && Date.now() >= params.deadlineMs) {
    throw new QuestionDeadlineExceededError({
      deadlineMs: params.deadlineMs,
      questionId: params.questionId,
      stage: params.stage,
    });
  }
}

function hydrateCostTracker(
  questionId: string,
  state: PipelineJobState,
  deps: PipelineJobHandlersDeps,
  deadlineMs?: number,
): QuestionCostTracker {
  const effectiveDeadlineMs = deadlineMs ?? resolveQuestionDeadlineMs(state, deps);
  const tracker = state.costSnapshot
    ? QuestionCostTracker.fromSnapshot(state.costSnapshot, effectiveDeadlineMs)
    : new QuestionCostTracker({
        questionId,
        maxTokens: deps.perQuestionMaxTokens ?? DEFAULT_PER_QUESTION_MAX_TOKENS,
        maxCostUsd: deps.perQuestionMaxCostUsd ?? DEFAULT_PER_QUESTION_MAX_COST_USD,
        deadlineMs: effectiveDeadlineMs,
      });
  if (state.dualSolverResult || hasPassedGateLog(state.gateLogs, 'dual_solver')) {
    tracker.enableDeadlineBypass();
  }
  return tracker;
}

function buildFallbackDraftForStage2Failure(
  composition: IdeationComposition,
  modelSpec?: VerificationModelSpec,
  reason = 'Stage 2 verification failed before prose wrapping',
): QuestionDraft {
  const concepts = composition.selected_concepts.map((c) => c.concept_name);
  const base = {
    batch_id: composition.batchId,
    statement: `Pending repair for ${composition.chapter}: ${reason}.`,
    solution: 'Pending repair derivation.',
    solution_steps: [
      {
        step_number: 1,
        title: 'Repair pending',
        explanation: reason,
      },
    ],
    declared_constants: modelSpec?.declared_constants ?? {},
    verification_route: composition.verification_route,
    atomic_concepts: concepts,
    apparatus_or_object: composition.apparatus_or_object?.concept_name ?? null,
    blueprint_id: composition.blueprint.id,
    verification_script: modelSpec?.verification_script ?? 'import sympy as sp\nassert False',
    verification_output: { status: 'failed', reason },
    distractors_verified: false,
    subject: composition.subject,
    sub_branch: composition.sub_branch,
    chapter: composition.chapter,
    difficulty: 'medium' as const,
  };

  if (composition.question_type === 'numerical') {
    return QuestionDraftSchema.parse({
      ...base,
      question_type: 'numerical',
      options: null,
      correct_answer: 0,
      numerical_tolerance: { min: -0.01, max: 0.01 },
    });
  }

  return QuestionDraftSchema.parse({
    ...base,
    question_type:
      composition.question_type === 'match_list' ||
      composition.question_type === 'paragraph'
        ? 'single_choice'
        : composition.question_type,
    options: [
      { key: 'A', text: 'Placeholder A' },
      { key: 'B', text: 'Placeholder B' },
    ],
    correct_answer: composition.question_type === 'multi_correct' ? ['A'] : 'A',
  });
}

function deriveDiagramSpecsFromModel(
  composition: IdeationComposition,
  modelSpec: VerificationModelSpec | undefined,
  draft: QuestionDraft,
  state: PipelineJobState,
): {
  diagramPrimitives: SympyDiagramPrimitivesSpec | null;
  rdkitSpec: RdkitDiagramSpec | null;
} {
  let diagramPrimitives: SympyDiagramPrimitivesSpec | null =
    state.diagramPrimitives ?? null;
  if (
    !diagramPrimitives &&
    isNonEmptyDiagramPrimitives(modelSpec?.diagram_primitives)
  ) {
    diagramPrimitives = modelSpec!.diagram_primitives as SympyDiagramPrimitivesSpec;
  }

  let rdkitSpec: RdkitDiagramSpec | null = state.rdkitSpec ?? null;
  if (
    !rdkitSpec &&
    composition.verification_route === 'rdkit' &&
    !draft.diagram_source &&
    modelSpec?.rdkit_payload?.render_svg
  ) {
    const designatedStem = extractDesignatedStemSmiles(modelSpec.rdkit_payload);
    if (designatedStem.length > 0) {
      rdkitSpec = {
        kind: 'molecule',
        stem_smiles: designatedStem,
        stem_only_svg: true,
        ...(designatedStem.length === 1 ? { smiles: designatedStem[0] } : {}),
        include_cip_labels: true,
      };
    }
  }

  return { diagramPrimitives, rdkitSpec };
}

function mergeGateLogs(
  existing: readonly ValidationGateLog[],
  incoming: readonly ValidationGateLog[],
): ValidationGateLog[] {
  const map = new Map<string, ValidationGateLog>();
  for (const log of existing) {
    map.set(log.gate_name, log);
  }
  for (const log of incoming) {
    map.set(log.gate_name, log);
  }
  return [...map.values()];
}

async function runStage3ChecksForDraft(params: {
  questionId: string;
  draft: QuestionDraft;
  requiresDiagram?: boolean;
  diagramPrimitives?: SympyDiagramPrimitivesSpec | null;
  rdkitSpec?: RdkitDiagramSpec | null;
  modelSpec?: VerificationModelSpec | null;
  costTracker: QuestionCostTracker;
  deps: PipelineJobHandlersDeps;
}): Promise<{
  draft: QuestionDraft;
  vlmVerified: boolean;
  diagramPrimitives: SympyDiagramPrimitivesSpec | null;
  gateLog: ValidationGateLog | null;
}> {
  const stage3Res = await executeStage3DiagramAndVlm({
    questionId: params.questionId,
    draft: params.draft,
    requiresDiagram: params.requiresDiagram,
    providers: params.deps.providers,
    diagramPrimitives: params.diagramPrimitives,
    rdkitSpec: params.rdkitSpec,
    modelSpec: params.modelSpec,
    costTracker: params.costTracker,
    gateLogWriter: params.deps.questionStore,
    runSympySandbox: params.deps.sandboxExecutors?.runSympySandbox,
    runRdkitSandbox: params.deps.sandboxExecutors?.runRdkitSandbox,
  });

  assertVlmGatePassed(
    stage3Res.vlmGate,
    (stage3Res.synthesis.diagramPrimitives ??
      params.diagramPrimitives ??
      null) as Record<string, unknown> | null,
  );

  return {
    draft: stage3Res.draft,
    vlmVerified: stage3Res.vlmVerified,
    diagramPrimitives:
      stage3Res.synthesis.diagramPrimitives ?? params.diagramPrimitives ?? null,
    gateLog: stage3Res.vlmGate.gateLog,
  };
}

interface Stage4ProgressAccumulator {
  gateLogs: ValidationGateLog[];
  dualSolverResult?: NonNullable<PipelineJobState['dualSolverResult']>;
  similarityResult?: NonNullable<PipelineJobState['similarityResult']>;
  qualityResult?: NonNullable<PipelineJobState['qualityResult']>;
}

function hasPassedGateLog(
  logs: readonly ValidationGateLog[] | undefined,
  gateName: ValidationGateLog['gate_name'],
): boolean {
  return Boolean(logs?.some((log) => log.gate_name === gateName && log.passed));
}

async function runStage4ChecksForDraft(params: {
  questionId: string;
  draft: QuestionDraft;
  costTracker: QuestionCostTracker;
  deps: PipelineJobHandlersDeps;
  progressOut?: Stage4ProgressAccumulator;
}) {
  const { questionId, draft, costTracker, deps } = params;
  const stage4Logs: ValidationGateLog[] = [];
  const pushLog = (log: ValidationGateLog | null | undefined) => {
    if (!log) return;
    stage4Logs.push(log);
    params.progressOut?.gateLogs.push(log);
  };

  const structuralOut = await validateQuestionStructure({
    questionId,
    draft,
    gateLogWriter: deps.questionStore,
  });
  pushLog(structuralOut.gateLog);
  assertStructuralValidationPassed(structuralOut);

  const similarityOut = await runSimilarityGate({
    questionId,
    draft,
    dataSource: deps.similarityDataSource,
    providers: deps.providers,
    costTracker,
    gateLogWriter: deps.questionStore,
  });
  pushLog(similarityOut.gateLog);
  pushLog(similarityOut.duplicateGateLog);
  assertSimilarityGatePassed(similarityOut);
  const similarityResult = {
    pyqSimilarityScore: similarityOut.pyq_similarity_score,
    duplicateSimilarityScore: similarityOut.duplicate_similarity_score,
    embedding: [...similarityOut.embedding],
  };
  if (params.progressOut) {
    params.progressOut.similarityResult = similarityResult;
  }

  const dualSolverOut = await runDualSolverGate({
    questionId,
    draft,
    providers: deps.providers,
    costTracker,
    runSympySandbox: deps.sandboxExecutors?.runSympySandbox,
    sandboxOptions: deps.sandboxOptions,
    gateLogWriter: deps.questionStore,
  });
  pushLog(dualSolverOut.gateLog);
  assertDualSolverGatePassed(dualSolverOut);
  costTracker.enableDeadlineBypass();
  const dualSolverResult = {
    solverAModel: dualSolverOut.solver_a_model,
    solverBModel: dualSolverOut.solver_b_model,
    solverAgreementType: dualSolverOut.agreement_type!,
    isRankDecider: dualSolverOut.is_rank_decider,
  };
  if (params.progressOut) {
    params.progressOut.dualSolverResult = dualSolverResult;
  }

  const qualityOut = await runSyllabusQualityGate({
    questionId,
    draft,
    providers: deps.providers,
    costTracker,
    gateLogWriter: deps.questionStore,
    minQualityScore: deps.minQualityScore,
  });
  pushLog(qualityOut.gateLog);
  pushLog(qualityOut.qualityGateLog);
  assertSyllabusQualityPassed(qualityOut);
  const qualityResult = {
    qualityScore: qualityOut.quality_score,
    syllabusVerified: qualityOut.syllabus_verified,
  };
  if (params.progressOut) {
    params.progressOut.qualityResult = qualityResult;
  }

  const consistencyOut = await runSolutionConsistencyGate({
    questionId,
    draft,
    providers: deps.providers,
    costTracker,
    gateLogWriter: deps.questionStore,
  });
  pushLog(consistencyOut.gateLog);
  assertSolutionConsistencyPassed(consistencyOut);

  return {
    gateLogs: stage4Logs,
    dualSolverResult,
    similarityResult,
    qualityResult,
  };
}

async function haltQuestionFailure(params: {
  questionId: string;
  batchId: string;
  currentStatus: QuestionStatus;
  failureStage: string;
  repairAttempts: number;
  tracker: QuestionCostTracker;
  costDelta: number;
  error: unknown;
  deps: PipelineJobHandlersDeps;
}): Promise<never> {
  const feedback = extractRepairFeedback(params.error);
  const snap = params.tracker.getSnapshot();

  await params.deps.questionStore.repairStore.markQuestionRetired?.({
    questionId: params.questionId,
    fromStatus: params.currentStatus,
    repairAttempts: params.repairAttempts,
    totalTokensUsed: snap.totalTokensUsed,
    estimatedCostUsd: snap.estimatedCostUsd,
    reason: `Halted at ${params.failureStage}: ${feedback.feedback}`,
  });

  await params.deps.questionStore.repairStore.writeDisagreement({
    question_id: params.questionId,
    batch_id: params.batchId,
    failure_stage: params.failureStage,
    repair_attempts: params.repairAttempts,
    total_tokens_used: snap.totalTokensUsed,
    estimated_cost_usd: snap.estimatedCostUsd,
    traceback: feedback.traceback ?? feedback.feedback,
    solver_logs: {
      feedback: feedback.feedback,
      solver_logs: feedback.solverLogs ?? null,
      budget_snapshot: snap,
    },
  });

  await params.deps.batchRepository.incrementCounters(params.batchId, {
    failed: 1,
    costUsd: params.costDelta,
  });

  await evaluateAndTripBatchCircuitBreaker({
    batchId: params.batchId,
    batchRepository: params.deps.batchRepository,
    queues: params.deps.queues,
    options: params.deps.circuitBreakerOptions,
  });

  await params.deps.batchRepository.markBatchCompletedIfDone(params.batchId);

  params.deps.onQuestionFailed?.({
    questionId: params.questionId,
    batchId: params.batchId,
    stage: params.failureStage,
    error: feedback.feedback,
  });

  throw new UnrecoverableError(
    `Question ${params.questionId} failed at ${params.failureStage}: ${feedback.feedback}`,
  );
}

function buildPublishInput(params: {
  questionId: string;
  batchId: string;
  currentStatus: QuestionStatus;
  draft: QuestionDraft;
  gateLogs: readonly ValidationGateLog[];
  vlmVerified: boolean;
  dualSolverResult: NonNullable<PipelineJobState['dualSolverResult']>;
  similarityResult: NonNullable<PipelineJobState['similarityResult']>;
  qualityResult: NonNullable<PipelineJobState['qualityResult']>;
  repairAttempts: number;
  totalTokensUsed: number;
  estimatedCostUsd: number;
}) {
  return {
    questionId: params.questionId,
    batchId: params.batchId,
    currentStatus: params.currentStatus,
    draft: params.draft,
    gateLogs: params.gateLogs,
    vlmVerified: params.vlmVerified,
    solverAModel: params.dualSolverResult.solverAModel,
    solverBModel: params.dualSolverResult.solverBModel,
    solverAgreementType: params.dualSolverResult.solverAgreementType,
    qualityScore: params.qualityResult.qualityScore,
    syllabusVerified: params.qualityResult.syllabusVerified,
    pyqSimilarityScore: params.similarityResult.pyqSimilarityScore,
    duplicateSimilarityScore: params.similarityResult.duplicateSimilarityScore,
    embedding: params.similarityResult.embedding,
    repairAttempts: params.repairAttempts,
    totalTokensUsed: params.totalTokensUsed,
    estimatedCostUsd: params.estimatedCostUsd,
  };
}

/**
 * Builds BullMQ `PipelineStageHandlers` across all 7 pipeline queues
 * (`ideation`, `generation`, `verification`, `diagram`, `validation`, `repair`, `publish`),
 * chaining Stages 1–5 asynchronously with cost caps, DB state enforcement, and
 * batch circuit-breaker monitoring.
 */
export function createPipelineJobHandlers(
  deps: PipelineJobHandlersDeps,
): PipelineStageHandlers {
  return {
    async ideation(job) {
      const { batchId, questionId, sub_branch, question_type, chapter } = job.data;
      const state = (job.data.data ?? {}) as PipelineJobState;

      await assertBatchHealthy(batchId, deps.batchRepository);
      const deadlineMs = resolveQuestionDeadlineMs(state, deps);
      assertQuestionWithinDeadline({ questionId, stage: 'ideation', deadlineMs });

      const effectiveIdeationDataSource: IdeationDataSource =
        deps.ideationDataSource.fetchChapterPyqWeights ||
        (!deps.loadChapterPyqWeights && !deps.chapterWeightsDb)
          ? deps.ideationDataSource
          : {
              ...deps.ideationDataSource,
              fetchChapterPyqWeights:
                deps.loadChapterPyqWeights ??
                (({ sub_branch: sb }) =>
                  loadChapterPyqWeightsFromDb(deps.chapterWeightsDb!, sb)),
            };

      const composition = await sampleIdeationComposition(
        {
          batchId,
          questionId,
          sub_branch,
          question_type,
          chapter,
          seed: typeof state.seed === 'number' ? state.seed : undefined,
        },
        effectiveIdeationDataSource,
        { trackBlueprintUsage: true },
      );

      const recentPublishedStems = effectiveIdeationDataSource.fetchRecentPublishedStems
        ? sanitizeRecentPublishedStems(
            await effectiveIdeationDataSource.fetchRecentPublishedStems({
              sub_branch: composition.sub_branch,
              chapter: composition.chapter,
              limit: RECENT_PUBLISHED_STEMS_LIMIT,
            }),
          )
        : [];

      await deps.questionStore.ensureDraftQuestion({
        questionId,
        batchId,
        composition,
      });

      const nextState: PipelineJobState = {
        ...state,
        composition,
        recentPublishedStems,
        deadlineMs,
        currentStatus: 'draft',
      };

      await enqueueStageJob(deps.queues.generation, {
        batchId,
        questionId,
        stage: 'generation',
        sub_branch: composition.sub_branch,
        question_type: composition.question_type,
        chapter: composition.chapter,
        repairAttempt: job.data.repairAttempt ?? 0,
        correlationId: job.data.correlationId,
        data: nextState as unknown as Record<string, unknown>,
      });

      return { stage: 'ideation', questionId, route: composition.verification_route };
    },

    async generation(job) {
      const { batchId, questionId } = job.data;
      const state = (job.data.data ?? {}) as PipelineJobState;
      const composition = state.composition;
      if (!composition) {
        throw new UnrecoverableError('generation stage missing IdeationComposition');
      }

      await assertBatchHealthy(batchId, deps.batchRepository);

      const deadlineMs = resolveQuestionDeadlineMs(state, deps);
      const tracker = hydrateCostTracker(questionId, state, deps, deadlineMs);
      const costBefore = tracker.getSnapshot().estimatedCostUsd;

      try {
        assertQuestionWithinDeadline({ questionId, stage: 'generation', deadlineMs });
        const recentPublishedStems =
          state.recentPublishedStems !== undefined
            ? sanitizeRecentPublishedStems(state.recentPublishedStems)
            : deps.ideationDataSource.fetchRecentPublishedStems
              ? sanitizeRecentPublishedStems(
                  await deps.ideationDataSource.fetchRecentPublishedStems({
                    sub_branch: composition.sub_branch,
                    chapter: composition.chapter,
                    limit: RECENT_PUBLISHED_STEMS_LIMIT,
                  }),
                )
              : [];

        if (composition.verification_route === 'rag') {
          const ncertComposition = enforceNcertInorganicComposition(
            composition,
            'stage2_rag_grounding',
          );
          const answerLayout = rollTargetAnswerLayout({
            questionType: ncertComposition.question_type,
          });
          const genRes = await deps.providers.generator.generateRagQuestion(
            {
              composition: ncertComposition,
              ...answerLayout,
              ...(recentPublishedStems.length > 0 ? { recentPublishedStems } : {}),
            },
            {
              questionId,
              batchId,
              stage: 'stage2_rag_synthesis',
              costTracker: tracker,
            },
          );
          const snap = tracker.getSnapshot();
          const costDelta = Math.max(0, snap.estimatedCostUsd - costBefore);
          await deps.batchRepository.incrementCounters(batchId, { costUsd: costDelta });
          const cb = await evaluateAndTripBatchCircuitBreaker({
            batchId,
            batchRepository: deps.batchRepository,
            queues: deps.queues,
            options: deps.circuitBreakerOptions,
          });
          if (cb.tripped) {
            throw new BatchCircuitBreakerError(batchId, cb.batch.tripped_reason ?? 'tripped');
          }

          const nextState: PipelineJobState = {
            ...state,
            composition: ncertComposition,
            recentPublishedStems,
            draft: genRes.data,
            deadlineMs,
            costSnapshot: snap,
          };

          await enqueueStageJob(deps.queues.verification, {
            batchId,
            questionId,
            stage: 'verification',
            sub_branch: composition.sub_branch,
            question_type: composition.question_type,
            chapter: composition.chapter,
            repairAttempt: job.data.repairAttempt ?? 0,
            correlationId: job.data.correlationId,
            data: nextState as unknown as Record<string, unknown>,
          });

          return { stage: 'generation', route: 'rag' };
        }

        const requiresDiagram =
          state.requiresDiagram ??
          requiresQuestionDiagram({
            questionId,
            sub_branch: composition.sub_branch,
            chapter: composition.chapter,
            composition,
          });

        const modelRes = await deps.providers.generator.generateVerificationModel(
          {
            composition,
            requiresDiagram,
            ...(recentPublishedStems.length > 0 ? { recentPublishedStems } : {}),
          },
          {
            questionId,
            batchId,
            stage: 'stage2_code_model',
            costTracker: tracker,
          },
        );
        const snap = tracker.getSnapshot();
        const costDelta = Math.max(0, snap.estimatedCostUsd - costBefore);
        await deps.batchRepository.incrementCounters(batchId, { costUsd: costDelta });
        const cb = await evaluateAndTripBatchCircuitBreaker({
          batchId,
          batchRepository: deps.batchRepository,
          queues: deps.queues,
          options: deps.circuitBreakerOptions,
        });
        if (cb.tripped) {
          throw new BatchCircuitBreakerError(batchId, cb.batch.tripped_reason ?? 'tripped');
        }

        const nextState: PipelineJobState = {
          ...state,
          recentPublishedStems,
          requiresDiagram,
          modelSpec: modelRes.data,
          deadlineMs,
          costSnapshot: snap,
        };

        await enqueueStageJob(deps.queues.verification, {
          batchId,
          questionId,
          stage: 'verification',
          sub_branch: composition.sub_branch,
          question_type: composition.question_type,
          chapter: composition.chapter,
          repairAttempt: job.data.repairAttempt ?? 0,
          correlationId: job.data.correlationId,
          data: nextState as unknown as Record<string, unknown>,
        });

        return { stage: 'generation', route: composition.verification_route };
      } catch (err) {
        if (err instanceof BatchCircuitBreakerError) {
          throw new UnrecoverableError(err.message);
        }
        if (isTransientError(err)) {
          throw err;
        }
        const costDelta = Math.max(
          0,
          tracker.getSnapshot().estimatedCostUsd - costBefore,
        );
        return haltQuestionFailure({
          questionId,
          batchId,
          currentStatus: state.currentStatus ?? 'draft',
          failureStage: 'stage2_generation',
          repairAttempts: job.data.repairAttempt ?? 0,
          tracker,
          costDelta,
          error: err,
          deps,
        });
      }
    },

    async verification(job) {
      const { batchId, questionId } = job.data;
      const state = (job.data.data ?? {}) as PipelineJobState;
      const composition = state.composition;
      if (!composition) {
        throw new UnrecoverableError('verification stage missing IdeationComposition');
      }

      await assertBatchHealthy(batchId, deps.batchRepository);

      const deadlineMs = resolveQuestionDeadlineMs(state, deps);
      const tracker = hydrateCostTracker(questionId, state, deps, deadlineMs);
      const costBefore = tracker.getSnapshot().estimatedCostUsd;

      try {
        assertQuestionWithinDeadline({ questionId, stage: 'verification', deadlineMs });
        let verifiedDraft: QuestionDraft;
        let subjectGateLog: ValidationGateLog;

        if (composition.verification_route === 'sympy') {
          if (!state.modelSpec) {
            throw new UnrecoverableError('sympy verification missing modelSpec');
          }
          const res = await executeSympyModelVerificationAndWrapProse({
            composition,
            modelSpec: state.modelSpec,
            providers: deps.providers,
            costTracker: tracker,
            runSympySandbox: deps.sandboxExecutors?.runSympySandbox,
            sandboxOptions: deps.sandboxOptions,
          });
          verifiedDraft = res.draft;
          subjectGateLog = res.gateLog;
        } else if (composition.verification_route === 'rdkit') {
          if (!state.modelSpec) {
            throw new UnrecoverableError('rdkit verification missing modelSpec');
          }
          const res = await executeRdkitModelVerificationAndWrapProse({
            composition,
            modelSpec: state.modelSpec,
            providers: deps.providers,
            costTracker: tracker,
            runRdkitSandbox: deps.sandboxExecutors?.runRdkitSandbox,
            sandboxOptions: deps.sandboxOptions,
          });
          verifiedDraft = res.draft;
          subjectGateLog = res.gateLog;
        } else {
          if (!state.draft) {
            throw new UnrecoverableError('rag verification missing draft');
          }
          const res = await verifyRagDraftFacts({
            composition,
            draft: state.draft,
            providers: deps.providers,
            costTracker: tracker,
          });
          verifiedDraft = res.draft;
          subjectGateLog = res.gateLog;
        }

        const paragraphMismatch = getParagraphCorrectAnswerMismatch(verifiedDraft);
        if (paragraphMismatch) {
          throw new SympyVerificationError(paragraphMismatch, {
            failureStage: 'stage2_prose_consistency',
            errorType: 'DistractorEquivalenceError',
          });
        }

        const snap = tracker.getSnapshot();
        const costDelta = Math.max(0, snap.estimatedCostUsd - costBefore);

        await deps.questionStore.updateDraftSnapshot({
          questionId,
          draft: verifiedDraft,
          totalTokensUsed: snap.totalTokensUsed,
          estimatedCostUsd: snap.estimatedCostUsd,
        });
        await deps.questionStore.writeGateLog(subjectGateLog);

        await deps.batchRepository.incrementCounters(batchId, {
          generated: 1,
          costUsd: costDelta,
        });

        const cb = await evaluateAndTripBatchCircuitBreaker({
          batchId,
          batchRepository: deps.batchRepository,
          queues: deps.queues,
          options: deps.circuitBreakerOptions,
        });
        if (cb.tripped) {
          throw new BatchCircuitBreakerError(batchId, cb.batch.tripped_reason ?? 'tripped');
        }

        const diagramSpecs = deriveDiagramSpecsFromModel(
          composition,
          state.modelSpec,
          verifiedDraft,
          state,
        );

        const requiresDiagram =
          state.requiresDiagram ??
          requiresQuestionDiagram({
            questionId,
            sub_branch: composition.sub_branch,
            chapter: composition.chapter,
            composition,
            statement: verifiedDraft.statement,
            modelingNotes: state.modelSpec?.modeling_notes ?? null,
            atomicConcepts: verifiedDraft.atomic_concepts,
            apparatusOrObject: verifiedDraft.apparatus_or_object,
          });

        const nextState: PipelineJobState = {
          ...state,
          requiresDiagram,
          draft: verifiedDraft,
          diagramPrimitives: diagramSpecs.diagramPrimitives,
          rdkitSpec: diagramSpecs.rdkitSpec,
          gateLogs: mergeGateLogs(state.gateLogs ?? [], [subjectGateLog]),
          deadlineMs,
          costSnapshot: snap,
        };

        await enqueueStageJob(deps.queues.diagram, {
          batchId,
          questionId,
          stage: 'diagram',
          sub_branch: composition.sub_branch,
          question_type: verifiedDraft.question_type,
          chapter: verifiedDraft.chapter,
          repairAttempt: job.data.repairAttempt ?? 0,
          correlationId: job.data.correlationId,
          data: nextState as unknown as Record<string, unknown>,
        });

        return { stage: 'verification', route: composition.verification_route, passed: true };
      } catch (err) {
        if (err instanceof BatchCircuitBreakerError) {
          throw new UnrecoverableError(err.message);
        }
        if (isTransientError(err)) {
          throw err;
        }

        const snap = tracker.getSnapshot();
        const costDelta = Math.max(0, snap.estimatedCostUsd - costBefore);
        const currentRepairAttempt = job.data.repairAttempt ?? 0;

        if (
          !(err instanceof QuestionBudgetExceededError) &&
          !(err instanceof QuestionDeadlineExceededError) &&
          currentRepairAttempt < MAX_REPAIR_ATTEMPTS &&
          tracker.canAfford().allowed
        ) {
          await deps.batchRepository.incrementCounters(batchId, { costUsd: costDelta });
          const fallbackDraft =
            state.draft ??
            buildFallbackDraftForStage2Failure(
              composition,
              state.modelSpec,
              err instanceof Error ? err.message : 'Stage 2 verification failed',
            );

          const repairState: PipelineJobState = {
            ...state,
            draft: fallbackDraft,
            deadlineMs,
            costSnapshot: snap,
            repairFeedback: extractRepairFeedback(err),
          };

          await enqueueStageJob(deps.queues.repair, {
            batchId,
            questionId,
            stage: 'repair',
            sub_branch: composition.sub_branch,
            question_type: fallbackDraft.question_type,
            chapter: fallbackDraft.chapter,
            repairAttempt: currentRepairAttempt + 1,
            correlationId: job.data.correlationId,
            data: repairState as unknown as Record<string, unknown>,
          });

          return { stage: 'verification', routedToRepair: true };
        }

        return haltQuestionFailure({
          questionId,
          batchId,
          currentStatus: state.currentStatus ?? 'draft',
          failureStage: extractRepairFeedback(err).failureStage,
          repairAttempts: currentRepairAttempt,
          tracker,
          costDelta,
          error: err,
          deps,
        });
      }
    },

    async diagram(job) {
      const { batchId, questionId } = job.data;
      const state = (job.data.data ?? {}) as PipelineJobState;
      const composition = state.composition;
      const draft = state.draft;
      if (!composition || !draft) {
        throw new UnrecoverableError('diagram stage missing composition or draft');
      }

      await assertBatchHealthy(batchId, deps.batchRepository);

      const deadlineMs = resolveQuestionDeadlineMs(state, deps);
      const tracker = hydrateCostTracker(questionId, state, deps, deadlineMs);
      const costBefore = tracker.getSnapshot().estimatedCostUsd;

      try {
        assertQuestionWithinDeadline({ questionId, stage: 'diagram', deadlineMs });
        const requiresDiagram =
          state.requiresDiagram ??
          requiresQuestionDiagram({
            questionId,
            sub_branch: draft.sub_branch,
            chapter: draft.chapter,
            composition,
            statement: draft.statement,
            modelingNotes: state.modelSpec?.modeling_notes ?? null,
            atomicConcepts: draft.atomic_concepts,
            apparatusOrObject: draft.apparatus_or_object,
          });
        const stage3 = await runStage3ChecksForDraft({
          questionId,
          draft,
          requiresDiagram,
          diagramPrimitives: state.diagramPrimitives,
          rdkitSpec: state.rdkitSpec,
          modelSpec: state.modelSpec,
          costTracker: tracker,
          deps,
        });

        const snap = tracker.getSnapshot();
        const costDelta = Math.max(0, snap.estimatedCostUsd - costBefore);

        await deps.questionStore.updateDraftSnapshot({
          questionId,
          draft: stage3.draft,
          vlmVerified: stage3.vlmVerified,
          totalTokensUsed: snap.totalTokensUsed,
          estimatedCostUsd: snap.estimatedCostUsd,
        });

        await deps.batchRepository.incrementCounters(batchId, { costUsd: costDelta });
        const cb = await evaluateAndTripBatchCircuitBreaker({
          batchId,
          batchRepository: deps.batchRepository,
          queues: deps.queues,
          options: deps.circuitBreakerOptions,
        });
        if (cb.tripped) {
          throw new BatchCircuitBreakerError(batchId, cb.batch.tripped_reason ?? 'tripped');
        }

        const nextState: PipelineJobState = {
          ...state,
          requiresDiagram,
          diagramPrimitives: stage3.diagramPrimitives,
          draft: stage3.draft,
          vlmVerified: stage3.vlmVerified,
          gateLogs: stage3.gateLog
            ? mergeGateLogs(state.gateLogs ?? [], [stage3.gateLog])
            : (state.gateLogs ?? []),
          deadlineMs,
          costSnapshot: snap,
        };

        await enqueueStageJob(deps.queues.validation, {
          batchId,
          questionId,
          stage: 'validation',
          sub_branch: stage3.draft.sub_branch,
          question_type: stage3.draft.question_type,
          chapter: stage3.draft.chapter,
          repairAttempt: job.data.repairAttempt ?? 0,
          correlationId: job.data.correlationId,
          data: nextState as unknown as Record<string, unknown>,
        });

        return { stage: 'diagram', vlmVerified: stage3.vlmVerified };
      } catch (err) {
        if (err instanceof BatchCircuitBreakerError) {
          throw new UnrecoverableError(err.message);
        }
        if (isTransientError(err)) {
          throw err;
        }

        const snap = tracker.getSnapshot();
        const costDelta = Math.max(0, snap.estimatedCostUsd - costBefore);
        const currentRepairAttempt = job.data.repairAttempt ?? 0;
        const failureFeedback = extractRepairFeedback(err);
        const maxRepairAttemptsForFailure = isDuplicateSimilarityRejection(err)
          ? 0
          : failureFeedback.failureStage === 'stage4_similarity'
            ? 1
            : MAX_REPAIR_ATTEMPTS;

        if (
          !(err instanceof QuestionBudgetExceededError) &&
          !(err instanceof QuestionDeadlineExceededError) &&
          currentRepairAttempt < maxRepairAttemptsForFailure &&
          tracker.canAfford().allowed
        ) {
          await deps.batchRepository.incrementCounters(batchId, { costUsd: costDelta });
          const repairState: PipelineJobState = {
            ...state,
            ...(err instanceof VlmConsistencyGateError && err.diagramPrimitives
              ? {
                  diagramPrimitives:
                    err.diagramPrimitives as unknown as SympyDiagramPrimitivesSpec,
                }
              : {}),
            deadlineMs,
            costSnapshot: snap,
            repairFeedback: failureFeedback,
          };
          await enqueueStageJob(deps.queues.repair, {
            batchId,
            questionId,
            stage: 'repair',
            sub_branch: draft.sub_branch,
            question_type: draft.question_type,
            chapter: draft.chapter,
            repairAttempt: currentRepairAttempt + 1,
            correlationId: job.data.correlationId,
            data: repairState as unknown as Record<string, unknown>,
          });
          return { stage: 'diagram', routedToRepair: true };
        }

        return haltQuestionFailure({
          questionId,
          batchId,
          currentStatus: state.currentStatus ?? 'draft',
          failureStage: extractRepairFeedback(err).failureStage,
          repairAttempts: currentRepairAttempt,
          tracker,
          costDelta,
          error: err,
          deps,
        });
      }
    },

    async validation(job) {
      const { batchId, questionId } = job.data;
      const state = (job.data.data ?? {}) as PipelineJobState;
      const composition = state.composition;
      const draft = state.draft;
      if (!composition || !draft) {
        throw new UnrecoverableError('validation stage missing composition or draft');
      }

      await assertBatchHealthy(batchId, deps.batchRepository);

      const deadlineMs = resolveQuestionDeadlineMs(state, deps);
      const tracker = hydrateCostTracker(questionId, state, deps, deadlineMs);
      const costBefore = tracker.getSnapshot().estimatedCostUsd;
      const stage4Progress: Stage4ProgressAccumulator = { gateLogs: [] };

      try {
        assertQuestionWithinDeadline({ questionId, stage: 'validation', deadlineMs });
        const stage4 = await runStage4ChecksForDraft({
          questionId,
          draft,
          costTracker: tracker,
          deps,
          progressOut: stage4Progress,
        });

        const snap = tracker.getSnapshot();
        const costDelta = Math.max(0, snap.estimatedCostUsd - costBefore);
        await deps.batchRepository.incrementCounters(batchId, { costUsd: costDelta });

        const cb = await evaluateAndTripBatchCircuitBreaker({
          batchId,
          batchRepository: deps.batchRepository,
          queues: deps.queues,
          options: deps.circuitBreakerOptions,
        });
        if (cb.tripped) {
          throw new BatchCircuitBreakerError(batchId, cb.batch.tripped_reason ?? 'tripped');
        }

        const mergedLogs = mergeGateLogs(state.gateLogs ?? [], stage4.gateLogs);
        await markQuestionAutoValidated(
          buildPublishInput({
            questionId,
            batchId,
            currentStatus: state.currentStatus ?? 'draft',
            draft,
            gateLogs: mergedLogs,
            vlmVerified: state.vlmVerified ?? false,
            dualSolverResult: stage4.dualSolverResult,
            similarityResult: stage4.similarityResult,
            qualityResult: stage4.qualityResult,
            repairAttempts: job.data.repairAttempt ?? 0,
            totalTokensUsed: snap.totalTokensUsed,
            estimatedCostUsd: snap.estimatedCostUsd,
          }),
          deps.questionStore.publisherStore,
        );

        const nextState: PipelineJobState = {
          ...state,
          currentStatus: 'auto_validated',
          gateLogs: mergedLogs,
          dualSolverResult: stage4.dualSolverResult,
          similarityResult: stage4.similarityResult,
          qualityResult: stage4.qualityResult,
          deadlineMs,
          costSnapshot: snap,
        };

        await enqueueStageJob(deps.queues.publish, {
          batchId,
          questionId,
          stage: 'publish',
          sub_branch: draft.sub_branch,
          question_type: draft.question_type,
          chapter: draft.chapter,
          repairAttempt: job.data.repairAttempt ?? 0,
          correlationId: job.data.correlationId,
          data: nextState as unknown as Record<string, unknown>,
        });

        return { stage: 'validation', passed: true };
      } catch (err) {
        if (err instanceof BatchCircuitBreakerError) {
          throw new UnrecoverableError(err.message);
        }
        if (isTransientError(err)) {
          throw err;
        }

        const snap = tracker.getSnapshot();
        const costDelta = Math.max(0, snap.estimatedCostUsd - costBefore);
        const currentRepairAttempt = job.data.repairAttempt ?? 0;
        const failureFeedback = extractRepairFeedback(err);
        const maxRepairAttemptsForFailure = isDuplicateSimilarityRejection(err)
          ? 0
          : failureFeedback.failureStage === 'stage4_similarity'
            ? 1
            : MAX_REPAIR_ATTEMPTS;

        if (
          !(err instanceof QuestionBudgetExceededError) &&
          !(err instanceof QuestionDeadlineExceededError) &&
          currentRepairAttempt < maxRepairAttemptsForFailure &&
          tracker.canAfford().allowed
        ) {
          await deps.batchRepository.incrementCounters(batchId, { costUsd: costDelta });
          const repairState: PipelineJobState = {
            ...state,
            gateLogs: mergeGateLogs(state.gateLogs ?? [], stage4Progress.gateLogs),
            ...(stage4Progress.dualSolverResult
              ? { dualSolverResult: stage4Progress.dualSolverResult }
              : {}),
            ...(stage4Progress.similarityResult
              ? { similarityResult: stage4Progress.similarityResult }
              : {}),
            ...(stage4Progress.qualityResult
              ? { qualityResult: stage4Progress.qualityResult }
              : {}),
            deadlineMs,
            costSnapshot: snap,
            repairFeedback: failureFeedback,
          };
          await enqueueStageJob(deps.queues.repair, {
            batchId,
            questionId,
            stage: 'repair',
            sub_branch: draft.sub_branch,
            question_type: draft.question_type,
            chapter: draft.chapter,
            repairAttempt: currentRepairAttempt + 1,
            correlationId: job.data.correlationId,
            data: repairState as unknown as Record<string, unknown>,
          });
          return { stage: 'validation', routedToRepair: true };
        }

        return haltQuestionFailure({
          questionId,
          batchId,
          currentStatus: state.currentStatus ?? 'draft',
          failureStage: extractRepairFeedback(err).failureStage,
          repairAttempts: currentRepairAttempt,
          tracker,
          costDelta,
          error: err,
          deps,
        });
      }
    },

    async repair(job) {
      const { batchId, questionId } = job.data;
      const state = (job.data.data ?? {}) as PipelineJobState;
      const composition = state.composition;
      const draft = state.draft;
      if (!composition || !draft) {
        throw new UnrecoverableError('repair stage missing composition or draft');
      }

      await assertBatchHealthy(batchId, deps.batchRepository);

      const deadlineMs = resolveQuestionDeadlineMs(state, deps);
      const tracker = hydrateCostTracker(questionId, state, deps, deadlineMs);
      const costBefore = tracker.getSnapshot().estimatedCostUsd;
      const initialFailure = state.repairFeedback ?? {
        failureStage: 'stage4_validation',
        feedback: 'Validation gate failure triggered repair loop',
      };

      const hasSubjectGateLog = (state.gateLogs ?? []).some(
        (g) => g.gate_name === 'subject_verifier' && g.passed,
      );

      let latestVerificationArtifacts: {
        draft: QuestionDraft;
        vlmVerified: boolean;
        gateLogs: ValidationGateLog[];
        dualSolverResult: NonNullable<PipelineJobState['dualSolverResult']>;
        similarityResult: NonNullable<PipelineJobState['similarityResult']>;
        qualityResult: NonNullable<PipelineJobState['qualityResult']>;
      } | null = null;

      const isSympyDiagramBranch =
        composition.sub_branch === 'physics' ||
        composition.sub_branch === 'physical_chem' ||
        composition.sub_branch === 'math';
      const initialRequiresSympyDiagram =
        isSympyDiagramBranch &&
        (state.requiresDiagram === true ||
          requiresQuestionDiagram({
            questionId,
            sub_branch: composition.sub_branch,
            chapter: composition.chapter,
            composition,
            statement: draft.statement,
            modelingNotes: state.modelSpec?.modeling_notes ?? null,
            atomicConcepts: draft.atomic_concepts,
            apparatusOrObject: draft.apparatus_or_object,
          }) ||
          (typeof draft.diagram_source === 'string' && draft.diagram_source.trim().length > 0) ||
          isNonEmptyDiagramPrimitives(state.diagramPrimitives) ||
          isNonEmptyDiagramPrimitives(state.modelSpec?.diagram_primitives));

      try {
        const repairRes = await runRepairLoop({
          questionId,
          batchId,
          composition,
          initialDraft: draft,
          initialStatus: state.currentStatus ?? 'draft',
          initialFailure,
          originalModelSpec: state.modelSpec ?? null,
          initialDiagramPrimitives:
            (state.diagramPrimitives as Record<string, unknown> | null | undefined) ?? null,
          requiresDiagram: initialRequiresSympyDiagram,
          freezeVerifiedMathOnVlmRepair:
            hasSubjectGateLog && composition.verification_route === 'sympy',
          providers: deps.providers,
          costTracker: tracker,
          stateStore: deps.questionStore.repairStore,
          retireOnHalt: true,
          verifyCandidate: async ({
            draft: candidateDraft,
            previousDraft,
            failureStage,
            updatedVerificationSpec,
            updatedDiagramPrimitives,
            costTracker: iterTracker,
          }) => {
            let verifiedDraft = candidateDraft;
            let collectedLogs: ValidationGateLog[] = [...(state.gateLogs ?? [])];
            let candidateDiagramPrimitives = state.diagramPrimitives ?? null;
            const frozenVerifiedDraft = previousDraft ?? draft;
            const freezeSympyVlmDiagramRepair =
              hasSubjectGateLog &&
              failureStage === 'stage3_vlm_consistency' &&
              composition.verification_route === 'sympy' &&
              candidateDraft.verification_route === 'sympy';
            const diagramOnlyVlmRepair = isDiagramOnlyVlmRepair({
              failureStage,
              previousDraft,
              candidateDraft,
              updatedVerificationSpec,
            });

            if (freezeSympyVlmDiagramRepair) {
              // Preserve already SymPy-verified math/options/constants/verification_output;
              // take ONLY updatedVerificationSpec.diagram_primitives and skip full math/option re-verification.
              verifiedDraft = QuestionDraftSchema.parse({
                ...candidateDraft,
                options: frozenVerifiedDraft.options,
                correct_answer: frozenVerifiedDraft.correct_answer,
                numerical_tolerance: frozenVerifiedDraft.numerical_tolerance,
                declared_constants: frozenVerifiedDraft.declared_constants,
                verification_script: frozenVerifiedDraft.verification_script,
                verification_output: frozenVerifiedDraft.verification_output,
                distractors_verified: frozenVerifiedDraft.distractors_verified,
              });
              const repairedPrimitives =
                updatedVerificationSpec?.diagram_primitives ?? updatedDiagramPrimitives;
              if (
                initialRequiresSympyDiagram &&
                repairedPrimitives !== undefined &&
                !isNonEmptyDiagramPrimitives(repairedPrimitives)
              ) {
                throw new SympyVerificationError(
                  `stage4_repair cannot strip or empty diagram_primitives on a diagram-locked ${composition.sub_branch} question`,
                  {
                    failureStage: 'stage4_repair_diagram_policy',
                    errorType: 'ValidationError',
                  },
                );
              }
              if (isNonEmptyDiagramPrimitives(repairedPrimitives)) {
                candidateDiagramPrimitives =
                  repairedPrimitives as unknown as SympyDiagramPrimitivesSpec;
              }
            } else if (updatedVerificationSpec) {
              if (updatedVerificationSpec.verification_route === 'sympy') {
                if (
                  initialRequiresSympyDiagram &&
                  !isNonEmptyDiagramPrimitives(updatedVerificationSpec.diagram_primitives)
                ) {
                  throw new SympyVerificationError(
                    `stage4_repair cannot strip or empty diagram_primitives on a diagram-locked ${composition.sub_branch} question`,
                    {
                      failureStage: 'stage4_repair_diagram_policy',
                      errorType: 'ValidationError',
                    },
                  );
                }
                if (diagramOnlyVlmRepair) {
                  candidateDiagramPrimitives = isNonEmptyDiagramPrimitives(
                    updatedVerificationSpec.diagram_primitives,
                  )
                    ? (updatedVerificationSpec.diagram_primitives as unknown as SympyDiagramPrimitivesSpec)
                    : candidateDiagramPrimitives;
                } else {
                  const s2 = await executeSympyModelVerificationAndWrapProse({
                    composition,
                    modelSpec: updatedVerificationSpec,
                    providers: deps.providers,
                    costTracker: iterTracker,
                    runSympySandbox: deps.sandboxExecutors?.runSympySandbox,
                    sandboxOptions: deps.sandboxOptions,
                  });
                  verifiedDraft = s2.draft;
                  candidateDiagramPrimitives = isNonEmptyDiagramPrimitives(
                    updatedVerificationSpec.diagram_primitives,
                  )
                    ? (updatedVerificationSpec.diagram_primitives as unknown as SympyDiagramPrimitivesSpec)
                    : null;
                  collectedLogs = mergeGateLogs(collectedLogs, [s2.gateLog]);
                }
              } else {
                if (
                  state.modelSpec?.verification_route === 'rdkit' &&
                  state.modelSpec.rdkit_payload?.render_svg === true &&
                  updatedVerificationSpec.rdkit_payload?.render_svg === false
                ) {
                  throw new RdkitVerificationError(
                    'stage4_repair cannot flip rdkit_payload.render_svg to false when render_svg was originally true',
                    { failureStage: 'stage4_repair_diagram_policy', errorType: 'ValidationError' },
                  );
                }
                const s2 = await executeRdkitModelVerificationAndWrapProse({
                  composition,
                  modelSpec: updatedVerificationSpec,
                  providers: deps.providers,
                  costTracker: iterTracker,
                  runRdkitSandbox: deps.sandboxExecutors?.runRdkitSandbox,
                  sandboxOptions: deps.sandboxOptions,
                });
                verifiedDraft = s2.draft;
                collectedLogs = mergeGateLogs(collectedLogs, [s2.gateLog]);
              }
            } else if (!hasSubjectGateLog) {
              if (composition.verification_route === 'rag') {
                const ragRes = await verifyRagDraftFacts({
                  composition,
                  draft: verifiedDraft,
                  providers: deps.providers,
                  costTracker: iterTracker,
                });
                verifiedDraft = ragRes.draft;
                collectedLogs = mergeGateLogs(collectedLogs, [ragRes.gateLog]);
              } else if (composition.verification_route === 'sympy') {
                const executeSympy =
                  deps.sandboxExecutors?.runSympySandbox ?? runSympySandbox;
                const sbx = await executeSympy(
                  {
                    script: verifiedDraft.verification_script,
                    question_type: verifiedDraft.question_type,
                    sub_branch: verifiedDraft.sub_branch,
                    declared_constants: verifiedDraft.declared_constants,
                    numerical_tolerance: verifiedDraft.numerical_tolerance ?? null,
                    ...(isNonEmptyDiagramPrimitives(candidateDiagramPrimitives)
                      ? {
                          diagram_primitives:
                            candidateDiagramPrimitives as unknown as Record<string, unknown>,
                        }
                      : {}),
                  },
                  deps.sandboxOptions,
                );
                if (!sbx.ok) {
                  return {
                    passed: false,
                    failure: {
                      failureStage: 'stage2_sympy_sandbox',
                      feedback: sbx.error,
                      traceback: sbx.traceback || sbx.stderr,
                    },
                  };
                }
                const subjectLog = ValidationGateLogSchema.parse({
                  question_id: questionId,
                  gate_name: 'subject_verifier',
                  passed: true,
                  solver_a_assumptions: null,
                  solver_b_assumptions: null,
                  details: { route: 'sympy', repaired: true },
                });
                await deps.questionStore.writeGateLog(subjectLog);
                collectedLogs = mergeGateLogs(collectedLogs, [subjectLog]);
              } else if (composition.verification_route === 'rdkit') {
                const executeRdkit =
                  deps.sandboxExecutors?.runRdkitSandbox ?? runRdkitSandbox;
                const rdkitPayload = state.modelSpec?.rdkit_payload;
                const usesModelPayload = Boolean(
                  rdkitPayload &&
                  verifiedDraft.verification_script === state.modelSpec?.verification_script,
                );
                const rdkitInput: RdkitSandboxInput =
                  usesModelPayload && rdkitPayload
                    ? buildRdkitSandboxInputFromPayload(
                        verifiedDraft.question_type,
                        rdkitPayload,
                        MAX_RDKIT_CIP_RECURSIVE_ITERATIONS,
                      )
                    : {
                        script: verifiedDraft.verification_script,
                        question_type: verifiedDraft.question_type,
                        stem_only_svg: true,
                        max_recursive_iterations: MAX_RDKIT_CIP_RECURSIVE_ITERATIONS,
                        strict_cip: true,
                      };
                const sbx = await executeRdkit(rdkitInput, deps.sandboxOptions);
                if (!sbx.ok) {
                  return {
                    passed: false,
                    failure: {
                      failureStage: 'stage2_rdkit_sandbox',
                      feedback: sbx.error,
                      traceback: sbx.traceback || sbx.stderr,
                    },
                  };
                }
                assertRdkitSandboxResultValid(
                  rdkitInput,
                  sbx,
                  MAX_RDKIT_CIP_RECURSIVE_ITERATIONS,
                );
                const renderedSvg = resolveStemOnlyRdkitDiagramSvg(
                  usesModelPayload ? rdkitPayload : undefined,
                  sbx,
                );
                verifiedDraft = {
                  ...verifiedDraft,
                  diagram_source: renderedSvg,
                };
                const subjectLog = ValidationGateLogSchema.parse({
                  question_id: questionId,
                  gate_name: 'subject_verifier',
                  passed: true,
                  solver_a_assumptions: null,
                  solver_b_assumptions: null,
                  details: {
                    route: 'rdkit',
                    repaired: true,
                    cip_max_recursive_iterations: sbx.cip_max_recursive_iterations,
                    has_diagram_svg: Boolean(verifiedDraft.diagram_source),
                    container_name: sbx.containerName,
                  },
                });
                await deps.questionStore.writeGateLog(subjectLog);
                collectedLogs = mergeGateLogs(collectedLogs, [subjectLog]);
              }
            }

            const paragraphMismatch = getParagraphCorrectAnswerMismatch(verifiedDraft);
            if (paragraphMismatch) {
              return {
                passed: false,
                failure: {
                  failureStage: 'stage2_prose_consistency',
                  feedback: paragraphMismatch,
                },
              };
            }

            if (
              initialRequiresSympyDiagram &&
              !updatedVerificationSpec &&
              !(
                typeof verifiedDraft.diagram_source === 'string' &&
                verifiedDraft.diagram_source.trim().length > 0
              ) &&
              !isNonEmptyDiagramPrimitives(candidateDiagramPrimitives)
            ) {
              throw new SympyVerificationError(
                `stage4_repair cannot null out diagram_source on a diagram-locked ${composition.sub_branch} question`,
                {
                  failureStage: 'stage4_repair_diagram_policy',
                  errorType: 'ValidationError',
                },
              );
            }

            const modelSpecForStage3 = freezeSympyVlmDiagramRepair
              ? state.modelSpec
                ? {
                    ...state.modelSpec,
                    ...(candidateDiagramPrimitives
                      ? {
                          diagram_primitives: candidateDiagramPrimitives as unknown as Record<
                            string,
                            unknown
                          >,
                        }
                      : {}),
                  }
                : null
              : (updatedVerificationSpec ?? state.modelSpec);

            // Re-run Stage 3 Diagram & VLM check and full Stage 4 gates
            const s3 = await runStage3ChecksForDraft({
              questionId,
              draft: verifiedDraft,
              requiresDiagram: initialRequiresSympyDiagram,
              diagramPrimitives: candidateDiagramPrimitives,
              rdkitSpec: state.rdkitSpec,
              modelSpec: modelSpecForStage3,
              costTracker: iterTracker,
              deps,
            });
            verifiedDraft = s3.draft;
            const stage3VlmVerified = s3.vlmVerified;
            if (s3.gateLog) {
              collectedLogs = mergeGateLogs(collectedLogs, [s3.gateLog]);
            }

            const repairStage4Progress: Stage4ProgressAccumulator = { gateLogs: [] };
            let s4: Awaited<ReturnType<typeof runStage4ChecksForDraft>>;
            try {
              s4 = await runStage4ChecksForDraft({
                questionId,
                draft: verifiedDraft,
                costTracker: iterTracker,
                deps,
                progressOut: repairStage4Progress,
              });
            } finally {
              collectedLogs = mergeGateLogs(collectedLogs, repairStage4Progress.gateLogs);
            }

            latestVerificationArtifacts = {
              draft: verifiedDraft,
              vlmVerified: stage3VlmVerified,
              gateLogs: collectedLogs,
              dualSolverResult: s4.dualSolverResult,
              similarityResult: s4.similarityResult,
              qualityResult: s4.qualityResult,
            };

            return {
              passed: true,
              updatedDraft: verifiedDraft,
              gateLogs: collectedLogs,
            };
          },
        });

        const snap = tracker.getSnapshot();
        const costDelta = Math.max(0, snap.estimatedCostUsd - costBefore);

        if (!repairRes.repaired || !latestVerificationArtifacts) {
          await deps.batchRepository.incrementCounters(batchId, {
            failed: 1,
            costUsd: costDelta,
          });
          await evaluateAndTripBatchCircuitBreaker({
            batchId,
            batchRepository: deps.batchRepository,
            queues: deps.queues,
            options: deps.circuitBreakerOptions,
          });
          await deps.batchRepository.markBatchCompletedIfDone(batchId);

          const failMessage =
            repairRes.disagreement?.traceback ??
            repairRes.haltedReason ??
            'Repair loop failed';
          deps.onQuestionFailed?.({
            questionId,
            batchId,
            stage: repairRes.disagreement?.failure_stage ?? 'repair',
            error: failMessage,
          });

          return {
            stage: 'repair',
            repaired: false,
            haltedReason: repairRes.haltedReason,
          };
        }

        const artifacts = latestVerificationArtifacts as {
          draft: QuestionDraft;
          vlmVerified: boolean;
          gateLogs: ValidationGateLog[];
          dualSolverResult: NonNullable<PipelineJobState['dualSolverResult']>;
          similarityResult: NonNullable<PipelineJobState['similarityResult']>;
          qualityResult: NonNullable<PipelineJobState['qualityResult']>;
        };

        await deps.batchRepository.incrementCounters(batchId, {
          repaired: 1,
          costUsd: costDelta,
        });
        const cb = await evaluateAndTripBatchCircuitBreaker({
          batchId,
          batchRepository: deps.batchRepository,
          queues: deps.queues,
          options: deps.circuitBreakerOptions,
        });
        if (cb.tripped) {
          throw new BatchCircuitBreakerError(batchId, cb.batch.tripped_reason ?? 'tripped');
        }

        await markQuestionAutoValidated(
          buildPublishInput({
            questionId,
            batchId,
            currentStatus: repairRes.status,
            draft: artifacts.draft,
            gateLogs: artifacts.gateLogs,
            vlmVerified: artifacts.vlmVerified,
            dualSolverResult: artifacts.dualSolverResult,
            similarityResult: artifacts.similarityResult,
            qualityResult: artifacts.qualityResult,
            repairAttempts: repairRes.attemptsUsed,
            totalTokensUsed: snap.totalTokensUsed,
            estimatedCostUsd: snap.estimatedCostUsd,
          }),
          deps.questionStore.publisherStore,
        );

        const nextState: PipelineJobState = {
          ...state,
          currentStatus: 'auto_validated',
          draft: artifacts.draft,
          vlmVerified: artifacts.vlmVerified,
          gateLogs: artifacts.gateLogs,
          dualSolverResult: artifacts.dualSolverResult,
          similarityResult: artifacts.similarityResult,
          qualityResult: artifacts.qualityResult,
          deadlineMs,
          costSnapshot: snap,
        };

        await enqueueStageJob(deps.queues.publish, {
          batchId,
          questionId,
          stage: 'publish',
          sub_branch: artifacts.draft.sub_branch,
          question_type: artifacts.draft.question_type,
          chapter: artifacts.draft.chapter,
          repairAttempt: repairRes.attemptsUsed,
          correlationId: job.data.correlationId,
          data: nextState as unknown as Record<string, unknown>,
        });

        return {
          stage: 'repair',
          repaired: true,
          attemptsUsed: repairRes.attemptsUsed,
        };
      } catch (err) {
        if (err instanceof BatchCircuitBreakerError) {
          throw new UnrecoverableError(err.message);
        }
        // Repair loop already executes MAX_REPAIR_ATTEMPTS bounded retries; never let BullMQ
        // re-run a second full repair cycle from attempt=1 on unhandled/transient repair errors.
        const snap = tracker.getSnapshot();
        const costDelta = Math.max(0, snap.estimatedCostUsd - costBefore);
        return haltQuestionFailure({
          questionId,
          batchId,
          currentStatus: state.currentStatus ?? 'repairing',
          failureStage: 'repair',
          repairAttempts: job.data.repairAttempt ?? 0,
          tracker,
          costDelta,
          error: err,
          deps,
        });
      }
    },

    async publish(job) {
      const { batchId, questionId } = job.data;
      const state = (job.data.data ?? {}) as PipelineJobState;
      const draft = state.draft;
      if (
        !draft ||
        !state.dualSolverResult ||
        !state.similarityResult ||
        !state.qualityResult
      ) {
        throw new UnrecoverableError(
          'publish stage missing validated draft or Stage 4 gate metadata',
        );
      }

      await assertBatchHealthy(batchId, deps.batchRepository);

      const deadlineMs = resolveQuestionDeadlineMs(state, deps);
      // Never kill a question on deadline in Stage 5 publish after Dual-Solver already passed.
      const tracker = hydrateCostTracker(questionId, state, deps, deadlineMs);
      tracker.enableDeadlineBypass();
      const snap = tracker.getSnapshot();

      const publishRes = await publishValidatedQuestion(
        buildPublishInput({
          questionId,
          batchId,
          currentStatus: state.currentStatus ?? 'draft',
          draft,
          gateLogs: state.gateLogs ?? [],
          vlmVerified: state.vlmVerified ?? false,
          dualSolverResult: state.dualSolverResult,
          similarityResult: state.similarityResult,
          qualityResult: state.qualityResult,
          repairAttempts: job.data.repairAttempt ?? 0,
          totalTokensUsed: snap.totalTokensUsed,
          estimatedCostUsd: snap.estimatedCostUsd,
        }),
        deps.questionStore.publisherStore,
      );

      await deps.batchRepository.incrementCounters(batchId, {
        published: 1,
      });

      await evaluateAndTripBatchCircuitBreaker({
        batchId,
        batchRepository: deps.batchRepository,
        queues: deps.queues,
        options: deps.circuitBreakerOptions,
      });

      await deps.batchRepository.markBatchCompletedIfDone(batchId);
      deps.onQuestionPublished?.(publishRes);

      return publishRes;
    },
  };
}
