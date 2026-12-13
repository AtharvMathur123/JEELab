import { randomInt } from 'node:crypto';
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

export const ANSWER_OPTION_KEYS = ['A', 'B', 'C', 'D'] as const;
export type AnswerOptionKey = (typeof ANSWER_OPTION_KEYS)[number];

/**
 * JEE Advanced `multi_correct` cardinality weights (sum = 100):
 * - 10% size 1 (4 combinations)
 * - 45% size 2 (6 combinations)
 * - 35% size 3 (4 combinations)
 * - 10% size 4 (1 combination)
 * Sampling uniformly within each cardinality yields identical 61.25% marginal
 * inclusion probability for every key in `['A', 'B', 'C', 'D']` with zero 'A' bias.
 */
export const MULTI_CORRECT_CARDINALITY_WEIGHTS = [
  { size: 1 as const, weight: 10 },
  { size: 2 as const, weight: 45 },
  { size: 3 as const, weight: 35 },
  { size: 4 as const, weight: 10 },
] as const;

export const MULTI_CORRECT_SUBSETS_BY_SIZE: Record<
  1 | 2 | 3 | 4,
  readonly (readonly AnswerOptionKey[])[]
> = {
  1: [['A'], ['B'], ['C'], ['D']],
  2: [
    ['A', 'B'],
    ['A', 'C'],
    ['A', 'D'],
    ['B', 'C'],
    ['B', 'D'],
    ['C', 'D'],
  ],
  3: [
    ['A', 'B', 'C'],
    ['A', 'B', 'D'],
    ['A', 'C', 'D'],
    ['B', 'C', 'D'],
  ],
  4: [['A', 'B', 'C', 'D']],
};

export const MULTI_CORRECT_KEY_COMBINATIONS: readonly (readonly AnswerOptionKey[])[] = [
  ...MULTI_CORRECT_SUBSETS_BY_SIZE[1],
  ...MULTI_CORRECT_SUBSETS_BY_SIZE[2],
  ...MULTI_CORRECT_SUBSETS_BY_SIZE[3],
  ...MULTI_CORRECT_SUBSETS_BY_SIZE[4],
];

const TOTAL_CARDINALITY_WEIGHT = MULTI_CORRECT_CARDINALITY_WEIGHTS.reduce(
  (sum, entry) => sum + entry.weight,
  0,
);

function pickWeightedMultiCorrectSubset(
  pickIndex: (exclusiveMax: number) => number,
): readonly AnswerOptionKey[] {
  const weightRoll = pickIndex(TOTAL_CARDINALITY_WEIGHT);
  let cumulative = 0;
  let chosenSize: 1 | 2 | 3 | 4 = 2;
  for (const bucket of MULTI_CORRECT_CARDINALITY_WEIGHTS) {
    cumulative += bucket.weight;
    if (weightRoll < cumulative) {
      chosenSize = bucket.size;
      break;
    }
  }
  const candidates = MULTI_CORRECT_SUBSETS_BY_SIZE[chosenSize];
  return candidates[pickIndex(candidates.length)]!;
}

export interface TargetAnswerLayout {
  targetCorrectKey?: AnswerOptionKey;
  targetCorrectKeys?: AnswerOptionKey[];
  targetSubQuestionKeys?: Record<string, AnswerOptionKey>;
}

const SINGLE_KEY_SET = new Set<string>(ANSWER_OPTION_KEYS);
const DEFAULT_PARAGRAPH_SUB_IDS = ['q1', 'q2', 'q3'] as const;

/**
 * Rolls an unbiased uniform target answer layout before prose wrapping or RAG synthesis:
 * - `single_choice` / `match_list`: uniform from `['A', 'B', 'C', 'D']`
 * - `multi_correct`: weighted cardinality (10% size 1, 45% size 2, 35% size 3, 10% size 4),
 *   uniform across all combinations of that size from `['A', 'B', 'C', 'D']`
 * - `paragraph`: uniform `targetCorrectKey` from `['A', 'B', 'C', 'D']` per single-choice sub-question
 * - `numerical`: `{}` (no option keys)
 */
export function rollTargetAnswerLayout(params: {
  questionType: QuestionType;
  modelSpec?: Pick<VerificationModelSpec, 'options_preview' | 'correct_answer_preview'>;
  randomIndex?: (exclusiveMax: number) => number;
}): TargetAnswerLayout {
  const pickIndex =
    params.randomIndex ?? ((exclusiveMax: number) => randomInt(0, exclusiveMax));
  const rollSingleKey = (): AnswerOptionKey =>
    ANSWER_OPTION_KEYS[pickIndex(ANSWER_OPTION_KEYS.length)]!;

  switch (params.questionType) {
    case 'single_choice':
    case 'match_list':
      return {
        targetCorrectKey: rollSingleKey(),
      };

    case 'multi_correct': {
      const subset = pickWeightedMultiCorrectSubset(pickIndex);
      return {
        targetCorrectKeys: [...subset],
      };
    }

    case 'paragraph': {
      const targetSubQuestionKeys: Record<string, AnswerOptionKey> = {};
      const optionsPreview = params.modelSpec?.options_preview;

      if (
        optionsPreview &&
        typeof optionsPreview === 'object' &&
        !Array.isArray(optionsPreview) &&
        Array.isArray((optionsPreview as Record<string, unknown>).sub_questions)
      ) {
        const subQuestions = (optionsPreview as Record<string, unknown>)
          .sub_questions as Array<Record<string, unknown>>;
        for (let idx = 0; idx < subQuestions.length; idx += 1) {
          const sub = subQuestions[idx];
          if (!sub || typeof sub !== 'object') {
            continue;
          }
          const subType = sub.question_type;
          if (subType === undefined || subType === 'single_choice') {
            const subId =
              typeof sub.id === 'string' && sub.id.trim().length > 0
                ? sub.id.trim()
                : `q${idx + 1}`;
            targetSubQuestionKeys[subId] = rollSingleKey();
          }
        }
      } else if (
        params.modelSpec?.correct_answer_preview &&
        typeof params.modelSpec.correct_answer_preview === 'object' &&
        !Array.isArray(params.modelSpec.correct_answer_preview)
      ) {
        const previewEntries = Object.entries(
          params.modelSpec.correct_answer_preview as Record<string, unknown>,
        );
        for (const [subId, val] of previewEntries) {
          if (typeof val === 'string' && SINGLE_KEY_SET.has(val.trim())) {
            targetSubQuestionKeys[subId] = rollSingleKey();
          }
        }
      }

      if (Object.keys(targetSubQuestionKeys).length === 0) {
        for (const subId of DEFAULT_PARAGRAPH_SUB_IDS) {
          targetSubQuestionKeys[subId] = rollSingleKey();
        }
      }

      return { targetSubQuestionKeys };
    }

    case 'numerical':
    default:
      return {};
  }
}

export interface WrapProseInput extends TargetAnswerLayout {
  composition: IdeationComposition;
  modelSpec: VerificationModelSpec;
  sandboxOutput: Record<string, unknown>;
  diagramSvg?: string | null;
}

export interface GenerateRagQuestionInput extends TargetAnswerLayout {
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
