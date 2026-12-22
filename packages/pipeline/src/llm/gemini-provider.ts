import { GoogleGenAI, type ContentListUnion } from '@google/genai';
import { Resvg } from '@resvg/resvg-js';
import { z } from 'zod';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  FactCheckJudgeResultSchema,
  NumericalToleranceSchema,
  QuestionDraftSchema,
  QuestionTypeSchema,
  SolutionConsistencyGateResultSchema,
  SolverAssumptionPayloadSchema,
  SubBranchSchema,
  SyllabusQualityGateResultSchema,
  VlmConsistencyVerdictSchema,
  type QuestionDraft,
  type QuestionType,
  type SubBranch,
} from '@jeelab/shared';
import { RdkitMoleculeEntrySchema } from '@jeelab/sandbox-orchestrator';
import {
  loadPipelineEnv,
  requireGeminiApiKey,
  requireVertexConfig,
  type PipelineEnv,
} from '../config/env.js';
import { isTransientError } from '../config/queues.js';
import {
  QuestionBudgetExceededError,
  QuestionDeadlineExceededError,
  calculateTokenCostUsd,
  type LlmRole,
  type TokenUsage,
} from './cost-tracker.js';
import {
  PermanentLlmError,
  TransientLlmError,
  deriveTargetLayoutFromOptionKeyMap,
  extractVerifiedOptionKeyMap,
  rollTargetAnswerLayout,
  type BlindSolveInput,
  type DiagramPrimitivesPayload,
  type EmbeddingProvider,
  type EmbeddingResponse,
  type GenerateModelInput,
  type GenerateRagQuestionInput,
  type GeneratorLlmProvider,
  type InorganicFactCheckInput,
  type JudgeLlmProvider,
  type LlmCallContext,
  type LlmResponse,
  type PipelineProviders,
  type QualitySyllabusJudgeInput,
  type RepairDiagramPrimitivesInput,
  type RepairDraftInput,
  type RepairedDraftPayload,
  type SolutionConsistencyInput,
  type SolverLlmProvider,
  type SynthesizeDiagramPrimitivesInput,
  type TargetAnswerLayout,
  type VerificationModelSpec,
  type VerifiedOptionKeyMap,
  type VlmLlmProvider,
  type VlmVerifyInput,
  type WrapProseInput,
} from './provider.js';
import {
  QUALITY_JUDGE_RUBRIC,
  buildChemistryDepthInstructions,
  buildQualityJudgePayload,
} from './quality-rubric.js';
import {
  PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT,
  PLOT_2D_PRIMITIVES_CONTRACT,
  isMathGraphEligibleChapter,
  isNonEmptyDiagramPrimitives,
  isPhysicalChemGraphEligibleChapter,
  requiresQuestionDiagram,
} from '../stage3/diagram-synthesizer.js';
import { VLM_CRITIQUE_FAIL_CRITERIA } from '../stage3/vlm-consistency-gate.js';

export interface GoogleGenAIModelsLike {
  generateContent(params: {
    model: string;
    contents: ContentListUnion;
    config?: Record<string, unknown>;
  }): Promise<{
    text?: string;
    candidates?: Array<{
      finishReason?: string;
      finishMessage?: string;
      content?: {
        parts?: Array<{
          text?: string;
          functionCall?: unknown;
        }>;
      };
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      thoughtsTokenCount?: number;
      toolUsePromptTokenCount?: number;
      cachedContentTokenCount?: number;
      totalTokenCount?: number;
      trafficType?: string;
    };
  }>;
  embedContent(params: {
    model: string;
    contents: ContentListUnion;
    config?: {
      outputDimensionality?: number;
      taskType?: string;
    };
  }): Promise<{
    embeddings?: Array<{
      values?: number[];
      statistics?: {
        tokenCount?: number;
      };
    }>;
  }>;
}

export interface GoogleGenAIClientLike {
  models: GoogleGenAIModelsLike;
}

export interface GeminiModelsConfig {
  generator: string;
  solverA: string;
  solverB: string;
  vlm: string;
  judge: string;
  light: string;
  embedder: typeof EMBEDDING_MODEL;
}

export { QuestionDeadlineExceededError };

export const VERTEX_FLEX_PAYGO_HEADERS = {
  'X-Vertex-AI-LLM-Request-Type': 'shared',
  'X-Vertex-AI-LLM-Shared-Request-Type': 'flex',
} as const;

export const VERTEX_FLEX_PAYGO_TIMEOUT_MS = 300_000;

export const VERTEX_FLEX_PAYGO_HTTP_OPTIONS = {
  headers: VERTEX_FLEX_PAYGO_HEADERS,
  timeout: VERTEX_FLEX_PAYGO_TIMEOUT_MS,
} as const;

export const FLEX_RETRY_MAX_ATTEMPTS = 6;
export const FLEX_RETRY_BACKOFF_SCHEDULE_MS = [
  3_000, 6_000, 12_000, 24_000, 45_000, 60_000,
] as const;

/**
 * Computes capped jittered exponential backoff delay (`3s, 6s, 12s, 24s, 45s, 60s`, +/- 20% jitter)
 * for Vertex Flex PayGo 429 / 5xx / timeout retries.
 */
export function computeFlexRetryDelayMs(
  attemptNumber: number,
  randomFn: () => number = Math.random,
): number {
  const index = Math.min(
    Math.max(0, attemptNumber - 1),
    FLEX_RETRY_BACKOFF_SCHEDULE_MS.length - 1,
  );
  const baseMs = FLEX_RETRY_BACKOFF_SCHEDULE_MS[index]!;
  const jitterFactor = 0.8 + randomFn() * 0.4;
  return Math.max(0, Math.round(baseMs * jitterFactor));
}

export function assertVertexFlexLocation(location: string): void {
  if (location !== 'global') {
    throw new PermanentLlmError(
      `VERTEX_FLEX_PAYGO requires GOOGLE_CLOUD_LOCATION="global" (received "${location}")`,
    );
  }
}

export interface CreateGeminiProvidersOptions {
  apiKey?: string;
  vertexai?: boolean;
  project?: string;
  location?: string;
  vertexFlexPaygo?: boolean;
  fallbackToStandardOnFlexFailure?: boolean;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
  env?: PipelineEnv;
  client?: GoogleGenAIClientLike;
  flexClient?: GoogleGenAIClientLike;
  models?: Partial<GeminiModelsConfig>;
  requireDistinctSolverModels?: boolean;
  randomIndex?: (exclusiveMax: number) => number;
}

function nullToUndefined(value: unknown): unknown {
  return value === null ? undefined : value;
}

const VerificationModelSpecSchema: z.ZodType<VerificationModelSpec> = z
  .object({
    verification_route: z.enum(['sympy', 'rdkit']),
    question_type: QuestionTypeSchema,
    sub_branch: SubBranchSchema,
    chapter: z.string().trim().min(1),
    verification_script: z.string().trim().min(1),
    declared_constants: z.record(z.string(), z.number().finite()),
    numerical_tolerance: NumericalToleranceSchema.nullable(),
    expected_sanity_checks: z.array(z.string().trim().min(1)),
    correct_answer_preview: z.unknown(),
    options_preview: z.preprocess(nullToUndefined, z.unknown().optional()),
    rdkit_payload: z.preprocess(
      nullToUndefined,
      z
        .object({
          smiles: z.string().optional(),
          stem_smiles: z.array(z.string().trim().min(1)).optional(),
          molecules: z
            .union([
              z.record(z.string(), RdkitMoleculeEntrySchema),
              z.array(RdkitMoleculeEntrySchema),
            ])
            .optional(),
          reaction_smarts: z.string().optional(),
          steps: z.array(z.record(z.string(), z.unknown())).optional(),
          options_smiles: z.record(z.string(), z.string()).optional(),
          correct_answer_smiles: z.union([z.string(), z.array(z.string())]).optional(),
          render_svg: z.boolean().optional(),
        })
        .optional(),
    ),
    diagram_primitives: z.preprocess(
      nullToUndefined,
      z.record(z.string(), z.unknown()).optional(),
    ),
    modeling_notes: z.string().trim().min(1),
  })
  .superRefine((spec, ctx) => {
    if (
      spec.verification_route === 'sympy' &&
      (spec.question_type === 'single_choice' ||
        spec.question_type === 'multi_correct' ||
        spec.question_type === 'match_list')
    ) {
      if (spec.options_preview === undefined || spec.options_preview === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['options_preview'],
          message: `SymPy ${spec.question_type} VerificationModelSpec requires non-null options_preview`,
        });
      }
    }
  });

const DiagramPrimitivesPayloadSchema: z.ZodType<DiagramPrimitivesPayload> = z.object({
  width: z.number().finite().positive().optional(),
  height: z.number().finite().positive().optional(),
  viewBox: z
    .union([z.string().trim().min(1), z.tuple([z.number(), z.number(), z.number(), z.number()])])
    .optional(),
  title: z.string().trim().optional(),
  background: z.string().trim().optional(),
  primitives: z.array(z.record(z.string(), z.unknown())).min(1),
});

const RepairedDraftPayloadSchema: z.ZodType<RepairedDraftPayload> = z.object({
  draft: QuestionDraftSchema,
  updatedVerificationSpec: z.preprocess(
    nullToUndefined,
    VerificationModelSpecSchema.optional(),
  ),
  repairSummary: z.string().trim().min(1),
});

export function createRepairPayloadSchemaWithFallbackDifficulty(
  fallbackDifficulty: QuestionDraft['difficulty'],
  frozenSympyOriginalSpec?: VerificationModelSpec | null,
): z.ZodType<RepairedDraftPayload> {
  return z.preprocess((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return raw;
    }
    const rec = { ...(raw as Record<string, unknown>) };
    if (rec.draft && typeof rec.draft === 'object' && !Array.isArray(rec.draft)) {
      const draftRec = { ...(rec.draft as Record<string, unknown>) };
      const diff = draftRec.difficulty;
      if (diff === null || diff === undefined || diff === '') {
        draftRec.difficulty = fallbackDifficulty;
      }
      rec.draft = draftRec;
    }
    if (
      frozenSympyOriginalSpec &&
      rec.updatedVerificationSpec &&
      typeof rec.updatedVerificationSpec === 'object' &&
      !Array.isArray(rec.updatedVerificationSpec)
    ) {
      const specRec = rec.updatedVerificationSpec as Record<string, unknown>;
      rec.updatedVerificationSpec = {
        ...frozenSympyOriginalSpec,
        diagram_primitives: specRec.diagram_primitives,
      };
    }
    return rec;
  }, RepairedDraftPayloadSchema);
}

function extractUsage(rawMeta?: {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
  trafficType?: string;
}): TokenUsage {
  const inputTokens =
    (rawMeta?.promptTokenCount ?? 0) + (rawMeta?.toolUsePromptTokenCount ?? 0);
  const outputTokens =
    (rawMeta?.candidatesTokenCount ?? 0) + (rawMeta?.thoughtsTokenCount ?? 0);
  const totalTokens = rawMeta?.totalTokenCount ?? inputTokens + outputTokens;
  const trafficType = (rawMeta as { trafficType?: string } | undefined)?.trafficType;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cachedInputTokens: rawMeta?.cachedContentTokenCount ?? 0,
    ...(trafficType ? { trafficType } : {}),
  };
}

function mapGeminiError(error: unknown, role: LlmRole, model: string): never {
  if (error instanceof QuestionBudgetExceededError) {
    throw error;
  }
  if (error instanceof TransientLlmError || error instanceof PermanentLlmError) {
    throw error;
  }

  const record =
    error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const status =
    typeof record.status === 'number'
      ? record.status
      : typeof record.statusCode === 'number'
        ? record.statusCode
        : undefined;
  const baseMessage =
    error instanceof Error
      ? error.message
      : `Google GenAI ${role} call failed for model ${model}`;
  const causeObj =
    record.cause && typeof record.cause === 'object'
      ? (record.cause as Record<string, unknown>)
      : null;
  const causeCode = causeObj && typeof causeObj.code === 'string' ? causeObj.code : null;
  const message =
    causeCode && !baseMessage.includes(causeCode) ? `${baseMessage} (${causeCode})` : baseMessage;

  if (isTransientError(error)) {
    throw new TransientLlmError(message, status, error);
  }
  throw new PermanentLlmError(message, status, error);
}

const LATEX_T_COMMAND_SUFFIX =
  /^(?:ext(?![a-z])|heta(?![a-z])|au(?![a-z])|imes(?![a-z])|an(?![a-z])|anh(?![a-z])|riangle(?![a-z])|ilde(?![a-z])|herefore(?![a-z])|op(?![a-z])|o(?![a-z]))/;
const LATEX_N_COMMAND_SUFFIX =
  /^(?:eq(?![a-z])|u(?![a-z])|abla(?![a-z])|otin(?![a-z])|eg(?![a-z])|mid(?![a-z])|atural(?![a-z]))/;

/**
 * Repairs unescaped LaTeX backslashes (e.g. `\sqrt`, `\frac`, `\theta`, `\right`,
 * `\underline`, `\neq`) and raw control characters inside JSON string literals
 * when `JSON.parse` fails on structured LLM output.
 */
export function repairInvalidJsonEscapes(rawJson: string): string {
  let out = '';
  let inString = false;
  let i = 0;

  while (i < rawJson.length) {
    const ch = rawJson[i]!;
    if (!inString) {
      out += ch;
      if (ch === '"') {
        inString = true;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = false;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '\\') {
      const next = rawJson[i + 1];
      if (next === undefined) {
        out += '\\\\';
        i += 1;
        continue;
      }

      if (next === '"' || next === '\\' || next === '/') {
        out += `\\${next}`;
        i += 2;
        continue;
      }

      if (next === 'u') {
        const hexSlice = rawJson.slice(i + 2, i + 6);
        out += /^[0-9a-fA-F]{4}$/.test(hexSlice) ? '\\u' : '\\\\u';
        i += 2;
        continue;
      }

      if (next === 'b' || next === 'f' || next === 'r') {
        const after = rawJson[i + 2];
        out += after !== undefined && /[A-Za-z]/.test(after) ? `\\\\${next}` : `\\${next}`;
        i += 2;
        continue;
      }

      if (next === 't') {
        out += LATEX_T_COMMAND_SUFFIX.test(rawJson.slice(i + 2)) ? '\\\\t' : '\\t';
        i += 2;
        continue;
      }

      if (next === 'n') {
        out += LATEX_N_COMMAND_SUFFIX.test(rawJson.slice(i + 2)) ? '\\\\n' : '\\n';
        i += 2;
        continue;
      }

      out += `\\\\${next}`;
      i += 2;
      continue;
    }

    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        out += '\\r';
      } else if (ch === '\t') {
        out += '\\t';
      } else if (ch === '\b') {
        out += '\\b';
      } else if (ch === '\f') {
        out += '\\f';
      } else {
        out += `\\u${code.toString(16).padStart(4, '0')}`;
      }
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function isTruncatedJsonParseError(
  jsonText: string,
  err: unknown,
  finishReason?: string,
): boolean {
  if (finishReason === 'MAX_TOKENS') {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err ?? '');
  if (
    /unexpected end of json input/i.test(message) ||
    /unterminated string/i.test(message)
  ) {
    return true;
  }
  const posMatch = /\bat position (\d+)\b/i.exec(message);
  if (posMatch) {
    const pos = Number(posMatch[1]);
    if (Number.isFinite(pos) && pos >= jsonText.trimEnd().length) {
      return true;
    }
  }
  return false;
}

class InvalidJsonSyntaxError extends PermanentLlmError {
  constructor(message: string, cause?: unknown) {
    super(message, undefined, cause);
    this.name = 'InvalidJsonSyntaxError';
  }
}

function roundToleranceBound(value: number): number {
  return Math.abs(value) < 1e9 ? Number(value.toFixed(10)) : value;
}

/**
 * Normalizes `numerical_tolerance` before Zod schema validation:
 * swaps `min` and `max` if `min > max`, and expands by `±0.01` if `min === max`.
 */
export function normalizeNumericalTolerance(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  const rec = raw as Record<string, unknown>;
  const { min, max } = rec;
  if (
    typeof min !== 'number' ||
    typeof max !== 'number' ||
    !Number.isFinite(min) ||
    !Number.isFinite(max)
  ) {
    return raw;
  }
  if (min > max) {
    return { ...rec, min: max, max: min };
  }
  if (min === max) {
    return {
      ...rec,
      min: roundToleranceBound(min - 0.01),
      max: roundToleranceBound(max + 0.01),
    };
  }
  return raw;
}

function normalizeNumericalTolerancesInPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeNumericalTolerancesInPayload(item));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'numerical_tolerance') {
      out[key] = normalizeNumericalTolerance(val);
    } else {
      out[key] = normalizeNumericalTolerancesInPayload(val);
    }
  }
  return out;
}

function parseJsonResponse<T>(
  rawText: string | undefined,
  schema: z.ZodType<T>,
  role: LlmRole,
  finishReason?: string,
): T {
  const trimmed = rawText?.trim() ?? '';
  if (trimmed.length === 0) {
    throw new TransientLlmError(
      `Empty response received from Gemini ${role}${finishReason ? ` (finishReason=${finishReason})` : ''}`,
    );
  }

  const cleanJson = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(cleanJson);
  } catch (err) {
    const repairedJson = repairInvalidJsonEscapes(cleanJson);
    try {
      parsedRaw = JSON.parse(repairedJson);
    } catch (repairErr) {
      if (
        isTruncatedJsonParseError(cleanJson, err, finishReason) ||
        isTruncatedJsonParseError(repairedJson, repairErr, finishReason)
      ) {
        throw new TransientLlmError(
          `Gemini ${role} response was truncated before completing valid JSON${finishReason ? ` (finishReason=${finishReason})` : ''}: ${(err as Error).message}`,
          undefined,
          err,
        );
      }
      throw new InvalidJsonSyntaxError(
        `Gemini ${role} returned invalid JSON: ${(err as Error).message}`,
        err,
      );
    }
  }

  const normalizedRaw = normalizeNumericalTolerancesInPayload(parsedRaw);
  const validated = schema.safeParse(normalizedRaw);
  if (!validated.success) {
    throw new PermanentLlmError(
      `Gemini ${role} JSON failed schema validation: ${validated.error.message}`,
      undefined,
      validated.error,
    );
  }
  return validated.data;
}

const TEMPERATURE_DISALLOWED_MODEL_PATTERN =
  /^(?:models\/|publishers\/[^/]+\/models\/)?gemini-(?:3\.5|3\.6|3\.8|4(?:\.\d+)?)(?:-|$)/i;

/**
 * Gemini 3.5+, 3.6+, 3.8+, and 4+ models reject or deprecate custom temperature values.
 */
export function supportsCustomTemperature(model: string): boolean {
  return !TEMPERATURE_DISALLOWED_MODEL_PATTERN.test(model.trim());
}

export type GeminiThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH';
export type GeminiThinkingConfig =
  | { thinkingLevel: GeminiThinkingLevel }
  | { thinkingBudget: number };

/**
 * Unconstrained native thinking defaults (`c1a5b84` behavior): returns `undefined`
 * so `thinkingBudget` is never attached for any stage or model.
 */
export function resolveThinkingBudgetForStage(
  _stage: string,
  _model = '',
): number | undefined {
  return undefined;
}

/**
 * Unconstrained native thinking defaults (`c1a5b84` behavior): returns `undefined`
 * so neither `thinkingLevel` nor `thinkingBudget` is attached for any stage or model.
 */
export function resolveThinkingConfigForStage(
  _stage: string,
  _model = '',
): GeminiThinkingConfig | undefined {
  return undefined;
}

/**
 * Routes every Stage 4 repair attempt directly to `models.generator` (`gemini-3.8-flash`),
 * with zero `GEMINI_LIGHT_MODEL` (`flash-lite`) or sub-stage throttling shortcuts.
 */
export function resolveRepairModelAndStage(
  _failureStage: string,
  attempt: number,
  models: Pick<GeminiModelsConfig, 'generator' | 'light'>,
): { model: string; stage: string } {
  return {
    model: models.generator,
    stage: `stage4_repair_attempt_${attempt}`,
  };
}

/**
 * Unconstrained native output limits (`c1a5b84` behavior): returns `undefined`
 * so `maxOutputTokens` is never capped on any stage.
 */
export function resolveMaxOutputTokensForStage(_stage: string): number | undefined {
  return undefined;
}

/**
 * Upgrades `stage4_solution_consistency` away from `flash-lite` models to
 * `gemini-3.8-flash` so multi-step derivations are audited accurately.
 */
export function resolveSolutionConsistencyModel(configuredJudgeModel: string): string {
  if (/flash-lite/i.test(configuredJudgeModel.trim())) {
    return 'gemini-3.8-flash';
  }
  return configuredJudgeModel;
}

/**
 * Upgrades the quality judge away from `flash-lite` models: in the 2026-12-23
 * check against hand-rated published questions, flash-lite passed a routine
 * all-options-correct question that `gemini-3.8-flash` rejected.
 */
export function resolveQualityJudgeModel(configuredJudgeModel: string): string {
  return /flash-lite/i.test(configuredJudgeModel.trim())
    ? 'gemini-3.8-flash'
    : configuredJudgeModel;
}

/**
 * Extracts literal `<text>` caption strings from an SVG diagram cleanly without
 * forwarding raw `<svg>` markup to text prompts.
 */
export function extractSvgTextLabels(svgMarkup: string): string[] {
  const labels: string[] = [];
  const textTagRe = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  for (const match of svgMarkup.matchAll(textTagRe)) {
    const cleaned = match[1]!
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
    if (cleaned.length > 0 && !labels.includes(cleaned)) {
      labels.push(cleaned);
    }
  }
  return labels;
}

/**
 * Resolves the exact stem molecule caption labels that RDKit renders (`"Compound 1"`,
 * `"Compound 2"`, ... or explicit `label` on reactant entries) so prose wrapping and
 * repair stay synchronized with the image.
 */
export function resolveExpectedRdkitStemLabels(params: {
  modelSpec?: Pick<VerificationModelSpec, 'verification_route' | 'rdkit_payload'>;
  sandboxOutput?: Record<string, unknown>;
  diagramSvg?: string | null;
}): string[] {
  if (typeof params.diagramSvg === 'string' && params.diagramSvg.trim().length > 0) {
    const svgLabels = extractSvgTextLabels(params.diagramSvg);
    if (svgLabels.length > 0) {
      return svgLabels;
    }
  }

  const payload = params.modelSpec?.rdkit_payload;
  if (payload) {
    const productSmiles = new Set<string>();
    const rawMolecules = payload.molecules;
    const labelBySmiles = new Map<string, string>();
    const reactantTargets: Array<{ smiles: string; label?: string }> = [];

    const visitMolecule = (
      entry: string | { smiles: string; role: string; label?: string },
    ) => {
      if (typeof entry === 'string') {
        const smi = entry.trim();
        if (smi.length > 0) {
          reactantTargets.push({ smiles: smi });
        }
        return;
      }
      if (entry.role === 'product') {
        productSmiles.add(entry.smiles.trim());
      } else if (entry.role === 'reactant') {
        reactantTargets.push({ smiles: entry.smiles.trim(), label: entry.label });
        if (entry.label && entry.label.trim().length > 0) {
          labelBySmiles.set(entry.smiles.trim(), entry.label.trim());
        }
      }
    };

    if (Array.isArray(rawMolecules)) {
      for (const m of rawMolecules) {
        visitMolecule(m);
      }
    } else if (rawMolecules && typeof rawMolecules === 'object') {
      for (const m of Object.values(rawMolecules)) {
        visitMolecule(m);
      }
    }

    if (typeof payload.correct_answer_smiles === 'string') {
      productSmiles.add(payload.correct_answer_smiles.trim());
    } else if (Array.isArray(payload.correct_answer_smiles)) {
      for (const smi of payload.correct_answer_smiles) {
        productSmiles.add(smi.trim());
      }
    }

    const stemSmilesList =
      Array.isArray(payload.stem_smiles) && payload.stem_smiles.length > 0
        ? payload.stem_smiles
            .map((smi) => ({ smiles: smi.trim(), label: labelBySmiles.get(smi.trim()) }))
            .filter((item) => item.smiles.length > 0 && !productSmiles.has(item.smiles))
        : reactantTargets.filter((item) => !productSmiles.has(item.smiles));

    if (stemSmilesList.length > 0) {
      return stemSmilesList.map((item, idx) =>
        item.label && item.label.trim().length > 0 ? item.label.trim() : `Compound ${idx + 1}`,
      );
    }
  }

  const stemMolecules = params.sandboxOutput?.stem_molecules;
  if (Array.isArray(stemMolecules) && stemMolecules.length > 0) {
    return stemMolecules.map((entry, idx) => {
      if (entry && typeof entry === 'object') {
        const lbl = (entry as Record<string, unknown>).label;
        if (typeof lbl === 'string' && lbl.trim().length > 0) {
          return lbl.trim();
        }
      }
      return `Compound ${idx + 1}`;
    });
  }

  return [];
}

/**
 * Routes `inorganic_chem` Stage 4 `solver_b` to `gemini-3.8-flash` (since NCERT
 * chunks + Fact-Check Judge already ground inorganic chemistry) while keeping
 * the configured Pro solver for computation-heavy branches.
 */
export function resolveEffectiveSolverModel(
  solverId: 'solver_a' | 'solver_b',
  configuredModel: string,
  subBranch: SubBranch,
): string {
  if (solverId === 'solver_b' && subBranch === 'inorganic_chem') {
    return 'gemini-3.8-flash';
  }
  return configuredModel;
}

const SVG_KEY_OMIT_SET = new Set([
  'diagramSvg',
  'diagram_svg',
  'molecule_svgs',
  'reaction_svg',
]);

export function stripSvgMarkupText(text: string): string {
  return text
    .replace(/<\?xml[^?]*\?>\s*/gi, '')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, '[SVG diagram omitted]')
    .replace(/<svg\b[\s\S]*/gi, '[SVG diagram omitted]');
}

/**
 * Strips raw `<svg ...>` XML markup and SVG fields (`diagramSvg`, `diagram_svg`,
 * `molecule_svgs`, `reaction_svg`, `diagram_source`) from JSON prompt payloads so
 * text LLM calls never ingest/echo massive SVG XML while preserving compact SMILES/labels.
 */
export function stripSvgPayloadsForPrompt(value: unknown): unknown {
  if (typeof value === 'string') {
    return /<svg\b/i.test(value) ? stripSvgMarkupText(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripSvgPayloadsForPrompt(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SVG_KEY_OMIT_SET.has(key)) {
        continue;
      }
      if (key === 'diagram_source') {
        out[key] = null;
        continue;
      }
      out[key] = stripSvgPayloadsForPrompt(val);
    }
    return out;
  }
  return value;
}

function rasterizeSvgToPngBase64(diagramSvg: string): string {
  const trimmed = diagramSvg.trim();
  if (trimmed.length === 0) {
    throw new PermanentLlmError('Diagram SVG must not be empty for VLM verification');
  }

  const normalizedSvg = /<svg\b[^>]*\bxmlns\s*=/i.test(trimmed)
    ? trimmed
    : trimmed.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');

  try {
    const resvg = new Resvg(normalizedSvg, {
      background: '#ffffff',
    });
    const pngBytes = resvg.render().asPng();
    return Buffer.from(pngBytes).toString('base64');
  } catch (error) {
    throw new PermanentLlmError(
      `Failed to rasterize SVG diagram to PNG for VLM verification: ${(error as Error).message}`,
      undefined,
      error,
    );
  }
}

function resolveTargetAnswerLayout(
  questionType: QuestionType,
  explicit: TargetAnswerLayout,
  modelSpec?: Pick<VerificationModelSpec, 'options_preview' | 'correct_answer_preview'>,
  randomIndex?: (exclusiveMax: number) => number,
): TargetAnswerLayout {
  const hasExplicitSingle = explicit.targetCorrectKey !== undefined;
  const hasExplicitMulti =
    explicit.targetCorrectKeys !== undefined && explicit.targetCorrectKeys.length > 0;
  const hasExplicitSub =
    explicit.targetSubQuestionKeys !== undefined &&
    Object.keys(explicit.targetSubQuestionKeys).length > 0;

  if (hasExplicitSingle || hasExplicitMulti || hasExplicitSub) {
    return {
      ...(explicit.targetCorrectKey !== undefined
        ? { targetCorrectKey: explicit.targetCorrectKey }
        : {}),
      ...(explicit.targetCorrectKeys !== undefined
        ? { targetCorrectKeys: [...explicit.targetCorrectKeys] }
        : {}),
      ...(explicit.targetSubQuestionKeys !== undefined
        ? { targetSubQuestionKeys: { ...explicit.targetSubQuestionKeys } }
        : {}),
    };
  }

  return rollTargetAnswerLayout({
    questionType,
    modelSpec,
    randomIndex,
  });
}

function buildTargetAnswerLayoutInstruction(
  questionType: QuestionType,
  layout: TargetAnswerLayout,
  mode: 'code_model' | 'prose_wrap' = 'prose_wrap',
): string | null {
  if (questionType === 'numerical') {
    return null;
  }

  if (mode === 'code_model') {
    if (
      (questionType === 'single_choice' || questionType === 'match_list') &&
      layout.targetCorrectKey
    ) {
      const key = layout.targetCorrectKey;
      return `Target Option Layout (${questionType}): Build options_preview (and RESULT["options"] or options_smiles) for keys A, B, C, D such that the verified correct option is placed at targetCorrectKey="${key}" and correct_answer_preview="${key}".`;
    }
    if (
      questionType === 'multi_correct' &&
      layout.targetCorrectKeys &&
      layout.targetCorrectKeys.length > 0
    ) {
      const keysJson = JSON.stringify(layout.targetCorrectKeys);
      return `Target Option Layout (multi_correct): Build options_preview (and RESULT["options"] or options_smiles) for keys A, B, C, D such that the verified correct options are placed at targetCorrectKeys=${keysJson} and correct_answer_preview=${keysJson}.`;
    }
    if (
      questionType === 'paragraph' &&
      layout.targetSubQuestionKeys &&
      Object.keys(layout.targetSubQuestionKeys).length > 0
    ) {
      const subJson = JSON.stringify(layout.targetSubQuestionKeys);
      return `Target Option Layout (paragraph): Assign targetSubQuestionKeys=${subJson} for single-choice sub-questions in options_preview and correct_answer_preview.`;
    }
    return null;
  }

  if (
    (questionType === 'single_choice' || questionType === 'match_list') &&
    layout.targetCorrectKey
  ) {
    const key = layout.targetCorrectKey;
    if (questionType === 'match_list') {
      return `Target Answer Layout (match_list): Assign targetCorrectKey="${key}". Keep "statement" strictly to the introductory prompt ONLY (NEVER embed a LaTeX \\begin{array}, \\begin{tabular}, or Markdown table of List-I / List-II inside "statement", as the UI renders options.list_i and options.list_ii directly). When using A-D choice options in options.choices, you MUST place the verified correct List-I to List-II pairing at key "${key}" (set correct_answer="${key}") and place incorrect pairings at the remaining keys. Write "solution" and "solution_steps" to consistently conclude and reference Option ${key}.`;
    }
    return `Target Answer Layout (single_choice): Populate options A, B, C, D and you MUST place the verified correct answer at targetCorrectKey="${key}" (set correct_answer="${key}"), placing misconception-driven distractors at the remaining 3 keys. Write "solution" and "solution_steps" so all option references conclude at Option ${key}.`;
  }

  if (
    questionType === 'multi_correct' &&
    layout.targetCorrectKeys &&
    layout.targetCorrectKeys.length > 0
  ) {
    const keysJson = JSON.stringify(layout.targetCorrectKeys);
    const keysList = layout.targetCorrectKeys.join(', ');
    const trueCount = layout.targetCorrectKeys.length;
    const falseCount = 4 - trueCount;
    return `Target Answer Layout (multi_correct): Populate options A, B, C, D such that ONLY targetCorrectKeys=${keysJson} (${trueCount} correct option${trueCount === 1 ? '' : 's'}) ${trueCount === 1 ? 'is a true statement' : 'are true statements'} and the remaining ${falseCount} option${falseCount === 1 ? '' : 's'} ${falseCount === 1 ? 'is a false misconception-driven distractor' : 'are false misconception-driven distractors'}, and set correct_answer=${keysJson} (always an array of keys, even for 1 key). Write "solution" and "solution_steps" to prove each key in ${keysList} true, explicitly refute the remaining option(s), and conclude with options ${keysList}.`;
  }

  if (
    questionType === 'paragraph' &&
    layout.targetSubQuestionKeys &&
    Object.keys(layout.targetSubQuestionKeys).length > 0
  ) {
    const pairs = Object.entries(layout.targetSubQuestionKeys)
      .map(([subId, k]) => `${subId} -> targetCorrectKey="${k}"`)
      .join(', ');
    const subJson = JSON.stringify(layout.targetSubQuestionKeys);
    return `Target Answer Layout (paragraph): Populate AT LEAST 2 distinct sub-questions (q1 and q2, plus optional q3+) built from the same passage in options.sub_questions. For each single-choice sub-question, place the verified correct option at its assigned targetCorrectKey: ${pairs} (targetSubQuestionKeys=${subJson}), placing distractors at the remaining keys A-D and setting correct_answer[<sub_id>] = <assigned_key>. Write "solution" and "solution_steps" to reference those exact option keys for every single-choice sub-question.`;
  }

  return null;
}

export const MAX_RECENT_PUBLISHED_STEMS_IN_PROMPT = 8;
export const MAX_RECENT_PUBLISHED_STEM_CHARS = 200;
export const MAX_RECENT_PUBLISHED_STEMS_PROMPT_CHARS = 1200;

/**
 * Formats up to 8 recent published stems into a concise "DO NOT REPEAT THESE SCENARIOS"
 * `recentPublishedStems` block capped at <= 1200 characters (<= 400 tokens).
 */
export function buildRecentPublishedStemsInstruction(
  recentPublishedStems?: readonly string[],
): string | null {
  if (!recentPublishedStems || recentPublishedStems.length === 0) {
    return null;
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of recentPublishedStems) {
    if (typeof raw !== 'string') {
      continue;
    }
    const clean = stripSvgMarkupText(raw)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_RECENT_PUBLISHED_STEM_CHARS)
      .trim();
    if (clean.length === 0) {
      continue;
    }
    const dedupKey = clean.toLowerCase();
    if (seen.has(dedupKey)) {
      continue;
    }
    seen.add(dedupKey);
    normalized.push(clean);
    if (normalized.length >= MAX_RECENT_PUBLISHED_STEMS_IN_PROMPT) {
      break;
    }
  }

  if (normalized.length === 0) {
    return null;
  }

  const header =
    'DO NOT REPEAT THESE SCENARIOS (recentPublishedStems; invent a distinct scenario):';
  const buildBlock = (items: readonly string[]): string =>
    [header, ...items.map((stem, idx) => `${idx + 1}. ${stem}`)].join('\n');

  let block = buildBlock(normalized);
  if (block.length <= MAX_RECENT_PUBLISHED_STEMS_PROMPT_CHARS) {
    return block;
  }

  const prefixOverhead = normalized.reduce(
    (sum, _, idx) => sum + `\n${idx + 1}. `.length,
    header.length,
  );
  const availableForStems = Math.max(
    normalized.length * 16,
    MAX_RECENT_PUBLISHED_STEMS_PROMPT_CHARS - prefixOverhead,
  );
  const perItemLimit = Math.max(16, Math.floor(availableForStems / normalized.length));
  const compacted = normalized.map((stem) =>
    stem.length <= perItemLimit
      ? stem
      : `${stem.slice(0, Math.max(1, perItemLimit - 3)).trimEnd()}...`,
  );
  block = buildBlock(compacted);
  if (block.length <= MAX_RECENT_PUBLISHED_STEMS_PROMPT_CHARS) {
    return block;
  }
  return block.slice(0, MAX_RECENT_PUBLISHED_STEMS_PROMPT_CHARS).trimEnd();
}

function buildOptionKeyLockInstruction(
  optionKeyMap: VerifiedOptionKeyMap | null,
  isRepair = false,
  questionType?: QuestionType,
): string | null {
  if (!optionKeyMap) {
    return null;
  }
  const paragraphLock =
    questionType === 'paragraph' &&
    optionKeyMap.correct_keys &&
    !Array.isArray(optionKeyMap.correct_keys)
      ? ` PARAGRAPH KEY LOCK (HARD CONSTRAINT): You MUST set draft.correct_answer strictly equal to verification_output.correct_keys = ${JSON.stringify(optionKeyMap.correct_keys)}; every sub-question ID and option key in correct_answer MUST match ${JSON.stringify(optionKeyMap.correct_keys)} verbatim without re-lettering, omitting, or adding keys.`
      : '';
  const base =
    `OPTION-KEY LOCK RULE (1-TO-1 MATCH REQUIRED): verified_option_key_map and verification_output define the exact sandbox-verified options key-to-value map and correct_keys. Option letters (A, B, C, D) and correct_answer MUST match verification_output / verified_option_key_map 1-to-1 — NEVER re-order or re-letter choices in prose or solution.${paragraphLock}`;
  if (!isRepair) {
    return base;
  }
  return `${base} When repairing a consistency mismatch, align options and correct_answer in draft back to verified_option_key_map / previousDraft.verification_output 1-to-1 rather than re-lettering in prose.`;
}

const VERIFICATION_MODEL_SPEC_CONTRACT = [
  'Return ONLY a raw JSON object matching this exact schema (no markdown fences, no extra keys):',
  '{',
  '  "verification_route": "sympy" | "rdkit",',
  '  "question_type": "single_choice" | "multi_correct" | "numerical" | "match_list" | "paragraph",',
  '  "sub_branch": "physics" | "math" | "physical_chem" | "organic_chem" | "inorganic_chem",',
  '  "chapter": "<non-empty string matching composition.chapter>",',
  '  "verification_script": "<non-empty Python script>",',
  '  "declared_constants": { "<constant_name>": <finite_number> },',
  '  "numerical_tolerance": { "min": <number>, "max": <number> } | null,',
  '  "expected_sanity_checks": ["<sanity_check_name>"],',
  '  "correct_answer_preview": <number | string | string[] | object>,',
  '  "options_preview": { "A": "<pure_sympy_expr>", "B": "<pure_sympy_expr>", ... } (REQUIRED non-null expression map for any non-numerical sympy question_type; omit for numerical),',
  '  "rdkit_payload": { "smiles": "<starting_reactant_SMILES>", "stem_smiles": ["<stem_or_reactant_SMILES_to_draw>"], "molecules": [{"smiles": "<SMILES>", "role": "reactant" | "product", "label": "<optional>"}] | {"<key>": {"smiles": "<SMILES>", "role": "reactant" | "product"}}, "reaction_smarts": "<SMARTS>", "steps": [{}], "options_smiles": {"A": "<SMILES>"}, "correct_answer_smiles": "<SMILES>" | ["<SMILES>"], "render_svg": true | false } (optional; required for rdkit route, omit if unused),',
  '  "diagram_primitives": { "width": 480, "height": 300, "title": "<title>", "primitives": [{"type": "line|arrow|vector|rect|mass|circle|pulley|ellipse|polygon|polyline|curve|arc|text|axes|plot_2d|resistor|spring|capacitor|inductor|battery|lens|mirror", "...": "..."}] } (optional; omit rather than setting to null),',
  '  "modeling_notes": "<non-empty string>"',
  '}',
  'Rules:',
  '- Match verification_route, question_type, sub_branch, and chapter from the input composition.',
  '- For sympy: script must import sympy as sp and assign RESULT = {"correct_answer": ..., "correct_answer_expr": ..., "constants_used": {...}, "sanity_checks": [{"name": "...", "expr": ..., "condition": "> 0" | ">= 0" | "< 0" | "<= 0" | "!= 0" | "real" | "finite" | "probability"}]}.',
  '- For numerical: numerical_tolerance MUST be {"min": <number>, "max": <number>} with min < correct_answer_preview < max and min < max, omit options_preview, and match RESULT["numerical_tolerance"].',
  '- For ANY non-numerical sympy question_type (single_choice, multi_correct, match_list, paragraph): numerical_tolerance MUST be null, and you MUST populate non-null options_preview AND matching RESULT["options"] using pure SymPy expressions (NO LaTeX \\, $, {, } — e.g. use E_minus1, E1, sp.Rational(1, 2) instead of E_{-1} or \\frac) with all options algebraically distinct. When question_type="paragraph", design at least 2 distinct sub-questions (q1 and q2) built from the same shared passage.',
  '- Multi-Correct SymPy Rule: For question_type="multi_correct", RESULT["correct_answer_expr"] in the SymPy script MUST be a Python list of SymPy expressions matching EVERY correct option\'s exact expression (e.g., [opt_A, opt_C]) — NEVER a single expression and NEVER option letter strings like "A" or ["A", "C"].',
  '- Options-Preview Exact Match Rule: For paragraph, match_list, and MCQ (single_choice/multi_correct) questions, always copy options_preview verbatim from the exact values computed by the SymPy verification script so stdin options and script RESULT["options"] never disagree.',
  '- Example single_choice/multi_correct: "options_preview": {"A": "2*g*h", "B": "g*h", "C": "g*h/2", "D": "4*g*h"}, "correct_answer_preview": "A" (or ["A", "C"] for multi_correct, with correct_answer_expr = [opt_A, opt_C] in SymPy).',
  '- Example match_list: Represent EVERY choice A–D in both options_preview and RESULT["options"] as sp.Tuple(i, j, k, l) (e.g., "options_preview": {"A": "(4, 3, 1, 2)", "B": "(2, 1, 4, 3)", "C": "(3, 4, 1, 2)", "D": "(1, 2, 3, 4)"} matching sp.Tuple(4, 3, 1, 2) in Python and correct_answer_expr = sp.Tuple(4, 3, 1, 2)) — NEVER use sp.Symbol("A") or arrow strings like "P -> 4"! (Or use {"left": {"P": "m*g", "Q": "2*m*g"}, "right": {"1": "m*g", "2": "2*m*g"}} with "correct_answer_preview": {"P": "1", "Q": "2"}).',
  '- For organic_chem (rdkit): Verify ALL molecules in RDKit (reactants, products, options_smiles, correct_answer_smiles), using role="reactant" vs role="product" on molecules entries. ALWAYS populate a non-empty rdkit_payload.steps array (>= 1 reaction step object containing "reaction_smarts" and "reactants"/"co_reactants" — NEVER emit an empty "steps": []). STRICT LABELING RULE: Name drawn stem/reactant molecules sequentially as "Compound 1", "Compound 2", "Compound 3", etc. (set label="Compound 1", "Compound 2", ... on reactant entries in molecules, and NEVER refer to them as "Compound P", "Compound X", or "Compound A"). CRITICAL ANTI-LEAK RULE: NEVER put target products, intermediates being asked for, or answer SMILES into stem_smiles or role="reactant". ONLY put starting materials/stem structures intended for student display into stem_smiles (or role="reactant"). If no stem diagram is needed, set render_svg=false and omit stem_smiles.',
  '- Never set optional fields (diagram_primitives, rdkit_payload) to null; omit them when unused.',
  '- Every physical constant used numerically (e.g. g, R, pi, G, c, h, k_B, N_A, e, epsilon_0, mu_0) MUST appear with its exact numeric value in both declared_constants and RESULT["constants_used"].',
  '- expected_sanity_checks must only list check "name" strings executed in RESULT["sanity_checks"] (or []).',
].join('\n');

const QUESTION_DRAFT_CONTRACT = [
  'Return ONLY a raw JSON object matching this exact QuestionDraft schema (no markdown fences):',
  '{',
  '  "batch_id": "<UUID from composition.batchId or null>",',
  '  "statement": "<non-empty problem statement with balanced LaTeX ($...$, \\(...\\), {...}) and explicit declared constants>",',
  '  "options": null (when question_type="numerical")',
  '    | [{"key": "A", "text": "<string>", "misconception": "<optional string for distractors>"}] (when single_choice or multi_correct; >=2 unique keys)',
  '    | {"list_i": [{"key": "P", "text": "<string>"}], "list_ii": [{"key": "1", "text": "<string>"}], "choices": [{"key": "A", "text": "<string>"}]} (when match_list)',
  '    | {"stem": "<string>", "sub_questions": [{"id": "q1", "prompt": "<string>", "question_type": "single_choice|multi_correct|numerical", "options": [...], "numerical_tolerance": {"min": 0, "max": 1}}, {"id": "q2", "...": "..."}]} (when paragraph; MUST include >= 2 distinct sub_questions sharing the passage),',
  '  "correct_answer": <finite number (numerical) | option key string e.g. "A" (single_choice) | unique option key array e.g. ["A","C"] (multi_correct) | choice key or mapping object (match_list) | sub_question id map (paragraph)>,',
  '  "numerical_tolerance": {"min": <number>, "max": <number>} | null (REQUIRED when question_type="numerical", min < correct_answer < max; null otherwise),',
  '  "question_type": "single_choice" | "multi_correct" | "numerical" | "match_list" | "paragraph",',
  '  "solution": "<non-empty complete step-by-step derivation>",',
  '  "solution_steps": [{"step_number": 1, "title": "<non-empty>", "explanation": "<non-empty>", "latex": "<optional non-empty>"}],',
  '  "declared_constants": { "<constant_name>": <finite_number> },',
  '  "diagram_source": null (set null; the pipeline attaches the sandbox-rendered SVG diagram automatically),',
  '  "diagram_url": null,',
  '  "verification_route": "sympy" | "rdkit" | "rag",',
  '  "atomic_concepts": ["<concept_name from composition.selected_concepts>"],',
  '  "apparatus_or_object": "<composition.apparatus_or_object.concept_name or null>",',
  '  "blueprint_id": "<UUID from composition.blueprint.id or null>",',
  '  "verification_script": "<non-empty verification_script>",',
  '  "verification_output": { "<JSON object>" },',
  '  "distractors_verified": true,',
  '  "subject": "Physics" | "Chemistry" | "Mathematics",',
  '  "sub_branch": "physics" | "math" | "physical_chem" | "organic_chem" | "inorganic_chem",',
  '  "chapter": "<non-empty string matching composition.chapter>",',
  '  "topic": "<optional non-empty string or null>",',
  '  "difficulty": "easy" | "medium" | "hard" | "olympiad",',
  '  "estimated_solve_time": <positive integer seconds or null>',
  '}',
  'Rules:',
  '- solution_steps must have strictly increasing integer step_number values starting at 1.',
  '- Keep subject, sub_branch, chapter, verification_route, question_type, atomic_concepts, apparatus_or_object, blueprint_id, and declared_constants exact.',
  '- JSON Escaping: Escape EVERY LaTeX backslash inside JSON string values as \\\\ (e.g. \\\\frac, \\\\theta, \\\\sqrt, \\\\text, \\\\left, \\\\right). Never emit single-backslash JSON escapes such as \\s, \\d, \\l, \\p, or non-hex \\u.',
  '- LaTeX Hygiene: Keep all delimiters balanced across statement, solution, solution_steps, and options. NEVER nest single $ inside $$...$$ display math blocks, NEVER nest \\(...\\) inside $...$, and NEVER leave \\left without a matching \\right (use \\right. when an invisible right delimiter is needed) inside the same math block.',
  '- Target Answer Placement: When targetCorrectKey, targetCorrectKeys, or targetSubQuestionKeys is specified, you MUST place the verified correct answer(s) at those exact key(s) rather than defaulting to "A", and match all solution/derivation references accordingly.',
  '- At Least One False Option: multi_correct questions and paragraph multi_correct sub-questions MUST have at least one false option; NEVER make every option correct.',
  '- Paragraph Sub-Questions: When question_type="paragraph", options.sub_questions MUST contain at least 2 distinct sub-questions (q1 and q2, or more) built from the same shared passage.',
  '- Match-List Statement Rule: For question_type="match_list", keep "statement" strictly to the introductory prompt ONLY — NEVER put a LaTeX \\\\begin{array}, \\\\begin{tabular}, or Markdown table of List-I / List-II inside "statement", because the UI renders options.list_i and options.list_ii directly.',
].join('\n');

const REPAIR_DRAFT_PAYLOAD_CONTRACT = [
  'Return ONLY a raw JSON object matching this exact RepairedDraftPayload schema (no markdown fences):',
  '{',
  '  "draft": <complete QuestionDraft object with ALL required fields>,',
  '  "updatedVerificationSpec": <optional COMPLETE VerificationModelSpec object; include ONLY if SymPy/RDKit script, options_preview, constants, tolerance, or diagram_primitives changed>,',
  '  "repairSummary": "<non-empty string explaining the exact fix>"',
  '}',
  'Repair Rules:',
  '- If updatedVerificationSpec is present, it MUST be the COMPLETE VerificationModelSpec object with ALL required fields (verification_route, question_type, sub_branch, chapter, verification_script, declared_constants, numerical_tolerance, expected_sanity_checks, correct_answer_preview, modeling_notes, plus non-null options_preview for non-numerical sympy questions) — NEVER a partial diff.',
  '- Omit unused optional fields (such as updatedVerificationSpec, diagram_primitives, rdkit_payload) rather than setting them to null.',
  '- For any non-numerical sympy updatedVerificationSpec, always include non-null options_preview (copied verbatim from the exact values computed by RESULT["options"] in the SymPy script using pure Python/SymPy identifiers such as E_minus1, E1, sp.Rational(1, 2) — NEVER LaTeX {, }, \\frac, or E_{-1}). For multi_correct, RESULT["correct_answer_expr"] in SymPy MUST be a Python list of exact SymPy expressions ([opt_A, opt_C]), NEVER a single expression or letter strings.',
  '- Option-Key Lock Rule: Option letters (A, B, C, D) and correct_answer MUST match verified_option_key_map / verification_output 1-to-1 — NEVER re-order or re-letter choices in prose.',
  '- Diagram Preservation Rule: When original_render_svg is true (or has_diagram=true), NEVER flip rdkit_payload.render_svg to false; always keep render_svg=true with sanitized starting-material stem_smiles / role="reactant" structures labeled "Compound 1", "Compound 2", "Compound 3". For Physics, Physical Chemistry, and Mathematics drafts with requires_diagram=true or has_diagram=true, NEVER strip diagram_primitives to null/empty or null out diagram_source when updating the model/draft.',
  '- LaTeX & JSON Hygiene (especially on stage4_structural failures): Escape every LaTeX backslash in JSON as \\\\, NEVER place single $ inside $$...$$ display blocks, and ensure every \\left has a matching \\right (or \\right.) inside the same math block.',
  '- Similarity Repair Rule (when failureStage is "stage4_similarity"): Light paraphrasing or tweaking numbers/labels is FORBIDDEN. You MUST replace the physical/chemical/mathematical scenario, apparatus, chemical species/reagents, or setup (for match_list, replace the majority of List-I and List-II items with distinct scenarios) and include a complete updatedVerificationSpec for sympy/rdkit routes.',
  '- Quality Repair Rule (when failureStage is "stage4_syllabus_quality"): rewording is not a fix. Raise the reasoning depth by linking at least 2 concepts, or replace the setup, and remove any wording that gives the answer away. If the mathematics, chemistry, options, or answer changes, include a complete updatedVerificationSpec for sympy/rdkit routes.',
  '- All-Correct Rule: a multi_correct question (or paragraph multi_correct sub-question) MUST have at least one false option. If every option is currently correct, turn at least one into a false misconception-driven distractor and update options, correct_answer, solution, and (for sympy/rdkit) updatedVerificationSpec together.',
  '',
  'QuestionDraft schema for "draft":',
  QUESTION_DRAFT_CONTRACT,
  '',
  'VerificationModelSpec schema when "updatedVerificationSpec" is included:',
  VERIFICATION_MODEL_SPEC_CONTRACT,
].join('\n');

const VLM_CONSISTENCY_CONTRACT = [
  'Return ONLY a raw JSON object matching this exact VlmConsistencyVerdict schema (no markdown fences):',
  '{',
  '  "passed": <boolean (true ONLY if labels_match && angles_and_geometry_match && stereocenters_match && !has_visual_overlap && !leaks_answer)>,',
  '  "labels_match": <boolean>,',
  '  "angles_and_geometry_match": <boolean>,',
  '  "stereocenters_match": <boolean (true when no stereocenters apply or all depicted stereocenters match)>,',
  '  "has_visual_overlap": <boolean (false when all labels and geometry are clearly legible without overlap)>,',
  '  "leaks_answer": <boolean (MUST be true — and passed MUST be false — if the diagram reveals a target product, intermediate being asked for, answer molecule, or reaction scheme showing the answer asked in the stem)>,',
  '  "critique": "<non-empty diagnostic summary>",',
  '  "issues": ["<non-empty description of each mismatch, overlap, or answer leak>"]',
  '}',
].join('\n');

const SYLLABUS_QUALITY_GATE_CONTRACT = [
  'Return ONLY a raw JSON object matching this exact SyllabusQualityGateResult schema (no markdown fences):',
  '{',
  '  "linked_concepts": ["<distinct concept the fastest solution genuinely needs>"] ([] if none),',
  '  "is_pure_recall": <boolean>,',
  '  "gives_away_answer": <boolean>,',
  '  "rationale": "<non-empty explanation>",',
  '  "multi_concept_depth_score": <number between 1 and 10>,',
  '  "distractor_quality_score": <number between 1 and 10>,',
  '  "quality_score": <number between 1 and 10>,',
  '  "syllabus_verified": <boolean (false if any deleted or undergraduate-only topic is required)>,',
  '  "detected_banned_topics": ["<banned topic name>"] ([] if none),',
  '  "passed": <boolean (MUST be false if syllabus_verified=false, detected_banned_topics is non-empty, is_pure_recall=true, or gives_away_answer=true)>',
  '}',
].join('\n');

const SOLUTION_CONSISTENCY_CONTRACT = [
  'Return ONLY a raw JSON object matching this exact SolutionConsistencyGateResult schema (no markdown fences):',
  '{',
  '  "passed": <boolean (true ONLY if derivation_matches_answer && !skipped_steps_detected && !contradicts_verifier)>,',
  '  "derivation_matches_answer": <boolean>,',
  '  "skipped_steps_detected": <boolean>,',
  '  "contradicts_verifier": <boolean>,',
  '  "rationale": "<non-empty explanation>"',
  '}',
].join('\n');

const FACT_CHECK_JUDGE_CONTRACT = [
  'Return ONLY a raw JSON object matching this exact FactCheckJudgeResult schema (no markdown fences):',
  '{',
  '  "passed": <boolean (MUST be false if hallucinated_claims is non-empty)>,',
  '  "grounded_chunk_ids": ["<non-empty array of UUID strings copied verbatim from input.chunks[*].id>"],',
  '  "hallucinated_claims": ["<non-empty claim string>"] ([] if none),',
  '  "rationale": "<non-empty explanation>"',
  '}',
].join('\n');

function buildSolverContract(solverId: 'solver_a' | 'solver_b', model: string): string {
  return [
    'Return ONLY a raw JSON object matching this exact SolverAssumptionPayload schema (no markdown fences):',
    '{',
    `  "solver_id": "${solverId}",`,
    `  "model": "${model}",`,
    '  "assumptions": ["<at least 1 non-empty explicit assumption>"],',
    '  "boundary_conditions": ["<non-empty boundary condition (REQUIRED non-empty for physics & physical_chem)>"],',
    '  "conservation_laws": ["<non-empty conservation law or guiding theorem (REQUIRED non-empty for physics & physical_chem)>"],',
    '  "reasoning_before_code": "<non-empty prose derivation before code; MUST NOT start with import/from/def/class/RESULT or be N/A>",',
    '  "python_script": "<optional self-contained Python/SymPy script assigning RESULT = {\\"correct_answer\\": ..., \\"constants_used\\": {...}}, or null>",',
    '  "sandbox_output": null,',
    '  "final_answer": <finite number (numerical) | option key string e.g. "A" (single_choice) | unique key array e.g. ["A","B"] (multi_correct) | mapping/key (match_list) | map (paragraph)>,',
    '  "is_underspecified": <boolean>,',
    '  "ambiguity_notes": null (MUST be null when is_underspecified=false; non-empty explanation ONLY when is_underspecified=true)',
    '}',
  ].join('\n');
}

const JSON_SYNTAX_RETRY_STAGES = new Set([
  'stage2_code_model',
  'stage2_prose_wrap',
]);

function buildJsonRepairRetryInstruction(errorMessage: string): string {
  const conciseError = errorMessage.replace(/\s+/g, ' ').trim().slice(0, 140);
  return `JSON REPAIR INSTRUCTION: Your previous response failed JSON.parse (${conciseError}). Return ONLY a single valid JSON object with no markdown fences, no trailing commas, and all LaTeX backslashes escaped as \\\\.`;
}

function buildEmptyOrTruncationRetryInstruction(errorMessage: string): string {
  const conciseError = errorMessage.replace(/\s+/g, ' ').trim().slice(0, 140);
  return `OUTPUT RETRY INSTRUCTION: Your previous response failed (${conciseError}). Do NOT invoke any tools or function calls, keep reasoning concise, and return ONLY the single complete valid JSON object matching the required schema.`;
}

function hasSpuriousFunctionCallPart(
  response: Awaited<ReturnType<GoogleGenAIModelsLike['generateContent']>>,
): boolean {
  const parts = response.candidates?.[0]?.content?.parts;
  return Array.isArray(parts) && parts.some((part) => part?.functionCall !== undefined);
}

class InPlaceRetryableStructuredError extends TransientLlmError {
  constructor(message: string, statusCode?: number, cause?: unknown) {
    super(message, statusCode, cause);
    this.name = 'InPlaceRetryableStructuredError';
  }
}

function isFlexFallbackEligibleError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return error instanceof Error
      ? /\b429\b|RESOURCE_EXHAUSTED|\btimed?\s*out\b/i.test(error.message)
      : false;
  }
  const rec = error as Record<string, unknown>;
  const status =
    typeof rec.status === 'number'
      ? rec.status
      : typeof rec.statusCode === 'number'
        ? rec.statusCode
        : undefined;
  if (status === 429 || status === 408) {
    return true;
  }
  const name = typeof rec.name === 'string' ? rec.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') {
    return true;
  }
  const causeObj =
    rec.cause && typeof rec.cause === 'object' ? (rec.cause as Record<string, unknown>) : null;
  const code =
    typeof rec.code === 'string'
      ? rec.code
      : typeof causeObj?.code === 'string'
        ? causeObj.code
        : '';
  if (
    code === 'ETIMEDOUT' ||
    code === 'ECONNABORTED' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
  ) {
    return true;
  }
  const msg =
    typeof rec.message === 'string' ? rec.message : error instanceof Error ? error.message : '';
  return /\b429\b|RESOURCE_EXHAUSTED|\btimed?\s*out\b|headers timeout|body timeout|connect timeout|ETIMEDOUT|ECONNABORTED|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CONNECT_TIMEOUT/i.test(
    msg,
  );
}

function assertWithinQuestionDeadline(params: {
  deadlineMs?: number;
  questionId?: string;
  stage?: string;
}): void {
  if (params.deadlineMs !== undefined && Date.now() >= params.deadlineMs) {
    throw new QuestionDeadlineExceededError({
      deadlineMs: params.deadlineMs,
      questionId: params.questionId,
      stage: params.stage,
    });
  }
}

/**
 * Executes `models.generateContent`, routing via `flexClient` first when configured
 * with up to 6 attempts using capped jittered backoff (`3s, 6s, 12s, 24s, 45s, 60s`).
 * Unless `fallbackToStandard` is explicitly true (`VERTEX_FLEX_FALLBACK_STANDARD=true`),
 * failed Flex calls never silently fall back to Standard PayGo.
 */
export async function generateContentWithFlexFallback(params: {
  standardClient: GoogleGenAIClientLike;
  flexClient?: GoogleGenAIClientLike;
  model: string;
  role: LlmRole;
  stage: string;
  contents: ContentListUnion;
  config: Record<string, unknown>;
  fallbackToStandard?: boolean;
  deadlineMs?: number;
  questionId?: string;
  maxFlexAttempts?: number;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
}): Promise<Awaited<ReturnType<GoogleGenAIModelsLike['generateContent']>>> {
  const {
    standardClient,
    flexClient,
    model,
    role,
    stage,
    contents,
    config,
    fallbackToStandard = false,
    deadlineMs,
    questionId,
    maxFlexAttempts = FLEX_RETRY_MAX_ATTEMPTS,
    sleepFn = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    randomFn = Math.random,
  } = params;
  const request = { model, contents, config };

  if (flexClient) {
    const runFlexAttempt = async (
      attempt: number,
    ): Promise<Awaited<ReturnType<GoogleGenAIModelsLike['generateContent']>>> => {
      assertWithinQuestionDeadline({ deadlineMs, questionId, stage });

      try {
        const response = await flexClient.models.generateContent(request);
        const trafficType = (
          response.usageMetadata as { trafficType?: string } | undefined
        )?.trafficType;
        if (trafficType !== undefined && trafficType !== 'ON_DEMAND_FLEX') {
          console.warn(
            `[gemini-provider] Vertex Flex response returned unexpected trafficType="${trafficType}" (expected "ON_DEMAND_FLEX") for stage="${stage}" model="${model}"`,
          );
        }
        return response;
      } catch (err) {
        const retryable = isTransientError(err) || isFlexFallbackEligibleError(err);
        if (!retryable) {
          mapGeminiError(err, role, model);
        }

        if (attempt < maxFlexAttempts) {
          const delayMs = computeFlexRetryDelayMs(attempt, randomFn);
          if (deadlineMs !== undefined) {
            const remainingMs = deadlineMs - Date.now();
            if (remainingMs <= 0 || delayMs >= remainingMs) {
              throw new QuestionDeadlineExceededError({
                deadlineMs,
                questionId,
                stage,
              });
            }
          }
          await sleepFn(delayMs);
          return runFlexAttempt(attempt + 1);
        }

        if (!fallbackToStandard) {
          mapGeminiError(err, role, model);
        }

        assertWithinQuestionDeadline({ deadlineMs, questionId, stage });
        console.warn(
          `[gemini-provider] Vertex Flex PayGo failed after ${maxFlexAttempts} attempts (${err instanceof Error ? err.message : String(err)}); falling back to Standard PayGo for stage="${stage}" model="${model}"`,
        );
        try {
          return await standardClient.models.generateContent(request);
        } catch (stdErr) {
          mapGeminiError(stdErr, role, model);
        }
      }
    };

    return runFlexAttempt(1);
  }

  assertWithinQuestionDeadline({ deadlineMs, questionId, stage });
  try {
    return await standardClient.models.generateContent(request);
  } catch (err) {
    mapGeminiError(err, role, model);
  }
}

async function callStructuredGemini<T>(params: {
  client: GoogleGenAIClientLike;
  flexClient?: GoogleGenAIClientLike;
  fallbackToStandard?: boolean;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
  model: string;
  role: LlmRole;
  stage: string;
  systemInstruction: string;
  contents: ContentListUnion;
  schema: z.ZodType<T>;
  temperature?: number;
  ctx?: LlmCallContext;
}): Promise<LlmResponse<T>> {
  const {
    client,
    flexClient,
    fallbackToStandard,
    sleepFn,
    randomFn,
    model,
    role,
    stage,
    systemInstruction,
    contents,
    schema,
    ctx,
  } = params;
  const effectiveStage = ctx?.stage ?? stage;
  const bypassDeadline =
    ctx?.costTracker?.isDeadlineBypassed() === true ||
    effectiveStage === 'stage4_similarity_embedding' ||
    effectiveStage === 'stage4_dedup' ||
    effectiveStage === 'stage5_publish';
  const effectiveDeadlineMs = bypassDeadline
    ? undefined
    : (ctx?.deadlineMs ?? ctx?.costTracker?.deadlineMs);
  const allowJsonSyntaxRetry = JSON_SYNTAX_RETRY_STAGES.has(effectiveStage);

  const baseConfig: Record<string, unknown> = {
    responseMimeType: 'application/json',
  };
  if (supportsCustomTemperature(model)) {
    baseConfig.temperature = params.temperature ?? 0.2;
  }

  const startedAt = Date.now();
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedInputTokens = 0;
  let lastTrafficType: string | undefined;
  let totalCostUsd = 0;

  const executeAttempt = async (attemptInstruction: string): Promise<T> => {
    if (!bypassDeadline) {
      assertWithinQuestionDeadline({
        deadlineMs: effectiveDeadlineMs,
        questionId: ctx?.questionId,
        stage: effectiveStage,
      });
    }
    ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0, 0, {
      ignoreDeadline: bypassDeadline,
    });

    const attemptConfig: Record<string, unknown> = {
      ...baseConfig,
      systemInstruction: attemptInstruction,
    };

    let response: Awaited<ReturnType<GoogleGenAIModelsLike['generateContent']>>;
    try {
      response = await generateContentWithFlexFallback({
        standardClient: client,
        flexClient,
        fallbackToStandard,
        sleepFn,
        randomFn,
        deadlineMs: effectiveDeadlineMs,
        questionId: ctx?.questionId,
        model,
        role,
        stage: effectiveStage,
        contents,
        config: attemptConfig,
      });
    } catch (callErr) {
      const errUsageMeta =
        callErr && typeof callErr === 'object'
          ? (callErr as { usageMetadata?: Parameters<typeof extractUsage>[0] }).usageMetadata
          : undefined;
      if (errUsageMeta) {
        const usage = extractUsage(errUsageMeta);
        const attemptCostUsd = calculateTokenCostUsd(model, usage);
        ctx?.costTracker?.recordUsage({
          model,
          role,
          stage: effectiveStage,
          usage,
          costUsd: attemptCostUsd,
        });
      }
      throw callErr;
    }

    const usage = extractUsage(response.usageMetadata);
    const attemptCostUsd = calculateTokenCostUsd(model, usage);
    totalInputTokens += usage.inputTokens;
    totalOutputTokens += usage.outputTokens;
    totalCachedInputTokens += usage.cachedInputTokens ?? 0;
    if (usage.trafficType) {
      lastTrafficType = usage.trafficType;
    }
    totalCostUsd += attemptCostUsd;

    ctx?.costTracker?.recordUsage({
      model,
      role,
      stage: effectiveStage,
      usage,
      costUsd: attemptCostUsd,
    });

    const finishReason = response.candidates?.[0]?.finishReason;
    const rawTextTrimmed = response.text?.trim() ?? '';
    const spuriousFunctionCall = hasSpuriousFunctionCallPart(response);
    if (finishReason === 'MAX_TOKENS') {
      console.warn(
        `[gemini-provider] Gemini hit finishReason=MAX_TOKENS at stage="${effectiveStage}" model="${model}" (textLen=${(response.text ?? '').length}, recordedInputTokens=${usage.inputTokens}, recordedOutputTokens=${usage.outputTokens}, recordedCostUsd=${attemptCostUsd.toFixed(6)})`,
      );
    }

    try {
      const parsed = parseJsonResponse(response.text, schema, role, finishReason);
      if (rawTextTrimmed.length === 0 || spuriousFunctionCall) {
        throw new InPlaceRetryableStructuredError(
          `Empty or spurious functionCall response received from Gemini ${role}${finishReason ? ` (finishReason=${finishReason})` : ''}`,
        );
      }
      return parsed;
    } catch (parseErr) {
      const isEmptyFunctionCall =
        rawTextTrimmed.length === 0 && (spuriousFunctionCall || finishReason === 'STOP');
      if (finishReason === 'MAX_TOKENS' || isEmptyFunctionCall) {
        const msg =
          parseErr instanceof Error
            ? parseErr.message
            : `Truncated or empty response from Gemini ${role}`;
        throw new InPlaceRetryableStructuredError(msg, undefined, parseErr);
      }
      throw parseErr;
    }
  };

  let data: T;
  try {
    data = await executeAttempt(systemInstruction);
  } catch (err) {
    if (err instanceof InvalidJsonSyntaxError && allowJsonSyntaxRetry) {
      const retryInstruction = `${systemInstruction}\n\n${buildJsonRepairRetryInstruction(err.message)}`;
      data = await executeAttempt(retryInstruction);
    } else if (err instanceof InPlaceRetryableStructuredError) {
      const retryInstruction = `${systemInstruction}\n\n${buildEmptyOrTruncationRetryInstruction(err.message)}`;
      data = await executeAttempt(retryInstruction);
    } else {
      throw err;
    }
  }

  const aggregatedUsage: TokenUsage = {
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    totalTokens: totalInputTokens + totalOutputTokens,
    cachedInputTokens: totalCachedInputTokens,
    ...(lastTrafficType ? { trafficType: lastTrafficType } : {}),
  };

  return {
    data,
    meta: {
      model,
      role,
      stage: effectiveStage,
      latencyMs: Math.max(0, Date.now() - startedAt),
      usage: aggregatedUsage,
      estimatedCostUsd: totalCostUsd,
    },
  };
}

/**
 * Creates the full suite of JEE v2 providers authenticated via `@google/genai`
 * using either Vertex AI ADC (`GOOGLE_GENAI_USE_VERTEXAI=true`) or a single
 * `GEMINI_API_KEY`.
 */
export function createGeminiProviders(
  options: CreateGeminiProvidersOptions = {},
): PipelineProviders {
  const env = options.env ?? loadPipelineEnv();
  const useVertexAi = options.vertexai ?? env.GOOGLE_GENAI_USE_VERTEXAI;
  const useFlexPaygo = options.vertexFlexPaygo ?? env.VERTEX_FLEX_PAYGO;
  const fallbackToStandard =
    options.fallbackToStandardOnFlexFailure ?? env.VERTEX_FLEX_FALLBACK_STANDARD;

  let client: GoogleGenAIClientLike;
  let flexClient: GoogleGenAIClientLike | undefined = options.flexClient;

  if (options.client) {
    client = options.client;
  } else if (useVertexAi) {
    const vertex = requireVertexConfig({
      GOOGLE_GENAI_USE_VERTEXAI: true,
      GOOGLE_CLOUD_PROJECT: options.project ?? env.GOOGLE_CLOUD_PROJECT,
      GOOGLE_CLOUD_LOCATION: options.location ?? env.GOOGLE_CLOUD_LOCATION,
    });
    if (useFlexPaygo) {
      assertVertexFlexLocation(vertex.location);
      flexClient = new GoogleGenAI({
        vertexai: true,
        project: vertex.project,
        location: vertex.location,
        httpOptions: {
          headers: { ...VERTEX_FLEX_PAYGO_HTTP_OPTIONS.headers },
          timeout: VERTEX_FLEX_PAYGO_HTTP_OPTIONS.timeout,
        },
      });
    }
    client = new GoogleGenAI({
      vertexai: true,
      project: vertex.project,
      location: vertex.location,
    });
  } else {
    client = new GoogleGenAI({
      apiKey: requireGeminiApiKey(options.apiKey ?? env.GEMINI_API_KEY),
    });
  }

  const invokeStructured = <T>(params: {
    model: string;
    role: LlmRole;
    stage: string;
    systemInstruction: string;
    contents: ContentListUnion;
    schema: z.ZodType<T>;
    temperature?: number;
    ctx?: LlmCallContext;
  }): Promise<LlmResponse<T>> =>
    callStructuredGemini<T>({
      ...params,
      client,
      flexClient,
      fallbackToStandard,
      sleepFn: options.sleepFn,
      randomFn: options.randomFn,
    });

  const models: GeminiModelsConfig = {
    generator: options.models?.generator ?? env.GEMINI_GENERATOR_MODEL,
    solverA: options.models?.solverA ?? env.GEMINI_SOLVER_A_MODEL,
    solverB: options.models?.solverB ?? env.GEMINI_SOLVER_B_MODEL,
    vlm: options.models?.vlm ?? env.GEMINI_VLM_MODEL,
    judge: options.models?.judge ?? env.GEMINI_JUDGE_MODEL,
    light: options.models?.light ?? env.GEMINI_LIGHT_MODEL,
    embedder: EMBEDDING_MODEL,
  };

  if (
    (options.requireDistinctSolverModels ?? true) &&
    models.solverA === models.solverB
  ) {
    throw new PermanentLlmError(
      `Dual-solver independence requires distinct Solver A and Solver B models (both configured as "${models.solverA}")`,
    );
  }

  const PHYSICS_PLOT_2D_CUE_RE =
    /\b(?:plot_2d|p-?v\b|t-?s\b|p-?t\b|v-?t\b|indicator\s+diagram|thermodynamic\s+cycle|carnot\s+cycle|hysteresis|i-?v\s+curve|p-?v\s+diagram|graph\b|plot\b)/i;

  function hasPlot2dPrimitive(primitives: unknown): boolean {
    if (!primitives || typeof primitives !== 'object') {
      return false;
    }
    const items = (primitives as { primitives?: unknown }).primitives;
    if (!Array.isArray(items)) {
      return false;
    }
    return items.some(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        (entry as { type?: unknown }).type === 'plot_2d',
    );
  }

  function usesPhysicsPlot2d(params: {
    chapter?: string | null;
    modelingNotes?: string | null;
    statement?: string | null;
    feedback?: string | null;
    primitives?: unknown;
    apparatus?: string | null;
    concepts?: readonly string[];
  }): boolean {
    if (hasPlot2dPrimitive(params.primitives)) {
      return true;
    }
    const textParts = [
      params.chapter,
      params.modelingNotes,
      params.statement,
      params.feedback,
      params.apparatus,
      ...(params.concepts ?? []),
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .join(' ');
    return PHYSICS_PLOT_2D_CUE_RE.test(textParts);
  }

  function resolveDiagramContractsForPrompt(params: {
    subBranch: SubBranch;
    hasDiagram: boolean;
    physicsUsesPlot2d?: boolean;
  }): string[] {
    if (!params.hasDiagram) {
      return [];
    }
    if (params.subBranch === 'physics') {
      return params.physicsUsesPlot2d
        ? [PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT, '', PLOT_2D_PRIMITIVES_CONTRACT]
        : [PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT];
    }
    if (params.subBranch === 'physical_chem' || params.subBranch === 'math') {
      return [PLOT_2D_PRIMITIVES_CONTRACT];
    }
    return [];
  }

  const generator: GeneratorLlmProvider = {
    model: models.generator,

    generateVerificationModel(input: GenerateModelInput, ctx?: LlmCallContext) {
      const requiresDiagram =
        input.requiresDiagram ??
        requiresQuestionDiagram({
          questionId: input.composition.questionId,
          sub_branch: input.composition.sub_branch,
          chapter: input.composition.chapter,
          composition: input.composition,
        });
      const subBranch = input.composition.sub_branch;
      const chemistryDepthInstructions = buildChemistryDepthInstructions(subBranch);
      const isSympyDiagramBranch =
        subBranch === 'physics' || subBranch === 'physical_chem' || subBranch === 'math';
      const hasDiagram = Boolean(requiresDiagram && isSympyDiagramBranch);
      const diagramContracts = resolveDiagramContractsForPrompt({
        subBranch,
        hasDiagram,
        physicsUsesPlot2d: usesPhysicsPlot2d({
          chapter: input.composition.chapter,
          apparatus: input.composition.apparatus_or_object?.concept_name ?? null,
          concepts: input.composition.selected_concepts.map((c) => c.concept_name),
        }),
      });
      const answerLayout = resolveTargetAnswerLayout(
        input.composition.question_type,
        input,
        undefined,
        options.randomIndex,
      );
      const layoutInstruction = buildTargetAnswerLayoutInstruction(
        input.composition.question_type,
        answerLayout,
        'code_model',
      );
      const recentScenariosBlock = buildRecentPublishedStemsInstruction(
        input.recentPublishedStems,
      );
      let diagramRequirementNote: string | null = null;
      if (subBranch === 'physics' && requiresDiagram) {
        diagramRequirementNote =
          'PHYSICS DIAGRAM REQUIREMENT: requires_diagram=true for this visual Physics chapter/setup. You MUST emit a valid, non-empty `diagram_primitives` object (`primitives.length >= 1`) that faithfully depicts the blocks/pulleys/inclines, rigid bodies, circuits, lenses/prisms/rays, fields/loops, cavities, or P-V cycles in the problem.';
      } else if (subBranch === 'physical_chem' && requiresDiagram) {
        diagramRequirementNote =
          'PHYSICAL CHEMISTRY GRAPH REQUIREMENT: requires_diagram=true for this scenario. You MUST emit a valid, non-empty `diagram_primitives` object using `plot_2d` (P-V/P-T/V-T cycles, Arrhenius/kinetics plots, titration S-curves, Raoult deviations, or radial distribution curves).';
      } else if (subBranch === 'math' && requiresDiagram) {
        diagramRequirementNote =
          'MATHEMATICS GRAPH REQUIREMENT: requires_diagram=true for this curve/region setup. You MUST emit a valid, non-empty `diagram_primitives` object using `plot_2d`.';
      }
      return invokeStructured({
        model: models.generator,
        role: 'generator',
        stage: 'stage2_code_model',
        systemInstruction: [
          'You are an IIT-JEE Advanced problem architect. Build a rigorous, self-contained SymPy or RDKit verification script BEFORE writing problem prose. Never reference or imitate any raw PYQ wording. Declare all physical constants and finite numerical tolerances explicitly. For SymPy match_list questions, represent EVERY choice A–D as sp.Tuple(i, j, k, l) (e.g., sp.Tuple(4, 3, 1, 2)), NEVER sp.Symbol("A") or arrow strings "P -> 4". For organic_chem, always populate a non-empty rdkit_payload.steps array (never empty steps: []), verify ALL reactant and product SMILES in RDKit, and put ONLY starting-material/stem SMILES in stem_smiles (or mark them role="reactant"); strictly name drawn stem molecules sequentially as "Compound 1", "Compound 2", "Compound 3" (set label="Compound 1", etc. on reactant entries, and NEVER name them "Compound P", "Compound X", or "Compound A"); NEVER put target products or answer SMILES in stem_smiles.',
          ...(hasDiagram
            ? [
                'When `requires_diagram: true` or `diagram_requirement_instruction` is provided in the user payload, emit a valid non-empty `diagram_primitives` object (`primitives.length >= 1`) matching the diagram contract below.',
              ]
            : ['Omit `diagram_primitives` (do not emit empty or placeholder diagrams).']),
          'When `target_layout_instruction` is provided in the user payload, follow it strictly.',
          ...diagramContracts,
          ...chemistryDepthInstructions,
          '',
          VERIFICATION_MODEL_SPEC_CONTRACT,
          ...(recentScenariosBlock ? ['', recentScenariosBlock] : []),
        ].join('\n'),
        contents: JSON.stringify({
          ...input.composition,
          ...answerLayout,
          ...(hasDiagram ? { requires_diagram: true } : {}),
          ...(diagramRequirementNote
            ? { diagram_requirement_instruction: diagramRequirementNote }
            : {}),
          ...(layoutInstruction ? { target_layout_instruction: layoutInstruction } : {}),
        }),
        schema: VerificationModelSpecSchema,
        temperature: 0.3,
        ctx,
      });
    },

    synthesizeDiagramPrimitives(
      input: SynthesizeDiagramPrimitivesInput,
      ctx?: LlmCallContext,
    ) {
      const subBranch = input.draft.sub_branch;
      const diagramContracts = resolveDiagramContractsForPrompt({
        subBranch,
        hasDiagram:
          subBranch === 'physics' || subBranch === 'physical_chem' || subBranch === 'math',
        physicsUsesPlot2d: usesPhysicsPlot2d({
          chapter: input.draft.chapter,
          statement: input.draft.statement,
          modelingNotes: input.modelSpec?.modeling_notes ?? null,
          primitives: input.modelSpec?.diagram_primitives,
          apparatus: input.draft.apparatus_or_object ?? null,
          concepts: input.draft.atomic_concepts,
        }),
      });
      return invokeStructured({
        model: models.generator,
        role: 'generator',
        stage: 'stage3_diagram_synthesis',
        systemInstruction: [
          'Generate clean, accurate declarative `diagram_primitives` JSON for this verified JEE Advanced question (Physics schematic or Physical Chemistry / Mathematics `plot_2d` graph according to `sub_branch` in the user payload) so `sandboxes/sympy/diagram_svg.py` can render a crisp student-facing schematic/plot before VLM verification.',
          'Return ONLY a raw JSON object matching the `diagram_primitives` object schema (no markdown fences), with non-empty `primitives` (`primitives.length >= 1`).',
          ...(diagramContracts.length > 0 ? ['', ...diagramContracts] : []),
        ].join('\n'),
        contents: JSON.stringify(
          stripSvgPayloadsForPrompt({
            chapter: input.draft.chapter,
            sub_branch: input.draft.sub_branch,
            statement: input.draft.statement,
            atomic_concepts: input.draft.atomic_concepts,
            apparatus_or_object: input.draft.apparatus_or_object ?? null,
            declared_constants: input.draft.declared_constants,
            modeling_notes: input.modelSpec?.modeling_notes ?? null,
          }),
        ),
        schema: DiagramPrimitivesPayloadSchema,
        temperature: 0.2,
        ctx,
      });
    },

    repairDiagramPrimitives(
      input: RepairDiagramPrimitivesInput,
      ctx?: LlmCallContext,
    ) {
      const subBranch = input.draft.sub_branch;
      const previousPrimitives =
        input.previousPrimitives ?? input.modelSpec?.diagram_primitives ?? null;
      const diagramContracts = resolveDiagramContractsForPrompt({
        subBranch,
        hasDiagram:
          subBranch === 'physics' || subBranch === 'physical_chem' || subBranch === 'math',
        physicsUsesPlot2d: usesPhysicsPlot2d({
          chapter: input.draft.chapter,
          statement: input.draft.statement,
          modelingNotes: input.modelSpec?.modeling_notes ?? null,
          feedback: input.feedback,
          primitives: previousPrimitives,
          apparatus: input.draft.apparatus_or_object ?? null,
          concepts: input.draft.atomic_concepts,
        }),
      });
      return invokeStructured({
        model: models.generator,
        role: 'repair',
        stage: `stage4_repair_diagram_attempt_${input.attempt}`,
        systemInstruction: [
          'Repair ONLY the declarative `diagram_primitives` JSON for this verified JEE Advanced question using the VLM visual critique and issues below so `sandboxes/sympy/diagram_svg.py` renders an accurate, non-overlapping, leak-free SVG. Preserve the verified problem text, options, solution, and math verbatim — return ONLY the updated `diagram_primitives` JSON object (no prose or VerificationModelSpec). For `plot_2d`, NEVER plot solution steps, intermediate calculated compositions/values, or the final numerical answer on the graph—show only the problem\'s given curves, axes, and initial state.',
          'Return ONLY a raw JSON object matching the `diagram_primitives` object schema (no markdown fences), with non-empty `primitives` (`primitives.length >= 1`).',
          ...(diagramContracts.length > 0 ? ['', ...diagramContracts] : []),
        ].join('\n'),
        contents: JSON.stringify(
          stripSvgPayloadsForPrompt({
            chapter: input.draft.chapter,
            sub_branch: input.draft.sub_branch,
            statement: input.draft.statement,
            options: input.draft.options,
            atomic_concepts: input.draft.atomic_concepts,
            apparatus_or_object: input.draft.apparatus_or_object ?? null,
            declared_constants: input.draft.declared_constants,
            modeling_notes: input.modelSpec?.modeling_notes ?? null,
            previous_diagram_primitives: previousPrimitives,
            vlm_feedback: input.feedback,
            vlm_issues: input.issues ?? [],
            attempt: input.attempt,
          }),
        ),
        schema: DiagramPrimitivesPayloadSchema,
        temperature: 0.15,
        ctx,
      });
    },

    wrapVerifiedProblemProse(input: WrapProseInput, ctx?: LlmCallContext) {
      const questionType = input.modelSpec.question_type;
      const verifiedOptionKeyMap = extractVerifiedOptionKeyMap({
        questionType,
        sandboxOutput: input.sandboxOutput,
        modelSpec: input.modelSpec,
      });
      const lockedLayout = deriveTargetLayoutFromOptionKeyMap(
        questionType,
        verifiedOptionKeyMap,
      );
      const answerLayout =
        lockedLayout ??
        resolveTargetAnswerLayout(
          questionType,
          input,
          input.modelSpec,
          options.randomIndex,
        );
      const layoutInstruction = buildTargetAnswerLayoutInstruction(
        questionType,
        answerLayout,
        'prose_wrap',
      );
      const optionKeyLockInstruction = buildOptionKeyLockInstruction(
        verifiedOptionKeyMap,
        false,
        questionType,
      );
      const renderedDiagramLabels =
        input.modelSpec.verification_route === 'rdkit' && input.diagramSvg
          ? resolveExpectedRdkitStemLabels({
              modelSpec: input.modelSpec,
              sandboxOutput: input.sandboxOutput,
              diagramSvg: input.diagramSvg,
            })
          : [];
      const sanitizedPromptPayload = stripSvgPayloadsForPrompt({
        composition: input.composition,
        modelSpec: input.modelSpec,
        sandboxOutput: input.sandboxOutput,
        ...(verifiedOptionKeyMap
          ? {
              verified_option_key_map: {
                ...(verifiedOptionKeyMap.options !== undefined
                  ? { options: verifiedOptionKeyMap.options }
                  : {}),
                ...(verifiedOptionKeyMap.correct_keys !== undefined
                  ? { correct_keys: verifiedOptionKeyMap.correct_keys }
                  : {}),
              },
            }
          : {}),
        has_diagram: Boolean(input.diagramSvg),
        ...(renderedDiagramLabels.length > 0
          ? { rendered_diagram_labels: renderedDiagramLabels }
          : {}),
        ...(optionKeyLockInstruction
          ? { option_key_lock_instruction: optionKeyLockInstruction }
          : {}),
        ...(layoutInstruction ? { target_layout_instruction: layoutInstruction } : {}),
        ...answerLayout,
      });
      return invokeStructured<QuestionDraft>({
        model: models.generator,
        role: 'generator',
        stage: 'stage2_prose_wrap',
        systemInstruction: [
          'Wrap the sandbox-verified mathematical/chemical model into a crisp JEE Advanced question with balanced LaTeX formatting, misconception-driven distractors, explicit declared constants, and step-by-step derivation matching the verified output exactly. Preserve numerical_tolerance, declared_constants, verification_script, and set diagram_source=null (the pipeline attaches any sandbox-rendered diagram automatically). Set distractors_verified=true. Escape all LaTeX backslashes as \\\\ in JSON strings, never nest $ inside $$...$$, and always pair every \\left with \\right (or \\right.).',
          'RDKit Compound Label Rule: Whenever modelSpec.verification_route="rdkit" and a stem diagram is rendered (has_diagram=true), you MUST refer to every drawn molecule in statement, options, and solution strictly using the sequential caption labels rendered by RDKit in rendered_diagram_labels ("Compound 1", "Compound 2", "Compound 3", etc., or explicit custom reactant label if set). NEVER rename them to "Compound P", "Compound X", or "Compound A".',
          'OPTION-KEY LOCK RULE (1-TO-1 MATCH REQUIRED): Whenever verified_option_key_map, option_key_lock_instruction, or target_layout_instruction is present in the user payload (including paragraph correct_keys), option letters (A, B, C, D) and correct_answer MUST match them 1-to-1 verbatim — NEVER re-order or re-letter choices in prose or solution.',
          ...buildChemistryDepthInstructions(input.composition.sub_branch),
          '',
          QUESTION_DRAFT_CONTRACT,
        ].join('\n'),
        contents: JSON.stringify(sanitizedPromptPayload),
        schema: QuestionDraftSchema,
        temperature: 0.2,
        ctx,
      });
    },

    generateRagQuestion(input: GenerateRagQuestionInput, ctx?: LlmCallContext) {
      const questionType = input.composition.question_type;
      const answerLayout = resolveTargetAnswerLayout(
        questionType,
        input,
        undefined,
        options.randomIndex,
      );
      const layoutInstruction = buildTargetAnswerLayoutInstruction(
        questionType,
        answerLayout,
      );
      const recentScenariosBlock = buildRecentPublishedStemsInstruction(
        input.recentPublishedStems,
      );
      return invokeStructured<QuestionDraft>({
        model: models.generator,
        role: 'generator',
        stage: 'stage2_rag_synthesis',
        systemInstruction: [
          'Synthesize a JEE Advanced Inorganic Chemistry question strictly grounded in the provided NCERT chunks. All Inorganic Chemistry facts, reactions, color changes, and exceptions must come strictly from NCERT Class 11 & 12 textbooks — never from J.D. Lee or other reference books. Do not introduce ungrounded exceptions or out-of-NCERT content. Set verification_route="rag", subject="Chemistry", sub_branch="inorganic_chem", diagram_source=null, declared_constants={}, distractors_verified=true, verification_script="rag:<chunk_ids>", and verification_output={"grounded_chunks": [<chunk_ids>]}.',
          'When `target_layout_instruction` is provided in the user payload, follow that constraint strictly.',
          ...buildChemistryDepthInstructions('inorganic_chem'),
          '',
          QUESTION_DRAFT_CONTRACT,
          ...(recentScenariosBlock ? ['', recentScenariosBlock] : []),
        ].join('\n'),
        contents: JSON.stringify({
          ...input.composition,
          ...answerLayout,
          ...(layoutInstruction ? { target_layout_instruction: layoutInstruction } : {}),
        }),
        schema: QuestionDraftSchema,
        temperature: 0.2,
        ctx,
      });
    },

    async repairDraft(input: RepairDraftInput, ctx?: LlmCallContext) {
      const preservedDiagramSource =
        typeof input.previousDraft.diagram_source === 'string' &&
        input.previousDraft.diagram_source.trim().length > 0
          ? input.previousDraft.diagram_source
          : null;
      const originalRenderSvg =
        input.composition.verification_route === 'rdkit' &&
        (preservedDiagramSource !== null ||
          input.originalModelSpec?.rdkit_payload?.render_svg === true);
      const subBranch = input.composition.sub_branch;
      const isSympyDiagramBranch =
        subBranch === 'physics' || subBranch === 'physical_chem' || subBranch === 'math';
      const initialHadDiagramPrimitives =
        isSympyDiagramBranch &&
        isNonEmptyDiagramPrimitives(input.originalModelSpec?.diagram_primitives);
      const sympyDiagramLocked =
        isSympyDiagramBranch &&
        (input.requiresDiagram === true ||
          preservedDiagramSource !== null ||
          initialHadDiagramPrimitives);
      const isDiagramFailure =
        input.failureStage === 'stage3_vlm_consistency' ||
        input.failureStage === 'stage3_diagram_synthesis' ||
        input.failureStage === 'stage4_repair_diagram_policy';
      const needsDiagramContract =
        isSympyDiagramBranch && (sympyDiagramLocked || isDiagramFailure);
      const repairDiagramContracts = resolveDiagramContractsForPrompt({
        subBranch,
        hasDiagram: needsDiagramContract,
        physicsUsesPlot2d: usesPhysicsPlot2d({
          chapter: input.composition.chapter,
          statement: input.previousDraft.statement,
          modelingNotes: input.originalModelSpec?.modeling_notes ?? null,
          feedback: input.feedback,
          primitives: input.originalModelSpec?.diagram_primitives,
          apparatus: input.composition.apparatus_or_object?.concept_name ?? null,
          concepts: input.composition.selected_concepts.map((c) => c.concept_name),
        }),
      });
      const fallbackDifficulty =
        (input.previousDraft as { difficulty?: QuestionDraft['difficulty'] | null }).difficulty ??
        'medium';
      const verifiedOptionKeyMap = extractVerifiedOptionKeyMap({
        questionType: input.previousDraft.question_type,
        verificationOutput: input.previousDraft.verification_output,
        modelSpec: input.originalModelSpec ?? undefined,
      });
      const optionKeyLockInstruction = buildOptionKeyLockInstruction(
        verifiedOptionKeyMap,
        true,
        input.previousDraft.question_type,
      );
      const renderedDiagramLabels =
        input.composition.verification_route === 'rdkit' && preservedDiagramSource
          ? resolveExpectedRdkitStemLabels({ diagramSvg: preservedDiagramSource })
          : [];
      const { model: repairModel, stage: repairStage } = resolveRepairModelAndStage(
        input.failureStage,
        input.attempt,
        models,
      );
      const sanitizedRepairPayload = stripSvgPayloadsForPrompt({
        composition: input.composition,
        previousDraft: input.previousDraft,
        failureStage: input.failureStage,
        feedback: input.feedback,
        traceback: input.traceback ?? null,
        attempt: input.attempt,
        has_diagram: Boolean(preservedDiagramSource),
        ...(originalRenderSvg ? { original_render_svg: true } : {}),
        ...(sympyDiagramLocked
          ? {
              requires_diagram: true,
              original_has_diagram_primitives: initialHadDiagramPrimitives,
            }
          : {}),
        ...(verifiedOptionKeyMap
          ? {
              verified_option_key_map: {
                ...(verifiedOptionKeyMap.options !== undefined
                  ? { options: verifiedOptionKeyMap.options }
                  : {}),
                ...(verifiedOptionKeyMap.correct_keys !== undefined
                  ? { correct_keys: verifiedOptionKeyMap.correct_keys }
                  : {}),
              },
            }
          : {}),
        ...(optionKeyLockInstruction
          ? { option_key_lock_instruction: optionKeyLockInstruction }
          : {}),
        ...(renderedDiagramLabels.length > 0
          ? { rendered_diagram_labels: renderedDiagramLabels }
          : {}),
      });
      const frozenSympyBaseSpec: VerificationModelSpec | null =
        input.failureStage === 'stage3_vlm_consistency' &&
        input.previousDraft.verification_route === 'sympy'
          ? input.originalModelSpec?.verification_route === 'sympy'
            ? input.originalModelSpec
            : input.previousDraft.verification_script.trim().length > 0
              ? {
                  verification_route: 'sympy',
                  question_type: input.previousDraft.question_type,
                  sub_branch: input.previousDraft.sub_branch,
                  chapter: input.previousDraft.chapter,
                  verification_script: input.previousDraft.verification_script,
                  declared_constants: input.previousDraft.declared_constants,
                  numerical_tolerance: input.previousDraft.numerical_tolerance ?? null,
                  expected_sanity_checks: [],
                  correct_answer_preview: input.previousDraft.correct_answer,
                  ...(input.previousDraft.options !== null
                    ? { options_preview: input.previousDraft.options }
                    : {}),
                  modeling_notes: 'Frozen SymPy verification model from verified draft.',
                }
              : null
          : null;
      const res = await invokeStructured({
        model: repairModel,
        role: 'repair',
        stage: repairStage,
        systemInstruction: [
          'Repair the JEE Advanced draft using the exact sandbox traceback, VLM critique, structural LaTeX errors, similarity failure, or dual-solver discrepancy. Fix unstated assumptions, sign errors, or ambiguities without altering syllabus compliance and never lower the existing difficulty level. If repairing a VLM answer-leak rejection (organic_chem), remove target products/answers from stem_smiles / role="reactant" (keep them as role="product") and keep starting-material stem_smiles / role="reactant" with render_svg=true — NEVER flip rdkit_payload.render_svg to false when original_render_svg is true (or has_diagram=true). For Physics, Physical Chemistry, or Mathematics questions with requires_diagram=true or has_diagram=true, NEVER strip diagram_primitives from updatedVerificationSpec or delete the diagram; instead fix the diagram_primitives / plot_2d spec (using Unicode symbols, 20px-snapped circuits, and >=14px label offsets). For organic_chem (rdkit) drafts with a stem diagram, always populate non-empty rdkit_payload.steps if updatedVerificationSpec is supplied and always refer to each drawn molecule strictly by the EXACT RDKit caption label in rendered_diagram_labels ("Compound 1", "Compound 2", "Compound 3", etc., or explicit custom reactant label) — never rename them to "Compound P", "Compound X", or "Compound A". When repairing stage4_structural LaTeX errors, never nest single $ inside $$...$$ and always pair every \\left with \\right (or \\right.). When repairing stage4_similarity failures, replace the underlying physical/chemical scenario with a genuinely distinct setup instead of light paraphrasing. Always escape every backslash as \\\\ in JSON strings.',
          'OPTION-KEY LOCK RULE (1-TO-1 MATCH REQUIRED): Whenever verified_option_key_map or option_key_lock_instruction is present in the user payload, align options and correct_answer in draft back to verified_option_key_map / previousDraft.verification_output 1-to-1 verbatim rather than re-lettering in prose.',
          ...buildChemistryDepthInstructions(subBranch),
          ...(repairDiagramContracts.length > 0 ? ['', ...repairDiagramContracts] : []),
          '',
          REPAIR_DRAFT_PAYLOAD_CONTRACT,
        ].join('\n'),
        contents: JSON.stringify(sanitizedRepairPayload),
        schema: createRepairPayloadSchemaWithFallbackDifficulty(
          fallbackDifficulty,
          frozenSympyBaseSpec,
        ),
        temperature: 0.15,
        ctx,
      });

      if (
        originalRenderSvg &&
        res.data.updatedVerificationSpec?.verification_route === 'rdkit' &&
        res.data.updatedVerificationSpec.rdkit_payload
      ) {
        if (res.data.updatedVerificationSpec.rdkit_payload.render_svg === false) {
          throw new PermanentLlmError(
            'stage4_repair cannot flip rdkit_payload.render_svg to false when render_svg was originally true; preserve render_svg=true with starting-material stem_smiles / role="reactant" structures',
          );
        }
        if (res.data.updatedVerificationSpec.rdkit_payload.render_svg === undefined) {
          res.data.updatedVerificationSpec.rdkit_payload.render_svg = true;
        }
      }

      if (sympyDiagramLocked) {
        if (
          res.data.updatedVerificationSpec &&
          !isNonEmptyDiagramPrimitives(res.data.updatedVerificationSpec.diagram_primitives)
        ) {
          if (initialHadDiagramPrimitives) {
            throw new PermanentLlmError(
              `stage4_repair cannot strip or empty diagram_primitives on a diagram-locked ${subBranch} question`,
            );
          }
          if (
            input.originalModelSpec?.diagram_primitives &&
            isNonEmptyDiagramPrimitives(input.originalModelSpec.diagram_primitives)
          ) {
            res.data.updatedVerificationSpec.diagram_primitives =
              input.originalModelSpec.diagram_primitives;
          } else {
            throw new PermanentLlmError(
              `stage4_repair updatedVerificationSpec must include non-empty diagram_primitives for a diagram-locked ${subBranch} question`,
            );
          }
        }
        if (
          input.failureStage.startsWith('stage3_') &&
          !res.data.updatedVerificationSpec &&
          !(
            typeof res.data.draft.diagram_source === 'string' &&
            res.data.draft.diagram_source.trim().length > 0
          )
        ) {
          throw new PermanentLlmError(
            `stage4_repair cannot null out diagram_source when repairing a Stage 3 ${subBranch} diagram failure without updatedVerificationSpec.diagram_primitives`,
          );
        }
      }

      if (
        preservedDiagramSource !== null &&
        !input.failureStage.startsWith('stage3_') &&
        !res.data.updatedVerificationSpec &&
        res.data.draft.diagram_source == null
      ) {
        return {
          ...res,
          data: {
            ...res.data,
            draft: {
              ...res.data.draft,
              diagram_source: preservedDiagramSource,
            },
          },
        };
      }
      return res;
    },
  };

  function createSolver(
    solverId: 'solver_a' | 'solver_b',
    model: string,
    promptFocus: string,
  ): SolverLlmProvider {
    return {
      solverId,
      model,
      solveBlind(input: BlindSolveInput, ctx?: LlmCallContext) {
        const effectiveModel = resolveEffectiveSolverModel(
          solverId,
          model,
          input.sub_branch,
        );
        return invokeStructured({
          model: effectiveModel,
          role: solverId,
          stage: `stage4_${solverId}`,
          systemInstruction: [
            `You are independent JEE Advanced ${solverId.toUpperCase()} (${promptFocus}). Solve blind without seeing any official solution. Anti-"Wrong Physics" Rule: you MUST explicitly populate "assumptions" (non-empty), "boundary_conditions", "conservation_laws", and "reasoning_before_code" BEFORE writing Python verification code or stating "final_answer". Flag "is_underspecified": true if any physical condition or constant is missing; otherwise set "is_underspecified": false and "ambiguity_notes": null.`,
            '',
            buildSolverContract(solverId, effectiveModel),
          ].join('\n'),
          contents: JSON.stringify(stripSvgPayloadsForPrompt(input)),
          schema: SolverAssumptionPayloadSchema,
          temperature: 0.1,
          ctx,
        });
      },
    };
  }

  const solverA = createSolver(
    'solver_a',
    models.solverA,
    'first-principles symbolic & physical-assumption verifier',
  );
  const solverB = createSolver(
    'solver_b',
    models.solverB,
    'independent alternative-method & edge-case adversarial verifier',
  );

  const vlm: VlmLlmProvider = {
    model: models.vlm,
    async verifyDiagramConsistency(input: VlmVerifyInput, ctx?: LlmCallContext) {
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
      const pngBase64 = rasterizeSvgToPngBase64(input.diagramSvg);
      return invokeStructured({
        model: models.vlm,
        role: 'vlm',
        stage: 'stage3_vlm_consistency',
        systemInstruction: [
          'Inspect the rendered diagram alongside the JEE Advanced problem text. Verify that all labels, angles, circuit elements, and stereocenters match the text without visual overlap or hallucinated details. CRITICAL ANSWER-LEAK CHECK (especially for Organic Chemistry / Chemistry): if the diagram depicts the target product, answer molecule, or a reaction scheme revealing the product being asked for in the question stem (e.g., product P/Q or an answer option), you MUST REJECT IT (set "leaks_answer": true, "passed": false, and explain the leaked product in "critique" and "issues").',
          '',
          VLM_CRITIQUE_FAIL_CRITERIA,
          '',
          VLM_CONSISTENCY_CONTRACT,
        ].join('\n'),
        contents: [
          {
            text: JSON.stringify({
              questionId: input.questionId,
              sub_branch: input.sub_branch,
              statement: input.statement,
              options: input.options,
              expectedLabels: input.expectedLabels,
              stereocenters: input.stereocenters,
            }),
          },
          {
            inlineData: {
              mimeType: 'image/png',
              data: pngBase64,
            },
          },
        ],
        schema: VlmConsistencyVerdictSchema,
        temperature: 0.1,
        ctx,
      });
    },
  };

  const judge: JudgeLlmProvider = {
    model: models.judge,

    evaluateQualityAndSyllabus(input: QualitySyllabusJudgeInput, ctx?: LlmCallContext) {
      return invokeStructured({
        model: resolveQualityJudgeModel(models.judge),
        role: 'judge',
        stage: 'stage4_syllabus_quality_gate',
        systemInstruction: [
          QUALITY_JUDGE_RUBRIC,
          '',
          'Syllabus: "chapter" was already chosen from the approved JEE Advanced syllabus list, so NEVER reject a question because of its chapter (for example Solid State or s-Block Elements, which JEE Advanced still includes even though JEE Main dropped them). Check only whether the solution itself remains strictly within the current JEE Advanced syllabus, and reject any solution needing elliptic integrals, PDEs, transistors, or undergraduate-only theorems. For Inorganic Chemistry questions, flag and reject (set syllabus_verified=false, passed=false, and list the offending topic in detected_banned_topics) any question that relies on out-of-NCERT / J.D. Lee-only facts or exceptions (all facts, reactions, color changes, and exceptions must come strictly from NCERT Class 11 & 12 textbooks).',
          '',
          SYLLABUS_QUALITY_GATE_CONTRACT,
        ].join('\n'),
        contents: JSON.stringify(
          stripSvgPayloadsForPrompt(buildQualityJudgePayload(input.draft)),
        ),
        schema: SyllabusQualityGateResultSchema,
        temperature: 0.1,
        ctx,
      });
    },

    checkSolutionConsistency(input: SolutionConsistencyInput, ctx?: LlmCallContext) {
      const consistencyModel = resolveSolutionConsistencyModel(models.judge);
      return invokeStructured({
        model: consistencyModel,
        role: 'judge',
        stage: 'stage4_solution_consistency',
        systemInstruction: [
          'Verify that the written derivation logically reaches correct_answer without skipping steps or contradicting verification_output. Set "passed": true whenever derivation_matches_answer=true, skipped_steps_detected=false, and contradicts_verifier=false — never mark passed=false if your own analysis confirms all steps and the final answer are consistent.',
          '',
          SOLUTION_CONSISTENCY_CONTRACT,
        ].join('\n'),
        contents: JSON.stringify({
          statement: input.draft.statement,
          correct_answer: input.draft.correct_answer,
          solution: input.draft.solution,
          solution_steps: input.draft.solution_steps,
          verification_output: input.draft.verification_output,
        }),
        schema: SolutionConsistencyGateResultSchema,
        temperature: 0.1,
        ctx,
      });
    },

    verifyInorganicFacts(input: InorganicFactCheckInput, ctx?: LlmCallContext) {
      return invokeStructured({
        model: models.judge,
        role: 'fact_checker',
        stage: 'stage2_rag_fact_check',
        systemInstruction: [
          'Fact-check every inorganic chemistry claim in the draft strictly against the provided NCERT Class 11 & 12 textbook chunks. Reject any hallucinated exception, ungrounded trend, or out-of-NCERT / J.D. Lee-only claim.',
          '',
          FACT_CHECK_JUDGE_CONTRACT,
        ].join('\n'),
        contents: JSON.stringify({
          chunks: input.composition.inorganic_chunks,
          draft: input.draft,
        }),
        schema: FactCheckJudgeResultSchema,
        temperature: 0.1,
        ctx,
      });
    },
  };

  const embedder: EmbeddingProvider = {
    model: EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,

    async embedText(text: string, ctx?: LlmCallContext): Promise<EmbeddingResponse> {
      const embedStage = ctx?.stage ?? 'stage4_embedding';
      const bypassDeadline =
        ctx?.costTracker?.isDeadlineBypassed() === true ||
        embedStage === 'stage4_similarity_embedding' ||
        embedStage === 'stage4_dedup' ||
        embedStage === 'stage5_publish';
      if (!bypassDeadline) {
        assertWithinQuestionDeadline({
          deadlineMs: ctx?.deadlineMs ?? ctx?.costTracker?.deadlineMs,
          questionId: ctx?.questionId,
          stage: embedStage,
        });
      }
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0, 0, {
        ignoreDeadline: bypassDeadline,
      });

      const startedAt = Date.now();
      let response: Awaited<ReturnType<GoogleGenAIModelsLike['embedContent']>>;
      try {
        response = await client.models.embedContent({
          model: EMBEDDING_MODEL,
          contents: text,
          config: {
            outputDimensionality: EMBEDDING_DIMENSIONS,
          },
        });
      } catch (error) {
        mapGeminiError(error, 'embedder', EMBEDDING_MODEL);
      }

      const latencyMs = Math.max(0, Date.now() - startedAt);
      const primary = response.embeddings?.[0];
      const values = primary?.values;

      if (!Array.isArray(values) || values.length !== EMBEDDING_DIMENSIONS) {
        throw new PermanentLlmError(
          `Expected ${EMBEDDING_DIMENSIONS}-dim embedding from ${EMBEDDING_MODEL}, got ${Array.isArray(values) ? values.length : 'none'}`,
        );
      }

      const approxTokens =
        primary?.statistics?.tokenCount ?? Math.max(1, Math.ceil(text.length / 4));
      const usage: TokenUsage = {
        inputTokens: approxTokens,
        outputTokens: 0,
        totalTokens: approxTokens,
      };
      const estimatedCostUsd = calculateTokenCostUsd(EMBEDDING_MODEL, usage);

      ctx?.costTracker?.recordUsage({
        model: EMBEDDING_MODEL,
        role: 'embedder',
        stage: ctx.stage ?? 'stage4_embedding',
        usage,
        costUsd: estimatedCostUsd,
      });

      return {
        embedding: values,
        model: EMBEDDING_MODEL,
        dimensions: EMBEDDING_DIMENSIONS,
        meta: {
          model: EMBEDDING_MODEL,
          role: 'embedder',
          stage: ctx?.stage ?? 'stage4_embedding',
          latencyMs,
          usage,
          estimatedCostUsd,
        },
      };
    },
  };

  return {
    generator,
    solverA,
    solverB,
    vlm,
    judge,
    embedder,
  };
}
