import {
  DualSolverGateResultSchema,
  MatchListOptionsSchema,
  ParagraphOptionsSchema,
  SolverAssumptionPayloadSchema,
  ValidationGateLogSchema,
  type CorrectAnswer,
  type DualSolverGateResult,
  type QuestionDraft,
  type SolverAssumptionPayload,
  type SubBranch,
  type ValidationGateLog,
} from '@jeelab/shared';
import {
  runSympySandbox,
  type SandboxExecutionOptions,
  type SympySandboxExecutionResult,
} from '@jeelab/sandbox-orchestrator';
import { type QuestionCostTracker } from '../llm/cost-tracker.js';
import {
  createGeminiProviders,
  type CreateGeminiProvidersOptions,
} from '../llm/gemini-provider.js';
import type {
  BlindSolveInput,
  LlmResponseMetadata,
  PipelineProviders,
} from '../llm/provider.js';
import type { ValidationGateLogWriter } from '../stage3/vlm-consistency-gate.js';

export type AntiWrongPhysicsViolationCode =
  | 'missing_assumptions'
  | 'missing_boundary_conditions'
  | 'missing_conservation_laws'
  | 'code_before_reasoning'
  | 'invalid_solver_payload';

export interface AntiWrongPhysicsViolation {
  readonly solverId: 'solver_a' | 'solver_b';
  readonly code: AntiWrongPhysicsViolationCode;
  readonly message: string;
}

export class AntiWrongPhysicsError extends Error {
  readonly retryable = false as const;
  readonly violations: readonly AntiWrongPhysicsViolation[];

  constructor(message: string, violations: readonly AntiWrongPhysicsViolation[]) {
    super(message);
    this.name = 'AntiWrongPhysicsError';
    this.violations = violations;
  }
}

export class DualSolverGateError extends Error {
  readonly retryable = false as const;
  readonly gateResult: DualSolverGateOutput;

  constructor(message: string, gateResult: DualSolverGateOutput) {
    super(message);
    this.name = 'DualSolverGateError';
    this.gateResult = gateResult;
  }
}

export interface AmbiguityCheckContext {
  draft: QuestionDraft;
  solverA: SolverAssumptionPayload;
  solverB: SolverAssumptionPayload;
}

export interface AmbiguityCheckVerdict {
  passed: boolean;
  reason?: string;
}

export interface DualSolverGateInput {
  questionId: string;
  draft: QuestionDraft;
  providers?: Pick<PipelineProviders, 'solverA' | 'solverB'>;
  geminiOptions?: CreateGeminiProvidersOptions;
  costTracker?: QuestionCostTracker;
  runSympySandbox?: typeof runSympySandbox;
  executePythonRepl?: boolean;
  sandboxOptions?: SandboxExecutionOptions;
  gateLogWriter?: ValidationGateLogWriter;
  requireDistinctSolverModels?: boolean;
  requireBoundaryAndConservation?: boolean;
  ambiguityCheck?: (
    context: AmbiguityCheckContext,
  ) => Promise<AmbiguityCheckVerdict> | AmbiguityCheckVerdict;
}

export interface DualSolverGateOutput extends DualSolverGateResult {
  readonly solver_a_sandbox_passed: boolean | null;
  readonly solver_b_sandbox_passed: boolean | null;
  readonly gateLog: ValidationGateLog;
  readonly llmCalls: readonly LlmResponseMetadata[];
}

const CODE_BEFORE_REASONING_PREFIX_RE =
  /^\s*(?:```|import\s+\w+|from\s+\w+\s+import|def\s+\w+|class\s+\w+|RESULT\s*=|print\s*\()/i;
const PLACEHOLDER_REASONING_RE = /^(?:n\/?a|none|skip(?:ped)?|todo|code\s*first|\.+|-+)$/i;
const EXPLICIT_AMBIGUITY_NOTE_RE =
  /\b(?:ambiguous|ambiguity|underspecified|ill[- ]posed|insufficient\s+(?:data|information)|missing\s+(?:condition|constant|parameter)|multiple\s+interpretations|contradictory)\b/i;

function isCodeLikeReasoning(reasoning: string, pythonScript?: string | null): boolean {
  const trimmed = reasoning.trim();
  if (trimmed.length === 0 || PLACEHOLDER_REASONING_RE.test(trimmed)) {
    return true;
  }
  if (pythonScript && trimmed === pythonScript.trim()) {
    return true;
  }
  if (CODE_BEFORE_REASONING_PREFIX_RE.test(trimmed)) {
    return true;
  }
  return false;
}

function hasNonBlankEntries(items: readonly string[] | undefined): boolean {
  return Array.isArray(items) && items.some((item) => item.trim().length > 0);
}

/**
 * Enforces the Anti-"Wrong Physics" Rule (AGENTS.md Section 2 Stage 4 & PLAN Task 3.7):
 * rejects any solver output that writes code before listing explicit assumptions,
 * boundary conditions, and conservation laws.
 */
export function validateAntiWrongPhysicsPayload(
  rawPayload: unknown,
  expectedSolverId: 'solver_a' | 'solver_b',
  subBranch: SubBranch,
  options: { requireBoundaryAndConservation?: boolean } = {},
): SolverAssumptionPayload {
  const violations: AntiWrongPhysicsViolation[] = [];
  const rawObj =
    rawPayload && typeof rawPayload === 'object'
      ? (rawPayload as Record<string, unknown>)
      : null;

  if (!rawObj) {
    throw new AntiWrongPhysicsError(
      `Solver ${expectedSolverId} returned non-object payload`,
      [
        {
          solverId: expectedSolverId,
          code: 'invalid_solver_payload',
          message: 'Solver payload must be a JSON object',
        },
      ],
    );
  }

  const rawAssumptions = Array.isArray(rawObj.assumptions)
    ? rawObj.assumptions.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  if (rawAssumptions.length === 0) {
    violations.push({
      solverId: expectedSolverId,
      code: 'missing_assumptions',
      message: `Anti-"Wrong Physics" Rule violated by ${expectedSolverId}: explicit non-empty assumptions are required before code`,
    });
  }

  const rawReasoning =
    typeof rawObj.reasoning_before_code === 'string' ? rawObj.reasoning_before_code : '';
  const rawScript = typeof rawObj.python_script === 'string' ? rawObj.python_script : null;
  if (isCodeLikeReasoning(rawReasoning, rawScript)) {
    violations.push({
      solverId: expectedSolverId,
      code: 'code_before_reasoning',
      message: `Anti-"Wrong Physics" Rule violated by ${expectedSolverId}: reasoning_before_code must explain physical/mathematical setup before writing Python code`,
    });
  }

  const strictPhysicsRules =
    options.requireBoundaryAndConservation ??
    (subBranch === 'physics' || subBranch === 'physical_chem');

  if (strictPhysicsRules) {
    const rawBoundary = Array.isArray(rawObj.boundary_conditions)
      ? rawObj.boundary_conditions.filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        )
      : [];
    const rawConservation = Array.isArray(rawObj.conservation_laws)
      ? rawObj.conservation_laws.filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        )
      : [];

    if (rawBoundary.length === 0) {
      violations.push({
        solverId: expectedSolverId,
        code: 'missing_boundary_conditions',
        message: `Anti-"Wrong Physics" Rule violated by ${expectedSolverId}: explicit boundary_conditions are required for ${subBranch}`,
      });
    }
    if (rawConservation.length === 0) {
      violations.push({
        solverId: expectedSolverId,
        code: 'missing_conservation_laws',
        message: `Anti-"Wrong Physics" Rule violated by ${expectedSolverId}: explicit conservation_laws are required for ${subBranch}`,
      });
    }
  }

  if (violations.length > 0) {
    throw new AntiWrongPhysicsError(
      violations.map((v) => v.message).join('; '),
      violations,
    );
  }

  const parsed = SolverAssumptionPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new AntiWrongPhysicsError(
      `Solver ${expectedSolverId} failed schema validation: ${parsed.error.message}`,
      [
        {
          solverId: expectedSolverId,
          code: 'invalid_solver_payload',
          message: parsed.error.message,
        },
      ],
    );
  }

  if (parsed.data.solver_id !== expectedSolverId) {
    throw new AntiWrongPhysicsError(
      `Expected solver_id "${expectedSolverId}", got "${parsed.data.solver_id}"`,
      [
        {
          solverId: expectedSolverId,
          code: 'invalid_solver_payload',
          message: `solver_id mismatch: expected ${expectedSolverId}`,
        },
      ],
    );
  }

  if (!hasNonBlankEntries(parsed.data.assumptions)) {
    throw new AntiWrongPhysicsError(
      `Solver ${expectedSolverId} assumptions must be non-blank`,
      [
        {
          solverId: expectedSolverId,
          code: 'missing_assumptions',
          message: 'assumptions cannot be blank',
        },
      ],
    );
  }

  return parsed.data;
}

function buildBlindSolveInput(questionId: string, draft: QuestionDraft): BlindSolveInput {
  return {
    questionId,
    statement: draft.statement,
    question_type: draft.question_type,
    sub_branch: draft.sub_branch,
    options: draft.options,
    declared_constants: draft.declared_constants,
    numerical_tolerance: draft.numerical_tolerance ?? null,
    diagram_svg: draft.diagram_source ?? null,
  };
}

function normalizeChoiceKey(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeMultiKeys(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  const keys = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0);
  if (keys.length !== value.length) {
    return null;
  }
  return [...new Set(keys)].sort();
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function normalizeMappingValue(value: unknown): string[] | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? [trimmed] : null;
  }
  return normalizeMultiKeys(value);
}

function matchListMapsEqual(expected: unknown, actual: unknown): boolean {
  if (
    !expected ||
    !actual ||
    typeof expected !== 'object' ||
    typeof actual !== 'object' ||
    Array.isArray(expected) ||
    Array.isArray(actual)
  ) {
    return false;
  }
  const expectedObj = expected as Record<string, unknown>;
  const actualObj = actual as Record<string, unknown>;
  const expectedKeys = Object.keys(expectedObj).sort();
  const actualKeys = Object.keys(actualObj).sort();
  if (!arraysEqual(expectedKeys, actualKeys)) {
    return false;
  }
  for (const key of expectedKeys) {
    const expVals = normalizeMappingValue(expectedObj[key]);
    const actVals = normalizeMappingValue(actualObj[key]);
    if (!expVals || !actVals || !arraysEqual(expVals, actVals)) {
      return false;
    }
  }
  return true;
}

function numericalMatches(
  candidate: unknown,
  stage2Answer: unknown,
  tolerance?: { min: number; max: number } | null,
): boolean {
  if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
    return false;
  }
  if (tolerance) {
    return candidate >= tolerance.min && candidate <= tolerance.max;
  }
  if (typeof stage2Answer !== 'number' || !Number.isFinite(stage2Answer)) {
    return false;
  }
  return Math.abs(candidate - stage2Answer) <= 1e-6;
}

export function solverMatchesStage2Answer(
  draft: QuestionDraft,
  solverAnswer: CorrectAnswer,
): boolean {
  switch (draft.question_type) {
    case 'single_choice': {
      const expected = normalizeChoiceKey(draft.correct_answer);
      const actual = normalizeChoiceKey(solverAnswer);
      return expected !== null && actual !== null && expected === actual;
    }

    case 'multi_correct': {
      const expected = normalizeMultiKeys(draft.correct_answer);
      const actual = normalizeMultiKeys(solverAnswer);
      return expected !== null && actual !== null && arraysEqual(expected, actual);
    }

    case 'numerical': {
      return numericalMatches(
        solverAnswer,
        draft.correct_answer,
        draft.numerical_tolerance ?? null,
      );
    }

    case 'match_list': {
      const parsedOptions = MatchListOptionsSchema.safeParse(draft.options);
      if (parsedOptions.success && parsedOptions.data.choices) {
        const expected = normalizeChoiceKey(draft.correct_answer);
        const actual = normalizeChoiceKey(solverAnswer);
        return expected !== null && actual !== null && expected === actual;
      }
      return matchListMapsEqual(draft.correct_answer, solverAnswer);
    }

    case 'paragraph': {
      const parsedOptions = ParagraphOptionsSchema.safeParse(draft.options);
      if (!parsedOptions.success) {
        return false;
      }
      if (
        !draft.correct_answer ||
        typeof draft.correct_answer !== 'object' ||
        Array.isArray(draft.correct_answer) ||
        !solverAnswer ||
        typeof solverAnswer !== 'object' ||
        Array.isArray(solverAnswer)
      ) {
        return false;
      }
      const expectedMap = draft.correct_answer as Record<string, unknown>;
      const actualMap = solverAnswer as Record<string, unknown>;

      for (const sub of parsedOptions.data.sub_questions) {
        const expVal = expectedMap[sub.id];
        const actVal = actualMap[sub.id];
        if (expVal === undefined || actVal === undefined) {
          return false;
        }
        if (sub.question_type === 'numerical') {
          if (!numericalMatches(actVal, expVal, sub.numerical_tolerance ?? null)) {
            return false;
          }
        } else if (sub.question_type === 'multi_correct') {
          const expKeys = normalizeMultiKeys(expVal);
          const actKeys = normalizeMultiKeys(actVal);
          if (!expKeys || !actKeys || !arraysEqual(expKeys, actKeys)) {
            return false;
          }
        } else {
          const expKey = normalizeChoiceKey(expVal);
          const actKey = normalizeChoiceKey(actVal);
          if (!expKey || !actKey || expKey !== actKey) {
            return false;
          }
        }
      }
      return true;
    }
  }
}

async function runSolverInPythonRepl(params: {
  payload: SolverAssumptionPayload;
  draft: QuestionDraft;
  executeSympy: typeof runSympySandbox;
  sandboxOptions?: SandboxExecutionOptions;
}): Promise<{
  payload: SolverAssumptionPayload;
  sandboxPassed: boolean | null;
}> {
  const script = params.payload.python_script?.trim();
  if (!script) {
    return {
      payload: params.payload,
      sandboxPassed: null,
    };
  }

  const result: SympySandboxExecutionResult = await params.executeSympy(
    {
      script,
      sub_branch: params.draft.sub_branch,
      declared_constants: params.draft.declared_constants,
    },
    params.sandboxOptions,
  );

  const sandboxRecord: Record<string, unknown> = {
    ok: result.ok,
    status: result.status,
    containerName: result.containerName,
    duration_ms: result.duration_ms,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.ok
      ? {
          correct_answer: result.correct_answer ?? null,
          constants_verified: result.constants_verified ?? null,
        }
      : {
          error_type: result.error_type,
          error: result.error,
          traceback: result.traceback,
        }),
  };

  return {
    payload: SolverAssumptionPayloadSchema.parse({
      ...params.payload,
      sandbox_output: sandboxRecord,
    }),
    sandboxPassed: result.ok,
  };
}

async function runTiebreakAmbiguityCheck(params: {
  draft: QuestionDraft;
  solverA: SolverAssumptionPayload;
  solverB: SolverAssumptionPayload;
  customCheck?: DualSolverGateInput['ambiguityCheck'];
}): Promise<AmbiguityCheckVerdict> {
  if (params.solverA.is_underspecified || params.solverB.is_underspecified) {
    return {
      passed: false,
      reason: 'Solver flagged problem as underspecified during symbolic tiebreak check',
    };
  }

  if (
    params.solverB.ambiguity_notes &&
    EXPLICIT_AMBIGUITY_NOTE_RE.test(params.solverB.ambiguity_notes)
  ) {
    return {
      passed: false,
      reason: `Solver B ambiguity notes indicate potential underspecification: ${params.solverB.ambiguity_notes}`,
    };
  }

  if (
    params.solverA.ambiguity_notes &&
    EXPLICIT_AMBIGUITY_NOTE_RE.test(params.solverA.ambiguity_notes)
  ) {
    return {
      passed: false,
      reason: `Solver A ambiguity notes indicate potential underspecification: ${params.solverA.ambiguity_notes}`,
    };
  }

  if (params.draft.question_type === 'numerical' && !params.draft.numerical_tolerance) {
    return {
      passed: false,
      reason: 'Numerical question lacks finite numerical_tolerance bounds',
    };
  }

  if (params.customCheck) {
    return params.customCheck({
      draft: params.draft,
      solverA: params.solverA,
      solverB: params.solverB,
    });
  }

  return {
    passed: true,
    reason:
      'Ambiguity check passed: declared constants, constraints, and Solver A first-principles derivation are well-posed.',
  };
}

/**
 * Stage 4 Assumption-First Dual Solvers + Symbolic Tie-Breaker Gate.
 *
 * - Runs two independent Gemini solver models blind (never leaking Stage 2 answer/solution).
 * - Wires solver Python scripts to the hardened Phase 2 SymPy REPL sandbox.
 * - Enforces the Anti-"Wrong Physics" Rule (assumptions, boundary conditions,
 *   conservation laws, and prose reasoning required before code).
 * - Routes unanimous match -> pass, Solver A + Stage 2 match -> Rank-Decider pass
 *   after ambiguity check, and dual disagreement or underspecification -> repair loop.
 */
function isRetryableSolverJsonFailure(error: unknown): boolean {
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

async function callSolverWithSingleJsonRetry<T>(
  fn: () => Promise<T>,
  costTracker?: QuestionCostTracker,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isRetryableSolverJsonFailure(err)) {
      throw err;
    }
    costTracker?.assertCanProceed();
    return fn();
  }
}

export async function runDualSolverGate(
  input: DualSolverGateInput,
): Promise<DualSolverGateOutput> {
  const providers =
    input.providers ??
    (() => {
      const created = createGeminiProviders(input.geminiOptions);
      return { solverA: created.solverA, solverB: created.solverB };
    })();

  const requireDistinct = input.requireDistinctSolverModels ?? true;
  if (requireDistinct && providers.solverA.model === providers.solverB.model) {
    throw new AntiWrongPhysicsError(
      `Dual-solver independence requires distinct Solver A and Solver B models (both configured as "${providers.solverA.model}")`,
      [
        {
          solverId: 'solver_a',
          code: 'invalid_solver_payload',
          message: `Duplicate solver model "${providers.solverA.model}"`,
        },
      ],
    );
  }

  const blindInput = buildBlindSolveInput(input.questionId, input.draft);

  const [solverARes, solverBRes] = await Promise.all([
    callSolverWithSingleJsonRetry(
      () =>
        providers.solverA.solveBlind(blindInput, {
          questionId: input.questionId,
          batchId: input.draft.batch_id ?? undefined,
          stage: 'stage4_solver_a',
          costTracker: input.costTracker,
        }),
      input.costTracker,
    ),
    callSolverWithSingleJsonRetry(
      () =>
        providers.solverB.solveBlind(blindInput, {
          questionId: input.questionId,
          batchId: input.draft.batch_id ?? undefined,
          stage: 'stage4_solver_b',
          costTracker: input.costTracker,
        }),
      input.costTracker,
    ),
  ]);

  const validatedA = validateAntiWrongPhysicsPayload(
    solverARes.data,
    'solver_a',
    input.draft.sub_branch,
    { requireBoundaryAndConservation: input.requireBoundaryAndConservation },
  );

  const validatedB = validateAntiWrongPhysicsPayload(
    solverBRes.data,
    'solver_b',
    input.draft.sub_branch,
    { requireBoundaryAndConservation: input.requireBoundaryAndConservation },
  );

  const shouldRunRepl = input.executePythonRepl ?? true;
  const executeSympy = input.runSympySandbox ?? runSympySandbox;

  const [replA, replB] = shouldRunRepl
    ? await Promise.all([
        runSolverInPythonRepl({
          payload: validatedA,
          draft: input.draft,
          executeSympy,
          sandboxOptions: input.sandboxOptions,
        }),
        runSolverInPythonRepl({
          payload: validatedB,
          draft: input.draft,
          executeSympy,
          sandboxOptions: input.sandboxOptions,
        }),
      ])
    : [
        { payload: validatedA, sandboxPassed: null },
        { payload: validatedB, sandboxPassed: null },
      ];

  const solverAOutput = replA.payload;
  const solverBOutput = replB.payload;

  const solverASandboxOk = replA.sandboxPassed !== false;
  const solverBSandboxOk = replB.sandboxPassed !== false;

  const solverAMatches =
    solverASandboxOk &&
    !solverAOutput.is_underspecified &&
    solverMatchesStage2Answer(input.draft, solverAOutput.final_answer);
  const solverBMatches =
    solverBSandboxOk &&
    !solverBOutput.is_underspecified &&
    solverMatchesStage2Answer(input.draft, solverBOutput.final_answer);

  let parsedGateResult: DualSolverGateResult;

  if (solverAOutput.is_underspecified || solverBOutput.is_underspecified) {
    const underspecifiedReasons = [
      solverAOutput.is_underspecified
        ? `Solver A flagged underspecified${solverAOutput.ambiguity_notes ? `: ${solverAOutput.ambiguity_notes}` : ''}`
        : null,
      solverBOutput.is_underspecified
        ? `Solver B flagged underspecified${solverBOutput.ambiguity_notes ? `: ${solverBOutput.ambiguity_notes}` : ''}`
        : null,
    ].filter((x): x is string => x !== null);

    parsedGateResult = DualSolverGateResultSchema.parse({
      passed: false,
      solver_a_model: providers.solverA.model,
      solver_b_model: providers.solverB.model,
      solver_a_output: solverAOutput,
      solver_b_output: solverBOutput,
      agreement_type: null,
      is_rank_decider: false,
      ambiguity_check_passed: false,
      route_to_repair: true,
      discrepancy_summary: underspecifiedReasons.join(' | '),
    });
  } else if (solverAMatches && solverBMatches) {
    parsedGateResult = DualSolverGateResultSchema.parse({
      passed: true,
      solver_a_model: providers.solverA.model,
      solver_b_model: providers.solverB.model,
      solver_a_output: solverAOutput,
      solver_b_output: solverBOutput,
      agreement_type: 'unanimous',
      is_rank_decider: false,
      ambiguity_check_passed: true,
      route_to_repair: false,
      discrepancy_summary: null,
    });
  } else if (solverAMatches && !solverBMatches) {
    const ambiguityVerdict = await runTiebreakAmbiguityCheck({
      draft: input.draft,
      solverA: solverAOutput,
      solverB: solverBOutput,
      customCheck: input.ambiguityCheck,
    });

    if (ambiguityVerdict.passed) {
      parsedGateResult = DualSolverGateResultSchema.parse({
        passed: true,
        solver_a_model: providers.solverA.model,
        solver_b_model: providers.solverB.model,
        solver_a_output: solverAOutput,
        solver_b_output: solverBOutput,
        agreement_type: 'symbolic_tiebreak',
        is_rank_decider: true,
        ambiguity_check_passed: true,
        route_to_repair: false,
        discrepancy_summary: `Rank-Decider symbolic tiebreak: Solver A (${providers.solverA.model}) matched Stage 2 answer while Solver B (${providers.solverB.model}) got tricked (${JSON.stringify(solverBOutput.final_answer)}).`,
      });
    } else {
      parsedGateResult = DualSolverGateResultSchema.parse({
        passed: false,
        solver_a_model: providers.solverA.model,
        solver_b_model: providers.solverB.model,
        solver_a_output: solverAOutput,
        solver_b_output: solverBOutput,
        agreement_type: null,
        is_rank_decider: false,
        ambiguity_check_passed: false,
        route_to_repair: true,
        discrepancy_summary:
          ambiguityVerdict.reason ??
          'Ambiguity check failed during Solver A vs Solver B symbolic tiebreak.',
      });
    }
  } else {
    const failureDetails = [
      !solverASandboxOk
        ? `Solver A Python REPL failed (${String(solverAOutput.sandbox_output?.error ?? 'execution error')})`
        : !solverAMatches
          ? `Solver A answered ${JSON.stringify(solverAOutput.final_answer)} != Stage 2 ${JSON.stringify(input.draft.correct_answer)}`
          : null,
      !solverBSandboxOk
        ? `Solver B Python REPL failed (${String(solverBOutput.sandbox_output?.error ?? 'execution error')})`
        : !solverBMatches
          ? `Solver B answered ${JSON.stringify(solverBOutput.final_answer)} != Stage 2 ${JSON.stringify(input.draft.correct_answer)}`
          : null,
    ].filter((x): x is string => x !== null);

    parsedGateResult = DualSolverGateResultSchema.parse({
      passed: false,
      solver_a_model: providers.solverA.model,
      solver_b_model: providers.solverB.model,
      solver_a_output: solverAOutput,
      solver_b_output: solverBOutput,
      agreement_type: null,
      is_rank_decider: false,
      ambiguity_check_passed: false,
      route_to_repair: true,
      discrepancy_summary:
        failureDetails.join(' | ') ||
        'Dual solvers disagreed with Stage 2 verified answer.',
    });
  }

  const gateLog = ValidationGateLogSchema.parse({
    question_id: input.questionId,
    gate_name: 'dual_solver',
    passed: parsedGateResult.passed,
    solver_a_assumptions: parsedGateResult.solver_a_output.assumptions,
    solver_b_assumptions: parsedGateResult.solver_b_output.assumptions,
    details: {
      solver_a_model: parsedGateResult.solver_a_model,
      solver_b_model: parsedGateResult.solver_b_model,
      agreement_type: parsedGateResult.agreement_type,
      is_rank_decider: parsedGateResult.is_rank_decider,
      ambiguity_check_passed: parsedGateResult.ambiguity_check_passed,
      route_to_repair: parsedGateResult.route_to_repair,
        solver_a_sandbox_passed: replA.sandboxPassed,
        solver_b_sandbox_passed: replB.sandboxPassed,
        discrepancy_summary: parsedGateResult.discrepancy_summary ?? null,
      },
    });

  if (input.gateLogWriter) {
    await input.gateLogWriter.writeGateLog(gateLog);
  }

  return {
    ...parsedGateResult,
    solver_a_sandbox_passed: replA.sandboxPassed,
    solver_b_sandbox_passed: replB.sandboxPassed,
    gateLog,
    llmCalls: [solverARes.meta, solverBRes.meta],
  };
}

export function assertDualSolverGatePassed(output: DualSolverGateOutput): void {
  if (!output.passed) {
    throw new DualSolverGateError(
      `Dual-solver gate failed: ${output.discrepancy_summary ?? 'routing to repair loop'}`,
      output,
    );
  }
}
