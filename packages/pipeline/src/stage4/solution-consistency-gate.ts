import {
  SolutionConsistencyGateResultSchema,
  ValidationGateLogSchema,
  type QuestionDraft,
  type SolutionConsistencyGateResult,
  type ValidationGateLog,
} from '@jeelab/shared';
import type { QuestionCostTracker } from '../llm/cost-tracker.js';
import {
  createGeminiProviders,
  type CreateGeminiProvidersOptions,
} from '../llm/gemini-provider.js';
import type { LlmResponseMetadata, PipelineProviders } from '../llm/provider.js';
import type { ValidationGateLogWriter } from '../stage3/vlm-consistency-gate.js';

export class SolutionConsistencyGateError extends Error {
  readonly retryable = false as const;
  readonly result: SolutionConsistencyGateOutput;

  constructor(message: string, result: SolutionConsistencyGateOutput) {
    super(message);
    this.name = 'SolutionConsistencyGateError';
    this.result = result;
  }
}

export interface SolutionConsistencyGateInput {
  questionId: string;
  draft: QuestionDraft;
  providers?: Pick<PipelineProviders, 'judge'>;
  geminiOptions?: CreateGeminiProvidersOptions;
  costTracker?: QuestionCostTracker;
  gateLogWriter?: ValidationGateLogWriter;
}

export interface SolutionConsistencyGateOutput extends SolutionConsistencyGateResult {
  readonly gateLog: ValidationGateLog;
  readonly llmMeta: LlmResponseMetadata;
}

interface DeterministicConsistencyFindings {
  readonly derivationMatchesAnswer: boolean;
  readonly skippedStepsDetected: boolean;
  readonly contradictsVerifier: boolean;
  readonly reasons: readonly string[];
}

function normalizeSortedKeys(keys: unknown): string[] | null {
  if (!Array.isArray(keys) || keys.length === 0) {
    return null;
  }
  const normalized = keys
    .map((k) => (typeof k === 'string' ? k.trim() : ''))
    .filter((k) => k.length > 0);
  if (normalized.length !== keys.length) {
    return null;
  }
  return [...new Set(normalized)].sort();
}

function runDeterministicStage2CrossCheck(
  draft: QuestionDraft,
): DeterministicConsistencyFindings {
  const reasons: string[] = [];
  let derivationMatchesAnswer = true;
  let skippedStepsDetected = false;
  let contradictsVerifier = false;

  // 1. Validate solution_steps sequence integrity
  if (draft.solution_steps.length === 0) {
    skippedStepsDetected = true;
    reasons.push('solution_steps is empty');
  } else {
    let prevStep = 0;
    for (const step of draft.solution_steps) {
      if (step.step_number <= prevStep) {
        skippedStepsDetected = true;
        reasons.push(
          `solution_steps numbering is non-monotonic at step_number=${step.step_number}`,
        );
        break;
      }
      prevStep = step.step_number;
    }
  }

  // 2. Cross-check draft.correct_answer against structured Stage 2 verification_output
  const vo = draft.verification_output;
  if (vo && typeof vo === 'object') {
    if (vo.ok === false || vo.status === 'error' || vo.status === 'timeout') {
      contradictsVerifier = true;
      derivationMatchesAnswer = false;
      reasons.push(`Stage 2 verification_output recorded failure status "${String(vo.status)}"`);
    }

    if (
      draft.question_type === 'numerical' &&
      typeof draft.correct_answer === 'number' &&
      vo.correct_answer &&
      typeof vo.correct_answer === 'object'
    ) {
      const verifiedNumeric = (vo.correct_answer as Record<string, unknown>).numeric;
      if (typeof verifiedNumeric === 'number' && Number.isFinite(verifiedNumeric)) {
        const tol = draft.numerical_tolerance;
        const matches = tol
          ? verifiedNumeric >= tol.min &&
            verifiedNumeric <= tol.max &&
            Math.abs(verifiedNumeric - draft.correct_answer) <=
              Math.max(1e-6, tol.max - tol.min)
          : Math.abs(verifiedNumeric - draft.correct_answer) <= 1e-6;

        if (!matches) {
          contradictsVerifier = true;
          derivationMatchesAnswer = false;
          reasons.push(
            `Draft numerical correct_answer (${draft.correct_answer}) contradicts Stage 2 verified numeric output (${verifiedNumeric})`,
          );
        }
      }
    }

    if (
      (draft.question_type === 'single_choice' || draft.question_type === 'multi_correct') &&
      Array.isArray(vo.correct_keys)
    ) {
      const verifiedKeys = normalizeSortedKeys(vo.correct_keys);
      const draftKeys =
        draft.question_type === 'single_choice'
          ? normalizeSortedKeys([draft.correct_answer])
          : normalizeSortedKeys(draft.correct_answer);

      if (verifiedKeys && draftKeys) {
        const same =
          verifiedKeys.length === draftKeys.length &&
          verifiedKeys.every((k, idx) => k === draftKeys[idx]);
        if (!same) {
          contradictsVerifier = true;
          derivationMatchesAnswer = false;
          reasons.push(
            `Draft correct_answer (${JSON.stringify(draft.correct_answer)}) contradicts Stage 2 verified keys (${JSON.stringify(verifiedKeys)})`,
          );
        }
      }
    }
  }

  return {
    derivationMatchesAnswer,
    skippedStepsDetected,
    contradictsVerifier,
    reasons,
  };
}

/**
 * Stage 4 Solution Consistency Gate:
 * Confirms the written derivation and `solution_steps` logically reach
 * `correct_answer` without skipping steps or contradicting Stage 2
 * `verification_output`.
 */
export async function runSolutionConsistencyGate(
  input: SolutionConsistencyGateInput,
): Promise<SolutionConsistencyGateOutput> {
  const judge = input.providers?.judge ?? createGeminiProviders(input.geminiOptions).judge;

  const deterministic = runDeterministicStage2CrossCheck(input.draft);

  const judgeRes = await judge.checkSolutionConsistency(
    {
      questionId: input.questionId,
      draft: input.draft,
    },
    {
      questionId: input.questionId,
      batchId: input.draft.batch_id ?? undefined,
      stage: 'stage4_solution_consistency',
      costTracker: input.costTracker,
    },
  );

  const rawJudge = SolutionConsistencyGateResultSchema.parse(judgeRes.data);

  const derivationMatchesAnswer =
    rawJudge.derivation_matches_answer && deterministic.derivationMatchesAnswer;
  const skippedStepsDetected =
    rawJudge.skipped_steps_detected || deterministic.skippedStepsDetected;
  const contradictsVerifier =
    rawJudge.contradicts_verifier || deterministic.contradictsVerifier;
  const passed =
    rawJudge.passed &&
    derivationMatchesAnswer &&
    !skippedStepsDetected &&
    !contradictsVerifier;

  const rationaleParts = [rawJudge.rationale, ...deterministic.reasons];

  const result = SolutionConsistencyGateResultSchema.parse({
    passed,
    derivation_matches_answer: derivationMatchesAnswer,
    skipped_steps_detected: skippedStepsDetected,
    contradicts_verifier: contradictsVerifier,
    rationale: rationaleParts.join(' | '),
  });

  const gateLog = ValidationGateLogSchema.parse({
    question_id: input.questionId,
    gate_name: 'solution_consistency',
    passed: result.passed,
    solver_a_assumptions: null,
    solver_b_assumptions: null,
    details: {
      model: judgeRes.meta.model,
      derivation_matches_answer: result.derivation_matches_answer,
      skipped_steps_detected: result.skipped_steps_detected,
      contradicts_verifier: result.contradicts_verifier,
      rationale: result.rationale,
    },
  });

  if (input.gateLogWriter) {
    await input.gateLogWriter.writeGateLog(gateLog);
  }

  return {
    ...result,
    gateLog,
    llmMeta: judgeRes.meta,
  };
}

export function assertSolutionConsistencyPassed(
  output: SolutionConsistencyGateOutput,
): void {
  if (!output.passed) {
    throw new SolutionConsistencyGateError(
      `Solution consistency gate failed: ${output.rationale}`,
      output,
    );
  }
}
