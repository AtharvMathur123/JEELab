import {
  EMBEDDING_DIMENSIONS,
  EmbeddingVectorSchema,
  PYQ_SIMILARITY_CEILING,
  QuestionDraftSchema,
  REQUIRED_GATE_NAMES_FOR_PUBLISH,
  SolverAgreementTypeSchema,
  ValidationGateLogSchema,
  assertValidQuestionStatusTransition,
  type QuestionDraft,
  type QuestionStatus,
  type SolverAgreementType,
  type ValidationGateLog,
} from '@jeelab/shared';
import type { SqlQueryable } from '../stage1/atomic-concept-sampler.js';

export class PublishValidationError extends Error {
  readonly retryable = false as const;
  readonly questionId: string;

  constructor(questionId: string, message: string) {
    super(message);
    this.name = 'PublishValidationError';
    this.questionId = questionId;
  }
}

export interface PublishQuestionInput {
  questionId: string;
  batchId?: string | null;
  currentStatus: QuestionStatus;
  draft: QuestionDraft;
  gateLogs: readonly ValidationGateLog[];
  vlmVerified: boolean;
  solverAModel: string;
  solverBModel: string;
  solverAgreementType: SolverAgreementType;
  qualityScore: number;
  syllabusVerified: boolean;
  pyqSimilarityScore: number;
  duplicateSimilarityScore: number;
  embedding: readonly number[];
  repairAttempts: number;
  totalTokensUsed: number;
  estimatedCostUsd: number;
}

export interface PublishTransitionRecord {
  readonly questionId: string;
  readonly fromStatus: QuestionStatus;
  readonly toStatus: QuestionStatus;
  readonly reason: string;
}

export interface PublishQuestionResult {
  readonly questionId: string;
  readonly status: 'published';
  readonly gateLogsPersisted: number;
  readonly transitions: readonly PublishTransitionRecord[];
}

export interface PublisherStore {
  persistAutoValidated(params: {
    input: PublishQuestionInput;
    validatedLogs: readonly ValidationGateLog[];
    hasDiagram: boolean;
  }): Promise<PublishTransitionRecord | null>;
  persistAndPublish(params: {
    input: PublishQuestionInput;
    validatedLogs: readonly ValidationGateLog[];
    hasDiagram: boolean;
  }): Promise<PublishQuestionResult>;
}

export interface PgPoolLike extends SqlQueryable {
  connect?: () => Promise<
    SqlQueryable & {
      release: () => void;
    }
  >;
}

function hasDiagramAsset(draft: QuestionDraft): boolean {
  const src = typeof draft.diagram_source === 'string' ? draft.diagram_source.trim() : '';
  const url = typeof draft.diagram_url === 'string' ? draft.diagram_url.trim() : '';
  return src.length > 0 || url.length > 0;
}

function validateGateLogsForPublish(
  questionId: string,
  rawLogs: readonly ValidationGateLog[],
  hasDiagram: boolean,
): ValidationGateLog[] {
  const parsedLogs = rawLogs.map((log) => {
    const parsed = ValidationGateLogSchema.parse(log);
    if (parsed.question_id !== questionId) {
      throw new PublishValidationError(
        questionId,
        `Gate log for "${parsed.gate_name}" belongs to mismatched question_id "${parsed.question_id}"`,
      );
    }
    return parsed;
  });

  // Deduplicate by gate_name keeping latest passing proof (or latest entry)
  const byGate = new Map<string, ValidationGateLog>();
  for (const log of parsedLogs) {
    const existing = byGate.get(log.gate_name);
    if (!existing || log.passed || !existing.passed) {
      byGate.set(log.gate_name, log);
    }
  }

  for (const requiredGate of REQUIRED_GATE_NAMES_FOR_PUBLISH) {
    const entry = byGate.get(requiredGate);
    if (!entry || entry.passed !== true) {
      throw new PublishValidationError(
        questionId,
        `Cannot publish question ${questionId}: missing passed "${requiredGate}" entry in validation_gate_logs`,
      );
    }
  }

  const dualSolverLog = byGate.get('dual_solver')!;
  const hasNonBlankA =
    Array.isArray(dualSolverLog.solver_a_assumptions) &&
    dualSolverLog.solver_a_assumptions.some((a) => a.trim().length > 0);
  const hasNonBlankB =
    Array.isArray(dualSolverLog.solver_b_assumptions) &&
    dualSolverLog.solver_b_assumptions.some((b) => b.trim().length > 0);

  if (!hasNonBlankA || !hasNonBlankB) {
    throw new PublishValidationError(
      questionId,
      `Cannot publish question ${questionId}: dual_solver log requires non-empty solver_a_assumptions and solver_b_assumptions`,
    );
  }

  if (hasDiagram) {
    const vlmLog = byGate.get('vlm');
    if (!vlmLog || vlmLog.passed !== true) {
      throw new PublishValidationError(
        questionId,
        `Cannot publish question ${questionId}: diagram is present without passed "vlm" gate log`,
      );
    }
  }

  // Return complete deduped passing logs plus any informative logs
  return [...byGate.values()];
}

function validatePublishPreconditions(input: PublishQuestionInput): {
  draft: QuestionDraft;
  validatedLogs: ValidationGateLog[];
  hasDiagram: boolean;
} {
  const draft = QuestionDraftSchema.parse(input.draft);
  const agreement = SolverAgreementTypeSchema.parse(input.solverAgreementType);
  const embedding = EmbeddingVectorSchema.parse(input.embedding);
  if (embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new PublishValidationError(
      input.questionId,
      `Embedding length must be ${EMBEDDING_DIMENSIONS}`,
    );
  }

  if (!input.solverAModel.trim() || !input.solverBModel.trim() || !agreement) {
    throw new PublishValidationError(
      input.questionId,
      'solverAModel, solverBModel, and solverAgreementType are required to publish',
    );
  }

  if (input.syllabusVerified !== true) {
    throw new PublishValidationError(
      input.questionId,
      `Cannot publish question ${input.questionId}: syllabus_verified must be true`,
    );
  }

  if (!Number.isFinite(input.qualityScore) || input.qualityScore < 1 || input.qualityScore > 10) {
    throw new PublishValidationError(
      input.questionId,
      `Cannot publish question ${input.questionId}: quality_score must be within [1, 10]`,
    );
  }

  if (
    !Number.isFinite(input.pyqSimilarityScore) ||
    input.pyqSimilarityScore > PYQ_SIMILARITY_CEILING
  ) {
    throw new PublishValidationError(
      input.questionId,
      `Cannot publish question ${input.questionId}: pyq_similarity_score (${input.pyqSimilarityScore}) exceeds ${PYQ_SIMILARITY_CEILING}`,
    );
  }

  const requiresDistractorCheck =
    draft.verification_route === 'sympy' ||
    draft.question_type === 'single_choice' ||
    draft.question_type === 'multi_correct' ||
    draft.question_type === 'match_list';

  if (requiresDistractorCheck && draft.distractors_verified !== true) {
    throw new PublishValidationError(
      input.questionId,
      `Cannot publish question ${input.questionId}: distractors_verified must be true`,
    );
  }

  const hasDiagram = hasDiagramAsset(draft);
  if (hasDiagram && input.vlmVerified !== true) {
    throw new PublishValidationError(
      input.questionId,
      `Cannot publish question ${input.questionId}: vlm_verified must be true when diagram is present`,
    );
  }

  // Enforce Section 5 Rule 8 allowed transition path to published
  if (input.currentStatus !== 'auto_validated') {
    assertValidQuestionStatusTransition(input.currentStatus, 'auto_validated');
  }
  assertValidQuestionStatusTransition('auto_validated', 'published');

  const validatedLogs = validateGateLogsForPublish(
    input.questionId,
    input.gateLogs,
    hasDiagram,
  );

  return { draft, validatedLogs, hasDiagram };
}

function buildMissingGateLogsInsertSql(
  questionId: string,
  logs: readonly ValidationGateLog[],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [questionId];
  const valueTuples = logs.map((log) => {
    const gateIdx = params.push(log.gate_name);
    const passedIdx = params.push(log.passed);
    const aIdx = params.push(log.solver_a_assumptions ?? null);
    const bIdx = params.push(log.solver_b_assumptions ?? null);
    const detailsIdx = params.push(log.details ? JSON.stringify(log.details) : null);
    return `($1::uuid, $${gateIdx}::text, $${passedIdx}::boolean, $${aIdx}::text[], $${bIdx}::text[], $${detailsIdx}::jsonb)`;
  });

  const sql = `
    WITH incoming(question_id, gate_name, passed, solver_a_assumptions, solver_b_assumptions, details) AS (
      VALUES ${valueTuples.join(',\n             ')}
    )
    INSERT INTO public.validation_gate_logs (
      question_id,
      gate_name,
      passed,
      solver_a_assumptions,
      solver_b_assumptions,
      details
    )
    SELECT i.question_id, i.gate_name, i.passed, i.solver_a_assumptions, i.solver_b_assumptions, i.details
    FROM incoming i
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.validation_gate_logs existing
      WHERE existing.question_id = i.question_id
        AND existing.gate_name = i.gate_name
        AND existing.passed IS TRUE
    )
    RETURNING id
  `;

  return { sql, params };
}

async function persistAutoValidatedInExecutor(params: {
  executor: SqlQueryable;
  input: PublishQuestionInput;
  validatedLogs: readonly ValidationGateLog[];
}): Promise<{
  gateLogsPersisted: number;
  transition: PublishTransitionRecord | null;
}> {
  const { executor, input, validatedLogs } = params;
  const vectorLiteral = `[${input.embedding.join(',')}]`;

  let gateLogsPersisted = 0;
  if (validatedLogs.length > 0) {
    const insertLogs = buildMissingGateLogsInsertSql(
      input.questionId,
      validatedLogs,
    );
    const inserted = await executor.query(insertLogs.sql, insertLogs.params);
    gateLogsPersisted = inserted.rows.length;
  }

  if (input.currentStatus === 'auto_validated') {
    return { gateLogsPersisted, transition: null };
  }

  const draft = QuestionDraftSchema.parse(input.draft);
  assertValidQuestionStatusTransition(input.currentStatus, 'auto_validated');
  await executor.query(
    `WITH cfg AS (
       SELECT set_config('jeelab.transition_reason', $1, true)
     )
     UPDATE public.questions q
     SET status = 'auto_validated',
         statement = $2,
         options = $3::jsonb,
         correct_answer = $4::jsonb,
         numerical_tolerance = $5::jsonb,
         solution = $6,
         solution_steps = $7::jsonb,
         diagram_source = $8,
         diagram_url = $9,
         vlm_verified = $10,
         verification_script = $11,
         verification_output = $12::jsonb,
         distractors_verified = $13,
         difficulty = $14,
         solver_a_model = $15,
         solver_b_model = $16,
         solver_agreement_type = $17,
         repair_attempts = $18,
         total_tokens_used = $19,
         estimated_cost_usd = $20,
         quality_score = $21,
         syllabus_verified = $22,
         duplicate_similarity_score = $23,
         pyq_similarity_score = $24,
         embedding = $25::public.vector(1536)
     FROM cfg
     WHERE q.id = $26`,
    [
      'all Stage 2-4 validation gates passed',
      draft.statement,
      draft.options === null ? null : JSON.stringify(draft.options),
      JSON.stringify(draft.correct_answer),
      draft.numerical_tolerance ? JSON.stringify(draft.numerical_tolerance) : null,
      draft.solution,
      JSON.stringify(draft.solution_steps),
      draft.diagram_source ?? null,
      draft.diagram_url ?? null,
      input.vlmVerified,
      draft.verification_script,
      JSON.stringify(draft.verification_output),
      draft.distractors_verified,
      draft.difficulty ?? 'medium',
      input.solverAModel,
      input.solverBModel,
      input.solverAgreementType,
      input.repairAttempts,
      input.totalTokensUsed,
      input.estimatedCostUsd,
      input.qualityScore,
      input.syllabusVerified,
      input.duplicateSimilarityScore,
      input.pyqSimilarityScore,
      vectorLiteral,
      input.questionId,
    ],
  );

  return {
    gateLogsPersisted,
    transition: {
      questionId: input.questionId,
      fromStatus: input.currentStatus,
      toStatus: 'auto_validated',
      reason: 'all Stage 2-4 validation gates passed',
    },
  };
}

/**
 * Postgres-backed Stage 5 Publisher store.
 * Writes complete gate proofs to `public.validation_gate_logs`, updates all
 * validated metadata on `public.questions`, transitions to `auto_validated`,
 * and transitions `auto_validated -> published`.
 */
export function createPostgresPublisherStore(db: PgPoolLike): PublisherStore {
  return {
    async persistAutoValidated({ input, validatedLogs }) {
      const client = db.connect ? await db.connect() : null;
      const executor: SqlQueryable = client ?? db;

      const runWork = async () => {
        const res = await persistAutoValidatedInExecutor({
          executor,
          input,
          validatedLogs,
        });
        return res.transition;
      };

      if (!client) {
        return runWork();
      }

      try {
        await client.query('BEGIN');
        const transition = await runWork();
        await client.query('COMMIT');
        return transition;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async persistAndPublish({ input, validatedLogs }) {
      const client = db.connect ? await db.connect() : null;
      const executor: SqlQueryable = client ?? db;

      const transitions: PublishTransitionRecord[] = [];

      const runWork = async (): Promise<PublishQuestionResult> => {
        const autoRes = await persistAutoValidatedInExecutor({
          executor,
          input,
          validatedLogs,
        });
        if (autoRes.transition) {
          transitions.push(autoRes.transition);
        }

        assertValidQuestionStatusTransition('auto_validated', 'published');
        await executor.query(
          `WITH cfg AS (
             SELECT set_config('jeelab.transition_reason', $1, true)
           )
           UPDATE public.questions q
           SET status = 'published'
           FROM cfg
           WHERE q.id = $2`,
          ['Stage 5 auto-published with complete gate proofs', input.questionId],
        );
        transitions.push({
          questionId: input.questionId,
          fromStatus: 'auto_validated',
          toStatus: 'published',
          reason: 'Stage 5 auto-published with complete gate proofs',
        });

        return {
          questionId: input.questionId,
          status: 'published',
          gateLogsPersisted: autoRes.gateLogsPersisted,
          transitions,
        };
      };

      if (!client) {
        return runWork();
      }

      try {
        await client.query('BEGIN');
        const result = await runWork();
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

/**
 * In-memory Stage 5 Publisher store for unit tests.
 */
export function createInMemoryPublisherStore(): PublisherStore & {
  getPublishedQuestion(questionId: string): {
    status: QuestionStatus;
    input: PublishQuestionInput;
    gateLogs: readonly ValidationGateLog[];
  } | null;
  getTransitions(): readonly PublishTransitionRecord[];
} {
  const published = new Map<
    string,
    {
      status: QuestionStatus;
      input: PublishQuestionInput;
      gateLogs: readonly ValidationGateLog[];
    }
  >();
  const allTransitions: PublishTransitionRecord[] = [];

  return {
    async persistAutoValidated({ input, validatedLogs }) {
      if (input.currentStatus === 'auto_validated') {
        return null;
      }
      assertValidQuestionStatusTransition(input.currentStatus, 'auto_validated');
      const autoTrans: PublishTransitionRecord = {
        questionId: input.questionId,
        fromStatus: input.currentStatus,
        toStatus: 'auto_validated',
        reason: 'all Stage 2-4 validation gates passed',
      };
      allTransitions.push(autoTrans);
      published.set(input.questionId, {
        status: 'auto_validated',
        input,
        gateLogs: validatedLogs,
      });
      return autoTrans;
    },

    async persistAndPublish({ input, validatedLogs }) {
      const transitions: PublishTransitionRecord[] = [];
      if (input.currentStatus !== 'auto_validated') {
        assertValidQuestionStatusTransition(input.currentStatus, 'auto_validated');
        const autoTrans: PublishTransitionRecord = {
          questionId: input.questionId,
          fromStatus: input.currentStatus,
          toStatus: 'auto_validated',
          reason: 'all Stage 2-4 validation gates passed',
        };
        transitions.push(autoTrans);
        allTransitions.push(autoTrans);
      }

      assertValidQuestionStatusTransition('auto_validated', 'published');
      const pubTrans: PublishTransitionRecord = {
        questionId: input.questionId,
        fromStatus: 'auto_validated',
        toStatus: 'published',
        reason: 'Stage 5 auto-published with complete gate proofs',
      };
      transitions.push(pubTrans);
      allTransitions.push(pubTrans);

      published.set(input.questionId, {
        status: 'published',
        input,
        gateLogs: validatedLogs,
      });

      return {
        questionId: input.questionId,
        status: 'published',
        gateLogsPersisted: validatedLogs.length,
        transitions,
      };
    },

    getPublishedQuestion(questionId: string) {
      return published.get(questionId) ?? null;
    },

    getTransitions() {
      return [...allTransitions];
    },
  };
}

/**
 * Transitions a fully validated question (`draft`, `repairing`, or `fixed`)
 * to `auto_validated` after writing complete gate proofs to `validation_gate_logs`.
 */
export async function markQuestionAutoValidated(
  input: PublishQuestionInput,
  store: PublisherStore,
): Promise<PublishTransitionRecord | null> {
  const { validatedLogs, hasDiagram } = validatePublishPreconditions(input);
  return store.persistAutoValidated({
    input,
    validatedLogs,
    hasDiagram,
  });
}

/**
 * Stage 5 Auto-Publisher:
 * Verifies every Section 5 Rule 8 gate proof (subject_verifier, dual_solver with
 * explicit assumptions, pyq_similarity <= 0.85, syllabus_check, and vlm when a
 * diagram is present), persists complete proofs to `validation_gate_logs`, and
 * transitions `auto_validated -> published` (first moving `draft`/`repairing` ->
 * `auto_validated` if needed).
 */
export async function publishValidatedQuestion(
  input: PublishQuestionInput,
  store: PublisherStore,
): Promise<PublishQuestionResult> {
  const { validatedLogs, hasDiagram } = validatePublishPreconditions(input);
  return store.persistAndPublish({
    input,
    validatedLogs,
    hasDiagram,
  });
}
