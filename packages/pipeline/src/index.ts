export {
  loadPipelineEnv,
  requireGeminiApiKey,
  requireVertexConfig,
  type OptionalVertexAiConfig,
  type PipelineEnv,
  type VertexAiConfig,
  type VertexConfigEnvInput,
} from './config/env.js';

export {
  DEFAULT_JOB_MAX_ATTEMPTS,
  DEFAULT_MAX_BACKOFF_DELAY_MS,
  DEFAULT_QUEUE_CONCURRENCY,
  DEFAULT_TRANSIENT_BACKOFF_DELAY_MS,
  PIPELINE_QUEUE_NAMES,
  QUEUE_NAMES,
  TRANSIENT_HTTP_STATUS_CODES,
  buildBullmqConnectionOptions,
  buildDeterministicJobId,
  closePipelineQueues,
  computeExponentialBackoffMs,
  createDefaultJobOptions,
  createPipelineQueues,
  createRedisConnection,
  enqueueBatchStageJobs,
  enqueueStageJob,
  isTransientError,
  type CreatePipelineQueuesOptions,
  type DeterministicJobIdParams,
  type PipelineQueueMap,
  type PipelineQueueName,
} from './config/queues.js';

export {
  createPipelineWorkers,
  wrapTransientAwareHandler,
  type CreatePipelineWorkersOptions,
  type PipelineStageHandler,
  type PipelineStageHandlers,
  type PipelineWorkerMap,
  type PipelineWorkerPool,
} from './workers/bullmq-workers.js';

export {
  createInMemoryPipelineQuestionStore,
  createPipelineJobHandlers,
  createPostgresPipelineQuestionStore,
  type PipelineJobHandlersDeps,
  type PipelineJobState,
  type PipelineQuestionStore,
} from './workers/job-handlers.js';

export {
  DEFAULT_PER_QUESTION_MAX_COST_USD,
  DEFAULT_PER_QUESTION_MAX_TOKENS,
  GEMINI_MODEL_PRICING_USD_PER_1M,
  QuestionBudgetExceededError,
  QuestionCostTracker,
  calculateTokenCostUsd,
  resolveModelPricing,
  type BudgetBreachReason,
  type CostLedgerEntry,
  type LlmRole,
  type ModelPricingRates,
  type QuestionCostTrackerOptions,
  type TokenUsage,
} from './llm/cost-tracker.js';

export {
  ANSWER_OPTION_KEYS,
  MULTI_CORRECT_CARDINALITY_WEIGHTS,
  MULTI_CORRECT_KEY_COMBINATIONS,
  MULTI_CORRECT_SUBSETS_BY_SIZE,
  PermanentLlmError,
  TransientLlmError,
  rollTargetAnswerLayout,
  type AnswerOptionKey,
  type BlindSolveInput,
  type EmbeddingProvider,
  type EmbeddingResponse,
  type GenerateModelInput,
  type GenerateRagQuestionInput,
  type GeneratorLlmProvider,
  type InorganicFactCheckInput,
  type JudgeLlmProvider,
  type LlmCallContext,
  type LlmResponse,
  type LlmResponseMetadata,
  type PipelineProviders,
  type QualitySyllabusJudgeInput,
  type RepairDraftInput,
  type RepairedDraftPayload,
  type SolutionConsistencyInput,
  type SolverLlmProvider,
  type TargetAnswerLayout,
  type VerificationModelSpec,
  type VlmLlmProvider,
  type VlmVerifyInput,
  type WrapProseInput,
} from './llm/provider.js';

export {
  createGeminiProviders,
  repairInvalidJsonEscapes,
  supportsCustomTemperature,
  type CreateGeminiProvidersOptions,
  type GeminiModelsConfig,
  type GoogleGenAIClientLike,
  type GoogleGenAIModelsLike,
} from './llm/gemini-provider.js';

export {
  createDeterministicEmbedding,
  createMockProviders,
  type MockProvidersOverrides,
} from './llm/mock-providers.js';

export {
  IdeationSamplingError,
  SUBJECT_COMPOSITION_RULES,
  createInMemoryIdeationDataSource,
  createPostgresIdeationDataSource,
  sampleIdeationComposition,
  type IdeationDataSource,
  type InMemoryIdeationPool,
  type SampleIdeationOptions,
  type SqlQueryable,
  type SubjectCompositionRule,
} from './stage1/atomic-concept-sampler.js';

export {
  SubjectRoutingError,
  assertCompositionRouteConsistency,
  resolveVerificationRoute,
  routeAndExecuteStage2,
  type Stage2GateLogWriter,
  type Stage2RouterInput,
  type Stage2WorkerResult,
} from './stage2/subject-router.js';

export {
  SympyVerificationError,
  executeSympyModelVerificationAndWrapProse,
  normalizeSympyOptionsForSandbox,
  runSympyWorker,
  type SympyWorkerInput,
  type SympyWorkerResult,
} from './stage2/sympy-worker.js';

export {
  MAX_RDKIT_CIP_RECURSIVE_ITERATIONS,
  RdkitVerificationError,
  executeRdkitModelVerificationAndWrapProse,
  runRdkitWorker,
  type RdkitWorkerInput,
  type RdkitWorkerResult,
} from './stage2/rdkit-worker.js';

export {
  RagFactCheckError,
  runRagFactWorker,
  verifyRagDraftFacts,
  type RagFactWorkerInput,
  type RagFactWorkerResult,
} from './stage2/rag-fact-worker.js';

export {
  DiagramSynthesisError,
  assertCleanStandaloneSvg,
  synthesizeDiagram,
  type DiagramGeneratorKind,
  type RdkitDiagramSpec,
  type SympyDiagramPrimitivesSpec,
  type SynthesizeDiagramInput,
  type SynthesizeDiagramResult,
} from './stage3/diagram-synthesizer.js';

export {
  VlmConsistencyGateError,
  assertVlmGatePassed,
  createInMemoryGateLogWriter,
  createPostgresGateLogWriter,
  executeStage3DiagramAndVlm,
  runVlmConsistencyGate,
  type Stage3RunInput,
  type Stage3RunResult,
  type ValidationGateLogWriter,
  type VlmGateInput,
  type VlmGateResult,
} from './stage3/vlm-consistency-gate.js';

export {
  AntiWrongPhysicsError,
  DualSolverGateError,
  assertDualSolverGatePassed,
  runDualSolverGate,
  solverMatchesStage2Answer,
  validateAntiWrongPhysicsPayload,
  type AmbiguityCheckContext,
  type AmbiguityCheckVerdict,
  type AntiWrongPhysicsViolation,
  type AntiWrongPhysicsViolationCode,
  type DualSolverGateInput,
  type DualSolverGateOutput,
} from './stage4/dual-solver-gate.js';

export {
  StructuralValidationError,
  assertStructuralValidationPassed,
  checkBalancedLatex,
  normalizeDraftLatex,
  normalizeLatexDelimiters,
  validateQuestionStructure,
  type LatexBalanceCheckResult,
  type StructuralValidationInput,
  type StructuralValidationOutput,
} from './stage4/structural-validator.js';

export {
  DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD,
  SimilarityGateError,
  assertSimilarityGatePassed,
  buildQuestionEmbeddingText,
  cosineSimilarity,
  createInMemorySimilarityDataSource,
  createPostgresSimilarityDataSource,
  runSimilarityGate,
  stripJeeStructuralBoilerplate,
  type InMemorySimilarityPool,
  type SimilarQuestionMatch,
  type SimilarityDataSource,
  type SimilarityGateInput,
  type SimilarityGateOutput,
} from './stage4/similarity-gate.js';

export {
  DEFAULT_MIN_QUALITY_SCORE,
  SyllabusQualityGateError,
  assertSyllabusQualityPassed,
  runSyllabusQualityGate,
  type SyllabusQualityGateInput,
  type SyllabusQualityGateOutput,
} from './stage4/syllabus-quality-gate.js';

export {
  SolutionConsistencyGateError,
  assertSolutionConsistencyPassed,
  runSolutionConsistencyGate,
  type SolutionConsistencyGateInput,
  type SolutionConsistencyGateOutput,
} from './stage4/solution-consistency-gate.js';

export {
  createInMemoryRepairStateStore,
  createPostgresRepairStateStore,
  extractRepairFeedback,
  runRepairLoop,
  type RepairFeedback,
  type RepairHaltReason,
  type RepairLoopResult,
  type RepairStateStore,
  type RepairStatusTransitionRecord,
  type RepairVerificationContext,
  type RepairVerificationResult,
  type RepairVerifierFn,
  type RunRepairLoopInput,
} from './stage4/repair-loop.js';

export {
  PublishValidationError,
  createInMemoryPublisherStore,
  createPostgresPublisherStore,
  markQuestionAutoValidated,
  publishValidatedQuestion,
  type PgPoolLike,
  type PublishQuestionInput,
  type PublishQuestionResult,
  type PublishTransitionRecord,
  type PublisherStore,
} from './stage5/publisher.js';

export {
  BatchCircuitBreakerError,
  DEFAULT_MIN_SAMPLES_FOR_FAILURE_RATE,
  assertBatchHealthy,
  createInMemoryBatchRepository,
  createPostgresBatchRepository,
  evaluateAndTripBatchCircuitBreaker,
  evaluateBatchThresholds,
  pauseRemainingBatchJobs,
  type BatchBreachType,
  type BatchCircuitBreakerOptions,
  type BatchCounterDelta,
  type BatchRepository,
  type BatchThresholdEvaluation,
  type CircuitBreakerEvaluationResult,
  type CreateBatchInput,
  type PauseRemainingJobsResult,
} from './stage5/batch-circuit-breaker.js';

export {
  createInMemoryInventoryDataSource,
  createPostgresInventoryDataSource,
  formatInventoryKey,
  planInventoryReplenishment,
  runInventoryCronTick,
  startInventoryCronDaemon,
  type CronDaemonHandle,
  type CronDaemonOptions,
  type CronTickOptions,
  type CronTickResult,
  type InventoryDataSource,
  type InventoryDeficitItem,
  type InventoryTarget,
} from './stage5/cron-scheduler.js';
