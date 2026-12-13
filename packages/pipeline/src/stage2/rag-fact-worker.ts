import {
  FactCheckJudgeResultSchema,
  IdeationCompositionSchema,
  QuestionDraftSchema,
  SUB_BRANCH_TO_ROUTE,
  ValidationGateLogSchema,
  type FactCheckJudgeResult,
  type IdeationComposition,
  type InorganicKnowledgeChunk,
  type QuestionDraft,
  type ValidationGateLog,
} from '@jeelab/shared';
import type { QuestionCostTracker } from '../llm/cost-tracker.js';
import {
  rollTargetAnswerLayout,
  type LlmResponseMetadata,
  type PipelineProviders,
} from '../llm/provider.js';
import { normalizeDraftLatex } from '../stage4/structural-validator.js';

export class RagFactCheckError extends Error {
  readonly retryable = false as const;
  readonly route = 'rag' as const;
  readonly failureStage: string;
  readonly hallucinatedClaims: readonly string[];
  readonly factCheck: FactCheckJudgeResult | null;

  constructor(
    message: string,
    options: {
      failureStage?: string;
      hallucinatedClaims?: readonly string[];
      factCheck?: FactCheckJudgeResult | null;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'RagFactCheckError';
    this.failureStage = options.failureStage ?? 'stage2_rag_fact_check';
    this.hallucinatedClaims = options.hallucinatedClaims ?? [];
    this.factCheck = options.factCheck ?? null;
  }
}

export interface RagFactWorkerInput {
  composition: IdeationComposition;
  providers: Pick<PipelineProviders, 'generator' | 'judge'>;
  costTracker?: QuestionCostTracker;
}

export interface RagFactWorkerResult {
  readonly route: 'rag';
  readonly usedPythonSandbox: false;
  readonly draft: QuestionDraft;
  readonly factCheck: FactCheckJudgeResult;
  readonly groundedChunks: readonly InorganicKnowledgeChunk[];
  readonly gateLog: ValidationGateLog;
  readonly llmCalls: readonly LlmResponseMetadata[];
}

/**
 * Verifies an already-generated inorganic chemistry draft against the retrieved
 * NCERT / J.D. Lee chunks using the Fact-Check Judge (no Python sandbox).
 */
export async function verifyRagDraftFacts(params: {
  composition: IdeationComposition;
  draft: QuestionDraft;
  genMeta?: LlmResponseMetadata;
  providers: Pick<PipelineProviders, 'judge'>;
  costTracker?: QuestionCostTracker;
}): Promise<RagFactWorkerResult> {
  const composition = IdeationCompositionSchema.parse(params.composition);
  const draft = QuestionDraftSchema.parse(params.draft);

  if (draft.verification_route !== 'rag') {
    throw new RagFactCheckError(
      `Generated inorganic draft verification_route "${draft.verification_route}" does not match "rag"`,
      { failureStage: 'stage2_rag_synthesis' },
    );
  }
  if (draft.sub_branch !== 'inorganic_chem' || draft.subject !== 'Chemistry') {
    throw new RagFactCheckError(
      `Generated inorganic draft taxonomy (${draft.subject}/${draft.sub_branch}) must be Chemistry/inorganic_chem`,
      { failureStage: 'stage2_rag_synthesis' },
    );
  }

  // Fact-Check Judge verifies zero hallucinated exceptions against retrieved chunks
  const judgeRes = await params.providers.judge.verifyInorganicFacts(
    {
      questionId: composition.questionId,
      composition,
      draft,
    },
    {
      questionId: composition.questionId,
      batchId: composition.batchId,
      stage: 'stage2_rag_fact_check',
      costTracker: params.costTracker,
    },
  );

  const factCheck = FactCheckJudgeResultSchema.parse(judgeRes.data);
  const allowedChunkIds = new Set(composition.inorganic_chunks.map((c) => c.id));
  const unknownChunkIds = factCheck.grounded_chunk_ids.filter(
    (id) => !allowedChunkIds.has(id),
  );

  if (unknownChunkIds.length > 0) {
    throw new RagFactCheckError(
      `Fact-Check Judge cited unretrieved chunk IDs: ${unknownChunkIds.join(', ')}`,
      {
        failureStage: 'stage2_rag_fact_check',
        hallucinatedClaims: factCheck.hallucinated_claims,
        factCheck,
      },
    );
  }

  if (!factCheck.passed || factCheck.hallucinated_claims.length > 0) {
    const claimsDetail =
      factCheck.hallucinated_claims.length > 0
        ? ` Hallucinated claims: ${factCheck.hallucinated_claims.join('; ')}`
        : '';
    throw new RagFactCheckError(
      `Inorganic Fact-Check Judge rejected draft: ${factCheck.rationale}.${claimsDetail}`,
      {
        failureStage: 'stage2_rag_fact_check',
        hallucinatedClaims: factCheck.hallucinated_claims,
        factCheck,
      },
    );
  }

  const groundedDraft = normalizeDraftLatex(
    QuestionDraftSchema.parse({
      ...draft,
      verification_output: {
        ...draft.verification_output,
        grounded: true,
        grounded_chunk_ids: factCheck.grounded_chunk_ids,
        sources: [...new Set(composition.inorganic_chunks.map((c) => c.source))],
        fact_check_rationale: factCheck.rationale,
      },
    }),
  );

  const gateLog = ValidationGateLogSchema.parse({
    question_id: composition.questionId,
    gate_name: 'subject_verifier',
    passed: true,
    solver_a_assumptions: null,
    solver_b_assumptions: null,
    details: {
      route: 'rag',
      sub_branch: composition.sub_branch,
      used_python_sandbox: false,
      grounded_chunk_ids: factCheck.grounded_chunk_ids,
      sources: [...new Set(composition.inorganic_chunks.map((c) => c.source))],
      judge_model: judgeRes.meta.model,
      rationale: factCheck.rationale,
    },
  });

  return {
    route: 'rag',
    usedPythonSandbox: false,
    draft: groundedDraft,
    factCheck,
    groundedChunks: composition.inorganic_chunks,
    gateLog,
    llmCalls: params.genMeta ? [params.genMeta, judgeRes.meta] : [judgeRes.meta],
  };
}

/**
 * Stage 2 Route C (`ragFactWorker`) for Inorganic Chemistry.
 * Strictly bypasses Python sandboxes, synthesizes questions grounded in the
 * retrieved NCERT / J.D. Lee chunks, and invokes the Fact-Check Judge to reject
 * hallucinated exceptions or ungrounded chemical trends.
 */
export async function runRagFactWorker(
  input: RagFactWorkerInput,
): Promise<RagFactWorkerResult> {
  const composition = IdeationCompositionSchema.parse(input.composition);
  if (
    SUB_BRANCH_TO_ROUTE[composition.sub_branch] !== 'rag' ||
    composition.verification_route !== 'rag'
  ) {
    throw new RagFactCheckError(
      `ragFactWorker cannot handle sub_branch "${composition.sub_branch}" (route="${composition.verification_route}")`,
      { failureStage: 'stage2_route_guard' },
    );
  }

  if (composition.inorganic_chunks.length < 2) {
    throw new RagFactCheckError(
      `Inorganic chemistry synthesis requires at least 2 NCERT/JD_Lee chunks, got ${composition.inorganic_chunks.length}`,
      { failureStage: 'stage2_rag_grounding' },
    );
  }

  // Roll uniform target answer key(s) before RAG synthesis to avoid 'A' bias
  const answerLayout = rollTargetAnswerLayout({
    questionType: composition.question_type,
  });

  // 1. Synthesize directly from retrieved NCERT / J.D. Lee chunks (skips Python sandbox)
  const genRes = await input.providers.generator.generateRagQuestion(
    {
      composition,
      ...answerLayout,
    },
    {
      questionId: composition.questionId,
      batchId: composition.batchId,
      stage: 'stage2_rag_synthesis',
      costTracker: input.costTracker,
    },
  );

  // 2. Fact-Check Judge verifies zero hallucinated exceptions against retrieved chunks
  return verifyRagDraftFacts({
    composition,
    draft: genRes.data,
    genMeta: genRes.meta,
    providers: input.providers,
    costTracker: input.costTracker,
  });
}
