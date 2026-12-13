import {
  MAX_REPAIR_ATTEMPTS,
  QuestionDraftSchema,
  ValidationGateLogSchema,
  type IdeationComposition,
  type QuestionCostBudget,
  type QuestionDraft,
  type QuestionStatus,
  type SolverAgreementType,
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
import {
  enqueueStageJob,
  isTransientError,
  type PipelineQueueMap,
} from '../config/queues.js';
import {
  DEFAULT_PER_QUESTION_MAX_COST_USD,
  DEFAULT_PER_QUESTION_MAX_TOKENS,
  QuestionBudgetExceededError,
  QuestionCostTracker,
} from '../llm/cost-tracker.js';
import {
  rollTargetAnswerLayout,
  type PipelineProviders,
  type VerificationModelSpec,
} from '../llm/provider.js';
import {
  sampleIdeationComposition,
  type IdeationDataSource,
  type SqlQueryable,
} from '../stage1/atomic-concept-sampler.js';
import { verifyRagDraftFacts } from '../stage2/rag-fact-worker.js';
import {
  MAX_RDKIT_CIP_RECURSIVE_ITERATIONS,
  assertRdkitSandboxResultValid,
  buildRdkitSandboxInputFromPayload,
  executeRdkitModelVerificationAndWrapProse,
  extractDesignatedStemSmiles,
  resolveStemOnlyRdkitDiagramSvg,
} from '../stage2/rdkit-worker.js';
import { executeSympyModelVerificationAndWrapProse } from '../stage2/sympy-worker.js';
import type {
  RdkitDiagramSpec,
  SympyDiagramPrimitivesSpec,
} from '../stage3/diagram-synthesizer.js';
import {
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
  repairFeedback?: RepairFeedback;
  currentStatus?: QuestionStatus;
  seed?: number;
}

export interface PipelineJobHandlersDeps {
  queues: PipelineQueueMap;
  providers: PipelineProviders;
  ideationDataSource: IdeationDataSource;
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
           status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'draft')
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

function hydrateCostTracker(
  questionId: string,
  state: PipelineJobState,
  deps: PipelineJobHandlersDeps,
): QuestionCostTracker {
  if (state.costSnapshot) {
    return QuestionCostTracker.fromSnapshot(state.costSnapshot);
  }
  return new QuestionCostTracker({
    questionId,
    maxTokens: deps.perQuestionMaxTokens ?? DEFAULT_PER_QUESTION_MAX_TOKENS,
    maxCostUsd: deps.perQuestionMaxCostUsd ?? DEFAULT_PER_QUESTION_MAX_COST_USD,
  });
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
    modelSpec?.diagram_primitives &&
    Array.isArray((modelSpec.diagram_primitives as Record<string, unknown>).primitives)
  ) {
    diagramPrimitives = modelSpec.diagram_primitives as unknown as SympyDiagramPrimitivesSpec;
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
  diagramPrimitives?: SympyDiagramPrimitivesSpec | null;
  rdkitSpec?: RdkitDiagramSpec | null;
  costTracker: QuestionCostTracker;
  deps: PipelineJobHandlersDeps;
}): Promise<{
  draft: QuestionDraft;
  vlmVerified: boolean;
  gateLog: ValidationGateLog | null;
}> {
  const stage3Res = await executeStage3DiagramAndVlm({
    questionId: params.questionId,
    draft: params.draft,
    providers: params.deps.providers,
    diagramPrimitives: params.diagramPrimitives,
    rdkitSpec: params.rdkitSpec,
    costTracker: params.costTracker,
    gateLogWriter: params.deps.questionStore,
    runSympySandbox: params.deps.sandboxExecutors?.runSympySandbox,
    runRdkitSandbox: params.deps.sandboxExecutors?.runRdkitSandbox,
  });

  assertVlmGatePassed(stage3Res.vlmGate);

  return {
    draft: stage3Res.draft,
    vlmVerified: stage3Res.vlmVerified,
    gateLog: stage3Res.vlmGate.gateLog,
  };
}

async function runStage4ChecksForDraft(params: {
  questionId: string;
  draft: QuestionDraft;
  costTracker: QuestionCostTracker;
  deps: PipelineJobHandlersDeps;
}) {
  const { questionId, draft, costTracker, deps } = params;

  const structuralOut = await validateQuestionStructure({
    questionId,
    draft,
    gateLogWriter: deps.questionStore,
  });
  assertStructuralValidationPassed(structuralOut);

  const dualSolverOut = await runDualSolverGate({
    questionId,
    draft,
    providers: deps.providers,
    costTracker,
    runSympySandbox: deps.sandboxExecutors?.runSympySandbox,
    sandboxOptions: deps.sandboxOptions,
    gateLogWriter: deps.questionStore,
  });
  assertDualSolverGatePassed(dualSolverOut);

  const similarityOut = await runSimilarityGate({
    questionId,
    draft,
    dataSource: deps.similarityDataSource,
    providers: deps.providers,
    costTracker,
    gateLogWriter: deps.questionStore,
  });
  assertSimilarityGatePassed(similarityOut);

  const qualityOut = await runSyllabusQualityGate({
    questionId,
    draft,
    providers: deps.providers,
    costTracker,
    gateLogWriter: deps.questionStore,
    minQualityScore: deps.minQualityScore,
  });
  assertSyllabusQualityPassed(qualityOut);

  const consistencyOut = await runSolutionConsistencyGate({
    questionId,
    draft,
    providers: deps.providers,
    costTracker,
    gateLogWriter: deps.questionStore,
  });
  assertSolutionConsistencyPassed(consistencyOut);

  const stage4Logs: ValidationGateLog[] = [
    ...(structuralOut.gateLog ? [structuralOut.gateLog] : []),
    dualSolverOut.gateLog,
    similarityOut.gateLog,
    similarityOut.duplicateGateLog,
    qualityOut.gateLog,
    qualityOut.qualityGateLog,
    consistencyOut.gateLog,
  ];

  return {
    gateLogs: stage4Logs,
    dualSolverResult: {
      solverAModel: dualSolverOut.solver_a_model,
      solverBModel: dualSolverOut.solver_b_model,
      solverAgreementType: dualSolverOut.agreement_type!,
      isRankDecider: dualSolverOut.is_rank_decider,
    },
    similarityResult: {
      pyqSimilarityScore: similarityOut.pyq_similarity_score,
      duplicateSimilarityScore: similarityOut.duplicate_similarity_score,
      embedding: [...similarityOut.embedding],
    },
    qualityResult: {
      qualityScore: qualityOut.quality_score,
      syllabusVerified: qualityOut.syllabus_verified,
    },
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

      const composition = await sampleIdeationComposition(
        {
          batchId,
          questionId,
          sub_branch,
          question_type,
          chapter,
          seed: typeof state.seed === 'number' ? state.seed : undefined,
        },
        deps.ideationDataSource,
        { trackBlueprintUsage: true },
      );

      await deps.questionStore.ensureDraftQuestion({
        questionId,
        batchId,
        composition,
      });

      const nextState: PipelineJobState = {
        ...state,
        composition,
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

      const tracker = hydrateCostTracker(questionId, state, deps);
      const costBefore = tracker.getSnapshot().estimatedCostUsd;

      try {
        if (composition.verification_route === 'rag') {
          const answerLayout = rollTargetAnswerLayout({
            questionType: composition.question_type,
          });
          const genRes = await deps.providers.generator.generateRagQuestion(
            {
              composition,
              ...answerLayout,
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
            draft: genRes.data,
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

        const modelRes = await deps.providers.generator.generateVerificationModel(
          { composition },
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
          modelSpec: modelRes.data,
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

      const tracker = hydrateCostTracker(questionId, state, deps);
      const costBefore = tracker.getSnapshot().estimatedCostUsd;

      try {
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

        const nextState: PipelineJobState = {
          ...state,
          draft: verifiedDraft,
          diagramPrimitives: diagramSpecs.diagramPrimitives,
          rdkitSpec: diagramSpecs.rdkitSpec,
          gateLogs: mergeGateLogs(state.gateLogs ?? [], [subjectGateLog]),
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

      const tracker = hydrateCostTracker(questionId, state, deps);
      const costBefore = tracker.getSnapshot().estimatedCostUsd;

      try {
        const stage3 = await runStage3ChecksForDraft({
          questionId,
          draft,
          diagramPrimitives: state.diagramPrimitives,
          rdkitSpec: state.rdkitSpec,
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
          draft: stage3.draft,
          vlmVerified: stage3.vlmVerified,
          gateLogs: stage3.gateLog
            ? mergeGateLogs(state.gateLogs ?? [], [stage3.gateLog])
            : (state.gateLogs ?? []),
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

        if (
          !(err instanceof QuestionBudgetExceededError) &&
          currentRepairAttempt < MAX_REPAIR_ATTEMPTS &&
          tracker.canAfford().allowed
        ) {
          await deps.batchRepository.incrementCounters(batchId, { costUsd: costDelta });
          const repairState: PipelineJobState = {
            ...state,
            costSnapshot: snap,
            repairFeedback: extractRepairFeedback(err),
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

      const tracker = hydrateCostTracker(questionId, state, deps);
      const costBefore = tracker.getSnapshot().estimatedCostUsd;

      try {
        const stage4 = await runStage4ChecksForDraft({
          questionId,
          draft,
          costTracker: tracker,
          deps,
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

        if (
          !(err instanceof QuestionBudgetExceededError) &&
          currentRepairAttempt < MAX_REPAIR_ATTEMPTS &&
          tracker.canAfford().allowed
        ) {
          await deps.batchRepository.incrementCounters(batchId, { costUsd: costDelta });
          const repairState: PipelineJobState = {
            ...state,
            costSnapshot: snap,
            repairFeedback: extractRepairFeedback(err),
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

      const tracker = hydrateCostTracker(questionId, state, deps);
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

      try {
        const repairRes = await runRepairLoop({
          questionId,
          batchId,
          composition,
          initialDraft: draft,
          initialStatus: state.currentStatus ?? 'draft',
          initialFailure,
          providers: deps.providers,
          costTracker: tracker,
          stateStore: deps.questionStore.repairStore,
          retireOnHalt: true,
          verifyCandidate: async ({
            draft: candidateDraft,
            updatedVerificationSpec,
            costTracker: iterTracker,
          }) => {
            let verifiedDraft = candidateDraft;
            let collectedLogs: ValidationGateLog[] = [...(state.gateLogs ?? [])];

            // Re-run Stage 2 verification if spec was updated or subject_verifier hasn't passed yet
            if (updatedVerificationSpec) {
              if (updatedVerificationSpec.verification_route === 'sympy') {
                const s2 = await executeSympyModelVerificationAndWrapProse({
                  composition,
                  modelSpec: updatedVerificationSpec,
                  providers: deps.providers,
                  costTracker: iterTracker,
                  runSympySandbox: deps.sandboxExecutors?.runSympySandbox,
                  sandboxOptions: deps.sandboxOptions,
                });
                verifiedDraft = s2.draft;
                collectedLogs = mergeGateLogs(collectedLogs, [s2.gateLog]);
              } else {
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

            // Re-run Stage 3 Diagram & VLM check
            const s3 = await runStage3ChecksForDraft({
              questionId,
              draft: verifiedDraft,
              diagramPrimitives: state.diagramPrimitives,
              rdkitSpec: state.rdkitSpec,
              costTracker: iterTracker,
              deps,
            });
            verifiedDraft = s3.draft;
            if (s3.gateLog) {
              collectedLogs = mergeGateLogs(collectedLogs, [s3.gateLog]);
            }

            // Re-run Stage 4 all 5 gates
            const s4 = await runStage4ChecksForDraft({
              questionId,
              draft: verifiedDraft,
              costTracker: iterTracker,
              deps,
            });
            collectedLogs = mergeGateLogs(collectedLogs, s4.gateLogs);

            latestVerificationArtifacts = {
              draft: verifiedDraft,
              vlmVerified: s3.vlmVerified,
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
        if (isTransientError(err)) {
          throw err;
        }
        throw new UnrecoverableError(
          err instanceof Error ? err.message : 'Repair handler failed',
        );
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

      const tracker = hydrateCostTracker(questionId, state, deps);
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
