import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const googleGenAiConstructorSpy = vi.hoisted(() => vi.fn());

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  class SpyGoogleGenAI extends actual.GoogleGenAI {
    constructor(opts: ConstructorParameters<typeof actual.GoogleGenAI>[0]) {
      googleGenAiConstructorSpy(opts);
      super(opts);
    }
  }
  return {
    ...actual,
    GoogleGenAI: SpyGoogleGenAI,
  };
});

import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
} from '@jeelab/shared';
import {
  ANSWER_OPTION_KEYS,
  DEFAULT_PER_QUESTION_MAX_COST_USD,
  DEFAULT_PER_QUESTION_MAX_DURATION_MS,
  DEFAULT_PER_QUESTION_MAX_TOKENS,
  DEFAULT_PIPELINE_WORKER_CONCURRENCY,
  DEFAULT_WORKER_LOCK_DURATION_MS,
  DEFAULT_WORKER_MAX_STALLED_COUNT,
  DEFAULT_WORKER_STALLED_INTERVAL_MS,
  FLEX_RETRY_BACKOFF_SCHEDULE_MS,
  FLEX_RETRY_MAX_ATTEMPTS,
  GEMINI_MODEL_PRICING_USD_PER_1M,
  MAX_RECENT_PUBLISHED_STEMS_PROMPT_CHARS,
  MULTI_CORRECT_CARDINALITY_WEIGHTS,
  MULTI_CORRECT_KEY_COMBINATIONS,
  MULTI_CORRECT_SUBSETS_BY_SIZE,
  PLOT_2D_PRIMITIVES_CONTRACT,
  PermanentLlmError,
  QuestionBudgetExceededError,
  QuestionCostTracker,
  QuestionDeadlineExceededError,
  TransientLlmError,
  buildRecentPublishedStemsInstruction,
  calculateTokenCostUsd,
  computeFlexRetryDelayMs,
  createDeterministicEmbedding,
  createGeminiProviders,
  createMockProviders,
  deriveTargetLayoutFromOptionKeyMap,
  extractVerifiedOptionKeyMap,
  getParagraphCorrectAnswerMismatch,
  loadPipelineEnv,
  normalizeNumericalTolerance,
  repairInvalidJsonEscapes,
  requireGeminiApiKey,
  requireVertexConfig,
  resolveEffectiveSolverModel,
  resolveMaxOutputTokensForStage,
  resolveRepairModelAndStage,
  resolveSolutionConsistencyModel,
  resolveThinkingBudgetForStage,
  resolveThinkingConfigForStage,
  rollTargetAnswerLayout,
  stripSvgPayloadsForPrompt,
  supportsCustomTemperature,
  type GoogleGenAIClientLike,
  type VerificationModelSpec,
} from '../src/index.js';
import { parseBackfillInorganicOptions } from '../src/cli/backfill-inorganic-embeddings.js';
import {
  drainCanaryQueues,
  parseCanaryCliOptions,
  resolveCanarySubBranches,
  retireStrandedCanaryQuestions,
} from '../src/cli/run-canary.js';
import {
  createMockBlindSolveInput,
  createMockIdeationComposition,
  createMockQuestionDraft,
  createMockSolverPayload,
} from './helpers/mock-factories.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const GEMINI_PROVIDER_PATH = resolve(THIS_DIR, '../src/llm/gemini-provider.ts');

describe('QuestionCostTracker (Section 5 Rule 5 per-question token & USD cap)', () => {
  it('calculates Gemini pricing accurately and tracks multi-stage ledger entries', () => {
    const proCost = calculateTokenCostUsd('gemini-2.5-pro', {
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
    });
    // 1.25 + 0.5 * 10.0 = 6.25 USD
    expect(proCost).toBeCloseTo(6.25, 6);

    const flashCost = calculateTokenCostUsd('gemini-2.5-flash', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      totalTokens: 2_000_000,
    });
    // 0.30 + 2.50 = 2.80 USD
    expect(flashCost).toBeCloseTo(2.8, 6);

    const flash38Cost = calculateTokenCostUsd('gemini-3.8-flash', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      totalTokens: 2_000_000,
    });
    // 0.75 + 3.75 = 4.50 USD
    expect(flash38Cost).toBeCloseTo(4.5, 6);

    const pro31Cost = calculateTokenCostUsd('gemini-3.1-pro-preview', {
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
    });
    // 2.00 + 0.5 * 12.00 = 8.00 USD
    expect(pro31Cost).toBeCloseTo(8.0, 6);

    const flashLite35Cost = calculateTokenCostUsd('gemini-3.5-flash-lite', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      totalTokens: 2_000_000,
    });
    // 0.30 + 2.50 = 2.80 USD
    expect(flashLite35Cost).toBeCloseTo(2.8, 6);

    const embeddingCost = calculateTokenCostUsd('gemini-embedding-001', {
      inputTokens: 1_000_000,
      outputTokens: 0,
      totalTokens: 1_000_000,
    });
    // 0.15 + 0.00 = 0.15 USD
    expect(embeddingCost).toBeCloseTo(0.15, 6);

    const vertexPrefixedCost = calculateTokenCostUsd(
      'publishers/google/models/gemini-3.8-flash',
      {
        inputTokens: 200_000,
        outputTokens: 100_000,
        totalTokens: 300_000,
      },
    );
    // 0.2 * 0.75 + 0.1 * 3.75 = 0.15 + 0.375 = 0.525 USD
    expect(vertexPrefixedCost).toBeCloseTo(0.525, 6);

    const questionId = randomUUID();
    const tracker = new QuestionCostTracker({
      questionId,
      maxTokens: 10_000,
      maxCostUsd: 0.25,
    });

    tracker.recordUsage({
      model: 'gemini-2.5-pro',
      role: 'generator',
      stage: 'stage2_code_model',
      usage: { inputTokens: 1_000, outputTokens: 1_000, totalTokens: 2_000 },
    });
    tracker.recordUsage({
      model: 'gemini-2.5-flash',
      role: 'solver_b',
      stage: 'stage4_solver_b',
      usage: { inputTokens: 1_000, outputTokens: 1_000, totalTokens: 2_000 },
    });

    const snapshot = tracker.getSnapshot();
    expect(snapshot.totalTokensUsed).toBe(4_000);
    expect(snapshot.estimatedCostUsd).toBeCloseTo(0.01125 + 0.0028, 6);
    expect(tracker.getEntries()).toHaveLength(2);
    expect(tracker.getRemainingTokens()).toBe(6_000);
  });

  it('halts immediately with non-retryable QuestionBudgetExceededError when token or USD cap is breached', () => {
    const tokenTracker = new QuestionCostTracker({
      questionId: randomUUID(),
      maxTokens: 3_000,
      maxCostUsd: 1.0,
    });

    tokenTracker.recordUsage({
      model: 'gemini-2.5-flash',
      role: 'generator',
      stage: 'stage2',
      usage: { inputTokens: 1_500, outputTokens: 500, totalTokens: 2_000 },
    });

    // Pre-call check blocks call that would exceed token cap
    expect(() => tokenTracker.assertCanProceed(1_500)).toThrow(
      QuestionBudgetExceededError,
    );

    // Post-call accounting throws if actual response overshoots cap
    let caughtTokenErr: unknown;
    try {
      tokenTracker.recordUsage({
        model: 'gemini-2.5-flash',
        role: 'repair',
        stage: 'repair_1',
        usage: { inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 },
      });
    } catch (err) {
      caughtTokenErr = err;
    }
    expect(caughtTokenErr).toBeInstanceOf(QuestionBudgetExceededError);
    expect((caughtTokenErr as QuestionBudgetExceededError).reason).toBe('token_cap');
    expect((caughtTokenErr as QuestionBudgetExceededError).retryable).toBe(false);

    const usdTracker = new QuestionCostTracker({
      questionId: randomUUID(),
      maxTokens: 500_000,
      maxCostUsd: 0.01,
    });
    let caughtUsdErr: unknown;
    try {
      usdTracker.recordUsage({
        model: 'gemini-2.5-pro',
        role: 'generator',
        stage: 'stage2',
        usage: { inputTokens: 2_000, outputTokens: 2_000, totalTokens: 4_000 },
      });
    } catch (err) {
      caughtUsdErr = err;
    }
    expect(caughtUsdErr).toBeInstanceOf(QuestionBudgetExceededError);
    expect((caughtUsdErr as QuestionBudgetExceededError).reason).toBe('usd_cap');
  });
});

describe('GeminiProvider adapter (@google/genai GEMINI_API_KEY & Vertex AI ADC)', () => {
  beforeEach(() => {
    googleGenAiConstructorSpy.mockClear();
  });

  it('uses @google/genai exclusively and rejects missing or placeholder GEMINI_API_KEY', () => {
    const src = readFileSync(GEMINI_PROVIDER_PATH, 'utf8');
    expect(src).toContain("from '@google/genai'");
    expect(src).not.toMatch(/openai|@anthropic-ai|@google\/generative-ai/i);

    expect(() => requireGeminiApiKey(undefined)).toThrow(/GEMINI_API_KEY/);
    expect(() => requireGeminiApiKey('your_gemini_api_key_here')).toThrow(/GEMINI_API_KEY/);
    expect(requireGeminiApiKey('live-test-key')).toBe('live-test-key');

    const stubClient: GoogleGenAIClientLike = {
      models: {
        generateContent: vi.fn(),
        embedContent: vi.fn(),
      },
    };

    expect(() =>
      createGeminiProviders({
        client: stubClient,
        models: { solverA: 'gemini-2.5-pro', solverB: 'gemini-2.5-pro' },
      }),
    ).toThrow(/distinct Solver A and Solver B/);
  });

  it('supports Vertex AI ADC initialization without GEMINI_API_KEY and rejects missing GOOGLE_CLOUD_PROJECT', () => {
    const defaultEnv = loadPipelineEnv({});
    expect(defaultEnv.GOOGLE_GENAI_USE_VERTEXAI).toBe(false);
    expect(defaultEnv.GOOGLE_CLOUD_PROJECT).toBeUndefined();
    expect(defaultEnv.GOOGLE_CLOUD_LOCATION).toBe('global');
    expect(() => requireVertexConfig(defaultEnv)).not.toThrow();
    expect(requireVertexConfig(defaultEnv)).toEqual({
      project: undefined,
      location: 'global',
    });

    const falseFlagEnv = loadPipelineEnv({
      GOOGLE_GENAI_USE_VERTEXAI: 'false',
    });
    expect(falseFlagEnv.GOOGLE_GENAI_USE_VERTEXAI).toBe(false);

    const vertexEnvMissingProject = loadPipelineEnv({
      GOOGLE_GENAI_USE_VERTEXAI: '1',
    });
    expect(vertexEnvMissingProject.GOOGLE_GENAI_USE_VERTEXAI).toBe(true);
    expect(() => requireVertexConfig(vertexEnvMissingProject)).toThrow(
      /GOOGLE_CLOUD_PROJECT/,
    );
    expect(() =>
      createGeminiProviders({ env: vertexEnvMissingProject }),
    ).toThrow(/GOOGLE_CLOUD_PROJECT/);
    expect(() =>
      createGeminiProviders({
        vertexai: true,
        env: defaultEnv,
      }),
    ).toThrow(/GOOGLE_CLOUD_PROJECT/);
    expect(() =>
      requireVertexConfig({
        GOOGLE_GENAI_USE_VERTEXAI: true,
        GOOGLE_CLOUD_PROJECT: 'your_gcp_project_id',
        GOOGLE_CLOUD_LOCATION: 'global',
      }),
    ).toThrow(/GOOGLE_CLOUD_PROJECT/);

    const vertexEnv = loadPipelineEnv({
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      GOOGLE_CLOUD_PROJECT: 'jeelab-vertex-prod',
    });
    expect(vertexEnv.GEMINI_API_KEY).toBeUndefined();
    expect(requireVertexConfig(vertexEnv)).toEqual({
      project: 'jeelab-vertex-prod',
      location: 'global',
    });

    const vertexProviders = createGeminiProviders({ env: vertexEnv });
    expect(vertexProviders.generator.model).toBe('gemini-2.5-pro');
    expect(googleGenAiConstructorSpy).toHaveBeenCalledWith({
      vertexai: true,
      project: 'jeelab-vertex-prod',
      location: 'global',
    });

    googleGenAiConstructorSpy.mockClear();
    createGeminiProviders({
      env: defaultEnv,
      vertexai: true,
      project: 'override-project',
      location: 'us-central1',
    });
    expect(googleGenAiConstructorSpy).toHaveBeenCalledWith({
      vertexai: true,
      project: 'override-project',
      location: 'us-central1',
    });

    googleGenAiConstructorSpy.mockClear();
    createGeminiProviders({
      env: loadPipelineEnv({
        GOOGLE_GENAI_USE_VERTEXAI: 'false',
        GEMINI_API_KEY: 'live-api-key',
      }),
    });
    expect(googleGenAiConstructorSpy).toHaveBeenCalledWith({
      apiKey: 'live-api-key',
    });
  });

  it('omits temperature config for gemini-3.5-*, gemini-3.6-*, gemini-3.8-*, and gemini-4-* models while keeping it for 2.5 and 3.1', async () => {
    expect(supportsCustomTemperature('gemini-2.5-pro')).toBe(true);
    expect(supportsCustomTemperature('gemini-3.1-pro-preview')).toBe(true);
    expect(supportsCustomTemperature('gemini-3.5-flash-lite')).toBe(false);
    expect(supportsCustomTemperature('gemini-3.6-flash')).toBe(false);
    expect(supportsCustomTemperature('gemini-3.8-flash')).toBe(false);
    expect(supportsCustomTemperature('gemini-4-pro')).toBe(false);
    expect(supportsCustomTemperature('gemini-4.0-flash')).toBe(false);

    const calls: Array<{ model: string; config?: Record<string, unknown> }> = [];
    const generateContentSpy = vi.fn(
      async (params: { model: string; contents: unknown; config?: Record<string, unknown> }) => {
        calls.push({ model: params.model, config: params.config });
        const instruction = String(params.config?.systemInstruction ?? '');
        if (instruction.includes('SOLVER_A')) {
          return {
            text: JSON.stringify(
              createMockSolverPayload({ solver_id: 'solver_a', model: params.model }),
            ),
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
          };
        }
        if (instruction.includes('SOLVER_B')) {
          return {
            text: JSON.stringify(
              createMockSolverPayload({ solver_id: 'solver_b', model: params.model }),
            ),
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
          };
        }
        return {
          text: JSON.stringify({
            quality_score: 9,
            syllabus_verified: true,
            detected_banned_topics: [],
            multi_concept_depth_score: 9,
            distractor_quality_score: 8.5,
            linked_concepts: ['Energy conservation', 'Rolling constraint'],
            is_pure_recall: false,
            gives_away_answer: false,
            passed: true,
            rationale: 'Valid.',
          }),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
        };
      },
    );

    const providers = createGeminiProviders({
      client: {
        models: {
          generateContent: generateContentSpy,
          embedContent: vi.fn(),
        },
      },
      models: {
        generator: 'gemini-3.1-pro-preview',
        solverA: 'gemini-3.8-flash',
        solverB: 'gemini-3.5-flash-lite',
        vlm: 'gemini-3.6-flash',
        judge: 'gemini-4-pro',
      },
    });

    const solveInput = createMockBlindSolveInput();
    await providers.solverA.solveBlind(solveInput);
    await providers.solverB.solveBlind(solveInput);
    await providers.judge.evaluateQualityAndSyllabus({
      questionId: solveInput.questionId,
      draft: createMockQuestionDraft(),
    });

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.config).toBeDefined();
      expect('temperature' in (call.config ?? {})).toBe(false);
    }

    const providers31 = createGeminiProviders({
      client: {
        models: {
          generateContent: generateContentSpy,
          embedContent: vi.fn(),
        },
      },
      models: {
        solverA: 'gemini-3.1-pro-preview',
        solverB: 'gemini-2.5-flash',
      },
    });
    await providers31.solverA.solveBlind(solveInput);
    const pro31Call = calls.at(-1);
    expect(pro31Call?.model).toBe('gemini-3.1-pro-preview');
    expect(pro31Call?.config?.temperature).toBe(0.1);
  });

  it('routes Solver A/B, VLM (PNG rasterization from SVG), Judge, and gemini-embedding-001 (1536 dims) with cost tracking', async () => {
    const questionId = randomUUID();
    const tracker = new QuestionCostTracker({
      questionId,
      maxTokens: 100_000,
      maxCostUsd: 0.5,
    });

    const generateContentSpy = vi.fn(
      async (params: { model: string; contents: unknown; config?: Record<string, unknown> }) => {
        const instruction = String(params.config?.systemInstruction ?? '');
        if (instruction.includes('SOLVER_A')) {
          return {
            text: JSON.stringify(
              createMockSolverPayload({ solver_id: 'solver_a', model: params.model }),
            ),
            usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 200, totalTokenCount: 500 },
          };
        }
        if (instruction.includes('SOLVER_B')) {
          return {
            text: JSON.stringify(
              createMockSolverPayload({ solver_id: 'solver_b', model: params.model }),
            ),
            usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 150, totalTokenCount: 400 },
          };
        }
        if (instruction.includes('Inspect the rendered diagram')) {
          return {
            text: JSON.stringify({
              passed: true,
              labels_match: true,
              angles_and_geometry_match: true,
              stereocenters_match: true,
              has_visual_overlap: false,
              critique: 'Labels match text.',
              issues: [],
            }),
            usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 100, totalTokenCount: 500 },
          };
        }
        return {
          text: JSON.stringify({
            quality_score: 9,
            syllabus_verified: true,
            detected_banned_topics: [],
            multi_concept_depth_score: 9,
            distractor_quality_score: 8.5,
            linked_concepts: ['Energy conservation', 'Rolling constraint'],
            is_pure_recall: false,
            gives_away_answer: false,
            passed: true,
            rationale: 'Strong JEE Advanced question.',
          }),
          usageMetadata: { promptTokenCount: 350, candidatesTokenCount: 120, totalTokenCount: 470 },
        };
      },
    );

    const embedContentSpy = vi.fn(async () => ({
      embeddings: [
        {
          values: createDeterministicEmbedding('solid cylinder rolling wedge', 1536),
          statistics: { tokenCount: 24 },
        },
      ],
    }));

    const providers = createGeminiProviders({
      client: {
        models: {
          generateContent: generateContentSpy,
          embedContent: embedContentSpy,
        },
      },
      models: {
        generator: 'gemini-2.5-pro',
        solverA: 'gemini-2.5-pro',
        solverB: 'gemini-2.5-flash',
        vlm: 'gemini-2.5-flash',
        judge: 'gemini-2.5-pro',
      },
    });

    const solveInput = createMockBlindSolveInput(questionId);
    const [resA, resB] = await Promise.all([
      providers.solverA.solveBlind(solveInput, { costTracker: tracker }),
      providers.solverB.solveBlind(solveInput, { costTracker: tracker }),
    ]);

    expect(resA.meta.model).toBe('gemini-2.5-pro');
    expect(resB.meta.model).toBe('gemini-2.5-flash');
    expect(resA.data.assumptions.length).toBeGreaterThan(0);
    expect(resB.data.assumptions.length).toBeGreaterThan(0);

    const vlmRes = await providers.vlm.verifyDiagramConsistency(
      {
        questionId,
        statement: solveInput.statement,
        sub_branch: 'physics',
        diagramSvg: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="10"/></svg>',
      },
      { costTracker: tracker },
    );
    expect(vlmRes.data.passed).toBe(true);

    // Confirm VLM rasterized SVG to PNG bytes and sent mimeType 'image/png'
    const vlmCall = generateContentSpy.mock.calls.find((c) =>
      Array.isArray(c[0].contents),
    );
    expect(vlmCall).toBeDefined();
    const contentsArray = vlmCall?.[0].contents as Array<{
      text?: string;
      inlineData?: { mimeType: string; data: string };
    }>;
    const vlmSystemInstruction = String(
      (vlmCall?.[0].config as { systemInstruction?: unknown } | undefined)?.systemInstruction ?? '',
    );
    expect(vlmSystemInstruction).toContain('drawn outside the wedge/prism');
    expect(vlmSystemInstruction).toContain('jagged straight line segments');
    expect(vlmSystemInstruction).toContain('raw underscores');
    expect(vlmSystemInstruction).toContain('clipped/cut off at the canvas border');
    expect(contentsArray).toHaveLength(2);
    const inlineData = contentsArray[1]?.inlineData;
    expect(inlineData?.mimeType).toBe('image/png');
    expect(typeof inlineData?.data).toBe('string');
    const pngBytes = Buffer.from(inlineData!.data, 'base64');
    // PNG magic signature: 89 50 4E 47 0D 0A 1A 0A
    expect(pngBytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    // Reject empty/invalid SVG markup cleanly with PermanentLlmError
    await expect(
      providers.vlm.verifyDiagramConsistency({
        questionId,
        statement: solveInput.statement,
        sub_branch: 'physics',
        diagramSvg: '<not-valid-svg>',
      }),
    ).rejects.toBeInstanceOf(PermanentLlmError);

    const judgeRes = await providers.judge.evaluateQualityAndSyllabus(
      { questionId, draft: createMockQuestionDraft() },
      { costTracker: tracker },
    );
    expect(judgeRes.data.syllabus_verified).toBe(true);

    const embedRes = await providers.embedder.embedText(solveInput.statement, {
      costTracker: tracker,
    });
    expect(embedRes.model).toBe(EMBEDDING_MODEL);
    expect(embedRes.dimensions).toBe(EMBEDDING_DIMENSIONS);
    expect(embedRes.embedding).toHaveLength(1536);
    expect(embedContentSpy).toHaveBeenCalledWith({
      model: 'gemini-embedding-001',
      contents: solveInput.statement,
      config: { outputDimensionality: 1536 },
    });

    expect(tracker.getSnapshot().totalTokensUsed).toBe(500 + 400 + 500 + 470 + 24);
  });

  it('maps 429/503 API errors to TransientLlmError, 400/malformed JSON to PermanentLlmError, retries MAX_TOKENS/functionCall once in-place, and halts pre-call on exhausted budget', async () => {
    const validSolverPayload = createMockSolverPayload({
      solver_id: 'solver_a',
      model: 'gemini-2.5-pro',
    });
    const failingClient: GoogleGenAIClientLike = {
      models: {
        generateContent: vi
          .fn()
          .mockRejectedValueOnce(Object.assign(new Error('429 rate limit'), { status: 429 }))
          .mockRejectedValueOnce(Object.assign(new Error('400 invalid argument'), { status: 400 }))
          .mockResolvedValueOnce({ text: '{bad json' })
          .mockResolvedValueOnce({ text: '' })
          // MAX_TOKENS twice -> retries once in-place and throws TransientLlmError
          .mockResolvedValueOnce({
            text: '{"solver_id":"solver_a"',
            candidates: [{ finishReason: 'MAX_TOKENS' }],
          })
          .mockResolvedValueOnce({
            text: '{"solver_id":"solver_a"',
            candidates: [{ finishReason: 'MAX_TOKENS' }],
          })
          .mockResolvedValueOnce({ text: '{"solver_id":"solver_a","reason":"unterminated' })
          .mockResolvedValueOnce({ text: '{"solver_id": "solver_a"' })
          // Empty STOP with spurious functionCall -> recovers cleanly on single in-place retry
          .mockResolvedValueOnce({
            text: '',
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [{ functionCall: { name: 'noop', args: {} } }] },
              },
            ],
          })
          .mockResolvedValueOnce({
            text: JSON.stringify(validSolverPayload),
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 },
          }),
        embedContent: vi.fn().mockResolvedValue({
          embeddings: [{ values: [0.1, 0.2] }], // wrong dim != 1536
        }),
      },
    };

    const providers = createGeminiProviders({ client: failingClient });
    const solveInput = createMockBlindSolveInput();

    await expect(providers.solverA.solveBlind(solveInput)).rejects.toBeInstanceOf(
      TransientLlmError,
    );
    await expect(providers.solverA.solveBlind(solveInput)).rejects.toBeInstanceOf(
      PermanentLlmError,
    );
    await expect(providers.solverA.solveBlind(solveInput)).rejects.toBeInstanceOf(
      PermanentLlmError,
    );
    await expect(providers.solverA.solveBlind(solveInput)).rejects.toBeInstanceOf(
      TransientLlmError,
    );
    await expect(providers.solverA.solveBlind(solveInput)).rejects.toBeInstanceOf(
      TransientLlmError,
    );
    await expect(providers.solverA.solveBlind(solveInput)).rejects.toBeInstanceOf(
      TransientLlmError,
    );
    await expect(providers.solverA.solveBlind(solveInput)).rejects.toBeInstanceOf(
      TransientLlmError,
    );
    const recoveredFromFnCall = await providers.solverA.solveBlind(solveInput);
    expect(recoveredFromFnCall.data.solver_id).toBe('solver_a');
    await expect(providers.embedder.embedText('test')).rejects.toBeInstanceOf(
      PermanentLlmError,
    );

    const exhaustedTracker = new QuestionCostTracker({
      questionId: randomUUID(),
      maxTokens: 100,
      maxCostUsd: 0.5,
    });
    exhaustedTracker.recordUsage({
      model: 'gemini-2.5-flash',
      role: 'generator',
      stage: 'prior',
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    });

    const spyGenerate = vi.fn();
    const guardedProviders = createGeminiProviders({
      client: { models: { generateContent: spyGenerate, embedContent: vi.fn() } },
    });
    await expect(
      guardedProviders.solverB.solveBlind(solveInput, { costTracker: exhaustedTracker }),
    ).rejects.toBeInstanceOf(QuestionBudgetExceededError);
    expect(spyGenerate).not.toHaveBeenCalled();
  });
});

describe('Deterministic offline mock providers (Phase 3 test foundation)', () => {
  it('generates deterministic 1536-dim embeddings, code-first models, drafts, blind solves, VLM, and judge verdicts', async () => {
    const composition = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'numerical',
    });
    const tracker = new QuestionCostTracker({
      questionId: composition.questionId,
      maxTokens: 50_000,
      maxCostUsd: 0.5,
    });
    const mocks = createMockProviders();

    const modelRes = await mocks.generator.generateVerificationModel(
      { composition },
      { costTracker: tracker },
    );
    expect(modelRes.data.verification_route).toBe('sympy');
    expect(modelRes.data.numerical_tolerance).toEqual({ min: 3.99, max: 4.01 });

    const draftRes = await mocks.generator.wrapVerifiedProblemProse(
      {
        composition,
        modelSpec: modelRes.data,
        sandboxOutput: { status: 'passed', numeric: 4 },
      },
      { costTracker: tracker },
    );
    expect(draftRes.data.question_type).toBe('numerical');

    const solveInput = createMockBlindSolveInput(composition.questionId, draftRes.data);
    const [solverA, solverB] = await Promise.all([
      mocks.solverA.solveBlind(solveInput, { costTracker: tracker }),
      mocks.solverB.solveBlind(solveInput, { costTracker: tracker }),
    ]);
    expect(solverA.data.final_answer).toBe(4);
    expect(solverB.data.final_answer).toBe(4);
    expect(solverA.meta.model).not.toBe(solverB.meta.model);

    const emb1 = await mocks.embedder.embedText(draftRes.data.statement, {
      costTracker: tracker,
    });
    const emb2 = await mocks.embedder.embedText(draftRes.data.statement, {
      costTracker: tracker,
    });
    expect(emb1.embedding).toHaveLength(1536);
    expect(emb1.embedding).toEqual(emb2.embedding);

    const bannedDraft = createMockQuestionDraft({
      sub_branch: 'math',
      subject: 'Mathematics',
      statement: 'Evaluate the complete elliptic integral of the first kind.',
    });
    const bannedJudge = await mocks.judge.evaluateQualityAndSyllabus({
      questionId: composition.questionId,
      draft: bannedDraft,
    });
    expect(bannedJudge.data.passed).toBe(false);
    expect(bannedJudge.data.syllabus_verified).toBe(false);
    expect(bannedJudge.data.detected_banned_topics.length).toBeGreaterThan(0);

    expect(tracker.getSnapshot().totalTokensUsed).toBeGreaterThan(0);
    expect(tracker.getEntries()).toHaveLength(6);
  });
});

describe('Strict Gemini JSON output contracts & CLI option parsing', () => {
  it('includes explicit JSON output schema contracts in systemInstruction for all 9 structured Gemini roles', async () => {
    const instructions: string[] = [];
    const physicsComp = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'numerical',
    });
    const inorganicComp = createMockIdeationComposition({
      sub_branch: 'inorganic_chem',
      question_type: 'multi_correct',
    });
    const physicsDraft = createMockQuestionDraft({
      batch_id: physicsComp.batchId,
      sub_branch: 'physics',
      subject: 'Physics',
      question_type: 'numerical',
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
      verification_route: 'sympy',
      diagram_source: null,
    });
    const ragDraft = createMockQuestionDraft({
      batch_id: inorganicComp.batchId,
      sub_branch: 'inorganic_chem',
      subject: 'Chemistry',
      chapter: inorganicComp.chapter,
      question_type: 'multi_correct',
      verification_route: 'rag',
      options: [
        { key: 'A', text: 'CN- is a strong field ligand' },
        { key: 'B', text: 'I- is a weak field ligand', misconception: 'Reversed spectrochemical order' },
      ],
      correct_answer: ['A'],
      numerical_tolerance: null,
      declared_constants: {},
      diagram_source: null,
      verification_script: `rag:${inorganicComp.inorganic_chunks.map((c) => c.id).join(',')}`,
      verification_output: { grounded_chunks: inorganicComp.inorganic_chunks.map((c) => c.id) },
    });

    const mockModelSpec = {
      verification_route: 'sympy' as const,
      question_type: 'numerical' as const,
      sub_branch: 'physics' as const,
      chapter: physicsComp.chapter,
      verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
      declared_constants: { g: 10 },
      numerical_tolerance: { min: 3.99, max: 4.01 },
      expected_sanity_checks: ['positive'],
      correct_answer_preview: 4,
      modeling_notes: 'Model notes.',
    };

    const responses: Record<string, unknown> = {
      stage2_code_model: mockModelSpec,
      stage2_prose_wrap: physicsDraft,
      stage2_rag_synthesis: ragDraft,
      stage4_repair_attempt_1: {
        draft: physicsDraft,
        updatedVerificationSpec: mockModelSpec,
        repairSummary: 'Fixed sign.',
      },
      stage4_solver_a: createMockSolverPayload({ solver_id: 'solver_a', model: 'gemini-3.1-pro-preview' }),
      stage3_vlm_consistency: {
        passed: true,
        labels_match: true,
        angles_and_geometry_match: true,
        stereocenters_match: true,
        has_visual_overlap: false,
        critique: 'Matches.',
        issues: [],
      },
      stage4_syllabus_quality_gate: {
        quality_score: 9,
        syllabus_verified: true,
        detected_banned_topics: [],
        multi_concept_depth_score: 9,
        distractor_quality_score: 9,
        linked_concepts: ['Energy conservation', 'Rolling constraint'],
        is_pure_recall: false,
        gives_away_answer: false,
        passed: true,
        rationale: 'Valid.',
      },
      stage4_solution_consistency: {
        passed: true,
        derivation_matches_answer: true,
        skipped_steps_detected: false,
        contradicts_verifier: false,
        rationale: 'Consistent.',
      },
      stage2_rag_fact_check: {
        passed: true,
        grounded_chunk_ids: [inorganicComp.inorganic_chunks[0]!.id],
        hallucinated_claims: [],
        rationale: 'Grounded.',
      },
    };

    const callOrder = [
      'stage2_code_model',
      'stage2_prose_wrap',
      'stage2_rag_synthesis',
      'stage4_repair_attempt_1',
      'stage4_solver_a',
      'stage3_vlm_consistency',
      'stage4_syllabus_quality_gate',
      'stage4_solution_consistency',
      'stage2_rag_fact_check',
    ];

    let idx = 0;
    const generateContentSpy = vi.fn(
      async (params: { model: string; contents: unknown; config?: Record<string, unknown> }) => {
        instructions.push(String(params.config?.systemInstruction ?? ''));
        const key = callOrder[idx++]!;
        return {
          text: JSON.stringify(responses[key]),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
        };
      },
    );

    const providers = createGeminiProviders({
      client: { models: { generateContent: generateContentSpy, embedContent: vi.fn() } },
      models: {
        generator: 'gemini-3.1-pro-preview',
        solverA: 'gemini-3.1-pro-preview',
        solverB: 'gemini-3.8-flash',
        vlm: 'gemini-3.8-flash',
        judge: 'gemini-3.1-pro-preview',
      },
    });

    await providers.generator.generateVerificationModel({ composition: physicsComp });
    await providers.generator.wrapVerifiedProblemProse({
      composition: physicsComp,
      modelSpec: mockModelSpec,
      sandboxOutput: { status: 'passed' },
      diagramSvg: null,
    });
    await providers.generator.generateRagQuestion({ composition: inorganicComp });
    await providers.generator.repairDraft({
      composition: physicsComp,
      previousDraft: physicsDraft,
      failureStage: 'stage4_dual_solver',
      feedback: 'Mismatch',
      attempt: 1,
    });
    await providers.solverA.solveBlind(createMockBlindSolveInput(physicsComp.questionId, physicsDraft));
    await providers.vlm.verifyDiagramConsistency({
      questionId: physicsComp.questionId,
      statement: physicsDraft.statement,
      sub_branch: 'physics',
      diagramSvg: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="10"/></svg>',
    });
    await providers.judge.evaluateQualityAndSyllabus({
      questionId: physicsComp.questionId,
      draft: physicsDraft,
    });
    await providers.judge.checkSolutionConsistency({
      questionId: physicsComp.questionId,
      draft: physicsDraft,
    });
    await providers.judge.verifyInorganicFacts({
      questionId: inorganicComp.questionId,
      composition: inorganicComp,
      draft: ragDraft,
    });

    expect(instructions).toHaveLength(9);
    expect(instructions[0]).toContain('"verification_route"');
    expect(instructions[0]).toContain('"verification_script"');
    expect(instructions[0]).toContain('"declared_constants"');
    expect(instructions[0]).toContain('"numerical_tolerance"');
    expect(instructions[0]).toContain('"diagram_primitives"');
    expect(instructions[0]).toContain('Example single_choice/multi_correct');
    expect(instructions[0]).toContain('Example match_list');
    expect(instructions[1]).toContain('"solution_steps"');
    expect(instructions[1]).toContain('"distractors_verified"');
    expect(instructions[1]).toContain('JSON Escaping');
    expect(instructions[1]).toContain('LaTeX Hygiene');
    expect(instructions[2]).toContain('"verification_route"');
    expect(instructions[2]).toContain('"atomic_concepts"');
    expect(instructions[2]).toContain('NCERT Class 11 & 12 textbooks');
    expect(instructions[2]).toContain('never from J.D. Lee');
    expect(instructions[3]).toContain('"updatedVerificationSpec"');
    expect(instructions[3]).toContain('"repairSummary"');
    expect(instructions[3]).toContain('COMPLETE VerificationModelSpec');
    expect(instructions[3]).toContain('Omit unused optional fields');
    expect(instructions[3]).toContain('Similarity Repair Rule');
    expect(instructions[3]).toContain('never nest single $ inside $$...$$');
    expect(instructions[4]).toContain('"solver_id": "solver_a"');
    expect(instructions[4]).toContain('"reasoning_before_code"');
    expect(instructions[4]).toContain('"ambiguity_notes"');
    expect(instructions[5]).toContain('"labels_match"');
    expect(instructions[5]).toContain('"has_visual_overlap"');
    expect(instructions[6]).toContain('"syllabus_verified"');
    expect(instructions[6]).toContain('"detected_banned_topics"');
    expect(instructions[6]).toContain('out-of-NCERT / J.D. Lee-only');
    expect(instructions[7]).toContain('"derivation_matches_answer"');
    expect(instructions[7]).toContain('"contradicts_verifier"');
    expect(instructions[8]).toContain('"grounded_chunk_ids"');
    expect(instructions[8]).toContain('"hallucinated_claims"');
    expect(instructions[8]).toContain('NCERT Class 11 & 12 textbook chunks');
  });

  it('enforces non-null options_preview on SymPy choice/match_list specs and normalizes diagram_primitives: null in repairDraft', async () => {
    const physicsComp = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'numerical',
    });
    const physicsDraft = createMockQuestionDraft({
      batch_id: physicsComp.batchId,
      sub_branch: 'physics',
      subject: 'Physics',
      question_type: 'numerical',
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
      verification_route: 'sympy',
      diagram_source: null,
    });

    const mockGenerate = vi
      .fn()
      // 1. repairDraft with updatedVerificationSpec.diagram_primitives: null -> normalized to undefined
      .mockResolvedValueOnce({
        text: JSON.stringify({
          draft: physicsDraft,
          updatedVerificationSpec: {
            verification_route: 'sympy',
            question_type: 'single_choice',
            sub_branch: 'physics',
            chapter: physicsComp.chapter,
            verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
            declared_constants: { g: 10 },
            numerical_tolerance: null,
            expected_sanity_checks: [],
            correct_answer_preview: 'A',
            options_preview: { A: '2*g', B: 'g', C: 'g/2', D: '4*g' },
            diagram_primitives: null,
            rdkit_payload: null,
            modeling_notes: 'Complete spec with null diagram_primitives.',
          },
          repairSummary: 'Switched to single_choice with distinct options.',
        }),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
      })
      // 2. repairDraft with updatedVerificationSpec: null -> normalized to undefined
      .mockResolvedValueOnce({
        text: JSON.stringify({
          draft: physicsDraft,
          updatedVerificationSpec: null,
          repairSummary: 'Prose-only fix.',
        }),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
      })
      // 3. repairDraft with partial updatedVerificationSpec -> rejected
      .mockResolvedValueOnce({
        text: JSON.stringify({
          draft: physicsDraft,
          updatedVerificationSpec: {
            verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
          },
          repairSummary: 'Partial diff should be rejected.',
        }),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
      })
      // 4. generateVerificationModel for single_choice with options_preview: null -> rejected
      .mockResolvedValueOnce({
        text: JSON.stringify({
          verification_route: 'sympy',
          question_type: 'single_choice',
          sub_branch: 'physics',
          chapter: physicsComp.chapter,
          verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
          declared_constants: { g: 10 },
          numerical_tolerance: null,
          expected_sanity_checks: [],
          correct_answer_preview: 'A',
          options_preview: null,
          modeling_notes: 'Missing options_preview for single_choice.',
        }),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
      })
      // 5. generateVerificationModel for match_list with valid options_preview -> passes
      .mockResolvedValueOnce({
        text: JSON.stringify({
          verification_route: 'sympy',
          question_type: 'match_list',
          sub_branch: 'physics',
          chapter: physicsComp.chapter,
          verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
          declared_constants: { g: 10 },
          numerical_tolerance: null,
          expected_sanity_checks: [],
          correct_answer_preview: 'A',
          options_preview: {
            A: '(1, 2, 3, 4)',
            B: '(2, 1, 4, 3)',
            C: '(3, 4, 1, 2)',
            D: '(4, 3, 2, 1)',
          },
          diagram_primitives: null,
          modeling_notes: 'Match list spec.',
        }),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
      });

    const providers = createGeminiProviders({
      client: { models: { generateContent: mockGenerate, embedContent: vi.fn() } },
    });

    const repaired1 = await providers.generator.repairDraft({
      composition: physicsComp,
      previousDraft: physicsDraft,
      failureStage: 'stage2_sympy_sandbox',
      feedback: 'Fix options',
      attempt: 1,
    });
    expect(repaired1.data.updatedVerificationSpec).toBeDefined();
    expect(repaired1.data.updatedVerificationSpec?.diagram_primitives).toBeUndefined();
    expect(repaired1.data.updatedVerificationSpec?.rdkit_payload).toBeUndefined();

    const repaired2 = await providers.generator.repairDraft({
      composition: physicsComp,
      previousDraft: physicsDraft,
      failureStage: 'stage4_solution_consistency',
      feedback: 'Fix derivation',
      attempt: 1,
    });
    expect(repaired2.data.updatedVerificationSpec).toBeUndefined();

    await expect(
      providers.generator.repairDraft({
        composition: physicsComp,
        previousDraft: physicsDraft,
        failureStage: 'stage2_sympy_sandbox',
        feedback: 'Partial diff',
        attempt: 1,
      }),
    ).rejects.toBeInstanceOf(PermanentLlmError);

    const choiceComp = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'single_choice',
    });
    await expect(
      providers.generator.generateVerificationModel({ composition: choiceComp }),
    ).rejects.toBeInstanceOf(PermanentLlmError);

    const matchComp = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'match_list',
    });
    const matchRes = await providers.generator.generateVerificationModel({
      composition: matchComp,
    });
    expect(matchRes.data.question_type).toBe('match_list');
    expect(matchRes.data.diagram_primitives).toBeUndefined();
  });

  it('parses canary and inorganic backfill CLI options cleanly', () => {
    expect(parseCanaryCliOptions([])).toEqual({
      count: 1,
      subBranches: ['physics'],
      maxCostUsd: 1.0,
      maxFailureRate: 0.5,
      perQuestionMaxCostUsd: undefined,
      questionType: undefined,
      chapter: undefined,
      timeoutMs: 300_000,
      minQualityScore: undefined,
      help: false,
    });

    expect(
      parseCanaryCliOptions([
        '--count=3',
        '--subject=chemistry',
        '--max-cost=2.50',
        '--question-type=multi_correct',
      ]),
    ).toMatchObject({
      count: 3,
      subBranches: ['physical_chem', 'organic_chem', 'inorganic_chem'],
      maxCostUsd: 2.5,
      questionType: 'multi_correct',
      help: false,
    });

    expect(resolveCanarySubBranches('all')).toHaveLength(5);
    expect(() => parseCanaryCliOptions(['--subject=astronomy'])).toThrow(/Unsupported --subject/);

    expect(parseBackfillInorganicOptions([])).toEqual({
      dryRun: false,
      limit: undefined,
      help: false,
    });
    expect(parseBackfillInorganicOptions(['--dry-run', '--limit=10'])).toEqual({
      dryRun: true,
      limit: 10,
      help: false,
    });
  });

  it('repairs unescaped LaTeX backslashes in Gemini JSON responses while rejecting genuinely malformed JSON', async () => {
    const rawWithBrokenEscapes =
      '{"text": "Compute \\sqrt{x} + \\Delta + \\frac{1}{2} + \\theta + \\left( a \\right) + \\underline{b} + \\neq 0\\nNext line"}';
    const repaired = repairInvalidJsonEscapes(rawWithBrokenEscapes);
    expect(JSON.parse(repaired)).toEqual({
      text: 'Compute \\sqrt{x} + \\Delta + \\frac{1}{2} + \\theta + \\left( a \\right) + \\underline{b} + \\neq 0\nNext line',
    });

    // Does not double-escape already valid JSON backslashes
    const alreadyValid = '{"text": "\\\\frac{1}{2} + \\sqrt{x}"}';
    expect(JSON.parse(repairInvalidJsonEscapes(alreadyValid))).toEqual({
      text: '\\frac{1}{2} + \\sqrt{x}',
    });

    const comp = createMockIdeationComposition({
      sub_branch: 'organic_chem',
      question_type: 'single_choice',
    });
    const baseDraft = createMockQuestionDraft({
      batch_id: comp.batchId,
      sub_branch: 'organic_chem',
      subject: 'Chemistry',
      chapter: comp.chapter,
      question_type: 'single_choice',
      verification_route: 'rdkit',
      statement: 'Placeholder',
      solution: 'Placeholder',
      declared_constants: {},
    });

    // Inject raw unescaped LaTeX backslashes directly into raw JSON text returned by Gemini
    const validJsonText = JSON.stringify(baseDraft);
    const brokenJsonText = validJsonText
      .replace('"Placeholder"', '"Identify \\\\sigma-bond cleavage of \\sigma* and \\Delta H + \\underline{R} + \\theta"')
      .replace('"Placeholder"', '"Line1\\nUse \\sqrt{2} and \\frac{1}{2} with \\left( A \\right)."')
      // Intentionally unescape the first \\s, \\D, \\u, \\t, \\f, \\l, \\r sequences to simulate raw LLM bad escapes
      .replace('\\\\sigma*', '\\sigma*')
      .replace('\\\\Delta', '\\Delta')
      .replace('\\\\underline', '\\underline')
      .replace('\\\\theta', '\\theta')
      .replace('\\\\sqrt', '\\sqrt')
      .replace('\\\\frac', '\\frac')
      .replace('\\\\left', '\\left')
      .replace('\\\\right', '\\right');

    expect(() => JSON.parse(brokenJsonText)).toThrow();

    const generateMock = vi
      .fn()
      .mockResolvedValueOnce({
        text: brokenJsonText,
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
      })
      .mockResolvedValueOnce({
        text: '{"draft": { invalid json without closing brace',
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 },
      });

    const providers = createGeminiProviders({
      client: { models: { generateContent: generateMock, embedContent: vi.fn() } },
    });

    const wrapped = await providers.generator.wrapVerifiedProblemProse({
      composition: comp,
      modelSpec: {
        verification_route: 'rdkit',
        question_type: 'single_choice',
        sub_branch: 'organic_chem',
        chapter: comp.chapter,
        verification_script: 'smiles = "CC"',
        declared_constants: {},
        numerical_tolerance: null,
        expected_sanity_checks: [],
        correct_answer_preview: 'A',
        modeling_notes: 'Notes',
      },
      sandboxOutput: { ok: true },
      diagramSvg: null,
    });

    expect(wrapped.data.statement).toContain('\\sigma*');
    expect(wrapped.data.statement).toContain('\\Delta');
    expect(wrapped.data.statement).toContain('\\underline{R}');
    expect(wrapped.data.statement).toContain('\\theta');
    expect(wrapped.data.solution).toContain('\\sqrt{2}');
    expect(wrapped.data.solution).toContain('\\frac{1}{2}');
    expect(wrapped.data.solution).toContain('\\left( A \\right)');

    await expect(
      providers.generator.repairDraft({
        composition: comp,
        previousDraft: baseDraft,
        failureStage: 'stage4_structural',
        feedback: 'Bad JSON',
        attempt: 1,
      }),
    ).rejects.toBeInstanceOf(PermanentLlmError);
  });

  it('includes organic_chem stem_smiles / role anti-leak instructions and Stage 3 VLM answer-leak check in Gemini prompts', async () => {
    const capturedInstructions: string[] = [];
    const comp = createMockIdeationComposition({
      sub_branch: 'organic_chem',
      question_type: 'single_choice',
    });

    const generateMock = vi.fn(
      async (params: { model: string; contents: unknown; config?: Record<string, unknown> }) => {
        const instruction = String(params.config?.systemInstruction ?? '');
        capturedInstructions.push(instruction);
        if (instruction.includes('Inspect the rendered diagram')) {
          return {
            text: JSON.stringify({
              passed: false,
              labels_match: true,
              angles_and_geometry_match: true,
              stereocenters_match: true,
              has_visual_overlap: false,
              leaks_answer: true,
              critique: 'Diagram depicts target product Q.',
              issues: ['Leaks target product Q'],
            }),
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, totalTokenCount: 140 },
          };
        }
        return {
          text: JSON.stringify({
            verification_route: 'rdkit',
            question_type: 'single_choice',
            sub_branch: 'organic_chem',
            chapter: comp.chapter,
            verification_script: 'rdkit:stem_only',
            declared_constants: {},
            numerical_tolerance: null,
            expected_sanity_checks: ['SanitizeMol'],
            correct_answer_preview: 'A',
            rdkit_payload: {
              stem_smiles: ['CC[C@H](Br)C'],
              molecules: [
                { smiles: 'CC[C@H](Br)C', role: 'reactant', label: 'Substrate' },
                { smiles: 'CC[C@@H](F)C', role: 'product', label: 'Product' },
              ],
              options_smiles: { A: 'CC[C@@H](F)C', B: 'CC[C@H](F)C' },
              correct_answer_smiles: 'CC[C@@H](F)C',
              render_svg: true,
            },
            modeling_notes: 'Stem-only RDKit payload check.',
          }),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 60, totalTokenCount: 160 },
        };
      },
    );

    const providers = createGeminiProviders({
      client: { models: { generateContent: generateMock, embedContent: vi.fn() } },
    });

    const specRes = await providers.generator.generateVerificationModel({ composition: comp });
    expect(specRes.data.rdkit_payload?.stem_smiles).toEqual(['CC[C@H](Br)C']);

    const vlmRes = await providers.vlm.verifyDiagramConsistency({
      questionId: comp.questionId,
      statement: 'Identify major product Q formed upon SN2 displacement.',
      sub_branch: 'organic_chem',
      diagramSvg: '<svg viewBox="0 0 100 100"></svg>',
    });
    expect(vlmRes.data.leaks_answer).toBe(true);
    expect(vlmRes.data.passed).toBe(false);

    expect(capturedInstructions[0]).toContain('stem_smiles');
    expect(capturedInstructions[0]).toContain('role="reactant"');
    expect(capturedInstructions[0]).toContain('NEVER put target products');
    expect(capturedInstructions[1]).toContain('Inspect the rendered diagram');
    expect(capturedInstructions[1]).toContain('leaks_answer');
    expect(capturedInstructions[1]).toContain('CRITICAL ANSWER-LEAK CHECK');
  });

  it('rolls weighted JEE multi_correct cardinalities (10/50/40, never all four), uniform keys across question types, and min-2 paragraph prompt instructions', async () => {
    // 1. Uniform single_choice / match_list distribution
    const singleHits = new Set<string>();
    for (let i = 0; i < 4; i += 1) {
      singleHits.add(
        rollTargetAnswerLayout({
          questionType: 'single_choice',
          randomIndex: () => i,
        }).targetCorrectKey!,
      );
      expect(
        rollTargetAnswerLayout({
          questionType: 'match_list',
          randomIndex: () => i,
        }).targetCorrectKey,
      ).toBe(ANSWER_OPTION_KEYS[i]);
    }
    expect(singleHits).toEqual(new Set(['A', 'B', 'C', 'D']));

    // 2. Weighted multi_correct cardinality table & exact bucket boundaries: 10% (size 1), 50% (size 2), 40% (size 3)
    expect(
      MULTI_CORRECT_CARDINALITY_WEIGHTS.reduce((sum, entry) => sum + entry.weight, 0),
    ).toBe(100);
    expect(MULTI_CORRECT_KEY_COMBINATIONS).toHaveLength(14);

    const exactBucketSizes = new Map<number, number>([
      [1, 0],
      [2, 0],
      [3, 0],
    ]);
    for (let weightRoll = 0; weightRoll < 100; weightRoll += 1) {
      let drawIdx = 0;
      const layout = rollTargetAnswerLayout({
        questionType: 'multi_correct',
        randomIndex: () => (drawIdx++ === 0 ? weightRoll : 0),
      });
      const len = layout.targetCorrectKeys!.length;
      exactBucketSizes.set(len, (exactBucketSizes.get(len) ?? 0) + 1);
    }
    expect(exactBucketSizes).toEqual(
      new Map([
        [1, 10],
        [2, 50],
        [3, 40],
      ]),
    );

    // Within every cardinality bucket, every key A-D has equal occurrence count
    for (const [sizeStr, weightRollSample] of [
      ['1', 0],
      ['2', 10],
      ['3', 60],
    ] as const) {
      const size = Number(sizeStr) as 1 | 2 | 3;
      const subsets = MULTI_CORRECT_SUBSETS_BY_SIZE[size];
      const counts = new Map<string, number>([
        ['A', 0],
        ['B', 0],
        ['C', 0],
        ['D', 0],
      ]);
      for (let subIdx = 0; subIdx < subsets.length; subIdx += 1) {
        let drawIdx = 0;
        const layout = rollTargetAnswerLayout({
          questionType: 'multi_correct',
          randomIndex: () => (drawIdx++ === 0 ? weightRollSample : subIdx),
        });
        expect(layout.targetCorrectKeys).toEqual(subsets[subIdx]);
        for (const k of layout.targetCorrectKeys!) {
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
      }
      const uniqueCounts = new Set(counts.values());
      expect(uniqueCounts.size).toBe(1);
    }

    // Empirical crypto.randomInt check across 4000 draws matches 10% / 50% / 40% with balanced A-D
    const liveSizes = { 1: 0, 2: 0, 3: 0 };
    const liveKeyFreq = { A: 0, B: 0, C: 0, D: 0 };
    const liveSingleCounts = new Set<string>();
    const totalSamples = 4000;
    for (let i = 0; i < totalSamples; i += 1) {
      if (i < 200) {
        liveSingleCounts.add(
          rollTargetAnswerLayout({ questionType: 'single_choice' }).targetCorrectKey!,
        );
      }
      const multi = rollTargetAnswerLayout({ questionType: 'multi_correct' }).targetCorrectKeys!;
      const len = multi.length as 1 | 2 | 3;
      liveSizes[len] += 1;
      for (const k of multi) {
        liveKeyFreq[k] += 1;
      }
    }
    expect(liveSingleCounts).toEqual(new Set(['A', 'B', 'C', 'D']));
    expect(liveSizes[1] / totalSamples).toBeGreaterThan(0.06);
    expect(liveSizes[1] / totalSamples).toBeLessThan(0.14);
    expect(liveSizes[2] / totalSamples).toBeGreaterThan(0.44);
    expect(liveSizes[2] / totalSamples).toBeLessThan(0.56);
    expect(liveSizes[3] / totalSamples).toBeGreaterThan(0.34);
    expect(liveSizes[3] / totalSamples).toBeLessThan(0.46);
    for (const k of ANSWER_OPTION_KEYS) {
      const rate = liveKeyFreq[k] / totalSamples;
      expect(rate).toBeGreaterThan(0.52);
      expect(rate).toBeLessThan(0.63);
    }

    // Paragraph rolls a targetCorrectKey per single-choice sub-question, skipping numerical sub-questions
    let paraStep = 0;
    const paraLayout = rollTargetAnswerLayout({
      questionType: 'paragraph',
      modelSpec: {
        options_preview: {
          stem: 'Physical chemistry passage.',
          sub_questions: [
            { id: 'q1', prompt: 'Q1', question_type: 'single_choice' },
            { id: 'q2', prompt: 'Q2', question_type: 'numerical' },
            { id: 'q3', prompt: 'Q3', question_type: 'single_choice' },
          ],
        },
        correct_answer_preview: { q1: 'A', q2: 4, q3: 'A' },
      },
      randomIndex: () => [2, 3][paraStep++]!, // 'C', 'D'
    });
    expect(paraLayout.targetSubQuestionKeys).toEqual({ q1: 'C', q3: 'D' });

    // Numerical produces empty layout
    expect(rollTargetAnswerLayout({ questionType: 'numerical' })).toEqual({});

    // 3. Verify Gemini prose-wrap & RAG synthesis inject explicit instructions for all types + 1-key/4-key/min-2 paragraph
    const capturedCalls: Array<{ systemInstruction: string; contents: Record<string, unknown> }> = [];
    const compPhysicsSingle = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'single_choice',
    });
    const compMatchList = createMockIdeationComposition({
      sub_branch: 'math',
      question_type: 'match_list',
    });
    const compMulti = createMockIdeationComposition({
      sub_branch: 'physical_chem',
      question_type: 'multi_correct',
    });
    const compParagraph = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'paragraph',
    });
    const compNumerical = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'numerical',
    });
    const compInorganicMultiThreeKeys = createMockIdeationComposition({
      sub_branch: 'inorganic_chem',
      question_type: 'multi_correct',
    });
    const compInorganicMultiSingleKey = createMockIdeationComposition({
      sub_branch: 'inorganic_chem',
      question_type: 'multi_correct',
    });
    const compInorganicSingle = createMockIdeationComposition({
      sub_branch: 'inorganic_chem',
      question_type: 'single_choice',
    });

    const draftQueue = [
      createMockQuestionDraft({
        batch_id: compPhysicsSingle.batchId,
        sub_branch: 'physics',
        subject: 'Physics',
        chapter: compPhysicsSingle.chapter,
        question_type: 'single_choice',
        correct_answer: 'C',
      }),
      createMockQuestionDraft({
        batch_id: compMatchList.batchId,
        sub_branch: 'math',
        subject: 'Mathematics',
        chapter: compMatchList.chapter,
        question_type: 'match_list',
        options: {
          list_i: [{ key: 'P', text: '1' }, { key: 'Q', text: '2' }],
          list_ii: [{ key: '1', text: '1' }, { key: '2', text: '2' }],
          choices: [
            { key: 'A', text: 'P-2' },
            { key: 'B', text: 'P-1' },
            { key: 'C', text: 'P-1, Q-1' },
            { key: 'D', text: 'P-1, Q-2' },
          ],
        },
        correct_answer: 'D',
        declared_constants: {},
      }),
      createMockQuestionDraft({
        batch_id: compMulti.batchId,
        sub_branch: 'physical_chem',
        subject: 'Chemistry',
        chapter: compMulti.chapter,
        question_type: 'multi_correct',
        correct_answer: ['B', 'D'],
      }),
      createMockQuestionDraft({
        batch_id: compParagraph.batchId,
        sub_branch: 'physics',
        subject: 'Physics',
        chapter: compParagraph.chapter,
        question_type: 'paragraph',
        options: {
          stem: 'Context stem.',
          sub_questions: [
            {
              id: 'q1',
              prompt: 'Pick one',
              question_type: 'single_choice',
              options: [
                { key: 'A', text: 'A1' },
                { key: 'B', text: 'B1' },
                { key: 'C', text: 'C1' },
                { key: 'D', text: 'D1' },
              ],
            },
            {
              id: 'q2',
              prompt: 'Compute x',
              question_type: 'numerical',
              numerical_tolerance: { min: 1.9, max: 2.1 },
            },
            {
              id: 'q3',
              prompt: 'Pick next',
              question_type: 'single_choice',
              options: [
                { key: 'A', text: 'A2' },
                { key: 'B', text: 'B2' },
                { key: 'C', text: 'C2' },
                { key: 'D', text: 'D2' },
              ],
            },
          ],
        },
        correct_answer: { q1: 'B', q2: 2, q3: 'C' },
      }),
      createMockQuestionDraft({
        batch_id: compNumerical.batchId,
        sub_branch: 'physics',
        subject: 'Physics',
        chapter: compNumerical.chapter,
        question_type: 'numerical',
        options: null,
        correct_answer: 4,
        numerical_tolerance: { min: 3.9, max: 4.1 },
      }),
      createMockQuestionDraft({
        batch_id: compInorganicMultiThreeKeys.batchId,
        sub_branch: 'inorganic_chem',
        subject: 'Chemistry',
        chapter: compInorganicMultiThreeKeys.chapter,
        question_type: 'multi_correct',
        verification_route: 'rag',
        declared_constants: {},
        correct_answer: ['A', 'B', 'C'],
      }),
      createMockQuestionDraft({
        batch_id: compInorganicMultiSingleKey.batchId,
        sub_branch: 'inorganic_chem',
        subject: 'Chemistry',
        chapter: compInorganicMultiSingleKey.chapter,
        question_type: 'multi_correct',
        verification_route: 'rag',
        declared_constants: {},
        correct_answer: ['C'],
      }),
      createMockQuestionDraft({
        batch_id: compInorganicSingle.batchId,
        sub_branch: 'inorganic_chem',
        subject: 'Chemistry',
        chapter: compInorganicSingle.chapter,
        question_type: 'single_choice',
        verification_route: 'rag',
        declared_constants: {},
        correct_answer: 'D',
      }),
    ];

    let respIdx = 0;
    const generateContentSpy = vi.fn(
      async (params: { model: string; contents: unknown; config?: Record<string, unknown> }) => {
        capturedCalls.push({
          systemInstruction: String(params.config?.systemInstruction ?? ''),
          contents: JSON.parse(String(params.contents)) as Record<string, unknown>,
        });
        return {
          text: JSON.stringify(draftQueue[respIdx++]!),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
        };
      },
    );

    const makeSpec = (
      comp: typeof compPhysicsSingle,
      overrides: Partial<VerificationModelSpec> = {},
    ): VerificationModelSpec => ({
      verification_route: 'sympy',
      question_type: comp.question_type,
      sub_branch: comp.sub_branch,
      chapter: comp.chapter,
      verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
      declared_constants: comp.sub_branch === 'physics' ? { g: 10 } : {},
      numerical_tolerance: comp.question_type === 'numerical' ? { min: 3.9, max: 4.1 } : null,
      expected_sanity_checks: [],
      correct_answer_preview: comp.question_type === 'numerical' ? 4 : 'A',
      modeling_notes: 'Prompt injection test spec.',
      ...overrides,
    });

    // Deterministic draws for weighted RNG:
    // call 0 single_choice -> 2 ('C')
    // call 2 multi_correct -> weight=20 (size 2), subset=4 (['B', 'D'])
    // call 3 paragraph -> 1 ('B'), 2 ('C')
    // call 5 RAG multi_correct -> weight=95 (size 3), subset=0 (['A', 'B', 'C'])
    // call 6 RAG multi_correct -> weight=3 (size 1), subset=2 (['C'])
    const fallbackIndices = [2, 20, 4, 1, 2, 95, 0, 3, 2];
    let fallbackCursor = 0;
    const providers = createGeminiProviders({
      client: { models: { generateContent: generateContentSpy, embedContent: vi.fn() } },
      randomIndex: () => fallbackIndices[fallbackCursor++]!,
    });

    // 0: wrapVerifiedProblemProse: single_choice (rolled -> 'C')
    await providers.generator.wrapVerifiedProblemProse({
      composition: compPhysicsSingle,
      modelSpec: makeSpec(compPhysicsSingle),
      sandboxOutput: { ok: true },
      diagramSvg: null,
    });
    // 1: wrapVerifiedProblemProse: match_list (explicit -> 'D')
    await providers.generator.wrapVerifiedProblemProse({
      composition: compMatchList,
      modelSpec: makeSpec(compMatchList, {
        declared_constants: {},
        options_preview: { A: '(1,2)', B: '(2,1)', C: '(1,1)', D: '(2,2)' },
      }),
      sandboxOutput: { ok: true },
      diagramSvg: null,
      targetCorrectKey: 'D',
    });
    // 2: wrapVerifiedProblemProse: multi_correct (rolled size 2 -> ['B', 'D'])
    await providers.generator.wrapVerifiedProblemProse({
      composition: compMulti,
      modelSpec: makeSpec(compMulti),
      sandboxOutput: { ok: true },
      diagramSvg: null,
    });
    // 3: wrapVerifiedProblemProse: paragraph (rolled -> q1:'B', q3:'C')
    await providers.generator.wrapVerifiedProblemProse({
      composition: compParagraph,
      modelSpec: makeSpec(compParagraph, {
        options_preview: {
          stem: 'Context stem.',
          sub_questions: [
            { id: 'q1', question_type: 'single_choice' },
            { id: 'q2', question_type: 'numerical' },
            { id: 'q3', question_type: 'single_choice' },
          ],
        },
      }),
      sandboxOutput: { ok: true },
      diagramSvg: null,
    });
    // 4: wrapVerifiedProblemProse: numerical (no target layout)
    await providers.generator.wrapVerifiedProblemProse({
      composition: compNumerical,
      modelSpec: makeSpec(compNumerical),
      sandboxOutput: { ok: true },
      diagramSvg: null,
    });
    // 5: generateRagQuestion: multi_correct (rolled size 3 -> ['A', 'B', 'C'])
    await providers.generator.generateRagQuestion({
      composition: compInorganicMultiThreeKeys,
    });
    // 6: generateRagQuestion: multi_correct (rolled size 1 -> ['C'])
    await providers.generator.generateRagQuestion({
      composition: compInorganicMultiSingleKey,
    });
    // 7: generateRagQuestion: single_choice (explicit -> 'D')
    await providers.generator.generateRagQuestion({
      composition: compInorganicSingle,
      targetCorrectKey: 'D',
    });

    expect(capturedCalls).toHaveLength(8);

    // 0: single_choice -> C (dynamic layout in contents JSON; static systemInstruction prefix)
    expect(String(capturedCalls[0]!.contents.target_layout_instruction)).toContain(
      'Target Answer Layout (single_choice)',
    );
    expect(String(capturedCalls[0]!.contents.target_layout_instruction)).toContain(
      'targetCorrectKey="C"',
    );
    expect(String(capturedCalls[0]!.contents.target_layout_instruction)).toContain('Option C');
    expect(capturedCalls[0]!.contents.targetCorrectKey).toBe('C');

    // 1: match_list -> D (static systemInstruction identical to 0 for prefix cache hit)
    expect(capturedCalls[1]!.systemInstruction).toBe(capturedCalls[0]!.systemInstruction);
    expect(String(capturedCalls[1]!.contents.target_layout_instruction)).toContain(
      'Target Answer Layout (match_list)',
    );
    expect(String(capturedCalls[1]!.contents.target_layout_instruction)).toContain(
      'targetCorrectKey="D"',
    );
    expect(String(capturedCalls[1]!.contents.target_layout_instruction)).toContain('Option D');
    expect(capturedCalls[1]!.systemInstruction).toContain('\\begin{array}');
    expect(capturedCalls[1]!.systemInstruction).toContain('\\begin{tabular}');
    expect(capturedCalls[1]!.systemInstruction).toContain('Markdown table');
    expect(capturedCalls[1]!.systemInstruction).toContain('Match-List Statement Rule');
    expect(capturedCalls[1]!.contents.targetCorrectKey).toBe('D');

    // 2: multi_correct size 2 -> ['B', 'D']
    // compMulti is physical_chem, so it also carries the chemistry depth rules
    expect(capturedCalls[0]!.systemInstruction).not.toContain('CHEMISTRY DEPTH RULES');
    expect(capturedCalls[2]!.systemInstruction).toContain('CHEMISTRY DEPTH RULES');
    expect(String(capturedCalls[2]!.contents.target_layout_instruction)).toContain(
      'Target Answer Layout (multi_correct)',
    );
    expect(String(capturedCalls[2]!.contents.target_layout_instruction)).toContain(
      'targetCorrectKeys=["B","D"]',
    );
    expect(String(capturedCalls[2]!.contents.target_layout_instruction)).toContain('B, D');
    expect(capturedCalls[2]!.contents.targetCorrectKeys).toEqual(['B', 'D']);

    // 3: paragraph -> q1:'B', q3:'C' + >= 2 distinct sub-questions requirement
    expect(capturedCalls[3]!.systemInstruction).toBe(capturedCalls[0]!.systemInstruction);
    expect(String(capturedCalls[3]!.contents.target_layout_instruction)).toContain(
      'Target Answer Layout (paragraph)',
    );
    expect(String(capturedCalls[3]!.contents.target_layout_instruction)).toContain(
      'AT LEAST 2 distinct sub-questions (q1 and q2',
    );
    expect(String(capturedCalls[3]!.contents.target_layout_instruction)).toContain(
      'q1 -> targetCorrectKey="B"',
    );
    expect(String(capturedCalls[3]!.contents.target_layout_instruction)).toContain(
      'q3 -> targetCorrectKey="C"',
    );
    expect(String(capturedCalls[3]!.contents.target_layout_instruction)).not.toContain(
      'q2 -> targetCorrectKey',
    );
    expect(capturedCalls[3]!.systemInstruction).toContain(
      'Paragraph Sub-Questions: When question_type="paragraph", options.sub_questions MUST contain at least 2 distinct sub-questions',
    );
    expect(capturedCalls[3]!.contents.targetSubQuestionKeys).toEqual({ q1: 'B', q3: 'C' });

    // 4: numerical -> no layout requirement injected
    expect(capturedCalls[4]!.systemInstruction).toBe(capturedCalls[0]!.systemInstruction);
    expect(capturedCalls[4]!.contents.target_layout_instruction).toBeUndefined();
    expect(capturedCalls[4]!.contents.targetCorrectKey).toBeUndefined();
    expect(capturedCalls[4]!.contents.targetCorrectKeys).toBeUndefined();

    // 5: RAG synthesis multi_correct size 3 -> ['A', 'B', 'C']
    expect(String(capturedCalls[5]!.contents.target_layout_instruction)).toContain(
      'Target Answer Layout (multi_correct)',
    );
    expect(String(capturedCalls[5]!.contents.target_layout_instruction)).toContain(
      'targetCorrectKeys=["A","B","C"]',
    );
    expect(String(capturedCalls[5]!.contents.target_layout_instruction)).toContain(
      'refute the remaining option',
    );
    expect(capturedCalls[5]!.contents.targetCorrectKeys).toEqual(['A', 'B', 'C']);

    // 6: RAG synthesis multi_correct size 1 -> ['C']
    expect(capturedCalls[6]!.systemInstruction).toBe(capturedCalls[5]!.systemInstruction);
    expect(String(capturedCalls[6]!.contents.target_layout_instruction)).toContain(
      'Target Answer Layout (multi_correct)',
    );
    expect(String(capturedCalls[6]!.contents.target_layout_instruction)).toContain(
      'targetCorrectKeys=["C"]',
    );
    expect(String(capturedCalls[6]!.contents.target_layout_instruction)).toContain(
      '1 correct option',
    );
    expect(String(capturedCalls[6]!.contents.target_layout_instruction)).toContain(
      'remaining 3 options are false misconception-driven distractors',
    );
    expect(String(capturedCalls[6]!.contents.target_layout_instruction)).toContain(
      'always an array of keys, even for 1 key',
    );
    expect(capturedCalls[6]!.contents.targetCorrectKeys).toEqual(['C']);

    // 7: RAG synthesis single_choice -> 'D'
    expect(capturedCalls[7]!.systemInstruction).toBe(capturedCalls[5]!.systemInstruction);
    expect(String(capturedCalls[7]!.contents.target_layout_instruction)).toContain(
      'Target Answer Layout (single_choice)',
    );
    expect(String(capturedCalls[7]!.contents.target_layout_instruction)).toContain(
      'targetCorrectKey="D"',
    );
    expect(capturedCalls[7]!.contents.targetCorrectKey).toBe('D');
  });

  it('strips raw <svg> XML from stage2_prose_wrap and stage4_repair prompts while preserving compact SMILES metadata and diagram_source recovery', async () => {
    const rawSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 840 280"><rect width="840" height="280" fill="#fff"/><text x="210" y="269">Compound 1</text><text x="630" y="269">Compound 2</text></svg>';

    const compOrg = createMockIdeationComposition({
      sub_branch: 'organic_chem',
      question_type: 'single_choice',
    });
    const orgDraft = createMockQuestionDraft({
      batch_id: compOrg.batchId,
      subject: 'Chemistry',
      sub_branch: 'organic_chem',
      chapter: compOrg.chapter,
      question_type: 'single_choice',
      verification_route: 'rdkit',
      declared_constants: {},
      diagram_source: rawSvg,
      difficulty: 'medium',
    });
    const modelSpec: VerificationModelSpec = {
      verification_route: 'rdkit',
      question_type: 'single_choice',
      sub_branch: 'organic_chem',
      chapter: compOrg.chapter,
      verification_script: 'rdkit:CC=O -> CC(O)C',
      declared_constants: {},
      numerical_tolerance: null,
      expected_sanity_checks: ['SanitizeMol'],
      correct_answer_preview: 'B',
      rdkit_payload: {
        stem_smiles: ['CC=O', 'CC(=O)C'],
        molecules: [
          { smiles: 'CC=O', role: 'reactant', label: 'Compound 1' },
          { smiles: 'CC(=O)C', role: 'reactant', label: 'Compound 2' },
          { smiles: 'CC(O)CC(=O)C', role: 'product', label: 'Target Product' },
        ],
        render_svg: true,
      },
      modeling_notes: 'Verify stereocenters and avoid product leak.',
    };

    const capturedPromptTexts: Array<{
      stage: string;
      systemInstruction: string;
      contentsText: string;
    }> = [];
    const spy = vi.fn(
      async (params: { model: string; contents: unknown; config?: Record<string, unknown> }) => {
        const instruction = String(params.config?.systemInstruction ?? '');
        const stage = instruction.includes('Repair the JEE Advanced draft')
          ? 'stage4_repair'
          : 'stage2_prose_wrap';
        const contentsText =
          typeof params.contents === 'string' ? params.contents : JSON.stringify(params.contents);
        capturedPromptTexts.push({ stage, systemInstruction: instruction, contentsText });

        if (stage === 'stage2_prose_wrap') {
          return {
            text: JSON.stringify({ ...orgDraft, diagram_source: null }),
            usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 100, totalTokenCount: 300 },
          };
        }
        return {
          text: JSON.stringify({
            draft: { ...orgDraft, diagram_source: null, difficulty: null },
            repairSummary: 'Fixed structural issue while keeping diagram null in LLM JSON.',
          }),
          usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 90, totalTokenCount: 270 },
        };
      },
    );

    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
      models: { generator: 'gemini-3.8-flash' },
    });

    const wrapped = await providers.generator.wrapVerifiedProblemProse({
      composition: compOrg,
      modelSpec,
      sandboxOutput: {
        ok: true,
        status: 'passed',
        diagram_svg: rawSvg,
        molecule_svgs: [rawSvg],
        reaction_svg: rawSvg,
        stem_molecules: [
          { smiles: 'CC=O', canonical_smiles: 'CC=O', formula: 'C2H4O' },
        ],
        molecules: [
          { smiles: 'CC=O', role: 'reactant', label: 'Compound 1' },
        ],
      },
      diagramSvg: rawSvg,
    });

    expect(wrapped.data.diagram_source).toBeNull();

    const repaired = await providers.generator.repairDraft({
      composition: compOrg,
      previousDraft: orgDraft,
      failureStage: 'stage4_structural',
      feedback: `Unbalanced math after ${rawSvg}`,
      traceback: rawSvg,
      attempt: 1,
    });

    expect(repaired.data.draft.diagram_source).toBe(rawSvg);
    expect(repaired.data.draft.difficulty).toBe('medium');

    expect(capturedPromptTexts).toHaveLength(2);
    for (const call of capturedPromptTexts) {
      expect(call.contentsText.toLowerCase()).not.toContain('<svg');
    }
    expect(capturedPromptTexts[0]!.contentsText).toContain('CC=O');
    expect(capturedPromptTexts[0]!.contentsText).toContain('Compound 1');
    expect(capturedPromptTexts[0]!.contentsText).toContain('"rendered_diagram_labels":["Compound 1","Compound 2"]');
    expect(capturedPromptTexts[0]!.systemInstruction).toContain('RDKit Compound Label Rule');
    expect(capturedPromptTexts[0]!.systemInstruction).toContain('NEVER rename them to "Compound P", "Compound X", or "Compound A"');
    expect(capturedPromptTexts[1]!.contentsText).toContain('"rendered_diagram_labels":["Compound 1","Compound 2"]');
    expect(capturedPromptTexts[1]!.systemInstruction).toContain('EXACT RDKit caption label');
    expect(capturedPromptTexts[1]!.systemInstruction).toContain('never rename them to "Compound P", "Compound X", or "Compound A"');
    expect(capturedPromptTexts[0]!.contentsText).toContain('"has_diagram":true');
    expect(stripSvgPayloadsForPrompt('<svg viewBox="0 0 1 1"></svg>')).toBe('[SVG diagram omitted]');
  });

  it('instructs stage2_code_model, stage2_prose_wrap, and stage4_repair to name stem molecules Compound 1..3 and never Compound P', async () => {
    const compOrg = createMockIdeationComposition({
      sub_branch: 'organic_chem',
      question_type: 'single_choice',
    });
    const codeSpec = {
      verification_route: 'rdkit',
      question_type: 'single_choice',
      sub_branch: 'organic_chem',
      chapter: compOrg.chapter,
      verification_script: 'from rdkit import Chem\nRESULT = {"correct_answer": "B"}',
      declared_constants: {},
      numerical_tolerance: null,
      expected_sanity_checks: ['SanitizeMol'],
      correct_answer_preview: 'B',
      rdkit_payload: {
        stem_smiles: ['CC=O'],
        molecules: [{ smiles: 'CC=O', role: 'reactant', label: 'Compound 1' }],
        render_svg: true,
      },
      modeling_notes: 'Check stereocenters cleanly.',
    };

    const systemPrompts: string[] = [];
    const spy = vi.fn(async (params: { config?: Record<string, unknown> }) => {
      systemPrompts.push(String(params.config?.systemInstruction ?? ''));
      return {
        text: JSON.stringify(codeSpec),
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
      };
    });
    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
      models: { generator: 'gemini-3.8-flash' },
    });

    await providers.generator.generateVerificationModel({ composition: compOrg });
    expect(systemPrompts).toHaveLength(1);
    expect(systemPrompts[0]!).toContain('"Compound 1", "Compound 2", "Compound 3"');
    expect(systemPrompts[0]!).toContain('NEVER name them "Compound P", "Compound X", or "Compound A"');
    expect(systemPrompts[0]!).toContain('NEVER refer to them as "Compound P", "Compound X", or "Compound A"');
  });

  it('omits thinkingConfig and maxOutputTokens caps across all stages, routes inorganic_chem solver_b & solution_consistency to gemini-3.8-flash, and marks fetch timeouts transient', async () => {
    expect(resolveThinkingConfigForStage('stage1_ideation', 'gemini-3.8-flash')).toBeUndefined();
    expect(resolveThinkingConfigForStage('stage1_ideation', 'gemini-3.1-pro-preview')).toBeUndefined();
    expect(resolveThinkingConfigForStage('stage2_code_model', 'gemini-3.8-flash')).toBeUndefined();
    expect(resolveThinkingConfigForStage('stage2_prose_wrap', 'gemini-3.8-flash')).toBeUndefined();
    expect(resolveThinkingConfigForStage('stage2_rag_synthesis', 'gemini-3.8-flash')).toBeUndefined();
    expect(resolveThinkingConfigForStage('stage4_solver_a', 'gemini-3.8-flash')).toBeUndefined();
    expect(resolveThinkingConfigForStage('stage4_solver_b', 'gemini-3.1-pro-preview')).toBeUndefined();
    expect(resolveThinkingConfigForStage('stage4_repair_attempt_2', 'gemini-3.8-flash')).toBeUndefined();
    expect(resolveThinkingConfigForStage('stage3_vlm_consistency', 'gemini-3.8-flash')).toBeUndefined();
    expect(resolveThinkingConfigForStage('stage2_code_model', 'gemini-2.5-flash')).toBeUndefined();

    expect(resolveThinkingBudgetForStage('stage2_code_model', 'gemini-2.5-flash')).toBeUndefined();
    expect(resolveMaxOutputTokensForStage('stage2_code_model')).toBeUndefined();
    expect(resolveMaxOutputTokensForStage('stage2_prose_wrap')).toBeUndefined();
    expect(resolveMaxOutputTokensForStage('stage4_solver_a')).toBeUndefined();
    expect(resolveMaxOutputTokensForStage('stage4_solver_b')).toBeUndefined();
    expect(resolveMaxOutputTokensForStage('stage3_vlm_consistency')).toBeUndefined();

    expect(resolveSolutionConsistencyModel('gemini-3.5-flash-lite')).toBe('gemini-3.8-flash');
    expect(resolveSolutionConsistencyModel('gemini-3.8-flash')).toBe('gemini-3.8-flash');
    expect(resolveSolutionConsistencyModel('gemini-3.1-pro-preview')).toBe('gemini-3.1-pro-preview');

    expect(
      resolveEffectiveSolverModel('solver_b', 'gemini-3.1-pro-preview', 'physics'),
    ).toBe('gemini-3.1-pro-preview');
    expect(
      resolveEffectiveSolverModel('solver_b', 'gemini-3.1-pro-preview', 'math'),
    ).toBe('gemini-3.1-pro-preview');
    expect(
      resolveEffectiveSolverModel('solver_b', 'gemini-3.1-pro-preview', 'physical_chem'),
    ).toBe('gemini-3.1-pro-preview');
    expect(
      resolveEffectiveSolverModel('solver_b', 'gemini-3.1-pro-preview', 'organic_chem'),
    ).toBe('gemini-3.1-pro-preview');
    expect(
      resolveEffectiveSolverModel('solver_b', 'gemini-3.1-pro-preview', 'inorganic_chem'),
    ).toBe('gemini-3.8-flash');
    expect(
      resolveEffectiveSolverModel('solver_a', 'gemini-3.8-flash', 'inorganic_chem'),
    ).toBe('gemini-3.8-flash');

    const recordedCalls: Array<{
      model: string;
      thinkingConfig: unknown;
      maxOutputTokens: unknown;
    }> = [];

    const physComp = createMockIdeationComposition({ sub_branch: 'physics', question_type: 'numerical' });
    const inorgComp = createMockIdeationComposition({ sub_branch: 'inorganic_chem', question_type: 'single_choice' });
    const physDraft = createMockQuestionDraft({
      batch_id: physComp.batchId,
      sub_branch: 'physics',
      subject: 'Physics',
      question_type: 'numerical',
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
      diagram_source: null,
    });
    const inorgDraft = createMockQuestionDraft({
      batch_id: inorgComp.batchId,
      sub_branch: 'inorganic_chem',
      subject: 'Chemistry',
      verification_route: 'rag',
      declared_constants: {},
      diagram_source: null,
    });

    const spy = vi.fn(
      async (params: { model: string; contents: unknown; config?: Record<string, unknown> }) => {
        recordedCalls.push({
          model: params.model,
          thinkingConfig: params.config?.thinkingConfig,
          maxOutputTokens: params.config?.maxOutputTokens,
        });
        const inst = String(params.config?.systemInstruction ?? '');
        if (inst.includes('Repair the JEE Advanced draft')) {
          return {
            text: JSON.stringify({ draft: physDraft, repairSummary: 'Fixed.' }),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          };
        }
        if (inst.includes('"modeling_notes"')) {
          return {
            text: JSON.stringify({
              verification_route: 'sympy',
              question_type: 'numerical',
              sub_branch: 'physics',
              chapter: physComp.chapter,
              verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
              declared_constants: { g: 10 },
              numerical_tolerance: { min: 3.99, max: 4.01 },
              expected_sanity_checks: [],
              correct_answer_preview: 4,
              modeling_notes: 'Model ok.',
            }),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          };
        }
        if (inst.includes('QuestionDraft')) {
          return {
            text: JSON.stringify(inst.includes('inorganic_chem') ? inorgDraft : physDraft),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          };
        }
        if (inst.includes('SOLVER_A') || inst.includes('SOLVER_B')) {
          return {
            text: JSON.stringify(
              createMockSolverPayload({
                solver_id: inst.includes('SOLVER_B') ? 'solver_b' : 'solver_a',
                model: params.model,
              }),
            ),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          };
        }
        if (inst.includes('Inspect the rendered diagram')) {
          return {
            text: JSON.stringify({
              passed: true,
              labels_match: true,
              angles_and_geometry_match: true,
              stereocenters_match: true,
              has_visual_overlap: false,
              leaks_answer: false,
              critique: 'Ok.',
              issues: [],
            }),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          };
        }
        if (inst.includes('grounded_chunk_ids')) {
          return {
            text: JSON.stringify({
              passed: true,
              grounded_chunk_ids: [inorgComp.inorganic_chunks[0]!.id],
              hallucinated_claims: [],
              rationale: 'Ok.',
            }),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          };
        }
        if (inst.includes('derivation_matches_answer')) {
          return {
            text: JSON.stringify({
              passed: true,
              derivation_matches_answer: true,
              skipped_steps_detected: false,
              contradicts_verifier: false,
              rationale: 'Ok.',
            }),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          };
        }
        return {
          text: JSON.stringify({
            quality_score: 9,
            syllabus_verified: true,
            detected_banned_topics: [],
            multi_concept_depth_score: 9,
            distractor_quality_score: 9,
            linked_concepts: ['Energy conservation', 'Rolling constraint'],
            is_pure_recall: false,
            gives_away_answer: false,
            passed: true,
            rationale: 'Ok.',
          }),
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
        };
      },
    );

    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
      models: {
        generator: 'gemini-3.8-flash',
        solverA: 'gemini-3.8-flash',
        solverB: 'gemini-3.1-pro-preview',
        vlm: 'gemini-3.8-flash',
        judge: 'gemini-3.5-flash-lite',
      },
    });

    await providers.generator.generateVerificationModel({ composition: physComp });
    await providers.generator.wrapVerifiedProblemProse({
      composition: physComp,
      modelSpec: {
        verification_route: 'sympy',
        question_type: 'numerical',
        sub_branch: 'physics',
        chapter: physComp.chapter,
        verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
        declared_constants: { g: 10 },
        numerical_tolerance: { min: 3.99, max: 4.01 },
        expected_sanity_checks: [],
        correct_answer_preview: 4,
        modeling_notes: 'Model ok.',
      },
      sandboxOutput: { ok: true },
      diagramSvg: null,
    });
    await providers.generator.generateRagQuestion({ composition: inorgComp });
    await providers.generator.repairDraft({
      composition: physComp,
      previousDraft: physDraft,
      failureStage: 'stage4_structural',
      feedback: 'Fix.',
      attempt: 1,
    });
    await providers.solverA.solveBlind(createMockBlindSolveInput(physComp.questionId, physDraft));
    const physSolverB = await providers.solverB.solveBlind(
      createMockBlindSolveInput(physComp.questionId, physDraft),
    );
    const inorgSolverB = await providers.solverB.solveBlind(
      createMockBlindSolveInput(inorgComp.questionId, inorgDraft),
    );
    await providers.vlm.verifyDiagramConsistency({
      questionId: physComp.questionId,
      statement: physDraft.statement,
      sub_branch: 'physics',
      diagramSvg: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="10"/></svg>',
    });
    await providers.judge.evaluateQualityAndSyllabus({ questionId: physComp.questionId, draft: physDraft });
    const consistencyRes = await providers.judge.checkSolutionConsistency({
      questionId: physComp.questionId,
      draft: physDraft,
    });
    await providers.judge.verifyInorganicFacts({
      questionId: inorgComp.questionId,
      composition: inorgComp,
      draft: inorgDraft,
    });

    expect(physSolverB.meta.model).toBe('gemini-3.1-pro-preview');
    expect(inorgSolverB.meta.model).toBe('gemini-3.8-flash');
    expect(consistencyRes.meta.model).toBe('gemini-3.8-flash');

    expect(recordedCalls.every((c) => c.thinkingConfig === undefined)).toBe(true);
    expect(recordedCalls.every((c) => c.maxOutputTokens === undefined)).toBe(true);

    // Classify TypeError('fetch failed') with UND_ERR_HEADERS_TIMEOUT cause as TransientLlmError
    const timeoutFetchError = new TypeError('fetch failed', {
      cause: Object.assign(new Error('Headers Timeout Error'), {
        code: 'UND_ERR_HEADERS_TIMEOUT',
      }),
    });
    const transientSpy = vi.fn().mockRejectedValueOnce(timeoutFetchError);
    const timeoutProviders = createGeminiProviders({
      client: { models: { generateContent: transientSpy, embedContent: vi.fn() } },
      models: { generator: 'gemini-3.8-flash' },
    });
    await expect(
      timeoutProviders.generator.repairDraft({
        composition: physComp,
        previousDraft: physDraft,
        failureStage: 'stage4_structural',
        feedback: 'Fix.',
        attempt: 1,
      }),
    ).rejects.toBeInstanceOf(TransientLlmError);
  });

  it('retires stranded draft/repairing canary rows with canary_timeout reason and drains queues on timeout cleanup', async () => {
    const batchId = randomUUID();
    const retiredId = randomUUID();
    const sqlCalls: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const mockPool = {
      async query(sql: string, params?: unknown[]) {
        sqlCalls.push({ sql, params });
        return { rows: [{ id: retiredId }] };
      },
    };

    const retired = await retireStrandedCanaryQuestions({
      dbPool: mockPool as unknown as Parameters<typeof retireStrandedCanaryQuestions>[0]['dbPool'],
      batchId,
    });
    expect(retired).toEqual([retiredId]);
    expect(sqlCalls).toHaveLength(1);
    expect(sqlCalls[0]!.sql).toContain("set_config('jeelab.transition_reason', $1, true)");
    expect(sqlCalls[0]!.sql).toContain("SET status = 'retired'");
    expect(sqlCalls[0]!.sql).toContain("q.status IN ('draft', 'repairing')");
    expect(sqlCalls[0]!.params).toEqual(['canary_timeout', batchId]);

    const pauseSpy = vi.fn(async () => undefined);
    const drainSpy = vi.fn(async () => undefined);
    const obliterateSpy = vi.fn(async () => undefined);
    await drainCanaryQueues({
      ideation: { pause: pauseSpy, drain: drainSpy, obliterate: obliterateSpy },
      repair: { pause: pauseSpy, drain: drainSpy, obliterate: obliterateSpy },
    });
    expect(pauseSpy).toHaveBeenCalledTimes(2);
    expect(drainSpy).toHaveBeenCalledTimes(2);
    expect(drainSpy).toHaveBeenCalledWith(true);
    expect(obliterateSpy).toHaveBeenCalledTimes(2);
    expect(obliterateSpy).toHaveBeenCalledWith({ force: true });
  });

  it('locks option letters 1-to-1 to verification_output in stage2_prose_wrap and stage4_repair, requires sp.Tuple for SymPy match_list and non-empty rdkit steps, and forbids flipping render_svg to false', async () => {
    const matchSandboxOut: Record<string, unknown> = {
      ok: true,
      status: 'passed',
      question_type: 'match_list',
      options: {
        A: { expr: '(4, 3, 1, 2)', srepr: 'Tuple(Integer(4), Integer(3), Integer(1), Integer(2))' },
        B: { expr: '(2, 1, 4, 3)', srepr: 'Tuple(Integer(2), Integer(1), Integer(4), Integer(3))' },
        C: { expr: '(3, 4, 1, 2)', srepr: 'Tuple(Integer(3), Integer(4), Integer(1), Integer(2))' },
        D: { expr: '(1, 2, 3, 4)', srepr: 'Tuple(Integer(1), Integer(2), Integer(3), Integer(4))' },
      },
      correct_keys: ['A'],
    };
    const keyMap = extractVerifiedOptionKeyMap({
      questionType: 'match_list',
      sandboxOutput: matchSandboxOut,
    });
    expect(keyMap).toEqual({
      options: {
        A: '(4, 3, 1, 2)',
        B: '(2, 1, 4, 3)',
        C: '(3, 4, 1, 2)',
        D: '(1, 2, 3, 4)',
      },
      correct_keys: ['A'],
      isSandboxVerified: true,
    });
    expect(deriveTargetLayoutFromOptionKeyMap('match_list', keyMap)).toEqual({
      targetCorrectKey: 'A',
    });

    const compMatch = createMockIdeationComposition({
      sub_branch: 'physical_chem',
      question_type: 'match_list',
      chapter: 'Solid State',
    });
    const matchDraft = createMockQuestionDraft({
      batch_id: compMatch.batchId,
      subject: 'Chemistry',
      sub_branch: 'physical_chem',
      chapter: 'Solid State',
      question_type: 'match_list',
      declared_constants: {},
      options: {
        list_i: [
          { key: 'P', text: 'SC lattice' },
          { key: 'Q', text: 'BCC lattice' },
          { key: 'R', text: 'FCC lattice' },
          { key: 'S', text: 'HCP lattice' },
        ],
        list_ii: [
          { key: '1', text: 'CN = 12' },
          { key: '2', text: 'APF = 0.74' },
          { key: '3', text: 'CN = 8' },
          { key: '4', text: 'CN = 6' },
        ],
        choices: [
          { key: 'A', text: 'P->4, Q->3, R->1, S->2' },
          { key: 'B', text: 'P->2, Q->1, R->4, S->3', misconception: 'Swapped' },
          { key: 'C', text: 'P->3, Q->4, R->1, S->2', misconception: 'Swapped' },
          { key: 'D', text: 'P->1, Q->2, R->3, S->4', misconception: 'Swapped' },
        ],
      },
      correct_answer: 'A',
      verification_output: matchSandboxOut,
    });

    const matchSpec: VerificationModelSpec = {
      verification_route: 'sympy',
      question_type: 'match_list',
      sub_branch: 'physical_chem',
      chapter: 'Solid State',
      verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
      declared_constants: {},
      numerical_tolerance: null,
      expected_sanity_checks: [],
      correct_answer_preview: 'A',
      options_preview: {
        A: '(4, 3, 1, 2)',
        B: '(2, 1, 4, 3)',
        C: '(3, 4, 1, 2)',
        D: '(1, 2, 3, 4)',
      },
      modeling_notes: 'Match list solid state tuple verification.',
    };

    const compOrg = createMockIdeationComposition({
      sub_branch: 'organic_chem',
      question_type: 'single_choice',
    });
    const orgSpec: VerificationModelSpec = {
      verification_route: 'rdkit',
      question_type: 'single_choice',
      sub_branch: 'organic_chem',
      chapter: compOrg.chapter,
      verification_script: 'rdkit:step1',
      declared_constants: {},
      numerical_tolerance: null,
      expected_sanity_checks: ['SanitizeMol'],
      correct_answer_preview: 'C',
      rdkit_payload: {
        smiles: 'CC=O',
        stem_smiles: ['CC=O'],
        molecules: [
          { smiles: 'CC=O', role: 'reactant', label: 'Compound 1' },
          { smiles: 'CC(O)CC(=O)C', role: 'product', label: 'Product' },
        ],
        steps: [
          { reaction_smarts: '[C:1]=[O:2]>>[C:1][O:2]', reactants: ['CC=O'] },
        ],
        options_smiles: { A: 'CCO', B: 'CC(=O)C', C: 'CC(O)CC(=O)C', D: 'CCCCO' },
        correct_answer_smiles: 'CC(O)CC(=O)C',
        render_svg: true,
      },
      modeling_notes: 'Complete RDKit steps.',
    };
    const orgDraft = createMockQuestionDraft({
      batch_id: compOrg.batchId,
      subject: 'Chemistry',
      sub_branch: 'organic_chem',
      chapter: compOrg.chapter,
      verification_route: 'rdkit',
      declared_constants: {},
      diagram_source: null,
    });

    const recorded: Array<{ sys: string; contents: Record<string, unknown> }> = [];
    let callNum = 0;
    const spy = vi.fn(
      async (params: { config?: Record<string, unknown>; contents: unknown }) => {
        recorded.push({
          sys: String(params.config?.systemInstruction ?? ''),
          contents: JSON.parse(String(params.contents)) as Record<string, unknown>,
        });
        const idx = callNum++;
        if (idx === 0) {
          return {
            text: JSON.stringify(orgSpec),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          };
        }
        if (idx === 1) {
          return {
            text: JSON.stringify(matchDraft),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          };
        }
        if (idx === 2) {
          return {
            text: JSON.stringify({ draft: matchDraft, repairSummary: 'Locked to A.' }),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          };
        }
        return {
          text: JSON.stringify({
            draft: orgDraft,
            updatedVerificationSpec: {
              ...orgSpec,
              rdkit_payload: {
                ...orgSpec.rdkit_payload,
                render_svg: false,
              },
            },
            repairSummary: 'Bypassed diagram illegally.',
          }),
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
        };
      },
    );

    // randomIndex always returns 1 ('B'), yet sandboxOutput.correct_keys=['A'] must lock targetCorrectKey='A'
    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
      randomIndex: () => 1,
    });

    // 0: stage2_code_model receives tuple match_list instructions & non-empty rdkit steps rule
    await providers.generator.generateVerificationModel({ composition: compOrg });
    expect(recorded[0]!.sys).toContain('sp.Tuple(i, j, k, l)');
    expect(recorded[0]!.sys).toContain('NEVER use sp.Symbol("A") or arrow strings');
    expect(recorded[0]!.sys).toContain('ALWAYS populate a non-empty rdkit_payload.steps array');
    expect(recorded[0]!.sys).toContain('NEVER emit an empty "steps": []');
    expect(recorded[0]!.contents.targetCorrectKey).toBe('B');

    // 1: stage2_prose_wrap receives exact verified_option_key_map and overrides conflicting targetCorrectKey='B' -> 'A'
    await providers.generator.wrapVerifiedProblemProse({
      composition: compMatch,
      modelSpec: matchSpec,
      sandboxOutput: matchSandboxOut,
      diagramSvg: null,
      targetCorrectKey: 'B',
    });
    expect(recorded[1]!.sys).toContain('OPTION-KEY LOCK RULE (1-TO-1 MATCH REQUIRED)');
    expect(recorded[1]!.contents.targetCorrectKey).toBe('A');
    expect(recorded[1]!.contents.verified_option_key_map).toEqual({
      options: {
        A: '(4, 3, 1, 2)',
        B: '(2, 1, 4, 3)',
        C: '(3, 4, 1, 2)',
        D: '(1, 2, 3, 4)',
      },
      correct_keys: ['A'],
    });

    // 2: stage4_repair receives exact verified_option_key_map from previousDraft.verification_output
    await providers.generator.repairDraft({
      composition: compMatch,
      previousDraft: matchDraft,
      failureStage: 'stage4_solution_consistency',
      feedback: 'Draft correct_answer B contradicts verification_output A',
      attempt: 1,
    });
    expect(recorded[2]!.sys).toContain('OPTION-KEY LOCK RULE (1-TO-1 MATCH REQUIRED)');
    expect(recorded[2]!.contents.verified_option_key_map).toEqual({
      options: {
        A: '(4, 3, 1, 2)',
        B: '(2, 1, 4, 3)',
        C: '(3, 4, 1, 2)',
        D: '(1, 2, 3, 4)',
      },
      correct_keys: ['A'],
    });

    // 3: stage4_repair forbids flipping render_svg to false when originalModelSpec.rdkit_payload.render_svg === true
    await expect(
      providers.generator.repairDraft({
        composition: compOrg,
        previousDraft: orgDraft,
        failureStage: 'stage2_rdkit_sandbox',
        feedback: 'steps cannot be empty',
        attempt: 1,
        originalModelSpec: orgSpec,
      }),
    ).rejects.toThrow(/cannot flip rdkit_payload\.render_svg to false/i);
    expect(recorded[3]!.contents.original_render_svg).toBe(true);
    expect(recorded[3]!.sys).toContain('NEVER flip rdkit_payload.render_svg to false');
  });

  it('injects recentPublishedStems "DO NOT REPEAT THESE SCENARIOS" block concisely (<= 400 tokens) into Stage 2 generator prompts', async () => {
    expect(buildRecentPublishedStemsInstruction(undefined)).toBeNull();
    expect(buildRecentPublishedStemsInstruction([])).toBeNull();

    const eightLongStems = Array.from(
      { length: 10 },
      (_, idx) =>
        `Scenario ${idx + 1}: A uniform disc of mass M and radius R collides with ${'k'.repeat(220)}`,
    );

    const compactBlock = buildRecentPublishedStemsInstruction(eightLongStems)!;
    expect(compactBlock).toContain('DO NOT REPEAT THESE SCENARIOS');
    expect(compactBlock).toContain('recentPublishedStems');
    expect(compactBlock.length).toBeLessThanOrEqual(MAX_RECENT_PUBLISHED_STEMS_PROMPT_CHARS);
    // Conservative token ceiling checks (both 4 chars/token and 3 chars/token <= 400 tokens)
    expect(Math.ceil(compactBlock.length / 4)).toBeLessThanOrEqual(400);
    expect(Math.ceil(compactBlock.length / 3)).toBeLessThanOrEqual(400);
    for (let i = 1; i <= 8; i += 1) {
      expect(compactBlock).toContain(`Scenario ${i}:`);
    }
    expect(compactBlock).not.toContain('Scenario 9:');
    expect(compactBlock).not.toContain('Scenario 10:');

    const physComp = createMockIdeationComposition({
      sub_branch: 'physics',
      chapter: 'Rotational Motion',
      question_type: 'numerical',
    });
    const inorgComp = createMockIdeationComposition({
      sub_branch: 'inorganic_chem',
      chapter: 'Coordination Compounds',
      question_type: 'multi_correct',
    });
    const inorgDraft = createMockQuestionDraft({
      batch_id: inorgComp.batchId,
      subject: 'Chemistry',
      sub_branch: 'inorganic_chem',
      chapter: 'Coordination Compounds',
      question_type: 'multi_correct',
      verification_route: 'rag',
      correct_answer: ['A', 'B'],
      declared_constants: {},
    });

    const recorded: Array<{ systemInstruction: string; contents: string }> = [];
    const spy = vi.fn(
      async (params: { model: string; contents: unknown; config?: Record<string, unknown> }) => {
        const sys = String(params.config?.systemInstruction ?? '');
        const contents =
          typeof params.contents === 'string' ? params.contents : JSON.stringify(params.contents);
        recorded.push({ systemInstruction: sys, contents });

        if (recorded.length === 1 || recorded.length === 2) {
          return {
            text: JSON.stringify({
              verification_route: 'sympy',
              question_type: 'numerical',
              sub_branch: 'physics',
              chapter: physComp.chapter,
              verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
              declared_constants: { g: 10 },
              numerical_tolerance: { min: 3.9, max: 4.1 },
              expected_sanity_checks: [],
              correct_answer_preview: 4,
              modeling_notes: 'Model notes.',
            }),
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
          };
        }
        return {
          text: JSON.stringify(inorgDraft),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
        };
      },
    );

    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
    });

    // 0: Baseline without recentPublishedStems
    await providers.generator.generateVerificationModel({ composition: physComp });
    // 1: SymPy/RDKit Stage 2 prompt with 8 long recentPublishedStems
    await providers.generator.generateVerificationModel({
      composition: physComp,
      recentPublishedStems: eightLongStems.slice(0, 8),
    });
    // 2: Inorganic RAG Stage 2 prompt with recentPublishedStems
    await providers.generator.generateRagQuestion({
      composition: inorgComp,
      recentPublishedStems: [
        'Compare octahedral crystal field splitting in [Co(NH3)6]3+ and [CoF6]3-.',
      ],
    });

    expect(recorded).toHaveLength(3);
    // recentPublishedStems ("DO NOT REPEAT THESE SCENARIOS") lives in systemInstruction, not user contents
    expect(recorded[0]!.systemInstruction).not.toContain('DO NOT REPEAT THESE SCENARIOS');

    const parsed0 = JSON.parse(recorded[0]!.contents) as Record<string, unknown>;
    const parsed1 = JSON.parse(recorded[1]!.contents) as Record<string, unknown>;
    const parsed2 = JSON.parse(recorded[2]!.contents) as Record<string, unknown>;

    expect(parsed0.recent_published_stems_instruction).toBeUndefined();
    expect(parsed1.recent_published_stems_instruction).toBeUndefined();
    expect(parsed2.recent_published_stems_instruction).toBeUndefined();

    expect(recorded[1]!.systemInstruction).toContain('DO NOT REPEAT THESE SCENARIOS');
    expect(recorded[1]!.systemInstruction).toContain('recentPublishedStems');
    expect(recorded[1]!.systemInstruction).toContain('Scenario 1:');
    expect(recorded[1]!.systemInstruction).toContain('Scenario 8:');

    expect(recorded[2]!.systemInstruction).toContain('DO NOT REPEAT THESE SCENARIOS');
    expect(recorded[2]!.systemInstruction).toContain('recentPublishedStems');
    expect(recorded[2]!.systemInstruction).toContain('[Co(NH3)6]3+');
  });

  it('normalizes inverted or zero-width numerical_tolerance bounds before Zod validation across negative and exact answers', async () => {
    expect(normalizeNumericalTolerance({ min: -4.99, max: -5.01 })).toEqual({
      min: -5.01,
      max: -4.99,
    });
    expect(normalizeNumericalTolerance({ min: -5, max: -5 })).toEqual({
      min: -5.01,
      max: -4.99,
    });
    expect(normalizeNumericalTolerance({ min: 0, max: 0 })).toEqual({
      min: -0.01,
      max: 0.01,
    });
    expect(normalizeNumericalTolerance({ min: 3.99, max: 4.01 })).toEqual({
      min: 3.99,
      max: 4.01,
    });
    expect(normalizeNumericalTolerance(null)).toBeNull();

    const numComp = createMockIdeationComposition({
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'numerical',
    });
    const paraComp = createMockIdeationComposition({
      sub_branch: 'math',
      chapter: 'Definite Integration',
      question_type: 'paragraph',
    });

    const swappedSpec = {
      verification_route: 'sympy',
      question_type: 'numerical',
      sub_branch: 'physics',
      chapter: numComp.chapter,
      verification_script: 'import sympy as sp\nRESULT = {"correct_answer": -5}',
      declared_constants: { g: 10 },
      numerical_tolerance: { min: -4.99, max: -5.01 },
      expected_sanity_checks: ['finite'],
      correct_answer_preview: -5,
      modeling_notes: 'Negative numerical answer with inverted bounds.',
    };

    const exactZeroWidthDraft = {
      ...createMockQuestionDraft({
        batch_id: numComp.batchId,
        sub_branch: 'physics',
        subject: 'Physics',
        chapter: numComp.chapter,
        question_type: 'numerical',
        options: null,
        correct_answer: -5,
        numerical_tolerance: { min: -5.01, max: -4.99 },
      }),
      numerical_tolerance: { min: -5, max: -5 },
    };

    const paragraphDraftWithNestedTolerances = {
      ...createMockQuestionDraft({
        batch_id: paraComp.batchId,
        sub_branch: 'math',
        subject: 'Mathematics',
        chapter: paraComp.chapter,
        question_type: 'paragraph',
        declared_constants: {},
        options: {
          stem: 'Shared calculus passage.',
          sub_questions: [
            {
              id: 'q1',
              prompt: 'Evaluate exact negative integral.',
              question_type: 'numerical',
              numerical_tolerance: { min: -3, max: -3 },
            },
            {
              id: 'q2',
              prompt: 'Evaluate swapped negative integral.',
              question_type: 'numerical',
              numerical_tolerance: { min: -1.9, max: -2.1 },
            },
          ],
        },
        correct_answer: { q1: -3, q2: -2 },
      }),
    };

    const spy = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify(swappedSpec),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
      })
      .mockResolvedValueOnce({
        text: JSON.stringify(exactZeroWidthDraft),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
      })
      .mockResolvedValueOnce({
        text: JSON.stringify(paragraphDraftWithNestedTolerances),
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
      });

    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
    });

    const specRes = await providers.generator.generateVerificationModel({
      composition: numComp,
    });
    expect(specRes.data.numerical_tolerance).toEqual({ min: -5.01, max: -4.99 });

    const wrappedNum = await providers.generator.wrapVerifiedProblemProse({
      composition: numComp,
      modelSpec: specRes.data,
      sandboxOutput: { ok: true, correct_answer: -5 },
      diagramSvg: null,
    });
    expect(wrappedNum.data.numerical_tolerance).toEqual({ min: -5.01, max: -4.99 });
    expect(wrappedNum.data.correct_answer).toBe(-5);

    const wrappedPara = await providers.generator.wrapVerifiedProblemProse({
      composition: paraComp,
      modelSpec: {
        ...specRes.data,
        question_type: 'paragraph',
        sub_branch: 'math',
        chapter: paraComp.chapter,
        declared_constants: {},
        numerical_tolerance: null,
        correct_answer_preview: { q1: -3, q2: -2 },
      },
      sandboxOutput: { ok: true },
      diagramSvg: null,
    });
    const subQuestions = (
      wrappedPara.data.options as {
        sub_questions: Array<{ id: string; numerical_tolerance?: { min: number; max: number } }>;
      }
    ).sub_questions;
    expect(subQuestions[0]!.numerical_tolerance).toEqual({ min: -3.01, max: -2.99 });
    expect(subQuestions[1]!.numerical_tolerance).toEqual({ min: -2.1, max: -1.9 });
  });

  it('retries once with a brief JSON-repair instruction on stage2_code_model and stage2_prose_wrap JSON syntax errors before throwing PermanentLlmError', async () => {
    const comp = createMockIdeationComposition({
      sub_branch: 'physics',
      chapter: 'Rotational Motion',
      question_type: 'numerical',
    });

    const validSpec = {
      verification_route: 'sympy',
      question_type: 'numerical',
      sub_branch: 'physics',
      chapter: comp.chapter,
      verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
      declared_constants: { g: 10 },
      numerical_tolerance: { min: 3.99, max: 4.01 },
      expected_sanity_checks: ['ans > 0'],
      correct_answer_preview: 4,
      modeling_notes: 'Recovered model spec.',
    };

    const validDraft = createMockQuestionDraft({
      batch_id: comp.batchId,
      sub_branch: 'physics',
      subject: 'Physics',
      chapter: comp.chapter,
      question_type: 'numerical',
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
    });

    const capturedInstructions: string[] = [];
    const spy = vi
      .fn()
      // 1a + 1b: stage2_code_model syntax error -> retry succeeds
      .mockImplementationOnce(async (params: { config?: Record<string, unknown> }) => {
        capturedInstructions.push(String(params.config?.systemInstruction ?? ''));
        return {
          text: '{"verification_route": "sympy", bad_syntax: ]}',
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
        };
      })
      .mockImplementationOnce(async (params: { config?: Record<string, unknown> }) => {
        capturedInstructions.push(String(params.config?.systemInstruction ?? ''));
        return {
          text: JSON.stringify(validSpec),
          usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 60, totalTokenCount: 200 },
        };
      })
      // 2a + 2b: stage2_prose_wrap syntax error -> retry succeeds
      .mockImplementationOnce(async (params: { config?: Record<string, unknown> }) => {
        capturedInstructions.push(String(params.config?.systemInstruction ?? ''));
        return {
          text: '{"statement": "broken", "options": ,}',
          usageMetadata: { promptTokenCount: 110, candidatesTokenCount: 25, totalTokenCount: 135 },
        };
      })
      .mockImplementationOnce(async (params: { config?: Record<string, unknown> }) => {
        capturedInstructions.push(String(params.config?.systemInstruction ?? ''));
        return {
          text: JSON.stringify(validDraft),
          usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 70, totalTokenCount: 220 },
        };
      })
      // 3a + 3b: stage2_code_model fails twice with syntax errors -> throws PermanentLlmError after 1 retry
      .mockImplementationOnce(async () => ({
        text: '{invalid json 1}',
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 },
      }))
      .mockImplementationOnce(async () => ({
        text: '{invalid json 2}',
        usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 10, totalTokenCount: 70 },
      }))
      // 4: non-stage2 call (solverA) does NOT retry on syntax error
      .mockImplementationOnce(async () => ({
        text: '{bad solver json}',
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10, totalTokenCount: 50 },
      }));

    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
    });

    const tracker = new QuestionCostTracker({
      questionId: comp.questionId,
      maxTokens: 100_000,
      maxCostUsd: 5,
    });

    const modelRes = await providers.generator.generateVerificationModel(
      { composition: comp },
      { questionId: comp.questionId, costTracker: tracker },
    );
    expect(modelRes.data.correct_answer_preview).toBe(4);
    expect(modelRes.meta.usage.totalTokens).toBe(320);
    expect(capturedInstructions[0]).not.toContain('JSON REPAIR INSTRUCTION');
    expect(capturedInstructions[1]).toContain('JSON REPAIR INSTRUCTION');

    const proseRes = await providers.generator.wrapVerifiedProblemProse(
      {
        composition: comp,
        modelSpec: modelRes.data,
        sandboxOutput: { ok: true },
        diagramSvg: null,
      },
      { questionId: comp.questionId, costTracker: tracker },
    );
    expect(proseRes.data.correct_answer).toBe(4);
    expect(proseRes.meta.usage.totalTokens).toBe(355);
    expect(capturedInstructions[2]).not.toContain('JSON REPAIR INSTRUCTION');
    expect(capturedInstructions[3]).toContain('JSON REPAIR INSTRUCTION');

    expect(tracker.getSnapshot().totalTokensUsed).toBe(675);

    await expect(
      providers.generator.generateVerificationModel({ composition: comp }),
    ).rejects.toBeInstanceOf(PermanentLlmError);
    expect(spy).toHaveBeenCalledTimes(6);

    await expect(
      providers.solverA.solveBlind(createMockBlindSolveInput(comp.questionId, validDraft)),
    ).rejects.toBeInstanceOf(PermanentLlmError);
    expect(spy).toHaveBeenCalledTimes(7);
  });

  it('locks paragraph correct_keys map in stage2_prose_wrap prompt and validates strict draft.correct_answer match', async () => {
    const verifiedCorrectKeys = { q1: 'B', q2: 'D', q3: 'C' };
    const sandboxOutput = {
      ok: true,
      status: 'passed',
      correct_keys: verifiedCorrectKeys,
    };

    const keyMap = extractVerifiedOptionKeyMap({
      questionType: 'paragraph',
      sandboxOutput,
    });
    expect(keyMap).toEqual({
      correct_keys: verifiedCorrectKeys,
      isSandboxVerified: true,
    });
    expect(deriveTargetLayoutFromOptionKeyMap('paragraph', keyMap)).toEqual({
      targetSubQuestionKeys: verifiedCorrectKeys,
    });

    const paraComp = createMockIdeationComposition({
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'paragraph',
    });
    const paraSpec: VerificationModelSpec = {
      verification_route: 'sympy',
      question_type: 'paragraph',
      sub_branch: 'physics',
      chapter: paraComp.chapter,
      verification_script: 'import sympy as sp\nRESULT = {"correct_keys": {"q1": "B", "q2": "D", "q3": "C"}}',
      declared_constants: { g: 10 },
      numerical_tolerance: null,
      expected_sanity_checks: ['finite'],
      correct_answer_preview: verifiedCorrectKeys,
      options_preview: {
        stem: 'Charged sphere passage.',
        sub_questions: [
          { id: 'q1', question_type: 'single_choice' },
          { id: 'q2', question_type: 'single_choice' },
          { id: 'q3', question_type: 'single_choice' },
        ],
      },
      modeling_notes: 'Paragraph sub-question key lock test.',
    };
    const paraDraft = createMockQuestionDraft({
      batch_id: paraComp.batchId,
      sub_branch: 'physics',
      subject: 'Physics',
      chapter: paraComp.chapter,
      question_type: 'paragraph',
      options: {
        stem: 'Consider a uniformly charged conducting sphere.',
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Find potential inside.',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: '0' },
              { key: 'B', text: '$kQ/R$' },
            ],
          },
          {
            id: 'q2',
            prompt: 'Find field just outside.',
            question_type: 'single_choice',
            options: [
              { key: 'C', text: '$kQ/2R^2$' },
              { key: 'D', text: '$kQ/R^2$' },
            ],
          },
          {
            id: 'q3',
            prompt: 'Find electrostatic energy.',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: '$kQ^2/R$' },
              { key: 'C', text: '$kQ^2/2R$' },
            ],
          },
        ],
      },
      correct_answer: verifiedCorrectKeys,
      verification_output: sandboxOutput,
    });

    const captured: Array<{ sys: string; contents: Record<string, unknown> }> = [];
    const spy = vi.fn(
      async (params: { config?: Record<string, unknown>; contents: unknown }) => {
        captured.push({
          sys: String(params.config?.systemInstruction ?? ''),
          contents: JSON.parse(String(params.contents)) as Record<string, unknown>,
        });
        return {
          text: JSON.stringify(paraDraft),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
        };
      },
    );

    // randomIndex always picks 0 ('A'), yet sandboxOutput.correct_keys must override and lock {"q1":"B","q2":"D","q3":"C"}
    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
      randomIndex: () => 0,
    });

    const wrapped = await providers.generator.wrapVerifiedProblemProse({
      composition: paraComp,
      modelSpec: paraSpec,
      sandboxOutput,
      diagramSvg: null,
      targetSubQuestionKeys: { q1: 'A', q2: 'A', q3: 'A' },
    });

    expect(wrapped.data.correct_answer).toEqual(verifiedCorrectKeys);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.sys).toContain('Wrap the sandbox-verified mathematical/chemical model');
    expect(captured[0]!.sys).toContain('misconception-driven distractors');
    expect(captured[0]!.sys).toContain('OPTION-KEY LOCK RULE (1-TO-1 MATCH REQUIRED)');
    expect(String(captured[0]!.contents.option_key_lock_instruction)).toContain(
      'PARAGRAPH KEY LOCK (HARD CONSTRAINT)',
    );
    expect(String(captured[0]!.contents.option_key_lock_instruction)).toContain(
      '{"q1":"B","q2":"D","q3":"C"}',
    );
    expect(String(captured[0]!.contents.target_layout_instruction)).toContain(
      'targetSubQuestionKeys={"q1":"B","q2":"D","q3":"C"}',
    );
    expect(captured[0]!.contents.targetSubQuestionKeys).toEqual(verifiedCorrectKeys);
    expect(captured[0]!.contents.verified_option_key_map).toEqual({
      correct_keys: verifiedCorrectKeys,
    });

    expect(getParagraphCorrectAnswerMismatch(paraDraft)).toBeNull();
    expect(
      getParagraphCorrectAnswerMismatch({
        ...paraDraft,
        correct_answer: { q1: 'A', q2: 'D', q3: 'C' },
      }),
    ).toMatch(/mismatches verification_output\.correct_keys/i);
    expect(
      getParagraphCorrectAnswerMismatch({
        ...paraDraft,
        correct_answer: { q1: 'B', q2: 'D' },
      }),
    ).toMatch(/mismatch verification_output\.correct_keys/i);
  });

  it('injects Physics diagram primitives contract & layout rules into stage2_code_model only when requiresDiagram is true', async () => {
    const compVisual = createMockIdeationComposition({
      sub_branch: 'physics',
      chapter: 'Current Electricity',
      question_type: 'numerical',
    });
    const compModern = createMockIdeationComposition({
      sub_branch: 'physics',
      chapter: 'Modern Physics',
      question_type: 'numerical',
    });

    const recordedCalls: Array<{ sys: string; contents: Record<string, unknown> }> = [];
    const spy = vi.fn(
      async (params: { config?: Record<string, unknown>; contents: unknown }) => {
        recordedCalls.push({
          sys: String(params.config?.systemInstruction ?? ''),
          contents: JSON.parse(String(params.contents)) as Record<string, unknown>,
        });
        return {
          text: JSON.stringify({
            verification_route: 'sympy',
            question_type: 'numerical',
            sub_branch: 'physics',
            chapter: recordedCalls.length === 1 ? 'Current Electricity' : 'Modern Physics',
            verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4, "numerical_tolerance": {"min": 3.99, "max": 4.01}, "constants_used": {}}',
            declared_constants: {},
            numerical_tolerance: { min: 3.99, max: 4.01 },
            expected_sanity_checks: [],
            correct_answer_preview: 4,
            diagram_primitives: {
              width: 480,
              height: 300,
              primitives: [{ type: 'resistor', x1: 120, y1: 100, x2: 280, y2: 100, label: 'R' }],
            },
            modeling_notes: 'Model notes.',
          }),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
        };
      },
    );

    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
    });

    await providers.generator.generateVerificationModel({ composition: compVisual });
    await providers.generator.generateVerificationModel({ composition: compModern });

    expect(recordedCalls).toHaveLength(2);
    const visualCall = recordedCalls[0]!;
    expect(visualCall.contents.requires_diagram).toBe(true);
    expect(String(visualCall.contents.diagram_requirement_instruction)).toContain(
      'PHYSICS DIAGRAM REQUIREMENT',
    );
    expect(visualCall.sys).toContain('multiples of 20px');
    expect(visualCall.sys).toContain('at least 14px outside');
    expect(visualCall.sys).toContain('ε₀');
    expect(visualCall.sys).not.toContain('SCIENTIFIC 2D PLOT SPECIFICATION (`plot_2d`');

    const nonVisualCall = recordedCalls[1]!;
    expect(nonVisualCall.contents.requires_diagram).toBeUndefined();
    expect(nonVisualCall.contents.diagram_requirement_instruction).toBeUndefined();
    expect(nonVisualCall.sys).not.toContain('multiples of 20px');
    expect(nonVisualCall.sys).not.toContain('SCIENTIFIC 2D PLOT SPECIFICATION (`plot_2d`');
  });

  it('includes PLOT_2D_PRIMITIVES_CONTRACT in stage2_code_model for graph-eligible physical_chem and math while keeping inorganic_chem diagram-free', async () => {
    const pchemComp = createMockIdeationComposition({
      sub_branch: 'physical_chem',
      chapter: 'Chemical Kinetics',
      question_type: 'numerical',
    });
    const mathComp = createMockIdeationComposition({
      sub_branch: 'math',
      chapter: 'Area Under Curves',
      question_type: 'single_choice',
    });
    const inorgComp = createMockIdeationComposition({
      sub_branch: 'inorganic_chem',
      chapter: 'Coordination Compounds',
      question_type: 'multi_correct',
    });

    const recordedCalls: Array<{ stage: string; sys: string }> = [];
    const spy = vi.fn(
      async (params: { config?: Record<string, unknown>; contents: unknown }) => {
        const sys = String(params.config?.systemInstruction ?? '');
        recordedCalls.push({ stage: sys.includes('NCERT') ? 'rag' : 'code', sys });
        if (sys.includes('NCERT')) {
          return {
            text: JSON.stringify(
              createMockQuestionDraft({
                sub_branch: 'inorganic_chem',
                subject: 'Chemistry',
                chapter: 'Coordination Compounds',
                verification_route: 'rag',
                question_type: 'multi_correct',
                correct_answer: ['A'],
                declared_constants: {},
                diagram_source: null,
              }),
            ),
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
          };
        }
        const isMath = String(params.contents).includes('MATHEMATICS GRAPH');
        return {
          text: JSON.stringify({
            verification_route: 'sympy',
            question_type: isMath ? 'single_choice' : 'numerical',
            sub_branch: isMath ? 'math' : 'physical_chem',
            chapter: isMath ? 'Area Under Curves' : 'Chemical Kinetics',
            verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4, "numerical_tolerance": {"min": 3.99, "max": 4.01}, "constants_used": {}}',
            declared_constants: {},
            numerical_tolerance: isMath ? null : { min: 3.99, max: 4.01 },
            ...(isMath ? { options_preview: { A: '1', B: '2', C: '3', D: '4' } } : {}),
            expected_sanity_checks: [],
            correct_answer_preview: isMath ? 'A' : 4,
            modeling_notes: 'Plot notes.',
          }),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
        };
      },
    );

    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
    });

    await providers.generator.generateVerificationModel({
      composition: pchemComp,
      requiresDiagram: true,
    });
    await providers.generator.generateVerificationModel({
      composition: mathComp,
      requiresDiagram: true,
    });
    await providers.generator.generateRagQuestion({ composition: inorgComp });

    expect(recordedCalls).toHaveLength(3);
    expect(recordedCalls[0]!.sys).toContain('SCIENTIFIC 2D PLOT SPECIFICATION (`plot_2d`');
    expect(recordedCalls[0]!.sys).not.toContain('multiples of 20px');
    expect(recordedCalls[1]!.sys).toContain('SCIENTIFIC 2D PLOT SPECIFICATION (`plot_2d`');
    expect(recordedCalls[1]!.sys).not.toContain('multiples of 20px');
    expect(recordedCalls[2]!.sys).not.toContain('plot_2d');
    expect(recordedCalls[2]!.sys).not.toContain('PHYSICS DIAGRAM');
    expect(recordedCalls[2]!.sys).not.toContain('multiples of 20px');
  });
});

describe('Vertex AI Flex PayGo support & billing multipliers', () => {
  it('parses VERTEX_FLEX_PAYGO, VERTEX_FLEX_FALLBACK_STANDARD, PER_QUESTION_MAX_DURATION_MS, and PIPELINE_WORKER_CONCURRENCY in loadPipelineEnv', () => {
    const defaults = loadPipelineEnv({});
    expect(defaults.VERTEX_FLEX_PAYGO).toBe(false);
    expect(defaults.VERTEX_FLEX_FALLBACK_STANDARD).toBe(false);
    expect(defaults.PER_QUESTION_MAX_DURATION_MS).toBeUndefined();
    expect(defaults.PIPELINE_WORKER_CONCURRENCY).toBe(3);

    expect(DEFAULT_PER_QUESTION_MAX_DURATION_MS).toBeUndefined();
    expect(DEFAULT_PIPELINE_WORKER_CONCURRENCY).toBe(3);
    expect(DEFAULT_WORKER_LOCK_DURATION_MS).toBe(240_000);
    expect(DEFAULT_WORKER_STALLED_INTERVAL_MS).toBe(60_000);
    expect(DEFAULT_WORKER_MAX_STALLED_COUNT).toBe(1);

    expect(loadPipelineEnv({ VERTEX_FLEX_PAYGO: 'true' }).VERTEX_FLEX_PAYGO).toBe(true);
    expect(loadPipelineEnv({ VERTEX_FLEX_PAYGO: '1' }).VERTEX_FLEX_PAYGO).toBe(true);
    expect(loadPipelineEnv({ VERTEX_FLEX_PAYGO: 'false' }).VERTEX_FLEX_PAYGO).toBe(false);
    expect(loadPipelineEnv({ VERTEX_FLEX_PAYGO: '0' }).VERTEX_FLEX_PAYGO).toBe(false);
    expect(() => loadPipelineEnv({ VERTEX_FLEX_PAYGO: 'maybe' })).toThrow();

    expect(
      loadPipelineEnv({ VERTEX_FLEX_FALLBACK_STANDARD: 'true' }).VERTEX_FLEX_FALLBACK_STANDARD,
    ).toBe(true);
    expect(
      loadPipelineEnv({ VERTEX_FLEX_FALLBACK_STANDARD: '0' }).VERTEX_FLEX_FALLBACK_STANDARD,
    ).toBe(false);
    expect(() => loadPipelineEnv({ VERTEX_FLEX_FALLBACK_STANDARD: 'invalid' })).toThrow();

    expect(
      loadPipelineEnv({ PER_QUESTION_MAX_DURATION_MS: '480000' }).PER_QUESTION_MAX_DURATION_MS,
    ).toBe(480_000);
    expect(
      loadPipelineEnv({ PIPELINE_WORKER_CONCURRENCY: '5' }).PIPELINE_WORKER_CONCURRENCY,
    ).toBe(5);
    expect(() => loadPipelineEnv({ PIPELINE_WORKER_CONCURRENCY: '25' })).toThrow();
  });

  it('enforces location=global and attaches 300s Flex httpOptions headers alongside a Standard client', () => {
    googleGenAiConstructorSpy.mockClear();

    expect(() =>
      createGeminiProviders({
        env: loadPipelineEnv({
          GOOGLE_GENAI_USE_VERTEXAI: 'true',
          GOOGLE_CLOUD_PROJECT: 'jeelab-prod',
          GOOGLE_CLOUD_LOCATION: 'us-central1',
          VERTEX_FLEX_PAYGO: 'true',
        }),
      }),
    ).toThrow(/global/i);

    googleGenAiConstructorSpy.mockClear();
    createGeminiProviders({
      env: loadPipelineEnv({
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        GOOGLE_CLOUD_PROJECT: 'jeelab-prod',
        GOOGLE_CLOUD_LOCATION: 'global',
        VERTEX_FLEX_PAYGO: 'true',
      }),
    });

    expect(googleGenAiConstructorSpy).toHaveBeenCalledTimes(2);
    const flexCtorOpts = googleGenAiConstructorSpy.mock.calls[0]?.[0] as {
      vertexai?: boolean;
      project?: string;
      location?: string;
      httpOptions?: { headers?: Record<string, string>; timeout?: number };
    };
    const stdCtorOpts = googleGenAiConstructorSpy.mock.calls[1]?.[0] as {
      vertexai?: boolean;
      project?: string;
      location?: string;
      httpOptions?: { headers?: Record<string, string>; timeout?: number };
    };

    expect(flexCtorOpts.vertexai).toBe(true);
    expect(flexCtorOpts.project).toBe('jeelab-prod');
    expect(flexCtorOpts.location).toBe('global');
    expect(flexCtorOpts.httpOptions).toEqual({
      headers: {
        'X-Vertex-AI-LLM-Request-Type': 'shared',
        'X-Vertex-AI-LLM-Shared-Request-Type': 'flex',
      },
      timeout: 300_000,
    });
    expect(stdCtorOpts).toEqual({
      vertexai: true,
      project: 'jeelab-prod',
      location: 'global',
    });
  });

  it('enforces strict 100% Flex with 6-attempt jittered backoff when VERTEX_FLEX_FALLBACK_STANDARD=false, optional Standard fallback when true, and immediate abort past deadlineMs', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const judgeJson = JSON.stringify({
      quality_score: 9,
      syllabus_verified: true,
      detected_banned_topics: [],
      multi_concept_depth_score: 8,
      distractor_quality_score: 8,
      linked_concepts: ['Energy conservation', 'Rolling constraint'],
      is_pure_recall: false,
      gives_away_answer: false,
      passed: true,
      rationale: 'Consistent and strictly within JEE Advanced syllabus.',
    });
    const draft = createMockQuestionDraft();
    const questionId = randomUUID();

    // Verify backoff schedule [3s, 6s, 12s, 24s, 45s, 60s] and +/- 20% jitter bounds
    expect(FLEX_RETRY_MAX_ATTEMPTS).toBe(6);
    expect(FLEX_RETRY_BACKOFF_SCHEDULE_MS).toEqual([
      3_000, 6_000, 12_000, 24_000, 45_000, 60_000,
    ]);
    expect(computeFlexRetryDelayMs(1, () => 0)).toBe(2_400);
    expect(computeFlexRetryDelayMs(1, () => 1)).toBe(3_600);
    expect(computeFlexRetryDelayMs(6, () => 0.5)).toBe(60_000);

    // Case 1: Strict Flex (VERTEX_FLEX_FALLBACK_STANDARD=false) retries flexClient 6 times on 429 and NEVER calls standardClient
    const strictSleepDelays: number[] = [];
    const flexSpyStrict429 = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 }));
    const stdSpyStrict = vi.fn();
    const providersStrict = createGeminiProviders({
      env: loadPipelineEnv({ VERTEX_FLEX_FALLBACK_STANDARD: 'false' }),
      client: { models: { generateContent: stdSpyStrict, embedContent: vi.fn() } },
      flexClient: { models: { generateContent: flexSpyStrict429, embedContent: vi.fn() } },
      sleepFn: async (ms) => {
        strictSleepDelays.push(ms);
      },
      randomFn: () => 0.5,
    });

    await expect(
      providersStrict.judge.evaluateQualityAndSyllabus({ questionId, draft }),
    ).rejects.toBeInstanceOf(TransientLlmError);
    expect(flexSpyStrict429).toHaveBeenCalledTimes(6);
    expect(strictSleepDelays).toEqual([3_000, 6_000, 12_000, 24_000, 45_000]);
    expect(stdSpyStrict).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    // Case 2: VERTEX_FLEX_FALLBACK_STANDARD=true falls back to standardClient after 6 Flex 429 failures
    warnSpy.mockClear();
    const fallbackSleepDelays: number[] = [];
    const flexSpy429Fallback = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 }));
    const stdSpy429 = vi.fn().mockResolvedValue({
      text: judgeJson,
      usageMetadata: {
        promptTokenCount: 1_000_000,
        candidatesTokenCount: 500_000,
        cachedContentTokenCount: 200_000,
        totalTokenCount: 1_500_000,
        trafficType: 'ON_DEMAND',
      },
    });
    const providersFallback = createGeminiProviders({
      env: loadPipelineEnv({ VERTEX_FLEX_FALLBACK_STANDARD: 'true' }),
      client: { models: { generateContent: stdSpy429, embedContent: vi.fn() } },
      flexClient: { models: { generateContent: flexSpy429Fallback, embedContent: vi.fn() } },
      sleepFn: async (ms) => {
        fallbackSleepDelays.push(ms);
      },
      randomFn: () => 0.5,
    });

    const resFallback = await providersFallback.judge.evaluateQualityAndSyllabus({
      questionId,
      draft,
    });
    expect(flexSpy429Fallback).toHaveBeenCalledTimes(6);
    expect(fallbackSleepDelays).toEqual([3_000, 6_000, 12_000, 24_000, 45_000]);
    expect(stdSpy429).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('falling back to Standard PayGo'));
    expect(resFallback.meta.usage.cachedInputTokens).toBe(200_000);
    expect(resFallback.meta.usage.trafficType).toBe('ON_DEMAND');

    // Case 3: Flex timeout on attempt 1, succeeds on attempt 2 with ON_DEMAND_FLEX and warns if non-flex trafficType
    warnSpy.mockClear();
    const timeoutErr = Object.assign(new Error('request timed out'), {
      code: 'ETIMEDOUT',
    });
    const flexSpyTimeout = vi
      .fn()
      .mockRejectedValueOnce(timeoutErr)
      .mockResolvedValueOnce({
        text: judgeJson,
        usageMetadata: {
          promptTokenCount: 1_000_000,
          candidatesTokenCount: 500_000,
          cachedContentTokenCount: 0,
          totalTokenCount: 1_500_000,
          trafficType: 'ON_DEMAND_FLEX',
        },
      })
      .mockResolvedValueOnce({
        text: judgeJson,
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 50,
          totalTokenCount: 150,
          trafficType: 'ON_DEMAND',
        },
      });
    const stdSpyUnused = vi.fn();
    const providersRetryOk = createGeminiProviders({
      client: { models: { generateContent: stdSpyUnused, embedContent: vi.fn() } },
      flexClient: { models: { generateContent: flexSpyTimeout, embedContent: vi.fn() } },
      sleepFn: async () => undefined,
      randomFn: () => 0.5,
    });

    const resFlex = await providersRetryOk.judge.evaluateQualityAndSyllabus({ questionId, draft });
    expect(flexSpyTimeout).toHaveBeenCalledTimes(2);
    expect(stdSpyUnused).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(resFlex.meta.usage.trafficType).toBe('ON_DEMAND_FLEX');
    expect(resFlex.meta.estimatedCostUsd).toBeCloseTo(3.125, 6);

    // Non-ON_DEMAND_FLEX trafficType on Flex client emits warning
    await providersRetryOk.judge.evaluateQualityAndSyllabus({ questionId, draft });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('unexpected trafficType="ON_DEMAND"'));

    // Case 4: Elapsed deadlineMs aborts immediately without calling LLM or sleeping
    const flexSpyAfterDeadline = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 }));
    const sleepSpyAfterDeadline = vi.fn(async () => undefined);
    const providersDeadline = createGeminiProviders({
      client: { models: { generateContent: stdSpyUnused, embedContent: vi.fn() } },
      flexClient: { models: { generateContent: flexSpyAfterDeadline, embedContent: vi.fn() } },
      sleepFn: sleepSpyAfterDeadline,
      randomFn: () => 0.5,
    });

    await expect(
      providersDeadline.judge.evaluateQualityAndSyllabus(
        { questionId, draft },
        { questionId, deadlineMs: Date.now() - 10 },
      ),
    ).rejects.toBeInstanceOf(QuestionDeadlineExceededError);
    expect(flexSpyAfterDeadline).not.toHaveBeenCalled();
    expect(sleepSpyAfterDeadline).not.toHaveBeenCalled();

    // Case 5: Remaining time < scheduled backoff sleep aborts before sleeping past deadline
    await expect(
      providersDeadline.judge.evaluateQualityAndSyllabus(
        { questionId, draft },
        { questionId, deadlineMs: Date.now() + 1_000 },
      ),
    ).rejects.toBeInstanceOf(QuestionDeadlineExceededError);
    expect(flexSpyAfterDeadline).toHaveBeenCalledTimes(1);
    expect(sleepSpyAfterDeadline).not.toHaveBeenCalled();

    warnSpy.mockRestore();
  });

  it('applies 0.5x ON_DEMAND_FLEX multiplier and 0.1x cachedInputTokens rate in calculateTokenCostUsd', () => {
    // Standard ON_DEMAND without cache: 1M in ($1.25) + 0.5M out ($5.00) = $6.25
    expect(
      calculateTokenCostUsd('gemini-2.5-pro', {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        totalTokens: 1_500_000,
      }),
    ).toBeCloseTo(6.25, 6);

    // ON_DEMAND_FLEX without cache: 0.5 * 6.25 = $3.125
    expect(
      calculateTokenCostUsd('gemini-2.5-pro', {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        totalTokens: 1_500_000,
        trafficType: 'ON_DEMAND_FLEX',
      }),
    ).toBeCloseTo(3.125, 6);

    // Standard with 400k cached input tokens:
    // ((600k * 1.0 + 400k * 0.1) / 1M) * 1.25 + (500k * 1.0 / 1M) * 10.0
    // = 0.64 * 1.25 + 5.0 = 0.80 + 5.0 = $5.80
    expect(
      calculateTokenCostUsd('gemini-2.5-pro', {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        totalTokens: 1_500_000,
        cachedInputTokens: 400_000,
      }),
    ).toBeCloseTo(5.8, 6);

    // ON_DEMAND_FLEX with 400k cached input tokens:
    // ((600k * 0.5 + 400k * 0.1) / 1M) * 1.25 + (500k * 0.5 / 1M) * 10.0
    // = 0.34 * 1.25 + 2.5 = 0.425 + 2.5 = $2.925
    expect(
      calculateTokenCostUsd('gemini-2.5-pro', {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        totalTokens: 1_500_000,
        cachedInputTokens: 400_000,
        trafficType: 'ON_DEMAND_FLEX',
      }),
    ).toBeCloseTo(2.925, 6);

    // Clamps cachedInputTokens > inputTokens cleanly to inputTokens
    expect(
      calculateTokenCostUsd('gemini-2.5-pro', {
        inputTokens: 1_000_000,
        outputTokens: 0,
        totalTokens: 1_000_000,
        cachedInputTokens: 5_000_000,
      }),
    ).toBeCloseTo(0.125, 6);

    // QuestionCostTracker.recordUsage preserves trafficType and bills ON_DEMAND_FLEX at 0.5x when costUsd is omitted
    const tracker = new QuestionCostTracker({
      questionId: randomUUID(),
      maxCostUsd: 10,
      maxTokens: 2_000_000,
    });
    const entry = tracker.recordUsage({
      model: 'gemini-2.5-pro',
      role: 'generator',
      stage: 'stage2_code_model',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        totalTokens: 1_500_000,
        cachedInputTokens: 0,
        trafficType: 'ON_DEMAND_FLEX',
      },
    });
    expect(entry.usage.trafficType).toBe('ON_DEMAND_FLEX');
    expect(entry.costUsd).toBeCloseTo(3.125, 6);
    expect(tracker.getSnapshot().estimatedCostUsd).toBeCloseTo(3.125, 6);
  });

  it('restores c1a5b84 120_000 token / $0.50 caps, unconstrained repair routing via models.generator, conditional diagram contracts, and recentPublishedStems in systemInstruction', async () => {
    expect(DEFAULT_PER_QUESTION_MAX_TOKENS).toBe(120_000);
    expect(DEFAULT_PER_QUESTION_MAX_COST_USD).toBe(0.5);
    expect(DEFAULT_PER_QUESTION_MAX_DURATION_MS).toBeUndefined();

    const defaultEnv = loadPipelineEnv({});
    expect(defaultEnv.PER_QUESTION_MAX_TOKENS).toBe(120_000);
    expect(defaultEnv.PER_QUESTION_MAX_COST_USD).toBe(0.5);
    expect(defaultEnv.PER_QUESTION_MAX_DURATION_MS).toBeUndefined();

    const overrideEnv = loadPipelineEnv({
      PER_QUESTION_MAX_TOKENS: '90000',
      PER_QUESTION_MAX_COST_USD: '0.25',
    });
    expect(overrideEnv.PER_QUESTION_MAX_TOKENS).toBe(90_000);
    expect(overrideEnv.PER_QUESTION_MAX_COST_USD).toBe(0.25);

    expect(GEMINI_MODEL_PRICING_USD_PER_1M['gemini-3.1-flash-lite']).toEqual({
      inputPerMillionUsd: 0.25,
      outputPerMillionUsd: 1.5,
    });

    // All repair failures route to models.generator without flash-lite or throttling sub-stages
    expect(
      resolveRepairModelAndStage('stage4_structural', 1, {
        generator: 'gemini-3.8-flash',
        light: 'gemini-3.1-flash-lite',
      }),
    ).toEqual({
      model: 'gemini-3.8-flash',
      stage: 'stage4_repair_attempt_1',
    });
    expect(
      resolveRepairModelAndStage('stage3_vlm_consistency', 1, {
        generator: 'gemini-3.8-flash',
        light: 'gemini-3.1-flash-lite',
      }),
    ).toEqual({
      model: 'gemini-3.8-flash',
      stage: 'stage4_repair_attempt_1',
    });
    expect(
      resolveRepairModelAndStage('stage4_dual_solver', 2, {
        generator: 'gemini-3.1-pro-preview',
        light: 'gemini-3.1-flash-lite',
      }),
    ).toEqual({
      model: 'gemini-3.1-pro-preview',
      stage: 'stage4_repair_attempt_2',
    });

    const recorded: Array<{
      model: string;
      systemInstruction: string;
      contents: string;
      thinkingConfig: unknown;
    }> = [];
    const draft = createMockQuestionDraft({
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'single_choice',
      correct_answer: 'B',
    });
    const compPhys = createMockIdeationComposition({
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'single_choice',
    });
    const compMath = createMockIdeationComposition({
      sub_branch: 'math',
      chapter: 'Area Under Curves',
      question_type: 'numerical',
    });

    const spy = vi.fn(
      async (params: { model: string; contents: unknown; config?: Record<string, unknown> }) => {
        const sys = String(params.config?.systemInstruction ?? '');
        recorded.push({
          model: params.model,
          systemInstruction: sys,
          contents: String(params.contents),
          thinkingConfig: params.config?.thinkingConfig,
        });
        if (sys.includes('RepairedDraftPayload')) {
          return {
            text: JSON.stringify({ draft, repairSummary: 'Fixed escaping.' }),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          };
        }
        if (sys.includes('diagram_primitives` JSON for this verified')) {
          return {
            text: JSON.stringify({
              width: 480,
              height: 300,
              primitives: [{ type: 'rect', x: 40, y: 40, width: 80, height: 40 }],
            }),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          };
        }
        return {
          text: JSON.stringify({
            verification_route: 'sympy',
            question_type: 'single_choice',
            sub_branch: 'physics',
            chapter: 'Electrostatics',
            verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "B"}',
            declared_constants: { g: 10 },
            numerical_tolerance: null,
            options_preview: { A: '1', B: '2', C: '3', D: '4' },
            expected_sanity_checks: [],
            correct_answer_preview: 'B',
            modeling_notes: 'Notes.',
          }),
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        };
      },
    );

    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
      models: {
        generator: 'gemini-3.8-flash',
        solverA: 'gemini-3.8-flash',
        solverB: 'gemini-3.1-pro-preview',
        vlm: 'gemini-3.8-flash',
        judge: 'gemini-3.8-flash',
        light: 'gemini-3.1-flash-lite',
      },
    });

    await providers.generator.repairDraft({
      composition: compPhys,
      previousDraft: draft,
      failureStage: 'stage4_structural',
      feedback: 'Fix unbalanced $',
      attempt: 1,
    });
    expect(recorded[0]!.model).toBe('gemini-3.8-flash');
    expect(recorded[0]!.thinkingConfig).toBeUndefined();
    expect(recorded[0]!.systemInstruction).not.toContain('multiples of 20px');
    expect(recorded[0]!.systemInstruction).not.toContain('SCIENTIFIC 2D PLOT SPECIFICATION (`plot_2d`');

    await providers.generator.synthesizeDiagramPrimitives!({ draft });
    await providers.generator.synthesizeDiagramPrimitives!({
      draft: createMockQuestionDraft({ sub_branch: 'math', chapter: 'Area Under Curves' }),
    });
    expect(recorded[1]!.thinkingConfig).toBeUndefined();
    expect(recorded[1]!.systemInstruction).toContain('multiples of 20px');
    expect(recorded[1]!.systemInstruction).not.toContain('SCIENTIFIC 2D PLOT SPECIFICATION (`plot_2d`');
    expect(recorded[2]!.systemInstruction).toContain('SCIENTIFIC 2D PLOT SPECIFICATION (`plot_2d`');
    expect(recorded[2]!.systemInstruction).not.toContain('multiples of 20px');

    await providers.generator.generateVerificationModel({
      composition: compPhys,
      recentPublishedStems: ['Parallel plate capacitor dielectric insertion'],
      targetCorrectKey: 'C',
      requiresDiagram: true,
    });
    await providers.generator.generateVerificationModel({
      composition: compMath,
      requiresDiagram: false,
    });
    expect(recorded[3]!.thinkingConfig).toBeUndefined();
    expect(recorded[4]!.thinkingConfig).toBeUndefined();
    expect(recorded[3]!.systemInstruction).toContain('Parallel plate capacitor dielectric insertion');
    expect(recorded[3]!.contents).not.toContain('Parallel plate capacitor dielectric insertion');
    expect(recorded[3]!.systemInstruction).toContain('multiples of 20px');
    expect(recorded[4]!.systemInstruction).not.toContain('multiples of 20px');
    expect(recorded[4]!.systemInstruction).not.toContain('SCIENTIFIC 2D PLOT SPECIFICATION (`plot_2d`');
  });

  it('omits thinkingConfig & maxOutputTokens across all calls, restores c1a5b84 stage2_prose_wrap prompt, retries MAX_TOKENS once in-place, and includes SymPy multi_correct & identifier rules', async () => {
    expect(PLOT_2D_PRIMITIVES_CONTRACT).toContain(
      'NEVER plot solution steps, intermediate calculated compositions/values, or the final numerical answer',
    );

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const recorded: Array<{
      stageTag: string;
      thinkingConfig: unknown;
      maxOutputTokens: unknown;
      tools: unknown;
      sys: string;
      contents: string;
    }> = [];
    const draft = createMockQuestionDraft({
      sub_branch: 'physical_chem',
      chapter: 'Chemical Kinetics',
      question_type: 'numerical',
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
    });
    const compPchem = createMockIdeationComposition({
      sub_branch: 'physical_chem',
      chapter: 'Chemical Kinetics',
      question_type: 'numerical',
    });

    const spy = vi.fn(
      async (params: { model: string; contents: unknown; config?: Record<string, unknown> }) => {
        const sys = String(params.config?.systemInstruction ?? '');
        const stageTag = sys.includes('Repair ONLY the declarative `diagram_primitives`')
          ? 'diagram_repair'
          : sys.includes('RepairedDraftPayload')
            ? 'full_repair'
            : sys.includes('Wrap the sandbox-verified mathematical/chemical model')
              ? 'prose_wrap'
              : 'code_model';
        recorded.push({
          stageTag,
          thinkingConfig: params.config?.thinkingConfig,
          maxOutputTokens: params.config?.maxOutputTokens,
          tools: params.config?.tools,
          sys,
          contents: String(params.contents),
        });
        if (stageTag === 'code_model') {
          return {
            text: '{"verification_route": "sympy", "truncated": ',
            candidates: [{ finishReason: 'MAX_TOKENS' }],
            usageMetadata: {
              promptTokenCount: 2_000,
              candidatesTokenCount: 1_500,
              thoughtsTokenCount: 4_000,
              totalTokenCount: 7_500,
              trafficType: 'ON_DEMAND_FLEX',
            },
          };
        }
        if (stageTag === 'prose_wrap') {
          return {
            text: JSON.stringify(draft),
            usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 100, totalTokenCount: 300 },
          };
        }
        if (stageTag === 'diagram_repair') {
          return {
            text: JSON.stringify({
              width: 520,
              height: 340,
              primitives: [
                {
                  type: 'plot_2d',
                  x_range: [0, 10],
                  y_range: [0, 5],
                  x_label: 't (s)',
                  y_label: 'c (M)',
                  curves: [{ expr: '4*exp(-0.2*x)' }],
                },
              ],
            }),
            usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 120, totalTokenCount: 620 },
          };
        }
        return {
          text: JSON.stringify({ draft, repairSummary: 'Fixed logic.' }),
          usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 200, totalTokenCount: 1_000 },
        };
      },
    );

    const providers = createGeminiProviders({
      client: { models: { generateContent: spy, embedContent: vi.fn() } },
      models: {
        generator: 'gemini-3.8-flash',
        solverA: 'gemini-3.8-flash',
        solverB: 'gemini-3.1-pro-preview',
        vlm: 'gemini-3.8-flash',
        judge: 'gemini-3.5-flash-lite',
        light: 'gemini-3.1-flash-lite',
      },
    });
    const maxTokenTracker = new QuestionCostTracker({ questionId: compPchem.questionId });

    // 1. stage2_code_model omits thinkingConfig & maxOutputTokens, omits tools, and retries MAX_TOKENS once in-place
    await expect(
      providers.generator.generateVerificationModel(
        { composition: compPchem },
        { questionId: compPchem.questionId, costTracker: maxTokenTracker },
      ),
    ).rejects.toBeInstanceOf(TransientLlmError);
    expect(recorded[0]!.thinkingConfig).toBeUndefined();
    expect(recorded[0]!.maxOutputTokens).toBeUndefined();
    expect(recorded[0]!.tools).toBeUndefined();
    expect(recorded[0]!.sys).toContain('Multi-Correct SymPy Rule');
    expect(recorded[0]!.sys).toContain('[opt_A, opt_C]');
    expect(recorded[0]!.sys).toContain('E_minus1');
    expect(recorded[0]!.sys).toContain('Options-Preview Exact Match Rule');
    expect(recorded.filter((r) => r.stageTag === 'code_model')).toHaveLength(2);
    expect(maxTokenTracker.getSnapshot().totalTokensUsed).toBe(15_000);
    expect(maxTokenTracker.getSnapshot().estimatedCostUsd).toBeGreaterThan(0);

    // 2. repairDraft omits thinkingConfig & maxOutputTokens
    await providers.generator.repairDraft({
      composition: compPchem,
      previousDraft: draft,
      failureStage: 'stage4_dual_solver',
      feedback: 'Solver disagreement.',
      attempt: 1,
    });
    const fullRepairCall = recorded[2]!;
    expect(fullRepairCall.thinkingConfig).toBeUndefined();
    expect(fullRepairCall.maxOutputTokens).toBeUndefined();
    expect(fullRepairCall.sys).toContain('RESULT["correct_answer_expr"]');
    expect(fullRepairCall.sys).toContain('E_minus1');

    // 3. repairDiagramPrimitives omits thinkingConfig & maxOutputTokens and enforces anti-leak rule
    await providers.generator.repairDiagramPrimitives!({
      draft,
      previousPrimitives: { width: 520, height: 340, primitives: [{ type: 'rect', x: 10, y: 10, width: 50, height: 50 }] },
      feedback: 'Plot leaked computed answer.',
      issues: ['Remove answer annotation'],
      attempt: 1,
    });
    const diagRepairCall = recorded[3]!;
    expect(diagRepairCall.thinkingConfig).toBeUndefined();
    expect(diagRepairCall.maxOutputTokens).toBeUndefined();
    expect(diagRepairCall.sys).toContain('NEVER plot solution steps, intermediate calculated compositions/values');

    // 4. stage2_prose_wrap omits thinkingConfig & maxOutputTokens, restores c1a5b84 prompt wording, and omits raw <svg> XML markup
    await providers.generator.wrapVerifiedProblemProse({
      composition: compPchem,
      modelSpec: {
        verification_route: 'sympy',
        question_type: 'numerical',
        sub_branch: 'physical_chem',
        chapter: 'Chemical Kinetics',
        verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
        declared_constants: {},
        numerical_tolerance: { min: 3.99, max: 4.01 },
        expected_sanity_checks: [],
        correct_answer_preview: 4,
        modeling_notes: 'First-order plot.',
      },
      sandboxOutput: {
        ok: true,
        status: 'passed',
        diagram_svg: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>',
      },
      diagramSvg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="400" height="300"/></svg>',
    });
    const proseCall = recorded[4]!;
    expect(proseCall.thinkingConfig).toBeUndefined();
    expect(proseCall.maxOutputTokens).toBeUndefined();
    expect(proseCall.sys).toContain('Wrap the sandbox-verified mathematical/chemical model');
    expect(proseCall.sys).toContain('misconception-driven distractors');
    expect(proseCall.contents).not.toContain('<svg');
    expect(proseCall.contents).toContain('"has_diagram":true');

    warnSpy.mockRestore();
  });
});
