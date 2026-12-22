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
  deadlineMs?: number;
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

export interface GenerateModelInput extends TargetAnswerLayout {
  composition: IdeationComposition;
  recentPublishedStems?: readonly string[];
  requiresDiagram?: boolean;
}

export const ANSWER_OPTION_KEYS = ['A', 'B', 'C', 'D'] as const;
export type AnswerOptionKey = (typeof ANSWER_OPTION_KEYS)[number];

/**
 * JEE Advanced `multi_correct` cardinality weights (sum = 100):
 * - 10% size 1 (4 combinations)
 * - 50% size 2 (6 combinations)
 * - 40% size 3 (4 combinations)
 * All four correct is never rolled: with no false option nothing tests a misconception.
 * Sampling uniformly within each cardinality yields identical 57.5% marginal
 * inclusion probability for every key in `['A', 'B', 'C', 'D']` with zero 'A' bias.
 */
export const MULTI_CORRECT_CARDINALITY_WEIGHTS = [
  { size: 1 as const, weight: 10 },
  { size: 2 as const, weight: 50 },
  { size: 3 as const, weight: 40 },
] as const;

export const MULTI_CORRECT_SUBSETS_BY_SIZE: Record<
  1 | 2 | 3,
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
};

export const MULTI_CORRECT_KEY_COMBINATIONS: readonly (readonly AnswerOptionKey[])[] = [
  ...MULTI_CORRECT_SUBSETS_BY_SIZE[1],
  ...MULTI_CORRECT_SUBSETS_BY_SIZE[2],
  ...MULTI_CORRECT_SUBSETS_BY_SIZE[3],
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
  let chosenSize: 1 | 2 | 3 = 2;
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

/** True when a sandbox-locked multi_correct layout leaves no false option. */
export function isAllOptionsCorrectLayout(layout: TargetAnswerLayout | null): boolean {
  return layout?.targetCorrectKeys?.length === ANSWER_OPTION_KEYS.length;
}

export const ALL_OPTIONS_CORRECT_MESSAGE =
  'multi_correct verification model marks every option correct; make at least one option a false misconception-driven distractor in options_preview, RESULT["options"] / options_smiles, and the correct answer list';

/** Fewest single-choice sub-questions for which one shared answer letter is a giveaway. */
export const MIN_REPEATED_ANSWER_LETTERS = 3;

/** True when 3 or more single-choice answers in one paragraph all use the same letter. */
export function haveRepeatedAnswerLetter(keys: readonly string[]): boolean {
  return keys.length >= MIN_REPEATED_ANSWER_LETTERS && new Set(keys).size === 1;
}

const SINGLE_KEY_SET = new Set<string>(ANSWER_OPTION_KEYS);
const DEFAULT_PARAGRAPH_SUB_IDS = ['q1', 'q2', 'q3'] as const;

/**
 * Rolls an unbiased uniform target answer layout before prose wrapping or RAG synthesis:
 * - `single_choice` / `match_list`: uniform from `['A', 'B', 'C', 'D']`
 * - `multi_correct`: weighted cardinality (10% size 1, 50% size 2, 40% size 3),
 *   uniform across all combinations of that size from `['A', 'B', 'C', 'D']`
 * - `paragraph`: uniform `targetCorrectKey` from `['A', 'B', 'C', 'D']` per single-choice sub-question,
 *   re-lettering the last one when 3 or more would otherwise all share a letter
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

      if (haveRepeatedAnswerLetter(Object.values(targetSubQuestionKeys))) {
        const subIds = Object.keys(targetSubQuestionKeys);
        const lastId = subIds[subIds.length - 1]!;
        const otherKeys = ANSWER_OPTION_KEYS.filter(
          (key) => key !== targetSubQuestionKeys[lastId],
        );
        targetSubQuestionKeys[lastId] = otherKeys[pickIndex(otherKeys.length)]!;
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
  requiresDiagram?: boolean;
}

export interface GenerateRagQuestionInput extends TargetAnswerLayout {
  composition: IdeationComposition;
  recentPublishedStems?: readonly string[];
}

export interface RepairDraftInput {
  composition: IdeationComposition;
  previousDraft: QuestionDraft;
  failureStage: string;
  feedback: string;
  traceback?: string | null;
  attempt: number;
  originalModelSpec?: VerificationModelSpec | null;
  requiresDiagram?: boolean;
}

export interface SynthesizeDiagramPrimitivesInput {
  composition?: IdeationComposition | null;
  draft: QuestionDraft;
  modelSpec?: VerificationModelSpec | null;
}

export interface RepairDiagramPrimitivesInput {
  draft: QuestionDraft;
  modelSpec?: Pick<VerificationModelSpec, 'modeling_notes' | 'diagram_primitives'> | null;
  previousPrimitives?: Record<string, unknown> | null;
  feedback: string;
  issues?: readonly string[] | null;
  attempt: number;
}

export interface DiagramPrimitivesPayload {
  width?: number;
  height?: number;
  viewBox?: string | [number, number, number, number];
  title?: string;
  background?: string;
  primitives: Array<Record<string, unknown>>;
}

export interface VerifiedOptionKeyMap {
  readonly options?: Record<string, unknown>;
  readonly correct_keys?: string[] | Record<string, string | string[] | number>;
  readonly isSandboxVerified: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function formatVerifiedOptionValue(value: unknown): unknown {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (isPlainRecord(value)) {
    if (typeof value.expr === 'string' && value.expr.trim().length > 0) {
      return value.expr;
    }
    if (typeof value.str === 'string' && value.str.trim().length > 0) {
      return value.str;
    }
    if (typeof value.latex === 'string' && value.latex.trim().length > 0) {
      return value.latex;
    }
    if (typeof value.canonical_smiles === 'string' && value.canonical_smiles.trim().length > 0) {
      return value.canonical_smiles;
    }
  }
  return value;
}

function formatVerifiedOptionsMap(rawOptions: Record<string, unknown>): Record<string, unknown> {
  if ('left' in rawOptions && 'right' in rawOptions) {
    const out: Record<string, unknown> = {};
    if (isPlainRecord(rawOptions.left)) {
      out.left = Object.fromEntries(
        Object.entries(rawOptions.left).map(([k, v]) => [k, formatVerifiedOptionValue(v)]),
      );
    }
    if (isPlainRecord(rawOptions.right)) {
      out.right = Object.fromEntries(
        Object.entries(rawOptions.right).map(([k, v]) => [k, formatVerifiedOptionValue(v)]),
      );
    }
    return out;
  }
  return Object.fromEntries(
    Object.entries(rawOptions).map(([k, v]) => [k, formatVerifiedOptionValue(v)]),
  );
}

function resolveRdkitVerifiedCorrectKeys(
  rdkitPayload: VerificationModelSpec['rdkit_payload'],
  optionsValidation: Record<string, unknown> | null,
): string[] | undefined {
  if (!rdkitPayload?.correct_answer_smiles) {
    return undefined;
  }
  const targets = Array.isArray(rdkitPayload.correct_answer_smiles)
    ? rdkitPayload.correct_answer_smiles
    : [rdkitPayload.correct_answer_smiles];
  const targetSet = new Set(targets.map((s) => s.trim()).filter((s) => s.length > 0));
  if (targetSet.size === 0) {
    return undefined;
  }

  const matchedKeys: string[] = [];
  if (optionsValidation && isPlainRecord(optionsValidation.options)) {
    const analyzed = optionsValidation.options;
    // Match against raw options_smiles strings first, and canonical_smiles if direct canonical match exists
    for (const [key, summary] of Object.entries(analyzed)) {
      const rawSmi = rdkitPayload.options_smiles?.[key]?.trim();
      const canonSmi =
        isPlainRecord(summary) && typeof summary.canonical_smiles === 'string'
          ? summary.canonical_smiles.trim()
          : undefined;
      if ((rawSmi && targetSet.has(rawSmi)) || (canonSmi && targetSet.has(canonSmi))) {
        if (!matchedKeys.includes(key)) {
          matchedKeys.push(key);
        }
      }
    }
    if (matchedKeys.length > 0) {
      return matchedKeys;
    }
  }

  return undefined;
}

/**
 * Extracts the exact verified `options` key-to-value map and `correct_keys`
 * from SymPy/RDKit `sandboxOutput` or `verification_output` (falling back to
 * `modelSpec` option previews only when `sandboxOutput` omits `options`), so
 * `stage2_prose_wrap` and `stage4_repair` lock option letters 1-to-1.
 */
export function extractVerifiedOptionKeyMap(params: {
  questionType?: QuestionType;
  sandboxOutput?: Record<string, unknown> | null;
  verificationOutput?: Record<string, unknown> | null;
  modelSpec?: VerificationModelSpec | null;
}): VerifiedOptionKeyMap | null {
  if (params.questionType === 'numerical') {
    return null;
  }
  const vo = params.sandboxOutput ?? params.verificationOutput ?? null;
  const spec = params.modelSpec ?? null;

  let optionsMap: Record<string, unknown> | undefined;
  let correctKeys: string[] | Record<string, string | string[] | number> | undefined;
  let hasSandboxOptions = false;
  let hasSandboxCorrectKeys = false;

  if (vo && isPlainRecord(vo.options) && Object.keys(vo.options).length > 0) {
    optionsMap = formatVerifiedOptionsMap(vo.options);
    hasSandboxOptions = true;
  } else if (
    vo &&
    isPlainRecord(vo.options_validation) &&
    isPlainRecord(vo.options_validation.options) &&
    Object.keys(vo.options_validation.options).length > 0
  ) {
    const combined: Record<string, unknown> = {};
    for (const [key, summary] of Object.entries(vo.options_validation.options)) {
      combined[key] =
        spec?.rdkit_payload?.options_smiles?.[key] ?? formatVerifiedOptionValue(summary);
    }
    optionsMap = combined;
    hasSandboxOptions = true;
  } else if (
    spec?.options_preview &&
    isPlainRecord(spec.options_preview) &&
    !('sub_questions' in spec.options_preview) &&
    Object.keys(spec.options_preview).length > 0
  ) {
    optionsMap = formatVerifiedOptionsMap(spec.options_preview);
  } else if (
    spec?.rdkit_payload?.options_smiles &&
    Object.keys(spec.rdkit_payload.options_smiles).length > 0
  ) {
    optionsMap = { ...spec.rdkit_payload.options_smiles };
  }

  if (vo && Array.isArray(vo.correct_keys)) {
    const keys = vo.correct_keys
      .map((k) => String(k).trim())
      .filter((k) => k.length > 0);
    if (keys.length > 0) {
      correctKeys = keys;
      hasSandboxCorrectKeys = true;
    }
  } else if (vo && isPlainRecord(vo.correct_keys) && Object.keys(vo.correct_keys).length > 0) {
    correctKeys = Object.fromEntries(
      Object.entries(vo.correct_keys).map(([k, v]) => [
        k.trim(),
        Array.isArray(v)
          ? v.map((item) => String(item).trim()).filter((item) => item.length > 0)
          : typeof v === 'number' && Number.isFinite(v)
            ? v
            : String(v).trim(),
      ]),
    );
    hasSandboxCorrectKeys = true;
  } else if (vo && isPlainRecord(vo.options_validation) && spec?.rdkit_payload) {
    const matched = resolveRdkitVerifiedCorrectKeys(
      spec.rdkit_payload,
      vo.options_validation,
    );
    if (matched && matched.length > 0) {
      correctKeys = matched;
      hasSandboxCorrectKeys = true;
    }
  }

  if (!optionsMap && !correctKeys) {
    return null;
  }

  return {
    ...(optionsMap ? { options: optionsMap } : {}),
    ...(correctKeys ? { correct_keys: correctKeys } : {}),
    isSandboxVerified: hasSandboxOptions || hasSandboxCorrectKeys,
  };
}

/**
 * Derives a locked `TargetAnswerLayout` directly from sandbox-verified
 * `correct_keys` when available so downstream prose wrapping never contradicts
 * `verification_output` with a mismatched randomly rolled key.
 */
export function deriveTargetLayoutFromOptionKeyMap(
  questionType: QuestionType,
  optionKeyMap: VerifiedOptionKeyMap | null | undefined,
): TargetAnswerLayout | null {
  if (!optionKeyMap?.isSandboxVerified || !optionKeyMap.correct_keys) {
    return null;
  }

  if (questionType === 'paragraph') {
    if (Array.isArray(optionKeyMap.correct_keys)) {
      return null;
    }
    const targetSubQuestionKeys: Record<string, AnswerOptionKey> = {};
    for (const [subId, rawVal] of Object.entries(optionKeyMap.correct_keys)) {
      const trimmedId = subId.trim();
      if (!trimmedId || typeof rawVal !== 'string') {
        continue;
      }
      const trimmedKey = rawVal.trim();
      if (SINGLE_KEY_SET.has(trimmedKey)) {
        targetSubQuestionKeys[trimmedId] = trimmedKey as AnswerOptionKey;
      }
    }
    return Object.keys(targetSubQuestionKeys).length > 0
      ? { targetSubQuestionKeys }
      : null;
  }

  if (!Array.isArray(optionKeyMap.correct_keys)) {
    return null;
  }
  const validKeys = optionKeyMap.correct_keys.filter((k): k is AnswerOptionKey =>
    SINGLE_KEY_SET.has(k),
  );
  if (validKeys.length === 0) {
    return null;
  }

  if (questionType === 'single_choice' || questionType === 'match_list') {
    return { targetCorrectKey: validKeys[0]! };
  }
  if (questionType === 'multi_correct') {
    return { targetCorrectKeys: validKeys };
  }
  return null;
}

/**
 * For `question_type === 'paragraph'`, validates that `draft.correct_answer`
 * strictly matches `draft.verification_output.correct_keys` when present as a
 * non-empty map. Returns a descriptive error string on mismatch, or `null`.
 */
export function getParagraphCorrectAnswerMismatch(
  draft: Pick<QuestionDraft, 'question_type' | 'correct_answer' | 'verification_output'>,
): string | null {
  if (draft.question_type !== 'paragraph') {
    return null;
  }
  const vo = draft.verification_output;
  if (!isPlainRecord(vo) || !isPlainRecord(vo.correct_keys)) {
    return null;
  }
  const expectedMap = vo.correct_keys;
  const expectedKeys = Object.keys(expectedMap);
  if (expectedKeys.length === 0) {
    return null;
  }
  if (!isPlainRecord(draft.correct_answer)) {
    return `Paragraph draft correct_answer (${JSON.stringify(draft.correct_answer)}) must be an object matching verification_output.correct_keys (${JSON.stringify(expectedMap)})`;
  }

  const actualMap = draft.correct_answer;
  const actualKeys = Object.keys(actualMap);
  if (
    actualKeys.length !== expectedKeys.length ||
    !expectedKeys.every((k) => Object.prototype.hasOwnProperty.call(actualMap, k))
  ) {
    return `Paragraph draft correct_answer keys (${JSON.stringify([...actualKeys].sort())}) mismatch verification_output.correct_keys (${JSON.stringify([...expectedKeys].sort())})`;
  }

  for (const subId of expectedKeys) {
    const expectedVal = expectedMap[subId];
    const actualVal = actualMap[subId];
    if (Array.isArray(expectedVal)) {
      const expArr = expectedVal.map((v) => String(v).trim()).sort();
      const actArr = Array.isArray(actualVal)
        ? actualVal.map((v) => String(v).trim()).sort()
        : null;
      if (
        !actArr ||
        actArr.length !== expArr.length ||
        !expArr.every((v, idx) => v === actArr[idx])
      ) {
        return `Paragraph draft correct_answer[${JSON.stringify(subId)}] (${JSON.stringify(actualVal)}) mismatches verification_output.correct_keys[${JSON.stringify(subId)}] (${JSON.stringify(expectedVal)})`;
      }
      continue;
    }
    if (typeof expectedVal === 'number' && Number.isFinite(expectedVal)) {
      if (typeof actualVal !== 'number' || Math.abs(actualVal - expectedVal) > 1e-6) {
        return `Paragraph draft correct_answer[${JSON.stringify(subId)}] (${JSON.stringify(actualVal)}) mismatches verification_output.correct_keys[${JSON.stringify(subId)}] (${JSON.stringify(expectedVal)})`;
      }
      continue;
    }
    const expStr = String(expectedVal ?? '').trim();
    const actStr = typeof actualVal === 'string' ? actualVal.trim() : String(actualVal ?? '').trim();
    if (actStr !== expStr) {
      return `Paragraph draft correct_answer[${JSON.stringify(subId)}] (${JSON.stringify(actualVal)}) mismatches verification_output.correct_keys[${JSON.stringify(subId)}] (${JSON.stringify(expectedVal)})`;
    }
  }

  return null;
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
  synthesizeDiagramPrimitives?(
    input: SynthesizeDiagramPrimitivesInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<DiagramPrimitivesPayload>>;
  repairDiagramPrimitives?(
    input: RepairDiagramPrimitivesInput,
    ctx?: LlmCallContext,
  ): Promise<LlmResponse<DiagramPrimitivesPayload>>;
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
