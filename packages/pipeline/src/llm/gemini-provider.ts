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
} from '@jeelab/shared';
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
}

const VerificationModelSpecSchema: z.ZodType<VerificationModelSpec> = z.object({
  verification_route: z.enum(['sympy', 'rdkit']),
  question_type: QuestionTypeSchema,
  sub_branch: SubBranchSchema,
  chapter: z.string().trim().min(1),
  verification_script: z.string().trim().min(1),
  declared_constants: z.record(z.string(), z.number().finite()),
  numerical_tolerance: NumericalToleranceSchema.nullable(),
  expected_sanity_checks: z.array(z.string().trim().min(1)),
  correct_answer_preview: z.unknown(),
  options_preview: z.unknown().optional(),
  rdkit_payload: z
    .object({
      smiles: z.string().optional(),
      molecules: z.union([z.record(z.string(), z.string()), z.array(z.string())]).optional(),
      reaction_smarts: z.string().optional(),
      steps: z.array(z.record(z.string(), z.unknown())).optional(),
      options_smiles: z.record(z.string(), z.string()).optional(),
      correct_answer_smiles: z.union([z.string(), z.array(z.string())]).optional(),
      render_svg: z.boolean().optional(),
    })
    .optional(),
  diagram_primitives: z.record(z.string(), z.unknown()).optional(),
  modeling_notes: z.string().trim().min(1),
});

const RepairedDraftPayloadSchema: z.ZodType<RepairedDraftPayload> = z.object({
  draft: QuestionDraftSchema,
  updatedVerificationSpec: VerificationModelSpecSchema.optional(),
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
    throw new PermanentLlmError(
      `Gemini ${role} returned invalid JSON: ${(err as Error).message}`,
      undefined,
      err,
    );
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
        systemInstruction:
          'You are an IIT-JEE Advanced problem architect. Build a rigorous, self-contained SymPy or RDKit verification script BEFORE writing problem prose. Never reference or imitate any raw PYQ wording. Declare all physical constants and finite numerical tolerances explicitly.',
        contents: JSON.stringify(input.composition),
        schema: VerificationModelSpecSchema,
        temperature: 0.3,
        ctx,
      });
    },

    wrapVerifiedProblemProse(input: WrapProseInput, ctx?: LlmCallContext) {
      return callStructuredGemini<QuestionDraft>({
        client,
        model: models.generator,
        role: 'generator',
        stage: 'stage2_prose_wrap',
        systemInstruction:
          'Wrap the sandbox-verified mathematical/chemical model into a crisp JEE Advanced question with LaTeX formatting, misconception-driven distractors, explicit declared constants, and step-by-step derivation matching the verified output exactly.',
        contents: JSON.stringify(input),
        schema: QuestionDraftSchema,
        temperature: 0.2,
        ctx,
      });
    },

    generateRagQuestion(input: GenerateRagQuestionInput, ctx?: LlmCallContext) {
      return callStructuredGemini<QuestionDraft>({
        client,
        model: models.generator,
        role: 'generator',
        stage: 'stage2_rag_synthesis',
        systemInstruction:
          'Synthesize a JEE Advanced Inorganic Chemistry question strictly grounded in the provided NCERT and J.D. Lee chunks. Do not introduce ungrounded exceptions.',
        contents: JSON.stringify(input.composition),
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
        systemInstruction:
          'Repair the JEE Advanced draft using the exact sandbox traceback, VLM critique, or dual-solver discrepancy. Fix unstated assumptions, sign errors, or ambiguities without altering syllabus compliance.',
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
          systemInstruction: `You are independent JEE Advanced ${solverId.toUpperCase()} (${promptFocus}). Solve blind without seeing any official solution. Anti-"Wrong Physics" Rule: you MUST explicitly populate "assumptions" (non-empty), "boundary_conditions", "conservation_laws", and "reasoning_before_code" BEFORE writing Python verification code or stating "final_answer". Flag "is_underspecified": true if any physical condition or constant is missing.`,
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
        systemInstruction:
          'Inspect the rendered diagram alongside the JEE Advanced problem text. Verify that all labels, angles, circuit elements, and stereocenters match the text without visual overlap or hallucinated details.',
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
        systemInstruction:
          'Score this JEE Advanced question (1-10) on multi-concept depth and misconception-driven distractor quality. Explicitly verify it remains strictly within the current JEE Advanced syllabus and reject any solution needing elliptic integrals, PDEs, transistors, or undergraduate-only theorems.',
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
        systemInstruction:
          'Verify that the written derivation logically reaches correct_answer without skipping steps or contradicting verification_output.',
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
        systemInstruction:
          'Fact-check every inorganic chemistry claim in the draft strictly against the provided NCERT and J.D. Lee chunks. Reject any hallucinated exception or ungrounded trend.',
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
