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
  QuestionDeadlineExceededError,
} from '../llm/cost-tracker.js';
import type {
  PipelineProviders,
  VerificationModelSpec,
} from '../llm/provider.js';
import type { SqlQueryable } from '../stage1/atomic-concept-sampler.js';
import { RagFactCheckError } from '../stage2/rag-fact-worker.js';
import { RdkitVerificationError } from '../stage2/rdkit-worker.js';
import { SympyVerificationError } from '../stage2/sympy-worker.js';
import {
  DiagramSynthesisError,
  isNonEmptyDiagramPrimitives,
} from '../stage3/diagram-synthesizer.js';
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
  readonly previousDraft?: QuestionDraft;
  readonly failureStage?: string;
  readonly updatedVerificationSpec?: VerificationModelSpec;
  readonly updatedDiagramPrimitives?: Record<string, unknown> | null;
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
  originalModelSpec?: VerificationModelSpec | null;
  initialDiagramPrimitives?: Record<string, unknown> | null;
  requiresDiagram?: boolean;
  freezeVerifiedMathOnVlmRepair?: boolean;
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
function deepStableEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, idx) => deepStableEqual(item, b[idx]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
    if (keysA.length !== keysB.length) {
      return false;
    }
    return keysA.every((k) => keysB.includes(k) && deepStableEqual(recA[k], recB[k]));
  }
  return false;
}

/**
 * Returns true when a `stage3_vlm_consistency` repair kept all verified math & prose
 * fields (`statement`, `options`, `correct_answer`, `verification_script`) intact so
 * downstream verification can re-render the SVG via SymPy without re-running `stage2_prose_wrap`.
 */
export function isDiagramOnlyVlmRepair(params: {
  failureStage?: string;
  previousDraft?: QuestionDraft | null;
  candidateDraft: QuestionDraft;
  updatedVerificationSpec?: VerificationModelSpec | null;
}): boolean {
  if (params.failureStage !== 'stage3_vlm_consistency' || !params.previousDraft) {
    return false;
  }
  const prev = params.previousDraft;
  const cand = params.candidateDraft;
  if (prev.verification_route !== 'sympy' || cand.verification_route !== 'sympy') {
    return false;
  }
  if (
    prev.statement.trim() !== cand.statement.trim() ||
    prev.verification_script.trim() !== cand.verification_script.trim() ||
    !deepStableEqual(prev.options ?? null, cand.options ?? null) ||
    !deepStableEqual(prev.correct_answer, cand.correct_answer)
  ) {
    return false;
  }
  if (
    params.updatedVerificationSpec &&
    (params.updatedVerificationSpec.verification_route !== 'sympy' ||
      params.updatedVerificationSpec.verification_script.trim() !==
        prev.verification_script.trim())
  ) {
    return false;
  }
  return true;
}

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
        duplicate_rejected: !errorOrFailure.result.duplicateGateLog.passed,
        pyq_rejected: !errorOrFailure.result.gateLog.passed,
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
        multi_concept_depth_score: errorOrFailure.result.multi_concept_depth_score,
        distractor_quality_score: errorOrFailure.result.distractor_quality_score,
        linked_concepts: errorOrFailure.result.linked_concepts,
        is_pure_recall: errorOrFailure.result.is_pure_recall,
        gives_away_answer: errorOrFailure.result.gives_away_answer,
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
             difficulty = $13,
             total_tokens_used = $14,
             estimated_cost_usd = $15
         FROM cfg
         WHERE q.id = $16`,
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
          draft.difficulty ?? 'medium',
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
             difficulty = $11,
             repair_attempts = $12,
             total_tokens_used = $13,
             estimated_cost_usd = $14
         WHERE id = $15`,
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
          draft.difficulty ?? 'medium',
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

export const MAX_SIMILARITY_REPAIR_ATTEMPTS = 1 as const;

/**
 * Returns true when a failure represents a `stage4_similarity` internal
 * published-question duplicate rejection (`duplicate_similarity`), which should
 * retire immediately rather than burning LLM repair tokens.
 */
export function isDuplicateSimilarityRejection(errorOrFailure: unknown): boolean {
  if (errorOrFailure instanceof SimilarityGateError) {
    return !errorOrFailure.result.duplicateGateLog.passed;
  }
  if (errorOrFailure && typeof errorOrFailure === 'object') {
    const rec = errorOrFailure as {
      failureStage?: unknown;
      feedback?: unknown;
      traceback?: unknown;
      solverLogs?: unknown;
    };
    if (rec.failureStage !== 'stage4_similarity') {
      return false;
    }
    const solverLogs =
      rec.solverLogs && typeof rec.solverLogs === 'object'
        ? (rec.solverLogs as Record<string, unknown>)
        : null;
    if (solverLogs && typeof solverLogs.duplicate_rejected === 'boolean') {
      return solverLogs.duplicate_rejected;
    }
    const text = [rec.feedback, rec.traceback]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .join(' ');
    return /internal duplicate detected/i.test(text);
  }
  return false;
}

/**
 * Cost-Bounded Verifier-Guided Repair Loop (Stage 4 / Section 5 Rule 5):
 * - Transitions `draft -> repairing` (and `repairing -> repairing` on retries).
 * - Checks `QuestionCostTracker` BEFORE every LLM call.
 * - Feeds exact SymPy/RDKit tracebacks, VLM visual critiques, or Dual-Solver
 *   discrepancies back into the generator for up to `3` iterations (capped at
 *   `1` attempt for `stage4_similarity` failures to avoid wasting 3 loops on the
 *   same concept/chunk draw).
 * - Halts immediately and writes full logs/tracebacks to `validation_disagreements`
 *   on budget exhaustion (`QuestionBudgetExceededError`), similarity retry exhaustion,
 *   or after 3 failed cycles.
 */
function isRetryableRepairJsonFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const msg =
    error instanceof Error
      ? error.message
      : String((error as { message?: unknown }).message ?? '');
  return (
    error instanceof SyntaxError ||
    /finishReason=MAX_TOKENS|\btruncated\b|Empty(?: or spurious functionCall)? response|returned invalid JSON/i.test(
      msg,
    )
  );
}

async function callRepairLlmWithSingleJsonRetry<T>(
  fn: () => Promise<T>,
  costTracker: QuestionCostTracker,
  estTokens: number,
  estCostUsd: number,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isRetryableRepairJsonFailure(err)) {
      throw err;
    }
    costTracker.assertCanProceed(estTokens, estCostUsd);
    return fn();
  }
}

export async function runRepairLoop(
  input: RunRepairLoopInput,
): Promise<RepairLoopResult> {
  const configuredMaxIterations = input.maxIterations ?? MAX_REPAIR_ATTEMPTS;
  if (
    !Number.isInteger(configuredMaxIterations) ||
    configuredMaxIterations < 1 ||
    configuredMaxIterations > MAX_REPAIR_ATTEMPTS
  ) {
    throw new Error(
      `maxIterations (${configuredMaxIterations}) must be an integer within [1, ${MAX_REPAIR_ATTEMPTS}]`,
    );
  }

  const retireOnHalt = input.retireOnHalt ?? true;
  const estRepairTokens = Math.max(0, input.estimatedTokensPerRepairCall ?? 0);
  const estRepairCost = Math.max(0, input.estimatedCostUsdPerRepairCall ?? 0);

  let currentStatus: QuestionStatus = input.initialStatus ?? 'draft';
  if (currentStatus !== 'draft' && currentStatus !== 'repairing') {
    assertValidQuestionStatusTransition(currentStatus, 'repairing');
  }

  const initialRec =
    input.initialDraft && typeof input.initialDraft === 'object'
      ? (input.initialDraft as Record<string, unknown>)
      : {};
  let currentDraft = QuestionDraftSchema.parse({
    ...initialRec,
    difficulty:
      typeof initialRec.difficulty === 'string' && initialRec.difficulty.trim().length > 0
        ? initialRec.difficulty
        : 'medium',
  });
  let currentFeedback = extractRepairFeedback(input.initialFailure);
  const maxIterations =
    input.maxIterations !== undefined
      ? configuredMaxIterations
      : currentFeedback.failureStage === 'stage4_similarity'
        ? Math.min(configuredMaxIterations, MAX_SIMILARITY_REPAIR_ATTEMPTS)
        : configuredMaxIterations;
  let similarityRepairAttempts = 0;
  let latestSpec: VerificationModelSpec | undefined;
  let effectiveOriginalSpec: VerificationModelSpec | null =
    input.originalModelSpec ?? null;
  let latestDiagramPrimitives: Record<string, unknown> | null =
    isNonEmptyDiagramPrimitives(input.initialDiagramPrimitives)
      ? input.initialDiagramPrimitives
      : isNonEmptyDiagramPrimitives(input.originalModelSpec?.diagram_primitives)
        ? (input.originalModelSpec!.diagram_primitives as Record<string, unknown>)
        : null;
  let attemptsCompleted = 0;

  const isSympyDiagramBranch =
    currentDraft.sub_branch === 'physics' ||
    currentDraft.sub_branch === 'physical_chem' ||
    currentDraft.sub_branch === 'math';
  const initialHadDiagram =
    isSympyDiagramBranch &&
    typeof currentDraft.diagram_source === 'string' &&
    currentDraft.diagram_source.trim().length > 0;
  const initialHadDiagramPrimitives =
    isSympyDiagramBranch &&
    isNonEmptyDiagramPrimitives(input.originalModelSpec?.diagram_primitives);
  const sympyDiagramLocked =
    isSympyDiagramBranch &&
    (input.requiresDiagram === true || initialHadDiagram || initialHadDiagramPrimitives);

  const attemptLogs: RepairAttemptLog[] = [];
  const attemptSolverHistory: Array<Record<string, unknown>> = [];

  const haltToDisagreements = async (params: {
    haltedReason: RepairHaltReason;
    failure: RepairFeedback;
    budgetError?: QuestionBudgetExceededError | QuestionDeadlineExceededError;
  }): Promise<RepairLoopResult> => {
    const snap = input.costTracker.getSnapshot();
    const isDeadlineExceeded = params.budgetError instanceof QuestionDeadlineExceededError;
    const disagreement = ValidationDisagreementSchema.parse({
      question_id: input.questionId,
      batch_id: input.batchId ?? currentDraft.batch_id ?? null,
      failure_stage: isDeadlineExceeded
        ? `deadline_exceeded:${params.failure.failureStage}`
        : params.haltedReason === 'budget_exhausted'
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

  if (
    isDuplicateSimilarityRejection(input.initialFailure) ||
    isDuplicateSimilarityRejection(currentFeedback)
  ) {
    return haltToDisagreements({
      haltedReason: 'max_attempts_exhausted',
      failure: currentFeedback,
    });
  }

  let attempt = 0;
  while (attempt < maxIterations) {
    attempt += 1;
    if (currentFeedback.failureStage === 'stage4_similarity') {
      similarityRepairAttempts += 1;
    }

    // Section 5 Rule 5: check per-question cost/token cap BEFORE every LLM call
    try {
      input.costTracker.assertCanProceed(estRepairTokens, estRepairCost);
    } catch (err) {
      if (
        err instanceof QuestionBudgetExceededError ||
        err instanceof QuestionDeadlineExceededError
      ) {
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
    const draftBeforeAttempt = currentDraft;
    const stageBeforeAttempt = currentFeedback.failureStage;

    let repairSummary = `Repair attempt ${attempt}`;
    try {
      const repairRes = await callRepairLlmWithSingleJsonRetry(
        () =>
          input.providers.generator.repairDraft(
            {
              composition: input.composition,
              previousDraft: currentDraft,
              failureStage: currentFeedback.failureStage,
              feedback: buildFeedbackPromptText(currentFeedback),
              traceback: currentFeedback.traceback ?? null,
              attempt,
              ...(effectiveOriginalSpec ? { originalModelSpec: effectiveOriginalSpec } : {}),
              ...(sympyDiagramLocked ? { requiresDiagram: true } : {}),
            },
            {
              questionId: input.questionId,
              batchId: input.batchId ?? currentDraft.batch_id ?? undefined,
              stage: `stage4_repair_attempt_${attempt}`,
              costTracker: input.costTracker,
              estimatedTokens: estRepairTokens,
            },
          ),
        input.costTracker,
        estRepairTokens,
        estRepairCost,
      );

      attemptsCompleted = attempt;
      const repairedRaw = repairRes.data.draft as unknown as Record<string, unknown>;
      const fallbackDifficulty = currentDraft.difficulty ?? 'medium';
      const repairedDifficulty =
        typeof repairedRaw.difficulty === 'string' && repairedRaw.difficulty.trim().length > 0
          ? repairedRaw.difficulty
          : fallbackDifficulty;
      const parsedRepairedDraft = normalizeDraftLatex(
        QuestionDraftSchema.parse({
          ...repairedRaw,
          difficulty: repairedDifficulty,
        }),
      );

      if (sympyDiagramLocked) {
        if (repairRes.data.updatedVerificationSpec) {
          if (
            !isNonEmptyDiagramPrimitives(
              repairRes.data.updatedVerificationSpec.diagram_primitives,
            )
          ) {
            throw new SympyVerificationError(
              `stage4_repair cannot strip or empty diagram_primitives on a ${currentDraft.sub_branch} question with a required or initial diagram`,
              {
                failureStage: 'stage4_repair_diagram_policy',
                errorType: 'ValidationError',
              },
            );
          }
        } else if (
          (initialHadDiagram || input.requiresDiagram === true) &&
          !(
            typeof parsedRepairedDraft.diagram_source === 'string' &&
            parsedRepairedDraft.diagram_source.trim().length > 0
          ) &&
          !isNonEmptyDiagramPrimitives(latestDiagramPrimitives)
        ) {
          throw new SympyVerificationError(
            `stage4_repair cannot null out diagram_source on a ${currentDraft.sub_branch} question with a required or initial diagram`,
            {
              failureStage: 'stage4_repair_diagram_policy',
              errorType: 'ValidationError',
            },
          );
        }
      }

      const freezeSympyVlmMath =
        stageBeforeAttempt === 'stage3_vlm_consistency' &&
        draftBeforeAttempt.verification_route === 'sympy' &&
        (input.freezeVerifiedMathOnVlmRepair ?? true);

      if (freezeSympyVlmMath) {
        currentDraft = QuestionDraftSchema.parse({
          ...parsedRepairedDraft,
          options: draftBeforeAttempt.options,
          correct_answer: draftBeforeAttempt.correct_answer,
          numerical_tolerance: draftBeforeAttempt.numerical_tolerance,
          declared_constants: draftBeforeAttempt.declared_constants,
          verification_script: draftBeforeAttempt.verification_script,
          verification_output: draftBeforeAttempt.verification_output,
          distractors_verified: draftBeforeAttempt.distractors_verified,
        });
        const incomingPrimitives = repairRes.data.updatedVerificationSpec?.diagram_primitives;
        const baseSpec = effectiveOriginalSpec ?? latestSpec ?? null;
        if (baseSpec) {
          latestSpec =
            incomingPrimitives !== undefined
              ? { ...baseSpec, diagram_primitives: incomingPrimitives }
              : baseSpec;
        } else {
          latestSpec = undefined;
        }
        if (isNonEmptyDiagramPrimitives(incomingPrimitives)) {
          latestDiagramPrimitives = incomingPrimitives as Record<string, unknown>;
        } else if (isNonEmptyDiagramPrimitives(latestSpec?.diagram_primitives)) {
          latestDiagramPrimitives = latestSpec!.diagram_primitives as Record<string, unknown>;
        }
      } else {
        currentDraft = parsedRepairedDraft;
        latestSpec = repairRes.data.updatedVerificationSpec ?? latestSpec;
        if (isNonEmptyDiagramPrimitives(latestSpec?.diagram_primitives)) {
          latestDiagramPrimitives = latestSpec!.diagram_primitives as Record<string, unknown>;
        }
        if (repairRes.data.updatedVerificationSpec && !effectiveOriginalSpec) {
          effectiveOriginalSpec = repairRes.data.updatedVerificationSpec;
        }
      }
      repairSummary = repairRes.data.repairSummary;
    } catch (err) {
      if (
        err instanceof QuestionBudgetExceededError ||
        err instanceof QuestionDeadlineExceededError
      ) {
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

    // Re-run verifier on the repaired draft (full subject + VLM + Stage 4 Dual-Solver re-verification)
    let verification: RepairVerificationResult;
    try {
      verification = await input.verifyCandidate({
        questionId: input.questionId,
        attempt,
        draft: currentDraft,
        previousDraft: draftBeforeAttempt,
        failureStage: stageBeforeAttempt,
        updatedVerificationSpec: latestSpec,
        updatedDiagramPrimitives: latestDiagramPrimitives,
        repairSummary,
        costTracker: input.costTracker,
      });
    } catch (err) {
      if (
        err instanceof QuestionBudgetExceededError ||
        err instanceof QuestionDeadlineExceededError
      ) {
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

    if (
      attempt >= maxIterations ||
      isDuplicateSimilarityRejection(verification.failure) ||
      isDuplicateSimilarityRejection(nextFailure) ||
      (nextFailure.failureStage === 'stage4_similarity' &&
        similarityRepairAttempts >= MAX_SIMILARITY_REPAIR_ATTEMPTS)
    ) {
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
