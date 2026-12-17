import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingVectorSchema,
  MatchListOptionsSchema,
  PYQ_SIMILARITY_CEILING,
  ParagraphOptionsSchema,
  SimilarityGateResultSchema,
  ValidationGateLogSchema,
  type QuestionDraft,
  type SimilarityGateResult,
  type ValidationGateLog,
} from '@jeelab/shared';
import type { QuestionCostTracker } from '../llm/cost-tracker.js';
import {
  createGeminiProviders,
  type CreateGeminiProvidersOptions,
} from '../llm/gemini-provider.js';
import type { LlmResponseMetadata, PipelineProviders } from '../llm/provider.js';
import type { SqlQueryable } from '../stage1/atomic-concept-sampler.js';
import type { ValidationGateLogWriter } from '../stage3/vlm-consistency-gate.js';

export const DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD = 0.85 as const;
export const INORGANIC_DUPLICATE_SIMILARITY_THRESHOLD = 0.90 as const;

export function resolveDuplicateSimilarityThreshold(
  subBranch: QuestionDraft['sub_branch'],
): number {
  return subBranch === 'inorganic_chem'
    ? INORGANIC_DUPLICATE_SIMILARITY_THRESHOLD
    : DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD;
}

export class SimilarityGateError extends Error {
  readonly retryable = false as const;
  readonly result: SimilarityGateOutput;

  constructor(message: string, result: SimilarityGateOutput) {
    super(message);
    this.name = 'SimilarityGateError';
    this.result = result;
  }
}

export interface SimilarQuestionMatch {
  question_id: string;
  cosine_similarity: number;
}

export interface SimilarityDataSource {
  getMaxPyqSimilarity(embedding: readonly number[]): Promise<number>;
  findSimilarQuestions(
    embedding: readonly number[],
    limit?: number,
  ): Promise<readonly SimilarQuestionMatch[]>;
}

export interface InMemorySimilarityPool {
  pyqEmbeddings?: readonly (readonly number[])[];
  publishedQuestions?: ReadonlyArray<{
    id: string;
    embedding: readonly number[];
  }>;
}

export interface SimilarityGateInput {
  questionId: string;
  draft: QuestionDraft;
  dataSource: SimilarityDataSource;
  providers?: Pick<PipelineProviders, 'embedder'>;
  geminiOptions?: CreateGeminiProvidersOptions;
  costTracker?: QuestionCostTracker;
  gateLogWriter?: ValidationGateLogWriter;
  pyqSimilarityCeiling?: number;
  duplicateSimilarityThreshold?: number;
  matchLimit?: number;
  embeddingTextOverride?: string;
}

export interface SimilarityGateOutput extends SimilarityGateResult {
  readonly embedding: readonly number[];
  readonly gateLog: ValidationGateLog;
  readonly duplicateGateLog: ValidationGateLog;
  readonly llmMeta: LlmResponseMetadata;
}

/**
 * Computes exact cosine similarity between two 1536-dimensional embedding vectors.
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== EMBEDDING_DIMENSIONS || b.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dim embeddings for cosine similarity, got ${a.length} and ${b.length}`,
    );
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    if (!Number.isFinite(va) || !Number.isFinite(vb)) {
      throw new Error(`Non-finite embedding value encountered at index ${i}`);
    }
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  if (normA === 0 || normB === 0) {
    return 0;
  }

  const raw = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, Number(raw.toFixed(6))));
}

function formatPgVectorLiteral(embedding: readonly number[]): string {
  const validated = EmbeddingVectorSchema.parse(embedding);
  return `[${validated.join(',')}]`;
}

/**
 * Postgres-backed similarity data source invoking Phase 1 RPCs
 * (`public.max_pyq_similarity` and `public.match_similar_questions`).
 */
export function createPostgresSimilarityDataSource(
  db: SqlQueryable,
): SimilarityDataSource {
  return {
    async getMaxPyqSimilarity(embedding) {
      const vectorLiteral = formatPgVectorLiteral(embedding);
      const res = await db.query(
        'SELECT public.max_pyq_similarity($1::public.vector(1536)) AS max_similarity',
        [vectorLiteral],
      );
      const raw = res.rows[0]?.max_similarity;
      const numeric = typeof raw === 'number' ? raw : Number(raw ?? 0);
      return Number.isFinite(numeric) ? Math.max(-1, Math.min(1, numeric)) : 0;
    },

    async findSimilarQuestions(embedding, limit = 10) {
      const vectorLiteral = formatPgVectorLiteral(embedding);
      const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 50));
      const res = await db.query(
        'SELECT question_id, cosine_similarity FROM public.match_similar_questions($1::public.vector(1536), $2)',
        [vectorLiteral, safeLimit],
      );
      return res.rows.map((row) => ({
        question_id: String(row.question_id),
        cosine_similarity: Math.max(
          -1,
          Math.min(1, Number(row.cosine_similarity ?? 0)),
        ),
      }));
    },
  };
}

/**
 * Deterministic in-memory similarity data source for offline unit/integration tests.
 */
export function createInMemorySimilarityDataSource(
  pool: InMemorySimilarityPool,
): SimilarityDataSource {
  const pyqVectors = (pool.pyqEmbeddings ?? []).map((vec) =>
    EmbeddingVectorSchema.parse(vec),
  );
  const published = (pool.publishedQuestions ?? []).map((q) => ({
    id: q.id,
    embedding: EmbeddingVectorSchema.parse(q.embedding),
  }));

  return {
    async getMaxPyqSimilarity(embedding) {
      const queryVec = EmbeddingVectorSchema.parse(embedding);
      if (pyqVectors.length === 0) {
        return 0;
      }
      let maxSim = -1;
      for (const pyqVec of pyqVectors) {
        const sim = cosineSimilarity(queryVec, pyqVec);
        if (sim > maxSim) {
          maxSim = sim;
        }
      }
      return maxSim;
    },

    async findSimilarQuestions(embedding, limit = 10) {
      const queryVec = EmbeddingVectorSchema.parse(embedding);
      const safeLimit = Math.max(0, Math.trunc(limit));
      return published
        .map((q) => ({
          question_id: q.id,
          cosine_similarity: cosineSimilarity(queryVec, q.embedding),
        }))
        .sort((a, b) => b.cosine_similarity - a.cosine_similarity)
        .slice(0, safeLimit);
    },
  };
}

/**
 * Strips generic JEE Advanced structural boilerplate (such as "Match List-I with
 * List-II", "Choose the correct match from the options given below", standalone
 * List/Column/Codes headers, and choice-mapping grids like `(A) P->1, Q->2`)
 * before embedding with `gemini-embedding-001`.
 */
export function stripJeeStructuralBoilerplate(text: string): string {
  let cleaned = text
    // Unwrap markdown bold/italic around List/Column labels
    .replace(
      /\*{1,2}(List[\s-]*(?:I{1,2}|1|2)|Column[\s-]*(?:I{1,2}|1|2))\*{1,2}/gi,
      '$1',
    )
    // Strip "Match ... List-I ... List-II ..." instruction sentences
    .replace(
      /[^.\n]*\bMatch\b[^.\n]*\b(?:List|Column)[\s-]*(?:I|1)\b[^.\n]*\b(?:List|Column)[\s-]*(?:II|2)\b[^.\n]*(?:\.|:|$)/gi,
      ' ',
    )
    // Strip "Choose/Select the correct match/code/option from the options/codes given below" sentences
    .replace(
      /[^.\n]*\b(?:Choose|Select|Pick|Identify|Find|Mark)\s+the\s+correct\s+(?:match|matches|code|codes|option|options|answer|answers|combination|combinations|choice|choices)\b[^.\n]*(?:\b(?:given\s+)?below\b|\bfrom\s+the\s+(?:options|codes|choices|table)\b)[^.\n]*(?:\.|:|$)/gi,
      ' ',
    )
    .replace(
      /[^.\n]*\b(?:Choose|Select|Pick|Mark)\s+the\s+correct\s+(?:match|matches|code|codes)\b[^.\n]*(?:\.|:|$)/gi,
      ' ',
    )
    // Strip arrow-based option label grids such as "(A) P->1, Q->2, R->3, S->4" or "P \rightarrow 1, Q \rightarrow 2"
    .replace(
      /(?:\bCodes?\s*:\s*)?(?:\([A-Da-d]\)\s*)?(?:\$)?(?:[PQRS]|I{1,3}|IV)(?:\$)?\s*(?:->|→|=>|\$?\s*\\(?:right)?arrow\s*\$?|\$?\s*\\to\s*\$?)\s*(?:\$)?[1-4p-s](?:\$)?(?:\s*[,;]\s*(?:\$)?(?:[PQRS]|I{1,3}|IV)(?:\$)?\s*(?:->|→|=>|\$?\s*\\(?:right)?arrow\s*\$?|\$?\s*\\to\s*\$?)\s*(?:\$)?[1-4p-s](?:\$)?)+/gi,
      ' ',
    )
    // Strip dash-based option label grids prefixed with option letter or Codes: e.g. "(A) P-1, Q-2, R-3, S-4"
    .replace(
      /(?:\bCodes?\s*:\s*|\([A-Da-d]\)\s*)(?:[PQRS]|I{1,3}|IV)\s*-\s*[1-4p-s](?:\s*[,;]\s*(?:[PQRS]|I{1,3}|IV)\s*-\s*[1-4p-s])+/gi,
      ' ',
    )
    // Strip standalone List-I / List-II / Column-I / Column-II / Codes headers
    .replace(/\b(?:List|Column)[\s-]*(?:II|I|1|2)\b\s*:?/gi, ' ')
    .replace(/\bCodes?\s*:/gi, ' ');

  cleaned = cleaned
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();

  return cleaned;
}

/**
 * Constructs canonical problem text for `gemini-embedding-001` (1536 dims)
 * similarity checks against `published` questions and `pyq_archive`.
 */
export function buildQuestionEmbeddingText(draft: QuestionDraft): string {
  const isMatchList = draft.question_type === 'match_list';
  const cleanedStatement = stripJeeStructuralBoilerplate(draft.statement);

  const parts: string[] = [
    `Subject: ${draft.subject}`,
    `Sub-branch: ${draft.sub_branch}`,
    `Chapter: ${draft.chapter}`,
  ];

  if (!isMatchList) {
    parts.push(`Type: ${draft.question_type}`);
    parts.push(`Statement: ${cleanedStatement || draft.statement}`);
  } else if (cleanedStatement.length > 0) {
    parts.push(cleanedStatement);
  }

  if (draft.atomic_concepts.length > 0) {
    parts.push(`Concepts: ${draft.atomic_concepts.join('; ')}`);
  }

  if (Array.isArray(draft.options)) {
    parts.push(
      `Options: ${draft.options
        .map((opt) => `${opt.key}: ${stripJeeStructuralBoilerplate(opt.text) || opt.text}`)
        .join(' | ')}`,
    );
  } else if (draft.options && isMatchList) {
    const parsed = MatchListOptionsSchema.safeParse(draft.options);
    if (parsed.success) {
      const leftItems = parsed.data.list_i
        .map((item) => stripJeeStructuralBoilerplate(item.text))
        .filter((text) => text.length > 0);
      const rightItems = parsed.data.list_ii
        .map((item) => stripJeeStructuralBoilerplate(item.text))
        .filter((text) => text.length > 0);
      if (leftItems.length > 0) {
        parts.push(leftItems.join('; '));
      }
      if (rightItems.length > 0) {
        parts.push(rightItems.join('; '));
      }
    }
  } else if (draft.options && draft.question_type === 'paragraph') {
    const parsed = ParagraphOptionsSchema.safeParse(draft.options);
    if (parsed.success) {
      parts.push(`Stem: ${stripJeeStructuralBoilerplate(parsed.data.stem) || parsed.data.stem}`);
      parts.push(
        `Sub-questions: ${parsed.data.sub_questions
          .map((sq) => stripJeeStructuralBoilerplate(sq.prompt) || sq.prompt)
          .join(' | ')}`,
      );
    }
  }

  return parts.join('\n');
}

/**
 * Stage 4 Semantic Similarity Gate:
 * - Embeds the draft using `gemini-embedding-001` (1536 dims).
 * - Rejects internal duplicates against published/auto_validated questions (`< 0.85`, or `< 0.90` for `inorganic_chem`).
 * - Auto-rejects any draft with `pyq_similarity_score > 0.85` against `pyq_archive`
 *   (Section 5 Rule 1).
 */
export async function runSimilarityGate(
  input: SimilarityGateInput,
): Promise<SimilarityGateOutput> {
  const pyqCeiling = input.pyqSimilarityCeiling ?? PYQ_SIMILARITY_CEILING;
  if (
    !Number.isFinite(pyqCeiling) ||
    pyqCeiling <= 0 ||
    pyqCeiling > PYQ_SIMILARITY_CEILING
  ) {
    throw new Error(
      `pyqSimilarityCeiling (${pyqCeiling}) must be in (0, ${PYQ_SIMILARITY_CEILING}]`,
    );
  }

  const duplicateThreshold =
    input.duplicateSimilarityThreshold ??
    resolveDuplicateSimilarityThreshold(input.draft.sub_branch);
  if (
    !Number.isFinite(duplicateThreshold) ||
    duplicateThreshold <= 0 ||
    duplicateThreshold > 1
  ) {
    throw new Error(
      `duplicateSimilarityThreshold (${duplicateThreshold}) must be in (0, 1]`,
    );
  }

  const embedder =
    input.providers?.embedder ?? createGeminiProviders(input.geminiOptions).embedder;

  const textToEmbed = input.embeddingTextOverride ?? buildQuestionEmbeddingText(input.draft);
  const embedRes = await embedder.embedText(textToEmbed, {
    questionId: input.questionId,
    batchId: input.draft.batch_id ?? undefined,
    stage: 'stage4_similarity_embedding',
    costTracker: input.costTracker,
  });

  if (embedRes.model !== EMBEDDING_MODEL) {
    throw new Error(
      `Similarity gate requires embedding model "${EMBEDDING_MODEL}", got "${embedRes.model}"`,
    );
  }
  if (embedRes.dimensions !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Similarity gate requires ${EMBEDDING_DIMENSIONS}-dim embeddings, got ${embedRes.dimensions}`,
    );
  }
  const embedding = EmbeddingVectorSchema.parse(embedRes.embedding);

  const [rawPyqSim, rawSimilarMatches] = await Promise.all([
    input.dataSource.getMaxPyqSimilarity(embedding),
    input.dataSource.findSimilarQuestions(embedding, input.matchLimit ?? 10),
  ]);

  const pyqSimilarityScore = Math.max(-1, Math.min(1, Number(rawPyqSim.toFixed(4))));

  const candidateMatches = rawSimilarMatches.filter(
    (m) => m.question_id !== input.questionId,
  );
  const topMatch = candidateMatches.reduce<SimilarQuestionMatch | null>((best, curr) => {
    if (!best || curr.cosine_similarity > best.cosine_similarity) {
      return curr;
    }
    return best;
  }, null);

  const duplicateSimilarityScore = topMatch
    ? Math.max(-1, Math.min(1, Number(topMatch.cosine_similarity.toFixed(4))))
    : 0;

  const pyqPassed = pyqSimilarityScore <= pyqCeiling;
  const duplicatePassed = duplicateSimilarityScore < duplicateThreshold;
  const passed = pyqPassed && duplicatePassed;

  const rejectionReasons: string[] = [];
  if (!pyqPassed) {
    rejectionReasons.push(
      `PYQ similarity ${pyqSimilarityScore.toFixed(4)} exceeds hard ceiling ${pyqCeiling}`,
    );
  }
  if (!duplicatePassed) {
    rejectionReasons.push(
      `Internal duplicate detected (cosine similarity ${duplicateSimilarityScore.toFixed(4)} >= ${duplicateThreshold} with question ${topMatch?.question_id ?? 'unknown'})`,
    );
  }

  const parsedResult = SimilarityGateResultSchema.parse({
    embedding_model: EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    pyq_similarity_score: pyqSimilarityScore,
    duplicate_similarity_score: duplicateSimilarityScore,
    nearest_published_question_id: topMatch?.question_id ?? null,
    passed,
    rejection_reason:
      rejectionReasons.length > 0 ? rejectionReasons.join('; ') : null,
  });

  const pyqGateLog = ValidationGateLogSchema.parse({
    question_id: input.questionId,
    gate_name: 'pyq_similarity',
    passed: pyqPassed,
    solver_a_assumptions: null,
    solver_b_assumptions: null,
    details: {
      embedding_model: EMBEDDING_MODEL,
      dimensions: EMBEDDING_DIMENSIONS,
      pyq_similarity_score: pyqSimilarityScore,
      pyq_ceiling: pyqCeiling,
      rejection_reason: pyqPassed ? null : rejectionReasons[0] ?? null,
    },
  });

  const duplicateGateLog = ValidationGateLogSchema.parse({
    question_id: input.questionId,
    gate_name: 'duplicate_similarity',
    passed: duplicatePassed,
    solver_a_assumptions: null,
    solver_b_assumptions: null,
    details: {
      embedding_model: EMBEDDING_MODEL,
      dimensions: EMBEDDING_DIMENSIONS,
      duplicate_similarity_score: duplicateSimilarityScore,
      duplicate_threshold: duplicateThreshold,
      nearest_published_question_id: topMatch?.question_id ?? null,
    },
  });

  if (input.gateLogWriter) {
    await input.gateLogWriter.writeGateLog(pyqGateLog);
    await input.gateLogWriter.writeGateLog(duplicateGateLog);
  }

  return {
    ...parsedResult,
    embedding,
    gateLog: pyqGateLog,
    duplicateGateLog,
    llmMeta: embedRes.meta,
  };
}

export function assertSimilarityGatePassed(output: SimilarityGateOutput): void {
  if (!output.passed) {
    throw new SimilarityGateError(
      `Similarity gate failed: ${output.rejection_reason ?? 'similarity threshold exceeded'}`,
      output,
    );
  }
}
