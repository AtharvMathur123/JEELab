import {
  MAX_REPAIR_ATTEMPTS,
  QuestionDraftSchema,
  RepairAttemptLogSchema,
  ValidationDisagreementSchema,
  assertValidQuestionStatusTransition,
  type IdeationComposition,
  type QuestionDraft,
  type QuestionStatus,
  type RepairAttemptLog,
  type ValidationDisagreement,
  type ValidationGateLog,
  type VlmConsistencyVerdict,
} from '@jeelab/shared';
import { isTransientError } from '../config/queues.js';
import {
  QuestionBudgetExceededError,
  QuestionCostTracker,
} from '../llm/cost-tracker.js';
import type {
  PipelineProviders,
  VerificationModelSpec,
} from '../llm/provider.js';
import type { SqlQueryable } from '../stage1/atomic-concept-sampler.js';
import { RagFactCheckError } from '../stage2/rag-fact-worker.js';
import { RdkitVerificationError } from '../stage2/rdkit-worker.js';
import { SympyVerificationError } from '../stage2/sympy-worker.js';
import { DiagramSynthesisError } from '../stage3/diagram-synthesizer.js';
import { VlmConsistencyGateError } from '../stage3/vlm-consistency-gate.js';
import {
  AntiWrongPhysicsError,
  DualSolverGateError,
} from './dual-solver-gate.js';
import { SimilarityGateError } from './similarity-gate.js';
import { SolutionConsistencyGateError } from './solution-consistency-gate.js';
import {
  StructuralValidationError,
  normalizeDraftLatex,
} from './structural-validator.js';
import { SyllabusQualityGateError } from './syllabus-quality-gate.js';

export interface RepairFeedback {
  readonly failureStage: string;
  readonly feedback: string;
  readonly traceback?: string | null;
  readonly solverLogs?: Record<string, unknown> | null;
  readonly vlmVerdict?: VlmConsistencyVerdict | null;
}

export interface RepairVerificationContext {
  readonly questionId: string;
  readonly attempt: number;
  readonly draft: QuestionDraft;
  readonly updatedVerificationSpec?: VerificationModelSpec;
  readonly repairSummary: string;
  readonly costTracker: QuestionCostTracker;
}

export type RepairVerificationResult =
  | {
      readonly passed: true;
      readonly updatedDraft?: QuestionDraft;
      readonly gateLogs?: readonly ValidationGateLog[];
      readonly details?: Record<string, unknown>;
    }
  | {
      readonly passed: false;
      readonly failure: RepairFeedback | unknown;
    };

export type RepairVerifierFn = (
  ctx: RepairVerificationContext,
) => Promise<RepairVerificationResult>;

export interface RepairStatusTransitionRecord {
  readonly questionId: string;
  readonly fromStatus: QuestionStatus;
  readonly toStatus: QuestionStatus;
  readonly repairAttempt: number;
  readonly reason: string;
}

export interface RepairStateStore {
  transitionToRepairing(params: {
    questionId: string;
    fromStatus: QuestionStatus;
    repairAttempt: number;
    draft: QuestionDraft;
    totalTokensUsed: number;
    estimatedCostUsd: number;
    reason: string;
  }): Promise<void>;
  updateDraftAfterRepair?(params: {
    questionId: string;
    draft: QuestionDraft;
    repairAttempt: number;
    totalTokensUsed: number;
    estimatedCostUsd: number;
  }): Promise<void>;
  markQuestionRetired?(params: {
    questionId: string;
    fromStatus: QuestionStatus;
    repairAttempts: number;
    totalTokensUsed: number;
    estimatedCostUsd: number;
    reason: string;
  }): Promise<void>;
  writeDisagreement(
    disagreement: ValidationDisagreement,
  ): Promise<{ id?: string }>;
}

export interface RunRepairLoopInput {
  questionId: string;
  batchId?: string | null;
  composition: IdeationComposition;
  initialDraft: QuestionDraft;
  initialStatus?: QuestionStatus;
  initialFailure: RepairFeedback | unknown;
  providers: Pick<PipelineProviders, 'generator'>;
  costTracker: QuestionCostTracker;
  verifyCandidate: RepairVerifierFn;
  stateStore?: RepairStateStore;
  maxIterations?: number;
  estimatedTokensPerRepairCall?: number;
  estimatedCostUsdPerRepairCall?: number;
  retireOnHalt?: boolean;
}

export type RepairHaltReason = 'budget_exhausted' | 'max_attempts_exhausted';

export interface RepairLoopResult {
  readonly repaired: boolean;
  readonly status: QuestionStatus;
  readonly haltedReason: RepairHaltReason | null;
  readonly attemptsUsed: number;
  readonly finalDraft: QuestionDraft;
  readonly updatedVerificationSpec?: VerificationModelSpec;
  readonly attemptLogs: readonly RepairAttemptLog[];
  readonly totalTokensUsed: number;
  readonly estimatedCostUsd: number;
  readonly gateLogs: readonly ValidationGateLog[];
  readonly verificationDetails?: Record<string, unknown>;
  readonly disagreement: ValidationDisagreement | null;
}

function collectDualSolverTraceback(err: DualSolverGateError): string {
  const parts: string[] = [];
  if (err.gateResult.discrepancy_summary) {
    parts.push(err.gateResult.discrepancy_summary);
  }
  const tbA = err.gateResult.solver_a_output.sandbox_output?.traceback;
  const tbB = err.gateResult.solver_b_output.sandbox_output?.traceback;
  if (typeof tbA === 'string' && tbA.trim().length > 0) {
    parts.push(`Solver A traceback:\n${tbA}`);
  }
  if (typeof tbB === 'string' && tbB.trim().length > 0) {
    parts.push(`Solver B traceback:\n${tbB}`);
  }
  return parts.join('\n\n') || err.message;
}

function isRepairFeedbackObject(value: unknown): value is RepairFeedback {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.failureStage === 'string' &&
    obj.failureStage.trim().length > 0 &&
    typeof obj.feedback === 'string' &&
    obj.feedback.trim().length > 0
  );
}

/**
 * Normalizes exact SymPy/RDKit tracebacks, VLM visual critiques, Dual-Solver
 * discrepancies, or other Stage 2-4 gate errors into structured repair prompts.
 */
export function extractRepairFeedback(errorOrFailure: unknown): RepairFeedback {
  if (isRepairFeedbackObject(errorOrFailure)) {
    return {
      failureStage: errorOrFailure.failureStage,
      feedback: errorOrFailure.feedback,
      traceback: errorOrFailure.traceback ?? null,
      solverLogs: errorOrFailure.solverLogs ?? null,
      vlmVerdict: errorOrFailure.vlmVerdict ?? null,
    };
  }

  if (errorOrFailure instanceof SympyVerificationError) {
    return {
      failureStage: errorOrFailure.failureStage,
      feedback: errorOrFailure.message,
      traceback: errorOrFailure.traceback ?? errorOrFailure.message,
      solverLogs: {
        route: 'sympy',
        errorType: errorOrFailure.errorType,
        traceback: errorOrFailure.traceback,
      },
    };
  }

  if (errorOrFailure instanceof RdkitVerificationError) {
    return {
      failureStage: errorOrFailure.failureStage,
      feedback: errorOrFailure.message,
      traceback: errorOrFailure.traceback ?? errorOrFailure.message,
      solverLogs: {
        route: 'rdkit',
        errorType: errorOrFailure.errorType,
        traceback: errorOrFailure.traceback,
      },
    };
  }

  if (errorOrFailure instanceof RagFactCheckError) {
    return {
      failureStage: errorOrFailure.failureStage,
      feedback: errorOrFailure.message,
      traceback: errorOrFailure.hallucinatedClaims.join('\n') || null,
      solverLogs: {
        route: 'rag',
        hallucinatedClaims: [...errorOrFailure.hallucinatedClaims],
        factCheck: errorOrFailure.factCheck,
      },
    };
  }

  if (errorOrFailure instanceof DiagramSynthesisError) {
    return {
      failureStage: 'stage3_diagram_synthesis',
      feedback: errorOrFailure.message,
      traceback: errorOrFailure.traceback ?? errorOrFailure.message,
      solverLogs: {
        generatorKind: errorOrFailure.generatorKind,
        traceback: errorOrFailure.traceback,
      },
    };
  }

  if (errorOrFailure instanceof VlmConsistencyGateError) {
    const verdict = errorOrFailure.gateResult.verdict;
    const issues = errorOrFailure.gateResult.issues;
    return {
      failureStage: 'stage3_vlm_consistency',
      feedback: errorOrFailure.gateResult.critique ?? errorOrFailure.message,
      traceback: issues.length > 0 ? issues.join('\n') : null,
      vlmVerdict: verdict,
      solverLogs: {
        vlmCritique: errorOrFailure.gateResult.critique,
        vlmIssues: [...issues],
        vlmVerdict: verdict,
      },
    };
  }

  if (errorOrFailure instanceof DualSolverGateError) {
    return {
      failureStage: 'stage4_dual_solver',
      feedback: errorOrFailure.gateResult.discrepancy_summary ?? errorOrFailure.message,
      traceback: collectDualSolverTraceback(errorOrFailure),
      solverLogs: {
        agreement_type: errorOrFailure.gateResult.agreement_type,
        discrepancy_summary: errorOrFailure.gateResult.discrepancy_summary ?? null,
        solver_a_model: errorOrFailure.gateResult.solver_a_model,
        solver_b_model: errorOrFailure.gateResult.solver_b_model,
        solver_a_output: errorOrFailure.gateResult.solver_a_output,
        solver_b_output: errorOrFailure.gateResult.solver_b_output,
      },
    };
  }

  if (errorOrFailure instanceof AntiWrongPhysicsError) {
    return {
      failureStage: 'stage4_dual_solver_assumptions',
      feedback: errorOrFailure.message,
      traceback: errorOrFailure.violations.map((v) => `${v.solverId}: ${v.message}`).join('\n'),
      solverLogs: {
        violations: [...errorOrFailure.violations],
      },
    };
  }

  if (errorOrFailure instanceof StructuralValidationError) {
    return {
      failureStage: 'stage4_structural',
      feedback: errorOrFailure.message,
      traceback: errorOrFailure.result.errors.join('\n') || null,
      solverLogs: {
        structural: errorOrFailure.result,
      },
    };
  }

  if (errorOrFailure instanceof SimilarityGateError) {
    const guidance =
      'Semantic similarity is too close to an existing PYQ or published question. Do NOT lightly paraphrase or tweak numbers/labels in the existing draft. Replace the underlying physical/chemical/mathematical scenario, apparatus, species/reagents, or sub-problem setups with a genuinely different composition (for match_list, replace the majority of List-I and List-II items with distinct scenarios), and supply a complete updatedVerificationSpec for sympy/rdkit routes so the new scenario is freshly verified.';
    return {
      failureStage: 'stage4_similarity',
      feedback: `${errorOrFailure.message}. ${guidance}`,
      traceback: errorOrFailure.result.rejection_reason ?? null,
      solverLogs: {
        pyq_similarity_score: errorOrFailure.result.pyq_similarity_score,
        duplicate_similarity_score: errorOrFailure.result.duplicate_similarity_score,
        nearest_published_question_id:
          errorOrFailure.result.nearest_published_question_id ?? null,
      },
    };
  }

  if (errorOrFailure instanceof SyllabusQualityGateError) {
    return {
      failureStage: 'stage4_syllabus_quality',
      feedback: errorOrFailure.message,
      traceback:
        errorOrFailure.result.detected_banned_topics.length > 0
          ? `Banned topics: ${errorOrFailure.result.detected_banned_topics.join(', ')}`
          : null,
      solverLogs: {
        quality_score: errorOrFailure.result.quality_score,
        syllabus_verified: errorOrFailure.result.syllabus_verified,
        detected_banned_topics: errorOrFailure.result.detected_banned_topics,
        rationale: errorOrFailure.result.rationale,
      },
    };
  }

  if (errorOrFailure instanceof SolutionConsistencyGateError) {
    return {
      failureStage: 'stage4_solution_consistency',
      feedback: errorOrFailure.message,
      traceback: errorOrFailure.result.rationale,
      solverLogs: {
        solutionConsistency: errorOrFailure.result,
      },
    };
  }

  if (errorOrFailure instanceof Error) {
    return {
      failureStage: 'repair_failure',
      feedback: errorOrFailure.message || 'Unknown pipeline verification failure',
      traceback: errorOrFailure.stack ?? errorOrFailure.message,
      solverLogs: null,
    };
  }

  return {
    failureStage: 'repair_failure',
    feedback: String(errorOrFailure ?? 'Unknown pipeline verification failure'),
    traceback: null,
    solverLogs: null,
  };
}

/**
 * Postgres-backed state store for the repair loop, enforcing Phase 1
 * `enforce_question_state_machine()` transitions and writing permanent failures
 * to `public.validation_disagreements`.
 */
export function createPostgresRepairStateStore(db: SqlQueryable): RepairStateStore {
  return {
    async transitionToRepairing(params) {
      assertValidQuestionStatusTransition(params.fromStatus, 'repairing');
      const draft = QuestionDraftSchema.parse(params.draft);
      await db.query(
        `WITH cfg AS (
           SELECT set_config('jeelab.transition_reason', $1, true)
         )
         UPDATE public.questions q
         SET status = 'repairing',
             repair_attempts = $2,
             statement = $3,
             options = $4::jsonb,
             correct_answer = $5::jsonb,
             numerical_tolerance = $6::jsonb,
             solution = $7,
             solution_steps = $8::jsonb,
             diagram_source = $9,
             verification_script = $10,
             verification_output = $11::jsonb,
             distractors_verified = $12,
             total_tokens_used = $13,
             estimated_cost_usd = $14
         FROM cfg
         WHERE q.id = $15`,
        [
          params.reason,
          params.repairAttempt,
          draft.statement,
          draft.options === null ? null : JSON.stringify(draft.options),
          JSON.stringify(draft.correct_answer),
          draft.numerical_tolerance ? JSON.stringify(draft.numerical_tolerance) : null,
          draft.solution,
          JSON.stringify(draft.solution_steps),
          draft.diagram_source ?? null,
          draft.verification_script,
          JSON.stringify(draft.verification_output),
          draft.distractors_verified,
          params.totalTokensUsed,
          params.estimatedCostUsd,
          params.questionId,
        ],
      );
    },

    async updateDraftAfterRepair(params) {
      const draft = QuestionDraftSchema.parse(params.draft);
      await db.query(
        `UPDATE public.questions
         SET statement = $1,
             options = $2::jsonb,
             correct_answer = $3::jsonb,
             numerical_tolerance = $4::jsonb,
             solution = $5,
             solution_steps = $6::jsonb,
             diagram_source = $7,
             verification_script = $8,
             verification_output = $9::jsonb,
             distractors_verified = $10,
             repair_attempts = $11,
             total_tokens_used = $12,
             estimated_cost_usd = $13
         WHERE id = $14`,
        [
          draft.statement,
          draft.options === null ? null : JSON.stringify(draft.options),
          JSON.stringify(draft.correct_answer),
          draft.numerical_tolerance ? JSON.stringify(draft.numerical_tolerance) : null,
          draft.solution,
          JSON.stringify(draft.solution_steps),
          draft.diagram_source ?? null,
          draft.verification_script,
          JSON.stringify(draft.verification_output),
          draft.distractors_verified,
          params.repairAttempt,
          params.totalTokensUsed,
          params.estimatedCostUsd,
          params.questionId,
        ],
      );
    },

    async markQuestionRetired(params) {
      assertValidQuestionStatusTransition(params.fromStatus, 'retired');
      await db.query(
        `WITH cfg AS (
           SELECT set_config('jeelab.transition_reason', $1, true)
         )
         UPDATE public.questions q
         SET status = 'retired',
             repair_attempts = $2,
             total_tokens_used = $3,
             estimated_cost_usd = $4
         FROM cfg
         WHERE q.id = $5`,
        [
          params.reason,
          params.repairAttempts,
          params.totalTokensUsed,
          params.estimatedCostUsd,
          params.questionId,
        ],
      );
    },

    async writeDisagreement(rawDisagreement) {
      const d = ValidationDisagreementSchema.parse(rawDisagreement);
      const res = await db.query(
        `INSERT INTO public.validation_disagreements (
           question_id,
           batch_id,
           failure_stage,
           repair_attempts,
           total_tokens_used,
           estimated_cost_usd,
           traceback,
           solver_logs
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         RETURNING id`,
        [
          d.question_id,
          d.batch_id ?? null,
          d.failure_stage,
          d.repair_attempts,
          d.total_tokens_used,
          d.estimated_cost_usd,
          d.traceback ?? null,
          d.solver_logs ? JSON.stringify(d.solver_logs) : null,
        ],
      );
      return { id: res.rows[0]?.id ? String(res.rows[0].id) : undefined };
    },
  };
}

/**
 * In-memory repair state store for deterministic unit/integration tests.
 */
export function createInMemoryRepairStateStore(): RepairStateStore & {
  getQuestionState(questionId: string): {
    status: QuestionStatus;
    repairAttempts: number;
    draft: QuestionDraft | null;
    totalTokensUsed: number;
    estimatedCostUsd: number;
  } | null;
  getTransitions(): readonly RepairStatusTransitionRecord[];
  getDisagreements(): readonly ValidationDisagreement[];
} {
  const states = new Map<
    string,
    {
      status: QuestionStatus;
      repairAttempts: number;
      draft: QuestionDraft | null;
      totalTokensUsed: number;
      estimatedCostUsd: number;
    }
  >();
  const transitions: RepairStatusTransitionRecord[] = [];
  const disagreements: ValidationDisagreement[] = [];

  return {
    async transitionToRepairing(params) {
      assertValidQuestionStatusTransition(params.fromStatus, 'repairing');
      transitions.push({
        questionId: params.questionId,
        fromStatus: params.fromStatus,
        toStatus: 'repairing',
        repairAttempt: params.repairAttempt,
        reason: params.reason,
      });
      states.set(params.questionId, {
        status: 'repairing',
        repairAttempts: params.repairAttempt,
        draft: QuestionDraftSchema.parse(params.draft),
        totalTokensUsed: params.totalTokensUsed,
        estimatedCostUsd: params.estimatedCostUsd,
      });
    },

    async updateDraftAfterRepair(params) {
      const prev = states.get(params.questionId);
      states.set(params.questionId, {
        status: prev?.status ?? 'repairing',
        repairAttempts: params.repairAttempt,
        draft: QuestionDraftSchema.parse(params.draft),
        totalTokensUsed: params.totalTokensUsed,
        estimatedCostUsd: params.estimatedCostUsd,
      });
    },

    async markQuestionRetired(params) {
      assertValidQuestionStatusTransition(params.fromStatus, 'retired');
      transitions.push({
        questionId: params.questionId,
        fromStatus: params.fromStatus,
        toStatus: 'retired',
        repairAttempt: params.repairAttempts,
        reason: params.reason,
      });
      const prev = states.get(params.questionId);
      states.set(params.questionId, {
        status: 'retired',
        repairAttempts: params.repairAttempts,
        draft: prev?.draft ?? null,
        totalTokensUsed: params.totalTokensUsed,
        estimatedCostUsd: params.estimatedCostUsd,
      });
    },

    async writeDisagreement(rawDisagreement) {
      const parsed = ValidationDisagreementSchema.parse(rawDisagreement);
      disagreements.push(parsed);
      return { id: parsed.id };
    },

    getQuestionState(questionId: string) {
      return states.get(questionId) ?? null;
    },

    getTransitions() {
      return [...transitions];
    },

    getDisagreements() {
      return [...disagreements];
    },
  };
}

function buildFeedbackPromptText(feedback: RepairFeedback): string {
  const sections: string[] = [feedback.feedback];
  if (feedback.traceback && feedback.traceback.trim().length > 0) {
    sections.push(`Exact traceback / errors:\n${feedback.traceback}`);
  }
  if (feedback.vlmVerdict) {
    sections.push(
      `VLM visual verdict: labels_match=${feedback.vlmVerdict.labels_match}, angles_and_geometry_match=${feedback.vlmVerdict.angles_and_geometry_match}, stereocenters_match=${feedback.vlmVerdict.stereocenters_match}, has_visual_overlap=${feedback.vlmVerdict.has_visual_overlap}; issues=${feedback.vlmVerdict.issues.join('; ')}`,
    );
  }
  return sections.join('\n\n');
}

/**
 * Cost-Bounded Verifier-Guided Repair Loop (Stage 4 / Section 5 Rule 5):
 * - Transitions `draft -> repairing` (and `repairing -> repairing` on retries).
 * - Checks `QuestionCostTracker` BEFORE every LLM call.
 * - Feeds exact SymPy/RDKit tracebacks, VLM visual critiques, or Dual-Solver
 *   discrepancies back into the generator for up to `3` iterations.
 * - Halts immediately and writes full logs/tracebacks to `validation_disagreements`
 *   on budget exhaustion (`QuestionBudgetExceededError`) or after 3 failed cycles.
 */
export async function runRepairLoop(
  input: RunRepairLoopInput,
): Promise<RepairLoopResult> {
  const maxIterations = input.maxIterations ?? MAX_REPAIR_ATTEMPTS;
  if (
    !Number.isInteger(maxIterations) ||
    maxIterations < 1 ||
    maxIterations > MAX_REPAIR_ATTEMPTS
  ) {
    throw new Error(
      `maxIterations (${maxIterations}) must be an integer within [1, ${MAX_REPAIR_ATTEMPTS}]`,
    );
  }

  const retireOnHalt = input.retireOnHalt ?? true;
  const estRepairTokens = Math.max(0, input.estimatedTokensPerRepairCall ?? 0);
  const estRepairCost = Math.max(0, input.estimatedCostUsdPerRepairCall ?? 0);

  let currentStatus: QuestionStatus = input.initialStatus ?? 'draft';
  if (currentStatus !== 'draft' && currentStatus !== 'repairing') {
    assertValidQuestionStatusTransition(currentStatus, 'repairing');
  }

  let currentDraft = QuestionDraftSchema.parse(input.initialDraft);
  let currentFeedback = extractRepairFeedback(input.initialFailure);
  let latestSpec: VerificationModelSpec | undefined;
  let attemptsCompleted = 0;

  const attemptLogs: RepairAttemptLog[] = [];
  const attemptSolverHistory: Array<Record<string, unknown>> = [];

  const haltToDisagreements = async (params: {
    haltedReason: RepairHaltReason;
    failure: RepairFeedback;
    budgetError?: QuestionBudgetExceededError;
  }): Promise<RepairLoopResult> => {
    const snap = input.costTracker.getSnapshot();
    const disagreement = ValidationDisagreementSchema.parse({
      question_id: input.questionId,
      batch_id: input.batchId ?? currentDraft.batch_id ?? null,
      failure_stage:
        params.haltedReason === 'budget_exhausted'
          ? `budget_exhausted:${params.failure.failureStage}`
          : params.failure.failureStage,
      repair_attempts: attemptsCompleted,
      total_tokens_used: snap.totalTokensUsed,
      estimated_cost_usd: snap.estimatedCostUsd,
      traceback:
        params.budgetError
          ? `${params.budgetError.message}${params.failure.traceback ? `\n\nLast traceback:\n${params.failure.traceback}` : ''}`
          : (params.failure.traceback ?? params.failure.feedback),
      solver_logs: {
        halted_reason: params.haltedReason,
        last_failure_stage: params.failure.failureStage,
        last_feedback: params.failure.feedback,
        last_solver_logs: params.failure.solverLogs ?? null,
        budget_snapshot: snap,
        cost_ledger: input.costTracker.getEntries(),
        attempts: attemptSolverHistory,
      },
    });

    if (retireOnHalt && input.stateStore?.markQuestionRetired) {
      await input.stateStore.markQuestionRetired({
        questionId: input.questionId,
        fromStatus: currentStatus,
        repairAttempts: attemptsCompleted,
        totalTokensUsed: snap.totalTokensUsed,
        estimatedCostUsd: snap.estimatedCostUsd,
        reason: `Halted (${params.haltedReason}) at ${params.failure.failureStage}`,
      });
      currentStatus = 'retired';
    }

    await input.stateStore?.writeDisagreement(disagreement);

    return {
      repaired: false,
      status: currentStatus,
      haltedReason: params.haltedReason,
      attemptsUsed: attemptsCompleted,
      finalDraft: currentDraft,
      updatedVerificationSpec: latestSpec,
      attemptLogs,
      totalTokensUsed: snap.totalTokensUsed,
      estimatedCostUsd: snap.estimatedCostUsd,
      gateLogs: [],
      disagreement,
    };
  };

  let attempt = 0;
  while (attempt < maxIterations) {
    attempt += 1;

    // Section 5 Rule 5: check per-question cost/token cap BEFORE every LLM call
    try {
      input.costTracker.assertCanProceed(estRepairTokens, estRepairCost);
    } catch (err) {
      if (err instanceof QuestionBudgetExceededError) {
        return haltToDisagreements({
          haltedReason: 'budget_exhausted',
          failure: currentFeedback,
          budgetError: err,
        });
      }
      throw err;
    }

    const preCallSnap = input.costTracker.getSnapshot();
    if (input.stateStore) {
      await input.stateStore.transitionToRepairing({
        questionId: input.questionId,
        fromStatus: currentStatus,
        repairAttempt: attempt,
        draft: currentDraft,
        totalTokensUsed: preCallSnap.totalTokensUsed,
        estimatedCostUsd: preCallSnap.estimatedCostUsd,
        reason: `repair attempt ${attempt}: ${currentFeedback.failureStage}`,
      });
    }
    currentStatus = 'repairing';

    const tokensBeforeIteration = preCallSnap.totalTokensUsed;
    const costBeforeIteration = preCallSnap.estimatedCostUsd;

    let repairSummary = `Repair attempt ${attempt}`;
    try {
      const repairRes = await input.providers.generator.repairDraft(
        {
          composition: input.composition,
          previousDraft: currentDraft,
          failureStage: currentFeedback.failureStage,
          feedback: buildFeedbackPromptText(currentFeedback),
          traceback: currentFeedback.traceback ?? null,
          attempt,
        },
        {
          questionId: input.questionId,
          batchId: input.batchId ?? currentDraft.batch_id ?? undefined,
          stage: `stage4_repair_attempt_${attempt}`,
          costTracker: input.costTracker,
          estimatedTokens: estRepairTokens,
        },
      );

      attemptsCompleted = attempt;
      currentDraft = normalizeDraftLatex(QuestionDraftSchema.parse(repairRes.data.draft));
      latestSpec = repairRes.data.updatedVerificationSpec ?? latestSpec;
      repairSummary = repairRes.data.repairSummary;
    } catch (err) {
      if (err instanceof QuestionBudgetExceededError) {
        attemptsCompleted = attempt;
        return haltToDisagreements({
          haltedReason: 'budget_exhausted',
          failure: currentFeedback,
          budgetError: err,
        });
      }
      if (isTransientError(err)) {
        throw err;
      }

      attemptsCompleted = attempt;
      const failure = extractRepairFeedback(err);
      const snapAfter = input.costTracker.getSnapshot();
      const iterTokens = Math.max(0, snapAfter.totalTokensUsed - tokensBeforeIteration);
      const iterCost = Number(
        Math.max(0, snapAfter.estimatedCostUsd - costBeforeIteration).toFixed(6),
      );

      attemptLogs.push(
        RepairAttemptLogSchema.parse({
          iteration: attempt,
          failure_stage: failure.failureStage,
          feedback: failure.feedback,
          tokens_used: iterTokens,
          cost_usd: iterCost,
          succeeded: false,
        }),
      );
      attemptSolverHistory.push({
        iteration: attempt,
        failure_stage: failure.failureStage,
        feedback: failure.feedback,
        traceback: failure.traceback ?? null,
        solver_logs: failure.solverLogs ?? null,
      });

      currentFeedback = failure;
      if (attempt >= maxIterations) {
        return haltToDisagreements({
          haltedReason: 'max_attempts_exhausted',
          failure,
        });
      }
      continue;
    }

    // Re-run verifier on the repaired draft
    let verification: RepairVerificationResult;
    try {
      verification = await input.verifyCandidate({
        questionId: input.questionId,
        attempt,
        draft: currentDraft,
        updatedVerificationSpec: latestSpec,
        repairSummary,
        costTracker: input.costTracker,
      });
    } catch (err) {
      if (err instanceof QuestionBudgetExceededError) {
        return haltToDisagreements({
          haltedReason: 'budget_exhausted',
          failure: currentFeedback,
          budgetError: err,
        });
      }
      if (isTransientError(err)) {
        throw err;
      }
      verification = {
        passed: false,
        failure: err,
      };
    }

    const snapAfter = input.costTracker.getSnapshot();
    const iterTokens = Math.max(0, snapAfter.totalTokensUsed - tokensBeforeIteration);
    const iterCost = Number(
      Math.max(0, snapAfter.estimatedCostUsd - costBeforeIteration).toFixed(6),
    );

    if (verification.passed) {
      if (verification.updatedDraft) {
        currentDraft = QuestionDraftSchema.parse(verification.updatedDraft);
      }

      if (input.stateStore?.updateDraftAfterRepair) {
        await input.stateStore.updateDraftAfterRepair({
          questionId: input.questionId,
          draft: currentDraft,
          repairAttempt: attempt,
          totalTokensUsed: snapAfter.totalTokensUsed,
          estimatedCostUsd: snapAfter.estimatedCostUsd,
        });
      }

      attemptLogs.push(
        RepairAttemptLogSchema.parse({
          iteration: attempt,
          failure_stage: currentFeedback.failureStage,
          feedback: repairSummary,
          tokens_used: iterTokens,
          cost_usd: iterCost,
          succeeded: true,
        }),
      );

      return {
        repaired: true,
        status: currentStatus,
        haltedReason: null,
        attemptsUsed: attempt,
        finalDraft: currentDraft,
        updatedVerificationSpec: latestSpec,
        attemptLogs,
        totalTokensUsed: snapAfter.totalTokensUsed,
        estimatedCostUsd: snapAfter.estimatedCostUsd,
        gateLogs: verification.gateLogs ?? [],
        verificationDetails: verification.details,
        disagreement: null,
      };
    }

    const nextFailure = extractRepairFeedback(verification.failure);
    attemptLogs.push(
      RepairAttemptLogSchema.parse({
        iteration: attempt,
        failure_stage: nextFailure.failureStage,
        feedback: nextFailure.feedback,
        tokens_used: iterTokens,
        cost_usd: iterCost,
        succeeded: false,
      }),
    );
    attemptSolverHistory.push({
      iteration: attempt,
      repair_summary: repairSummary,
      failure_stage: nextFailure.failureStage,
      feedback: nextFailure.feedback,
      traceback: nextFailure.traceback ?? null,
      solver_logs: nextFailure.solverLogs ?? null,
    });

    currentFeedback = nextFailure;

    if (attempt >= maxIterations) {
      return haltToDisagreements({
        haltedReason: 'max_attempts_exhausted',
        failure: nextFailure,
      });
    }
  }

  return haltToDisagreements({
    haltedReason: 'max_attempts_exhausted',
    failure: currentFeedback,
  });
}
