import type {
  FactCheckJudgeResult,
  IdeationComposition,
  NumericalTolerance,
  QuestionDraft,
  QuestionType,
  SolutionConsistencyGateResult,
  SolverAssumptionPayload,
  SubBranch,
  SyllabusQualityGateResult,
  VlmConsistencyVerdict,
} from '@jeelab/shared';
import type { RdkitMoleculeEntry } from '@jeelab/sandbox-orchestrator';
import type { LlmRole, QuestionCostTracker, TokenUsage } from './cost-tracker.js';

export class TransientLlmError extends Error {
  readonly retryable = true as const;
  readonly statusCode?: number;

  constructor(message: string, statusCode?: number, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'TransientLlmError';
    this.statusCode = statusCode;
  }
}

export class PermanentLlmError extends Error {
  readonly retryable = false as const;
  readonly statusCode?: number;

  constructor(message: string, statusCode?: number, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'PermanentLlmError';
    this.statusCode = statusCode;
  }
}

export interface LlmCallContext {
  questionId?: string;
  batchId?: string;
  stage?: string;
  costTracker?: QuestionCostTracker;
  estimatedTokens?: number;
}

export interface LlmResponseMetadata {
  model: string;
  role: LlmRole;
  stage: string;
  latencyMs: number;
  usage: TokenUsage;
  estimatedCostUsd: number;
}

export interface LlmResponse<T> {
  data: T;
  meta: LlmResponseMetadata;
}

/**
 * Code-first Stage 2 model returned before prose wrapping for SymPy or RDKit routes.
 */
export interface VerificationModelSpec {
  verification_route: 'sympy' | 'rdkit';
  question_type: QuestionType;
  sub_branch: SubBranch;
  chapter: string;
  verification_script: string;
  declared_constants: Record<string, number>;
  numerical_tolerance: NumericalTolerance | null;
  expected_sanity_checks: string[];
  correct_answer_preview: unknown;
  options_preview?: unknown;
  rdkit_payload?: {
    smiles?: string;
    stem_smiles?: string[];
    molecules?: Record<string, RdkitMoleculeEntry> | RdkitMoleculeEntry[];
    reaction_smarts?: string;
    steps?: Array<Record<string, unknown>>;
    options_smiles?: Record<string, string>;
    correct_answer_smiles?: string | string[];
    render_svg?: boolean;
  };
  diagram_primitives?: Record<string, unknown>;
  modeling_notes: string;
}

export interface GenerateModelInput {
  composition: IdeationComposition;
}

export interface WrapProseInput {
  composition: IdeationComposition;
  modelSpec: VerificationModelSpec;
  sandboxOutput: Record<string, unknown>;
  diagramSvg?: string | null;
}

export interface GenerateRagQuestionInput {
  composition: IdeationComposition;
}

export interface RepairDraftInput {
  composition: IdeationComposition;
  previousDraft: QuestionDraft;
  failureStage: string;
  feedback: string;
  traceback?: string | null;
  attempt: number;
}

export interface RepairedDraftPayload {
  draft: QuestionDraft;
  updatedVerificationSpec?: VerificationModelSpec;
  repairSummary: string;
}

export interface BlindSolveInput {
  questionId: string;
  statement: string;
  question_type: QuestionType;
  sub_branch: SubBranch;
  options: QuestionDraft['options'];
  declared_constants: Record<string, number>;
  numerical_tolerance?: NumericalTolerance | null;
  diagram_svg?: string | null;
}

export interface VlmVerifyInput {
  questionId: string;
  statement: string;
  sub_branch: SubBranch;
  options?: QuestionDraft['options'];
  diagramSvg: string;
  expectedLabels?: string[];
  stereocenters?: Record<string, string>;
}

export interface QualitySyllabusJudgeInput {
  questionId: string;
  draft: QuestionDraft;
}

export interface SolutionConsistencyInput {
  questionId: string;
  draft: QuestionDraft;
}

export interface InorganicFactCheckInput {
  questionId: string;
  composition: IdeationComposition;
  draft: QuestionDraft;
}

export interface EmbeddingResponse {
  embedding: number[];
  model: 'gemini-embedding-001';
  dimensions: 1536;
  meta: LlmResponseMetadata;
}

export interface GeneratorLlmProvider {
  readonly model: string;
  generateVerificationModel(
    input: GenerateModelInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<VerificationModelSpec>>;
  wrapVerifiedProblemProse(
    input: WrapProseInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<QuestionDraft>>;
  generateRagQuestion(
    input: GenerateRagQuestionInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<QuestionDraft>>;
  repairDraft(
    input: RepairDraftInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<RepairedDraftPayload>>;
}

export interface SolverLlmProvider {
  readonly solverId: 'solver_a' | 'solver_b';
  readonly model: string;
  solveBlind(
    input: BlindSolveInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<SolverAssumptionPayload>>;
}

export interface VlmLlmProvider {
  readonly model: string;
  verifyDiagramConsistency(
    input: VlmVerifyInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<VlmConsistencyVerdict>>;
}

export interface JudgeLlmProvider {
  readonly model: string;
  evaluateQualityAndSyllabus(
    input: QualitySyllabusJudgeInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<SyllabusQualityGateResult>>;
  checkSolutionConsistency(
    input: SolutionConsistencyInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<SolutionConsistencyGateResult>>;
  verifyInorganicFacts(
    input: InorganicFactCheckInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<FactCheckJudgeResult>>;
}

export interface EmbeddingProvider {
  readonly model: 'gemini-embedding-001';
  readonly dimensions: 1536;
  embedText(text: string, ctx?: LlmCallContext): Promise<EmbeddingResponse>;
}

export interface PipelineProviders {
  generator: GeneratorLlmProvider;
  solverA: SolverLlmProvider;
  solverB: SolverLlmProvider;
  vlm: VlmLlmProvider;
  judge: JudgeLlmProvider;
  embedder: EmbeddingProvider;
}
