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
  MULTI_CORRECT_CARDINALITY_WEIGHTS,
  MULTI_CORRECT_KEY_COMBINATIONS,
  MULTI_CORRECT_SUBSETS_BY_SIZE,
  PermanentLlmError,
  QuestionBudgetExceededError,
  QuestionCostTracker,
  TransientLlmError,
  calculateTokenCostUsd,
  createDeterministicEmbedding,
  createGeminiProviders,
  createMockProviders,
  loadPipelineEnv,
  repairInvalidJsonEscapes,
  requireGeminiApiKey,
  requireVertexConfig,
  rollTargetAnswerLayout,
  supportsCustomTemperature,
  type GoogleGenAIClientLike,
  type VerificationModelSpec,
} from '../src/index.js';
import { parseBackfillInorganicOptions } from '../src/cli/backfill-inorganic-embeddings.js';
import {
  parseCanaryCliOptions,
  resolveCanarySubBranches,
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

  it('maps 429/503 API errors to TransientLlmError, 400/malformed JSON to PermanentLlmError, and halts pre-call on exhausted budget', async () => {
    const failingClient: GoogleGenAIClientLike = {
      models: {
        generateContent: vi
          .fn()
          .mockRejectedValueOnce(Object.assign(new Error('429 rate limit'), { status: 429 }))
          .mockRejectedValueOnce(Object.assign(new Error('400 invalid argument'), { status: 400 }))
          .mockResolvedValueOnce({ text: '{bad json' }),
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
    expect(instructions[7]).toContain('"derivation_matches_answer"');
    expect(instructions[7]).toContain('"contradicts_verifier"');
    expect(instructions[8]).toContain('"grounded_chunk_ids"');
    expect(instructions[8]).toContain('"hallucinated_claims"');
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

  it('rolls weighted JEE multi_correct cardinalities (10/45/35/10), uniform keys across question types, and min-2 paragraph prompt instructions', async () => {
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

    // 2. Weighted multi_correct cardinality table & exact bucket boundaries: 10% (size 1), 45% (size 2), 35% (size 3), 10% (size 4)
    expect(
      MULTI_CORRECT_CARDINALITY_WEIGHTS.reduce((sum, entry) => sum + entry.weight, 0),
    ).toBe(100);
    expect(MULTI_CORRECT_KEY_COMBINATIONS).toHaveLength(15);

    const exactBucketSizes = new Map<number, number>([
      [1, 0],
      [2, 0],
      [3, 0],
      [4, 0],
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
        [2, 45],
        [3, 35],
        [4, 10],
      ]),
    );

    // Within every cardinality bucket, every key A-D has equal occurrence count
    for (const [sizeStr, weightRollSample] of [
      ['1', 0],
      ['2', 10],
      ['3', 55],
      ['4', 90],
    ] as const) {
      const size = Number(sizeStr) as 1 | 2 | 3 | 4;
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

    // Empirical crypto.randomInt check across 4000 draws matches 10% / 45% / 35% / 10% with balanced A-D
    const liveSizes = { 1: 0, 2: 0, 3: 0, 4: 0 };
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
      const len = multi.length as 1 | 2 | 3 | 4;
      liveSizes[len] += 1;
      for (const k of multi) {
        liveKeyFreq[k] += 1;
      }
    }
    expect(liveSingleCounts).toEqual(new Set(['A', 'B', 'C', 'D']));
    expect(liveSizes[1] / totalSamples).toBeGreaterThan(0.06);
    expect(liveSizes[1] / totalSamples).toBeLessThan(0.14);
    expect(liveSizes[2] / totalSamples).toBeGreaterThan(0.39);
    expect(liveSizes[2] / totalSamples).toBeLessThan(0.51);
    expect(liveSizes[3] / totalSamples).toBeGreaterThan(0.29);
    expect(liveSizes[3] / totalSamples).toBeLessThan(0.41);
    expect(liveSizes[4] / totalSamples).toBeGreaterThan(0.06);
    expect(liveSizes[4] / totalSamples).toBeLessThan(0.14);
    for (const k of ANSWER_OPTION_KEYS) {
      const rate = liveKeyFreq[k] / totalSamples;
      expect(rate).toBeGreaterThan(0.55);
      expect(rate).toBeLessThan(0.67);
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
    const compInorganicMultiAll4 = createMockIdeationComposition({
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
        batch_id: compInorganicMultiAll4.batchId,
        sub_branch: 'inorganic_chem',
        subject: 'Chemistry',
        chapter: compInorganicMultiAll4.chapter,
        question_type: 'multi_correct',
        verification_route: 'rag',
        declared_constants: {},
        correct_answer: ['A', 'B', 'C', 'D'],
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
    // call 5 RAG multi_correct -> weight=95 (size 4), subset=0 (['A', 'B', 'C', 'D'])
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
    // 5: generateRagQuestion: multi_correct (rolled size 4 -> ['A', 'B', 'C', 'D'])
    await providers.generator.generateRagQuestion({
      composition: compInorganicMultiAll4,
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

    // 0: single_choice -> C
    expect(capturedCalls[0]!.systemInstruction).toContain('Target Answer Layout (single_choice)');
    expect(capturedCalls[0]!.systemInstruction).toContain('targetCorrectKey="C"');
    expect(capturedCalls[0]!.systemInstruction).toContain('Option C');
    expect(capturedCalls[0]!.contents.targetCorrectKey).toBe('C');

    // 1: match_list -> D
    expect(capturedCalls[1]!.systemInstruction).toContain('Target Answer Layout (match_list)');
    expect(capturedCalls[1]!.systemInstruction).toContain('targetCorrectKey="D"');
    expect(capturedCalls[1]!.systemInstruction).toContain('Option D');
    expect(capturedCalls[1]!.contents.targetCorrectKey).toBe('D');

    // 2: multi_correct size 2 -> ['B', 'D']
    expect(capturedCalls[2]!.systemInstruction).toContain('Target Answer Layout (multi_correct)');
    expect(capturedCalls[2]!.systemInstruction).toContain('targetCorrectKeys=["B","D"]');
    expect(capturedCalls[2]!.systemInstruction).toContain('B, D');
    expect(capturedCalls[2]!.contents.targetCorrectKeys).toEqual(['B', 'D']);

    // 3: paragraph -> q1:'B', q3:'C' + >= 2 distinct sub-questions requirement
    expect(capturedCalls[3]!.systemInstruction).toContain('Target Answer Layout (paragraph)');
    expect(capturedCalls[3]!.systemInstruction).toContain('AT LEAST 2 distinct sub-questions (q1 and q2');
    expect(capturedCalls[3]!.systemInstruction).toContain('q1 -> targetCorrectKey="B"');
    expect(capturedCalls[3]!.systemInstruction).toContain('q3 -> targetCorrectKey="C"');
    expect(capturedCalls[3]!.systemInstruction).not.toContain('q2 -> targetCorrectKey');
    expect(capturedCalls[3]!.systemInstruction).toContain('Paragraph Sub-Questions: When question_type="paragraph", options.sub_questions MUST contain at least 2 distinct sub-questions');
    expect(capturedCalls[3]!.contents.targetSubQuestionKeys).toEqual({ q1: 'B', q3: 'C' });

    // 4: numerical -> no layout requirement injected
    expect(capturedCalls[4]!.systemInstruction).not.toContain('Target Answer Layout (');
    expect(capturedCalls[4]!.contents.targetCorrectKey).toBeUndefined();
    expect(capturedCalls[4]!.contents.targetCorrectKeys).toBeUndefined();

    // 5: RAG synthesis multi_correct size 4 -> ['A', 'B', 'C', 'D']
    expect(capturedCalls[5]!.systemInstruction).toContain('Target Answer Layout (multi_correct)');
    expect(capturedCalls[5]!.systemInstruction).toContain('targetCorrectKeys=["A","B","C","D"]');
    expect(capturedCalls[5]!.systemInstruction).toContain('ALL four statements');
    expect(capturedCalls[5]!.systemInstruction).not.toContain('refute the remaining option');
    expect(capturedCalls[5]!.contents.targetCorrectKeys).toEqual(['A', 'B', 'C', 'D']);

    // 6: RAG synthesis multi_correct size 1 -> ['C']
    expect(capturedCalls[6]!.systemInstruction).toContain('Target Answer Layout (multi_correct)');
    expect(capturedCalls[6]!.systemInstruction).toContain('targetCorrectKeys=["C"]');
    expect(capturedCalls[6]!.systemInstruction).toContain('1 correct option');
    expect(capturedCalls[6]!.systemInstruction).toContain('remaining 3 options are false misconception-driven distractors');
    expect(capturedCalls[6]!.systemInstruction).toContain('always an array of keys, even for 1 key');
    expect(capturedCalls[6]!.contents.targetCorrectKeys).toEqual(['C']);

    // 7: RAG synthesis single_choice -> 'D'
    expect(capturedCalls[7]!.systemInstruction).toContain('Target Answer Layout (single_choice)');
    expect(capturedCalls[7]!.systemInstruction).toContain('targetCorrectKey="D"');
    expect(capturedCalls[7]!.contents.targetCorrectKey).toBe('D');
  });
});
