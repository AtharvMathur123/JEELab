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
  calculateTokenCostUsd,
  type LlmRole,
  type TokenUsage,
} from './cost-tracker.js';
import {
  PermanentLlmError,
  TransientLlmError,
  rollTargetAnswerLayout,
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
} from './provider.js';

export interface GoogleGenAIModelsLike {
  generateContent(params: {
    model: string;
    contents: ContentListUnion;
    config?: Record<string, unknown>;
  }): Promise<{
    text?: string;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      thoughtsTokenCount?: number;
      toolUsePromptTokenCount?: number;
      cachedContentTokenCount?: number;
      totalTokenCount?: number;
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
  embedder: typeof EMBEDDING_MODEL;
}

export interface CreateGeminiProvidersOptions {
  apiKey?: string;
  vertexai?: boolean;
  project?: string;
  location?: string;
  env?: PipelineEnv;
  client?: GoogleGenAIClientLike;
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

const RepairedDraftPayloadSchema: z.ZodType<RepairedDraftPayload> = z.object({
  draft: QuestionDraftSchema,
  updatedVerificationSpec: z.preprocess(
    nullToUndefined,
    VerificationModelSpecSchema.optional(),
  ),
  repairSummary: z.string().trim().min(1),
});

function extractUsage(rawMeta?: {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
}): TokenUsage {
  const inputTokens =
    (rawMeta?.promptTokenCount ?? 0) + (rawMeta?.toolUsePromptTokenCount ?? 0);
  const outputTokens =
    (rawMeta?.candidatesTokenCount ?? 0) + (rawMeta?.thoughtsTokenCount ?? 0);
  const totalTokens = rawMeta?.totalTokenCount ?? inputTokens + outputTokens;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cachedInputTokens: rawMeta?.cachedContentTokenCount,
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
  const message =
    error instanceof Error
      ? error.message
      : `Google GenAI ${role} call failed for model ${model}`;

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

function parseJsonResponse<T>(rawText: string | undefined, schema: z.ZodType<T>, role: LlmRole): T {
  const trimmed = rawText?.trim() ?? '';
  if (trimmed.length === 0) {
    throw new PermanentLlmError(`Empty response received from Gemini ${role}`);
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
    } catch {
      throw new PermanentLlmError(
        `Gemini ${role} returned invalid JSON: ${(err as Error).message}`,
        undefined,
        err,
      );
    }
  }

  const validated = schema.safeParse(parsedRaw);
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
): string | null {
  if (questionType === 'numerical') {
    return null;
  }

  if (
    (questionType === 'single_choice' || questionType === 'match_list') &&
    layout.targetCorrectKey
  ) {
    const key = layout.targetCorrectKey;
    if (questionType === 'match_list') {
      return `Target Answer Layout (match_list): Assign targetCorrectKey="${key}". When using A-D choice options in options.choices, you MUST place the verified correct List-I to List-II pairing at key "${key}" (set correct_answer="${key}") and place incorrect pairings at the remaining keys. Write "solution" and "solution_steps" to consistently conclude and reference Option ${key}.`;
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
    if (layout.targetCorrectKeys.length === 4) {
      return `Target Answer Layout (multi_correct): Populate options A, B, C, D such that ALL four statements in targetCorrectKeys=${keysJson} (all 4 options) are correct, and set correct_answer=${keysJson}. Write "solution" and "solution_steps" to rigorously prove every option (${keysList}) true and conclude with options ${keysList}.`;
    }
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
  '  "diagram_primitives": { "width": 480, "height": 300, "title": "<title>", "primitives": [{"type": "line|arrow|vector|rect|mass|circle|pulley|ellipse|polygon|polyline|curve|arc|text|axes|resistor|spring|capacitor|inductor|battery|lens|mirror", "...": "..."}] } (optional; omit rather than setting to null),',
  '  "modeling_notes": "<non-empty string>"',
  '}',
  'Rules:',
  '- Match verification_route, question_type, sub_branch, and chapter from the input composition.',
  '- For sympy: script must import sympy as sp and assign RESULT = {"correct_answer": ..., "correct_answer_expr": ..., "constants_used": {...}, "sanity_checks": [{"name": "...", "expr": ..., "condition": "> 0" | ">= 0" | "< 0" | "<= 0" | "!= 0" | "real" | "finite" | "probability"}]}.',
  '- For numerical: numerical_tolerance MUST be {"min": <number>, "max": <number>} with min < correct_answer_preview < max and min < max, omit options_preview, and match RESULT["numerical_tolerance"].',
  '- For ANY non-numerical sympy question_type (single_choice, multi_correct, match_list, paragraph): numerical_tolerance MUST be null, and you MUST populate non-null options_preview AND matching RESULT["options"] using pure SymPy expressions (NO LaTeX \\, $, {, }) with all options algebraically distinct. When question_type="paragraph", design at least 2 distinct sub-questions (q1 and q2) built from the same shared passage.',
  '- Example single_choice/multi_correct: "options_preview": {"A": "2*g*h", "B": "g*h", "C": "g*h/2", "D": "4*g*h"}, "correct_answer_preview": "A" (or ["A", "C"] for multi_correct).',
  '- Example match_list: "options_preview": {"A": "(1, 2, 3, 4)", "B": "(2, 1, 4, 3)", "C": "(3, 4, 1, 2)", "D": "(4, 3, 2, 1)"}, "correct_answer_preview": "A" (or {"left": {"P": "m*g", "Q": "2*m*g"}, "right": {"1": "m*g", "2": "2*m*g"}} with "correct_answer_preview": {"P": "1", "Q": "2"}).',
  '- For organic_chem (rdkit): Verify ALL molecules in RDKit (reactants, products, options_smiles, correct_answer_smiles), using role="reactant" vs role="product" on molecules entries. CRITICAL ANTI-LEAK RULE: NEVER put target products, intermediates being asked for, or answer SMILES into stem_smiles or role="reactant". ONLY put starting materials/stem structures intended for student display into stem_smiles (or role="reactant"). If no stem diagram is needed, set render_svg=false and omit stem_smiles.',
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
  '  "diagram_source": "<exact input.diagramSvg string if non-null, else null>",',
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
  '- Paragraph Sub-Questions: When question_type="paragraph", options.sub_questions MUST contain at least 2 distinct sub-questions (q1 and q2, or more) built from the same shared passage.',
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
  '- For any non-numerical sympy updatedVerificationSpec, always include non-null options_preview (e.g. single_choice: {"A": "2*g*h", "B": "g*h", "C": "g*h/2", "D": "4*g*h"}; match_list: {"A": "(1, 2, 3, 4)", "B": "(2, 1, 4, 3)", "C": "(3, 4, 1, 2)", "D": "(4, 3, 2, 1)"}) matching RESULT["options"].',
  '- LaTeX & JSON Hygiene (especially on stage4_structural failures): Escape every LaTeX backslash in JSON as \\\\, NEVER place single $ inside $$...$$ display blocks, and ensure every \\left has a matching \\right (or \\right.) inside the same math block.',
  '- Similarity Repair Rule (when failureStage is "stage4_similarity"): Light paraphrasing or tweaking numbers/labels is FORBIDDEN. You MUST replace the physical/chemical/mathematical scenario, apparatus, chemical species/reagents, or setup (for match_list, replace the majority of List-I and List-II items with distinct scenarios) and include a complete updatedVerificationSpec for sympy/rdkit routes.',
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
  '  "quality_score": <number between 1 and 10>,',
  '  "syllabus_verified": <boolean (false if any deleted or undergraduate-only topic is required)>,',
  '  "detected_banned_topics": ["<banned topic name>"] ([] if none),',
  '  "multi_concept_depth_score": <number between 1 and 10>,',
  '  "distractor_quality_score": <number between 1 and 10>,',
  '  "passed": <boolean (MUST be false if syllabus_verified=false or detected_banned_topics is non-empty)>,',
  '  "rationale": "<non-empty explanation>"',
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

async function callStructuredGemini<T>(params: {
  client: GoogleGenAIClientLike;
  model: string;
  role: LlmRole;
  stage: string;
  systemInstruction: string;
  contents: ContentListUnion;
  schema: z.ZodType<T>;
  temperature?: number;
  ctx?: LlmCallContext;
}): Promise<LlmResponse<T>> {
  const { client, model, role, stage, systemInstruction, contents, schema, ctx } = params;
  ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);

  const config: Record<string, unknown> = {
    systemInstruction,
    responseMimeType: 'application/json',
  };
  if (supportsCustomTemperature(model)) {
    config.temperature = params.temperature ?? 0.2;
  }

  const startedAt = Date.now();
  let response: Awaited<ReturnType<GoogleGenAIModelsLike['generateContent']>>;
  try {
    response = await client.models.generateContent({
      model,
      contents,
      config,
    });
  } catch (error) {
    mapGeminiError(error, role, model);
  }

  const latencyMs = Math.max(0, Date.now() - startedAt);
  const usage = extractUsage(response.usageMetadata);
  const estimatedCostUsd = calculateTokenCostUsd(model, usage);

  ctx?.costTracker?.recordUsage({
    model,
    role,
    stage: ctx.stage ?? stage,
    usage,
    costUsd: estimatedCostUsd,
  });

  const data = parseJsonResponse(response.text, schema, role);
  return {
    data,
    meta: {
      model,
      role,
      stage: ctx?.stage ?? stage,
      latencyMs,
      usage,
      estimatedCostUsd,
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

  let client: GoogleGenAIClientLike;
  if (options.client) {
    client = options.client;
  } else if (useVertexAi) {
    const vertex = requireVertexConfig({
      GOOGLE_GENAI_USE_VERTEXAI: true,
      GOOGLE_CLOUD_PROJECT: options.project ?? env.GOOGLE_CLOUD_PROJECT,
      GOOGLE_CLOUD_LOCATION: options.location ?? env.GOOGLE_CLOUD_LOCATION,
    });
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

  const models: GeminiModelsConfig = {
    generator: options.models?.generator ?? env.GEMINI_GENERATOR_MODEL,
    solverA: options.models?.solverA ?? env.GEMINI_SOLVER_A_MODEL,
    solverB: options.models?.solverB ?? env.GEMINI_SOLVER_B_MODEL,
    vlm: options.models?.vlm ?? env.GEMINI_VLM_MODEL,
    judge: options.models?.judge ?? env.GEMINI_JUDGE_MODEL,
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

  const generator: GeneratorLlmProvider = {
    model: models.generator,

    generateVerificationModel(input: GenerateModelInput, ctx?: LlmCallContext) {
      return callStructuredGemini({
        client,
        model: models.generator,
        role: 'generator',
        stage: 'stage2_code_model',
        systemInstruction: [
          'You are an IIT-JEE Advanced problem architect. Build a rigorous, self-contained SymPy or RDKit verification script BEFORE writing problem prose. Never reference or imitate any raw PYQ wording. Declare all physical constants and finite numerical tolerances explicitly. For organic_chem, verify ALL reactant and product SMILES in RDKit, but put ONLY starting-material/stem SMILES in stem_smiles (or mark them role="reactant"); NEVER put target products or answer SMILES in stem_smiles.',
          '',
          VERIFICATION_MODEL_SPEC_CONTRACT,
        ].join('\n'),
        contents: JSON.stringify(input.composition),
        schema: VerificationModelSpecSchema,
        temperature: 0.3,
        ctx,
      });
    },

    wrapVerifiedProblemProse(input: WrapProseInput, ctx?: LlmCallContext) {
      const questionType = input.modelSpec.question_type;
      const answerLayout = resolveTargetAnswerLayout(
        questionType,
        input,
        input.modelSpec,
        options.randomIndex,
      );
      const layoutInstruction = buildTargetAnswerLayoutInstruction(
        questionType,
        answerLayout,
      );
      return callStructuredGemini<QuestionDraft>({
        client,
        model: models.generator,
        role: 'generator',
        stage: 'stage2_prose_wrap',
        systemInstruction: [
          'Wrap the sandbox-verified mathematical/chemical model into a crisp JEE Advanced question with balanced LaTeX formatting, misconception-driven distractors, explicit declared constants, and step-by-step derivation matching the verified output exactly. Preserve numerical_tolerance, declared_constants, verification_script, and copy input.diagramSvg verbatim into diagram_source (or null). Set distractors_verified=true. Escape all LaTeX backslashes as \\\\ in JSON strings, never nest $ inside $$...$$, and always pair every \\left with \\right (or \\right.).',
          ...(layoutInstruction ? ['', layoutInstruction] : []),
          '',
          QUESTION_DRAFT_CONTRACT,
        ].join('\n'),
        contents: JSON.stringify({ ...input, ...answerLayout }),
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
      return callStructuredGemini<QuestionDraft>({
        client,
        model: models.generator,
        role: 'generator',
        stage: 'stage2_rag_synthesis',
        systemInstruction: [
          'Synthesize a JEE Advanced Inorganic Chemistry question strictly grounded in the provided NCERT and J.D. Lee chunks. Do not introduce ungrounded exceptions. Set verification_route="rag", subject="Chemistry", sub_branch="inorganic_chem", diagram_source=null, declared_constants={}, distractors_verified=true, verification_script="rag:<chunk_ids>", and verification_output={"grounded_chunks": [<chunk_ids>]}.',
          ...(layoutInstruction ? ['', layoutInstruction] : []),
          '',
          QUESTION_DRAFT_CONTRACT,
        ].join('\n'),
        contents: JSON.stringify({ ...input.composition, ...answerLayout }),
        schema: QuestionDraftSchema,
        temperature: 0.2,
        ctx,
      });
    },

    repairDraft(input: RepairDraftInput, ctx?: LlmCallContext) {
      return callStructuredGemini({
        client,
        model: models.generator,
        role: 'repair',
        stage: `stage4_repair_attempt_${input.attempt}`,
        systemInstruction: [
          'Repair the JEE Advanced draft using the exact sandbox traceback, VLM critique, structural LaTeX errors, similarity failure, or dual-solver discrepancy. Fix unstated assumptions, sign errors, or ambiguities without altering syllabus compliance. If repairing a VLM answer-leak rejection (organic_chem), remove all target products/answers from stem_smiles / role="reactant" (use role="product" or set render_svg=false) and set diagram_source=null if no stem-only diagram remains. When repairing stage4_structural LaTeX errors, never nest single $ inside $$...$$ and always pair every \\left with \\right (or \\right.). When repairing stage4_similarity failures, replace the underlying physical/chemical scenario with a genuinely distinct setup instead of light paraphrasing. Always escape every backslash as \\\\ in JSON strings.',
          '',
          REPAIR_DRAFT_PAYLOAD_CONTRACT,
        ].join('\n'),
        contents: JSON.stringify(input),
        schema: RepairedDraftPayloadSchema,
        temperature: 0.15,
        ctx,
      });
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
        return callStructuredGemini({
          client,
          model,
          role: solverId,
          stage: `stage4_${solverId}`,
          systemInstruction: [
            `You are independent JEE Advanced ${solverId.toUpperCase()} (${promptFocus}). Solve blind without seeing any official solution. Anti-"Wrong Physics" Rule: you MUST explicitly populate "assumptions" (non-empty), "boundary_conditions", "conservation_laws", and "reasoning_before_code" BEFORE writing Python verification code or stating "final_answer". Flag "is_underspecified": true if any physical condition or constant is missing; otherwise set "is_underspecified": false and "ambiguity_notes": null.`,
            '',
            buildSolverContract(solverId, model),
          ].join('\n'),
          contents: JSON.stringify(input),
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
      return callStructuredGemini({
        client,
        model: models.vlm,
        role: 'vlm',
        stage: 'stage3_vlm_consistency',
        systemInstruction: [
          'Inspect the rendered diagram alongside the JEE Advanced problem text. Verify that all labels, angles, circuit elements, and stereocenters match the text without visual overlap or hallucinated details. CRITICAL ANSWER-LEAK CHECK (especially for Organic Chemistry / Chemistry): if the diagram depicts the target product, answer molecule, or a reaction scheme revealing the product being asked for in the question stem (e.g., product P/Q or an answer option), you MUST REJECT IT (set "leaks_answer": true, "passed": false, and explain the leaked product in "critique" and "issues").',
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
      return callStructuredGemini({
        client,
        model: models.judge,
        role: 'judge',
        stage: 'stage4_syllabus_quality_gate',
        systemInstruction: [
          'Score this JEE Advanced question (1-10) on multi-concept depth and misconception-driven distractor quality. Explicitly verify it remains strictly within the current JEE Advanced syllabus and reject any solution needing elliptic integrals, PDEs, transistors, or undergraduate-only theorems.',
          '',
          SYLLABUS_QUALITY_GATE_CONTRACT,
        ].join('\n'),
        contents: JSON.stringify(input.draft),
        schema: SyllabusQualityGateResultSchema,
        temperature: 0.1,
        ctx,
      });
    },

    checkSolutionConsistency(input: SolutionConsistencyInput, ctx?: LlmCallContext) {
      return callStructuredGemini({
        client,
        model: models.judge,
        role: 'judge',
        stage: 'stage4_solution_consistency',
        systemInstruction: [
          'Verify that the written derivation logically reaches correct_answer without skipping steps or contradicting verification_output.',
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
      return callStructuredGemini({
        client,
        model: models.judge,
        role: 'fact_checker',
        stage: 'stage2_rag_fact_check',
        systemInstruction: [
          'Fact-check every inorganic chemistry claim in the draft strictly against the provided NCERT and J.D. Lee chunks. Reject any hallucinated exception or ungrounded trend.',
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
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);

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
