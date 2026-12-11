import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
} from '@jeelab/shared';
import {
  PermanentLlmError,
  QuestionBudgetExceededError,
  QuestionCostTracker,
  TransientLlmError,
  calculateTokenCostUsd,
  createDeterministicEmbedding,
  createGeminiProviders,
  createMockProviders,
  requireGeminiApiKey,
  type GoogleGenAIClientLike,
} from '../src/index.js';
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

describe('GeminiProvider adapter (@google/genai single GEMINI_API_KEY)', () => {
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

  it('routes Solver A/B, VLM (multimodal SVG), Judge, and gemini-embedding-001 (1536 dims) with cost tracking', async () => {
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

    // Confirm VLM passed inline SVG payload in contents
    const vlmCall = generateContentSpy.mock.calls.find((c) =>
      Array.isArray(c[0].contents),
    );
    expect(vlmCall).toBeDefined();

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
