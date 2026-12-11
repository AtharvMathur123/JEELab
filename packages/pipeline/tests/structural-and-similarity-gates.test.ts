import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from '@jeelab/shared';
import { QuestionCostTracker } from '../src/llm/cost-tracker.js';
import {
  createGeminiProviders,
  type GoogleGenAIClientLike,
} from '../src/llm/gemini-provider.js';
import { createMockProviders } from '../src/llm/mock-providers.js';
import type { SqlQueryable } from '../src/stage1/atomic-concept-sampler.js';
import { createInMemoryGateLogWriter } from '../src/stage3/vlm-consistency-gate.js';
import {
  SimilarityGateError,
  assertSimilarityGatePassed,
  buildQuestionEmbeddingText,
  cosineSimilarity,
  createInMemorySimilarityDataSource,
  createPostgresSimilarityDataSource,
  runSimilarityGate,
} from '../src/stage4/similarity-gate.js';
import {
  StructuralValidationError,
  assertStructuralValidationPassed,
  checkBalancedLatex,
  validateQuestionStructure,
} from '../src/stage4/structural-validator.js';
import { createMockQuestionDraft } from './helpers/mock-factories.js';

function createBasisVector(index: number): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vec[index] = 1;
  return vec;
}

function createTargetCosineVector(targetCosine: number, primaryIdx = 0, orthoIdx = 1): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vec[primaryIdx] = targetCosine;
  vec[orthoIdx] = Math.sqrt(Math.max(0, 1 - targetCosine * targetCosine));
  return vec;
}

describe('Task 3.7 (structural): Stage 4 Structural Validator', () => {
  it('validates balanced LaTeX delimiters via stack/delimiter parser without false positives on intervals or escaped symbols', () => {
    expect(
      checkBalancedLatex(
        'Find $x \\in (0, 1]$ and $[a, b)$ when $$\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix} \\left( \\frac{1}{2} \\right]$$ costs \\$5.',
      ).balanced,
    ).toBe(true);

    expect(checkBalancedLatex('Adjacent inline math $x$$y$ and \\(a + b\\) and \\[c\\].').balanced).toBe(
      true,
    );

    expect(checkBalancedLatex('Unclosed inline $x^2 + 1').balanced).toBe(false);
    expect(checkBalancedLatex('Unbalanced brace $\\frac{1}{2$').balanced).toBe(false);
    expect(checkBalancedLatex('Unclosed display $$x = 1').balanced).toBe(false);
    expect(checkBalancedLatex('Mismatched \\( x \\]').balanced).toBe(false);
    expect(
      checkBalancedLatex('$$\\begin{pmatrix} 1 & 2 \\end{bmatrix}$$').balanced,
    ).toBe(false);
    expect(checkBalancedLatex('$\\left( x + 1$').balanced).toBe(false);
    expect(checkBalancedLatex('$x + 1 \\right)$').balanced).toBe(false);
  });

  it('passes valid drafts across formats and persists structural gate log', async () => {
    const questionId = randomUUID();
    const gateWriter = createInMemoryGateLogWriter();
    const validDraft = createMockQuestionDraft({
      diagram_source:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><rect x="10" y="10" width="50" height="30"/></svg>',
    });

    const out = await validateQuestionStructure({
      questionId,
      draft: validDraft,
      gateLogWriter: gateWriter,
    });

    expect(out.passed).toBe(true);
    expect(out.latex_balanced).toBe(true);
    expect(out.schema_valid).toBe(true);
    expect(out.constants_explicit).toBe(true);
    expect(out.options_and_tolerance_complete).toBe(true);
    expect(out.diagram_clean).toBe(true);
    expect(out.errors).toEqual([]);
    expect(out.gateLog?.gate_name).toBe('structural');
    expect(out.gateLog?.passed).toBe(true);
    expect(gateWriter.getLogs()).toHaveLength(1);
    expect(() => assertStructuralValidationPassed(out)).not.toThrow();
  });

  it('rejects unbalanced LaTeX, undeclared/mismatched physical constants, incomplete tolerances, and unsafe SVGs', async () => {
    const badLatex = createMockQuestionDraft({
      statement: 'Compute $a = \\frac{2g}{3 with $g = 10\\text{ m/s}^2$.',
    });
    const latexRes = await validateQuestionStructure({ draft: badLatex });
    expect(latexRes.passed).toBe(false);
    expect(latexRes.latex_balanced).toBe(false);
    expect(() => assertStructuralValidationPassed(latexRes)).toThrow(
      StructuralValidationError,
    );

    const missingConstant = createMockQuestionDraft({
      statement: 'A block slides down a rough incline with $g = 9.8\\text{ m/s}^2$.',
      declared_constants: {},
    });
    const constRes = await validateQuestionStructure({ draft: missingConstant });
    expect(constRes.passed).toBe(false);
    expect(constRes.constants_explicit).toBe(false);

    const mismatchedConstant = createMockQuestionDraft({
      statement: 'Take $g = 9.8\\text{ m/s}^2$.',
      declared_constants: { g: 10 },
    });
    const mismatchRes = await validateQuestionStructure({ draft: mismatchedConstant });
    expect(mismatchRes.passed).toBe(false);
    expect(mismatchRes.constants_explicit).toBe(false);

    const unmentionedDeclaredConstant = createMockQuestionDraft({
      statement: 'A solid cylinder rolls down an incline.',
      declared_constants: { g: 10 },
    });
    const unmentionedRes = await validateQuestionStructure({
      draft: unmentionedDeclaredConstant,
    });
    expect(unmentionedRes.passed).toBe(false);
    expect(unmentionedRes.constants_explicit).toBe(false);

    const badNumerical = {
      ...createMockQuestionDraft({
        question_type: 'numerical',
        options: null,
        correct_answer: 5,
        numerical_tolerance: null,
      }),
    };
    const numRes = await validateQuestionStructure({ draft: badNumerical });
    expect(numRes.passed).toBe(false);
    expect(numRes.schema_valid).toBe(false);
    expect(numRes.options_and_tolerance_complete).toBe(false);

    const unsafeSvgDraft = createMockQuestionDraft({
      diagram_source: '<svg viewBox="0 0 100 100"><script>alert(1)</script></svg>',
    });
    const svgRes = await validateQuestionStructure({ draft: unsafeSvgDraft });
    expect(svgRes.passed).toBe(false);
    expect(svgRes.diagram_clean).toBe(false);

    const paragraphDraft = createMockQuestionDraft({
      question_type: 'paragraph',
      statement: 'Read the passage carefully ($R = 8.314$).',
      declared_constants: { R: 8.314 },
      options: {
        stem: 'An ideal gas undergoes isothermal expansion ($R = 8.314$).',
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Find $\\Delta U$.',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: '$0$' },
              { key: 'B', text: '$RT$' },
            ],
          },
          {
            id: 'q2',
            prompt: 'Evaluate $W/(RT)$ for $V_f = e V_i$.',
            question_type: 'numerical',
            numerical_tolerance: { min: 0.99, max: 1.01 },
          },
        ],
      },
      correct_answer: { q1: 'A', q2: 1 },
    });
    const paraRes = await validateQuestionStructure({ draft: paragraphDraft });
    expect(paraRes.passed).toBe(true);
  });
});

describe('Task 3.8 (similarity): Stage 4 Semantic Similarity & 0.78 PYQ Ceiling', () => {
  it('embeds via gemini-embedding-001 (1536 dims) through @google/genai, passes below 0.78 ceiling, and writes gate logs', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft();
    const pyqBasis = createBasisVector(0);
    const draftVector = createTargetCosineVector(0.62, 0, 1);

    const embedSpy = vi.fn(async () => ({
      embeddings: [
        {
          values: draftVector,
          statistics: { tokenCount: 42 },
        },
      ],
    }));

    const stubClient: GoogleGenAIClientLike = {
      models: {
        generateContent: vi.fn(),
        embedContent: embedSpy,
      },
    };

    const geminiProviders = createGeminiProviders({
      apiKey: 'test-gemini-key',
      client: stubClient,
    });

    const dataSource = createInMemorySimilarityDataSource({
      pyqEmbeddings: [pyqBasis],
      publishedQuestions: [
        {
          id: randomUUID(),
          embedding: createTargetCosineVector(0.45, 0, 2),
        },
      ],
    });

    const gateWriter = createInMemoryGateLogWriter();
    const tracker = new QuestionCostTracker({ questionId });

    const out = await runSimilarityGate({
      questionId,
      draft,
      dataSource,
      providers: geminiProviders,
      costTracker: tracker,
      gateLogWriter: gateWriter,
    });

    expect(out.embedding_model).toBe(EMBEDDING_MODEL);
    expect(out.dimensions).toBe(EMBEDDING_DIMENSIONS);
    expect(out.embedding).toHaveLength(1536);
    expect(out.passed).toBe(true);
    expect(out.pyq_similarity_score).toBeCloseTo(0.62, 3);
    expect(out.duplicate_similarity_score).toBeLessThan(0.85);
    expect(out.gateLog.gate_name).toBe('pyq_similarity');
    expect(out.gateLog.passed).toBe(true);
    expect(out.duplicateGateLog.gate_name).toBe('duplicate_similarity');
    expect(out.duplicateGateLog.passed).toBe(true);
    expect(gateWriter.getLogs()).toHaveLength(2);
    expect(tracker.getEntries()).toHaveLength(1);
    expect(embedSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gemini-embedding-001',
        contents: buildQuestionEmbeddingText(draft),
        config: { outputDimensionality: 1536 },
      }),
    );
    expect(() => assertSimilarityGatePassed(out)).not.toThrow();
  });

  it('allows exact 0.78 boundary and auto-rejects any draft with pyq_similarity_score > 0.78', async () => {
    const pyqVec = createBasisVector(0);
    const dataSource = createInMemorySimilarityDataSource({
      pyqEmbeddings: [pyqVec],
      publishedQuestions: [],
    });
    const draft = createMockQuestionDraft();

    // Boundary 0.78 passes
    const atCeilingProviders = createMockProviders({
      embedText: () => createTargetCosineVector(0.78, 0, 1),
    });
    const passAtCeiling = await runSimilarityGate({
      questionId: randomUUID(),
      draft,
      dataSource,
      providers: atCeilingProviders,
    });
    expect(passAtCeiling.pyq_similarity_score).toBe(0.78);
    expect(passAtCeiling.passed).toBe(true);

    // 0.79 (> 0.78) auto-rejects
    const overCeilingProviders = createMockProviders({
      embedText: () => createTargetCosineVector(0.79, 0, 1),
    });
    const rejectOverCeiling = await runSimilarityGate({
      questionId: randomUUID(),
      draft,
      dataSource,
      providers: overCeilingProviders,
    });
    expect(rejectOverCeiling.pyq_similarity_score).toBe(0.79);
    expect(rejectOverCeiling.passed).toBe(false);
    expect(rejectOverCeiling.gateLog.passed).toBe(false);
    expect(rejectOverCeiling.rejection_reason).toContain('0.78');
    expect(() => assertSimilarityGatePassed(rejectOverCeiling)).toThrow(SimilarityGateError);

    // Cannot weaken ceiling above 0.78
    await expect(
      runSimilarityGate({
        questionId: randomUUID(),
        draft,
        dataSource,
        providers: overCeilingProviders,
        pyqSimilarityCeiling: 0.85,
      }),
    ).rejects.toThrow(/0\.78/);
  });

  it('rejects internal published duplicates while ignoring self-id, and executes Phase 1 Postgres RPC SQL format', async () => {
    const selfId = randomUUID();
    const otherPublishedId = randomUUID();
    const draft = createMockQuestionDraft();
    const draftVec = createTargetCosineVector(0.95, 2, 3);
    const publishedVec = createBasisVector(2);
    const pyqVec = createBasisVector(0);

    expect(cosineSimilarity(draftVec, publishedVec)).toBeCloseTo(0.95, 4);

    const dataSourceWithDuplicate = createInMemorySimilarityDataSource({
      pyqEmbeddings: [pyqVec],
      publishedQuestions: [
        { id: selfId, embedding: draftVec },
        { id: otherPublishedId, embedding: publishedVec },
      ],
    });

    const dupOut = await runSimilarityGate({
      questionId: selfId,
      draft,
      dataSource: dataSourceWithDuplicate,
      providers: createMockProviders({ embedText: () => draftVec }),
    });

    expect(dupOut.passed).toBe(false);
    expect(dupOut.gateLog.passed).toBe(true); // PYQ similarity itself is 0 <= 0.78
    expect(dupOut.duplicateGateLog.passed).toBe(false);
    expect(dupOut.nearest_published_question_id).toBe(otherPublishedId);
    expect(dupOut.duplicate_similarity_score).toBeCloseTo(0.95, 3);
    expect(() => assertSimilarityGatePassed(dupOut)).toThrow(SimilarityGateError);

    // When only selfId is in publishedQuestions, re-validation ignores self-collision
    const selfOnlySource = createInMemorySimilarityDataSource({
      pyqEmbeddings: [pyqVec],
      publishedQuestions: [{ id: selfId, embedding: draftVec }],
    });
    const selfPassOut = await runSimilarityGate({
      questionId: selfId,
      draft,
      dataSource: selfOnlySource,
      providers: createMockProviders({ embedText: () => draftVec }),
    });
    expect(selfPassOut.passed).toBe(true);
    expect(selfPassOut.duplicate_similarity_score).toBe(0);

    // Verify Postgres RPC SQL calls match Phase 1 `0005_pgvector_indexes_and_rpcs.sql`
    const sqlLog: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const mockDb: SqlQueryable = {
      async query(sql, params) {
        sqlLog.push({ sql, params });
        if (sql.includes('max_pyq_similarity')) {
          return { rows: [{ max_similarity: 0.41 }] };
        }
        return {
          rows: [{ question_id: otherPublishedId, cosine_similarity: 0.35 }],
        };
      },
    };
    const pgSource = createPostgresSimilarityDataSource(mockDb);
    const pgOut = await runSimilarityGate({
      questionId: selfId,
      draft,
      dataSource: pgSource,
      providers: createMockProviders(),
    });
    expect(pgOut.passed).toBe(true);
    expect(pgOut.pyq_similarity_score).toBe(0.41);
    expect(sqlLog).toHaveLength(2);
    expect(sqlLog[0]!.sql).toContain('public.max_pyq_similarity($1::public.vector(1536))');
    expect(sqlLog[1]!.sql).toContain('public.match_similar_questions($1::public.vector(1536), $2)');
  });
});
