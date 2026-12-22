import {
  IdeationCompositionSchema,
  NumericalToleranceSchema,
  QuestionDraftSchema,
  SUB_BRANCH_TO_ROUTE,
  ValidationGateLogSchema,
  type IdeationComposition,
  type QuestionDraft,
  type ValidationGateLog,
} from '@jeelab/shared';
import {
  assertSandboxPassed,
  runSympySandbox,
  type SandboxExecutionOptions,
  type SympySandboxExecutionResult,
  type SympySandboxInput,
} from '@jeelab/sandbox-orchestrator';
import type { QuestionCostTracker } from '../llm/cost-tracker.js';
import {
  deriveTargetLayoutFromOptionKeyMap,
  extractVerifiedOptionKeyMap,
  getParagraphCorrectAnswerMismatch,
  ALL_OPTIONS_CORRECT_MESSAGE,
  isAllOptionsCorrectLayout,
  rollTargetAnswerLayout,
  type LlmResponseMetadata,
  type PipelineProviders,
  type TargetAnswerLayout,
  type VerificationModelSpec,
} from '../llm/provider.js';
import {
  isNonEmptyDiagramPrimitives,
  requiresQuestionDiagram,
} from '../stage3/diagram-synthesizer.js';
import { normalizeDraftLatex } from '../stage4/structural-validator.js';

export class SympyVerificationError extends Error {
  readonly retryable = false as const;
  readonly route = 'sympy' as const;
  readonly failureStage: string;
  readonly errorType: string;
  readonly traceback: string | null;

  constructor(
    message: string,
    options: {
      failureStage?: string;
      errorType?: string;
      traceback?: string | null;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SympyVerificationError';
    this.failureStage = options.failureStage ?? 'sympy_sandbox';
    this.errorType = options.errorType ?? 'SympyVerificationError';
    this.traceback = options.traceback ?? null;
  }
}

export interface SympyWorkerInput {
  composition: IdeationComposition;
  providers: Pick<PipelineProviders, 'generator'>;
  costTracker?: QuestionCostTracker;
  runSympySandbox?: typeof runSympySandbox;
  sandboxOptions?: SandboxExecutionOptions;
  recentPublishedStems?: readonly string[];
}

export interface SympyWorkerResult {
  readonly route: 'sympy';
  readonly usedPythonSandbox: true;
  readonly requiresDiagram?: boolean;
  readonly hasDiagramPrimitives?: boolean;
  readonly draft: QuestionDraft;
  readonly modelSpec: VerificationModelSpec;
  readonly sandboxOutput: Extract<SympySandboxExecutionResult, { ok: true }>;
  readonly gateLog: ValidationGateLog;
  readonly llmCalls: readonly LlmResponseMetadata[];
}

const CHOICE_QUESTION_TYPES = new Set(['single_choice', 'multi_correct', 'match_list']);

function extractSympyExprFromOptionItem(item: unknown): unknown {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return item;
  }
  const obj = item as Record<string, unknown>;
  if ('expr' in obj) {
    return 'symbols' in obj ? { expr: obj.expr, symbols: obj.symbols } : obj.expr;
  }
  if ('srepr' in obj) {
    return { srepr: obj.srepr };
  }
  if ('value' in obj) {
    return obj.value;
  }
  if ('text' in obj) {
    return obj.text;
  }
  return item;
}

function normalizeFlatOptionCollection(raw: unknown): Record<string, unknown> | null {
  if (Array.isArray(raw)) {
    const out: Record<string, unknown> = {};
    for (let idx = 0; idx < raw.length; idx += 1) {
      const item = raw[idx];
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        const keyCandidate = obj.key ?? obj.id ?? obj.label;
        const key =
          typeof keyCandidate === 'string' || typeof keyCandidate === 'number'
            ? String(keyCandidate).trim()
            : String(idx);
        out[key] = extractSympyExprFromOptionItem(obj);
      } else {
        out[String(idx)] = item;
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  if (raw && typeof raw === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
      out[key] = extractSympyExprFromOptionItem(val);
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  return null;
}

function scriptDefinesResultOptions(script: string): boolean {
  return /(?:['"]options['"]\s*:|RESULT\s*\[\s*['"]options['"]\s*\])/i.test(script);
}

function isLeftRightMap(value: unknown): value is { left: unknown; right: unknown } {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      'left' in value &&
      'right' in value,
  );
}

/**
 * Normalizes `modelSpec.options_preview` into the exact structure accepted by
 * `sandboxes/sympy/validators.py` (`_normalize_options` and `verify_distractors`),
 * converting `{ key, text }` arrays and `{ list_i, list_ii, choices }` shapes
 * and ensuring `null` is never passed for choice questions.
 */
export function normalizeSympyOptionsForSandbox(
  modelSpec: Pick<
    VerificationModelSpec,
    'question_type' | 'options_preview' | 'correct_answer_preview' | 'verification_script'
  >,
): unknown {
  const { question_type, options_preview, correct_answer_preview, verification_script } =
    modelSpec;

  if (question_type === 'numerical') {
    return undefined;
  }

  const hasScriptOptions = scriptDefinesResultOptions(verification_script);

  if (options_preview === undefined || options_preview === null) {
    if (CHOICE_QUESTION_TYPES.has(question_type) && !hasScriptOptions) {
      throw new SympyVerificationError(
        `SymPy ${question_type} requires non-null options in options_preview or RESULT["options"]`,
        { failureStage: 'stage2_code_model', errorType: 'DistractorEquivalenceError' },
      );
    }
    return undefined;
  }

  if (
    question_type === 'match_list' &&
    typeof options_preview === 'object' &&
    !Array.isArray(options_preview)
  ) {
    const obj = options_preview as Record<string, unknown>;

    if ('list_i' in obj && 'list_ii' in obj) {
      if (
        Array.isArray(obj.choices) &&
        obj.choices.length >= 2 &&
        typeof correct_answer_preview === 'string'
      ) {
        const flatChoices = normalizeFlatOptionCollection(obj.choices);
        if (flatChoices) {
          return flatChoices;
        }
      }

      const left = normalizeFlatOptionCollection(obj.list_i);
      const right = normalizeFlatOptionCollection(obj.list_ii);
      if (left && right) {
        // runner.py's _verify_matching_options_if_both calls _normalize_options on both
        // stdin and script options; omit stdin when script already provides RESULT["options"].
        return hasScriptOptions ? undefined : { left, right };
      }
    }

    if (isLeftRightMap(obj)) {
      const left = normalizeFlatOptionCollection(obj.left);
      const right = normalizeFlatOptionCollection(obj.right);
      if (left && right) {
        return hasScriptOptions ? undefined : { left, right };
      }
    }
  }

  if (
    question_type === 'paragraph' &&
    typeof options_preview === 'object' &&
    !Array.isArray(options_preview) &&
    'stem' in (options_preview as Record<string, unknown>) &&
    'sub_questions' in (options_preview as Record<string, unknown>)
  ) {
    const sqList = (options_preview as Record<string, unknown>).sub_questions;
    if (Array.isArray(sqList) && typeof correct_answer_preview === 'string') {
      const firstWithOptions = sqList.find(
        (sq) =>
          sq &&
          typeof sq === 'object' &&
          Array.isArray((sq as Record<string, unknown>).options),
      ) as Record<string, unknown> | undefined;
      if (firstWithOptions) {
        return normalizeFlatOptionCollection(firstWithOptions.options) ?? undefined;
      }
    }
    return undefined;
  }

  const normalized = normalizeFlatOptionCollection(options_preview);
  if (!normalized && CHOICE_QUESTION_TYPES.has(question_type) && !hasScriptOptions) {
    throw new SympyVerificationError(
      `SymPy ${question_type} options_preview cannot be empty when RESULT["options"] is absent`,
      { failureStage: 'stage2_code_model', errorType: 'DistractorEquivalenceError' },
    );
  }
  return normalized ?? undefined;
}

function isRenderableDiagramPrimitives(
  value: Record<string, unknown> | undefined,
): value is Record<string, unknown> {
  return isNonEmptyDiagramPrimitives(value);
}

function assertDeclaredConstantsPreserved(
  expected: Record<string, number>,
  actual: Record<string, number>,
): void {
  for (const [name, expectedVal] of Object.entries(expected)) {
    if (!(name in actual)) {
      throw new SympyVerificationError(
        `Wrapped draft omitted verified physical constant "${name}" from declared_constants`,
        { failureStage: 'stage2_prose_consistency', errorType: 'PhysicalConstantError' },
      );
    }
    const actualVal = actual[name]!;
    if (Math.abs(actualVal - expectedVal) > Math.max(1e-9, Math.abs(expectedVal) * 1e-6)) {
      throw new SympyVerificationError(
        `Wrapped draft mutated declared constant "${name}": expected ${expectedVal}, got ${actualVal}`,
        { failureStage: 'stage2_prose_consistency', errorType: 'PhysicalConstantError' },
      );
    }
  }
}

function assertVerifiedOptionKeysPreserved(
  questionType: QuestionDraft['question_type'],
  lockedLayout: TargetAnswerLayout | null,
  actualCorrectAnswer: QuestionDraft['correct_answer'],
): void {
  if (!lockedLayout) {
    return;
  }
  if (
    (questionType === 'single_choice' ||
      (questionType === 'match_list' && typeof actualCorrectAnswer === 'string')) &&
    lockedLayout.targetCorrectKey
  ) {
    if (actualCorrectAnswer !== lockedLayout.targetCorrectKey) {
      throw new SympyVerificationError(
        `Wrapped draft re-lettered correct_answer to "${String(actualCorrectAnswer)}" instead of SymPy-verified option key "${lockedLayout.targetCorrectKey}"`,
        { failureStage: 'stage2_prose_consistency', errorType: 'DistractorEquivalenceError' },
      );
    }
    return;
  }
  if (questionType === 'multi_correct' && lockedLayout.targetCorrectKeys) {
    const expectedSorted = [...lockedLayout.targetCorrectKeys].sort();
    const actualSorted = Array.isArray(actualCorrectAnswer)
      ? [...actualCorrectAnswer].map((k) => String(k).trim()).sort()
      : [];
    const same =
      expectedSorted.length === actualSorted.length &&
      expectedSorted.every((k, idx) => k === actualSorted[idx]);
    if (!same) {
      throw new SympyVerificationError(
        `Wrapped draft correct_answer (${JSON.stringify(actualCorrectAnswer)}) mismatches SymPy-verified correct_keys (${JSON.stringify(expectedSorted)})`,
        { failureStage: 'stage2_prose_consistency', errorType: 'DistractorEquivalenceError' },
      );
    }
    return;
  }
  if (questionType === 'paragraph' && lockedLayout.targetSubQuestionKeys) {
    const actualObj =
      actualCorrectAnswer &&
      typeof actualCorrectAnswer === 'object' &&
      !Array.isArray(actualCorrectAnswer)
        ? (actualCorrectAnswer as Record<string, unknown>)
        : null;
    for (const [subId, expectedKey] of Object.entries(lockedLayout.targetSubQuestionKeys)) {
      const actualKey = actualObj ? String(actualObj[subId] ?? '').trim() : '';
      if (actualKey !== expectedKey) {
        throw new SympyVerificationError(
          `Wrapped paragraph draft correct_answer[${JSON.stringify(subId)}] ("${actualKey}") mismatches SymPy-verified key "${expectedKey}"`,
          { failureStage: 'stage2_prose_consistency', errorType: 'DistractorEquivalenceError' },
        );
      }
    }
  }
}

/**
 * Executes SymPy sandbox verification on an already-generated `VerificationModelSpec`
 * and wraps problem prose ONLY after the sandbox passes with verified distractors,
 * constants, and numerical tolerances.
 */
export async function executeSympyModelVerificationAndWrapProse(params: {
  composition: IdeationComposition;
  modelSpec: VerificationModelSpec;
  modelMeta?: LlmResponseMetadata;
  providers: Pick<PipelineProviders, 'generator'>;
  costTracker?: QuestionCostTracker;
  runSympySandbox?: typeof runSympySandbox;
  sandboxOptions?: SandboxExecutionOptions;
}): Promise<SympyWorkerResult> {
  const composition = IdeationCompositionSchema.parse(params.composition);
  const { modelSpec } = params;

  if (modelSpec.verification_route !== 'sympy') {
    throw new SympyVerificationError(
      `Generator returned incompatible verification_route "${modelSpec.verification_route}" for sympyWorker`,
      { failureStage: 'stage2_code_model' },
    );
  }
  if (!modelSpec.verification_script || modelSpec.verification_script.trim().length === 0) {
    throw new SympyVerificationError('Generator returned empty SymPy verification_script', {
      failureStage: 'stage2_code_model',
    });
  }
  if (modelSpec.numerical_tolerance !== null) {
    NumericalToleranceSchema.parse(modelSpec.numerical_tolerance);
  }

  const normalizedOptions = normalizeSympyOptionsForSandbox(modelSpec);

  // Hardened SymPy Docker sandbox verification BEFORE prose wrapping
  const sandboxInput: SympySandboxInput = {
    script: modelSpec.verification_script,
    question_type: modelSpec.question_type,
    sub_branch: modelSpec.sub_branch,
    declared_constants: modelSpec.declared_constants,
    numerical_tolerance: modelSpec.numerical_tolerance,
    ...(normalizedOptions !== undefined ? { options: normalizedOptions } : {}),
    correct_answer: modelSpec.correct_answer_preview,
    expected_sanity_checks: modelSpec.expected_sanity_checks,
    ...(isRenderableDiagramPrimitives(modelSpec.diagram_primitives)
      ? { diagram_primitives: modelSpec.diagram_primitives }
      : {}),
  };

  const executeSympy = params.runSympySandbox ?? runSympySandbox;
  const rawSandboxResult = await executeSympy(sandboxInput, params.sandboxOptions);

  if (!rawSandboxResult.ok) {
    throw new SympyVerificationError(
      `SymPy sandbox verification failed (${rawSandboxResult.error_type}): ${rawSandboxResult.error}`,
      {
        failureStage: 'stage2_sympy_sandbox',
        errorType: rawSandboxResult.error_type,
        traceback: rawSandboxResult.traceback || rawSandboxResult.stderr,
      },
    );
  }

  assertSandboxPassed(rawSandboxResult);

  if (
    CHOICE_QUESTION_TYPES.has(modelSpec.question_type) &&
    rawSandboxResult.distractors_verified !== true
  ) {
    throw new SympyVerificationError(
      `SymPy sandbox did not verify distractor non-equivalence for ${modelSpec.question_type}`,
      { failureStage: 'stage2_sympy_sandbox', errorType: 'DistractorEquivalenceError' },
    );
  }

  if (rawSandboxResult.constants_verified === false) {
    throw new SympyVerificationError(
      'SymPy sandbox rejected undeclared or mismatched physical constants',
      { failureStage: 'stage2_sympy_sandbox', errorType: 'PhysicalConstantError' },
    );
  }

  if (modelSpec.question_type === 'numerical') {
    const tolCheck = NumericalToleranceSchema.safeParse(rawSandboxResult.numerical_tolerance);
    if (rawSandboxResult.tolerance_verified !== true || !tolCheck.success) {
      throw new SympyVerificationError(
        'SymPy sandbox must verify finite [min, max] numerical_tolerance for numerical questions',
        { failureStage: 'stage2_sympy_sandbox', errorType: 'ToleranceValidationError' },
      );
    }
  }

  if (rawSandboxResult.sanity_verified === false) {
    throw new SympyVerificationError('SymPy sandbox domain sanity checks failed', {
      failureStage: 'stage2_sympy_sandbox',
      errorType: 'SanityCheckError',
    });
  }

  const rawSandboxRecord = rawSandboxResult as unknown as Record<string, unknown>;
  const verifiedOptionKeyMap = extractVerifiedOptionKeyMap({
    questionType: modelSpec.question_type,
    sandboxOutput: rawSandboxRecord,
    modelSpec,
  });
  // Lock prose option letters 1-to-1 to SymPy-verified keys when available;
  // only roll a fresh layout when the sandbox output had no keyed options/answers.
  const lockedLayout = deriveTargetLayoutFromOptionKeyMap(
    modelSpec.question_type,
    verifiedOptionKeyMap,
  );
  if (isAllOptionsCorrectLayout(lockedLayout)) {
    throw new SympyVerificationError(ALL_OPTIONS_CORRECT_MESSAGE, {
      failureStage: 'stage2_sympy_sandbox',
      errorType: 'DistractorEquivalenceError',
    });
  }
  const answerLayout =
    lockedLayout ??
    rollTargetAnswerLayout({
      questionType: modelSpec.question_type,
      modelSpec,
    });

  const hasDiagramPrimitives = isRenderableDiagramPrimitives(modelSpec.diagram_primitives);
  const requiresDiagram = requiresQuestionDiagram({
    questionId: composition.questionId,
    sub_branch: composition.sub_branch,
    chapter: composition.chapter,
    composition,
    modelingNotes: modelSpec.modeling_notes,
  });

  // Prose wrapping ONLY after sandbox passes with verified distractors, constants & tolerance
  const proseRes = await params.providers.generator.wrapVerifiedProblemProse(
    {
      composition,
      modelSpec,
      sandboxOutput: rawSandboxRecord,
      diagramSvg: rawSandboxResult.diagram_svg ?? null,
      requiresDiagram,
      ...answerLayout,
    },
    {
      questionId: composition.questionId,
      batchId: composition.batchId,
      stage: 'stage2_prose_wrap',
      costTracker: params.costTracker,
    },
  );

  const mergedVerificationOutput: Record<string, unknown> = {
    ...(proseRes.data.verification_output ?? {}),
    ...(rawSandboxResult.options !== undefined ? { options: rawSandboxResult.options } : {}),
    ...(rawSandboxResult.correct_keys !== undefined
      ? { correct_keys: rawSandboxResult.correct_keys }
      : {}),
  };

  const draft = normalizeDraftLatex(
    QuestionDraftSchema.parse({
      ...proseRes.data,
      verification_output: mergedVerificationOutput,
      diagram_source: rawSandboxResult.diagram_svg ?? proseRes.data.diagram_source ?? null,
    }),
  );
  if (draft.verification_route !== 'sympy') {
    throw new SympyVerificationError(
      `Wrapped draft verification_route "${draft.verification_route}" does not match "sympy"`,
      { failureStage: 'stage2_prose_consistency' },
    );
  }
  if (draft.sub_branch !== composition.sub_branch || draft.subject !== composition.subject) {
    throw new SympyVerificationError(
      `Wrapped draft taxonomy (${draft.subject}/${draft.sub_branch}) mismatches ideation (${composition.subject}/${composition.sub_branch})`,
      { failureStage: 'stage2_prose_consistency' },
    );
  }

  const verifiedConstants = rawSandboxResult.declared_constants ?? modelSpec.declared_constants;
  assertDeclaredConstantsPreserved(verifiedConstants, draft.declared_constants);
  assertVerifiedOptionKeysPreserved(draft.question_type, lockedLayout, draft.correct_answer);
  const paragraphMismatch = getParagraphCorrectAnswerMismatch(draft);
  if (paragraphMismatch) {
    throw new SympyVerificationError(paragraphMismatch, {
      failureStage: 'stage2_prose_consistency',
      errorType: 'DistractorEquivalenceError',
    });
  }

  if (draft.question_type === 'numerical' && rawSandboxResult.numerical_tolerance) {
    const tol = rawSandboxResult.numerical_tolerance;
    if (
      !draft.numerical_tolerance ||
      Math.abs(draft.numerical_tolerance.min - tol.min) > 1e-9 ||
      Math.abs(draft.numerical_tolerance.max - tol.max) > 1e-9
    ) {
      throw new SympyVerificationError(
        'Wrapped numerical draft tolerance does not match SymPy-verified numerical_tolerance',
        { failureStage: 'stage2_prose_consistency', errorType: 'ToleranceValidationError' },
      );
    }
  }

  if (CHOICE_QUESTION_TYPES.has(draft.question_type) && draft.distractors_verified !== true) {
    throw new SympyVerificationError(
      'Wrapped draft must preserve distractors_verified=true after SymPy verification',
      { failureStage: 'stage2_prose_consistency', errorType: 'DistractorEquivalenceError' },
    );
  }

  const gateLog = ValidationGateLogSchema.parse({
    question_id: composition.questionId,
    gate_name: 'subject_verifier',
    passed: true,
    solver_a_assumptions: null,
    solver_b_assumptions: null,
    details: {
      route: 'sympy',
      sub_branch: composition.sub_branch,
      distractors_verified: rawSandboxResult.distractors_verified ?? true,
      constants_verified: rawSandboxResult.constants_verified ?? true,
      tolerance_verified: rawSandboxResult.tolerance_verified ?? true,
      sanity_verified: rawSandboxResult.sanity_verified ?? true,
      container_name: rawSandboxResult.containerName,
      requires_diagram: requiresDiagram,
      has_diagram_primitives: hasDiagramPrimitives,
      generator_model: params.modelMeta?.model ?? params.providers.generator.model,
    },
  });

  return {
    route: 'sympy',
    usedPythonSandbox: true,
    requiresDiagram,
    hasDiagramPrimitives,
    draft,
    modelSpec,
    sandboxOutput: rawSandboxResult,
    gateLog,
    llmCalls: params.modelMeta ? [params.modelMeta, proseRes.meta] : [proseRes.meta],
  };
}

/**
 * Stage 2 Route A (`sympyWorker`) for Physics, Mathematics, and Physical Chemistry.
 * Enforces Section 5 Rules 2 & 4: executes the code-first SymPy script inside the
 * hardened Docker sandbox BEFORE calling prose wrapping, failing hard on any error,
 * equivalent distractors, missing physical constants, or invalid tolerance bounds.
 */
export async function runSympyWorker(input: SympyWorkerInput): Promise<SympyWorkerResult> {
  const composition = IdeationCompositionSchema.parse(input.composition);
  if (
    SUB_BRANCH_TO_ROUTE[composition.sub_branch] !== 'sympy' ||
    composition.verification_route !== 'sympy'
  ) {
    throw new SympyVerificationError(
      `sympyWorker cannot handle sub_branch "${composition.sub_branch}" (route="${composition.verification_route}")`,
      { failureStage: 'stage2_route_guard', errorType: 'SubjectRoutingError' },
    );
  }

  const requiresDiagram = requiresQuestionDiagram({
    questionId: composition.questionId,
    sub_branch: composition.sub_branch,
    chapter: composition.chapter,
    composition,
  });

  // 1. Code-first modeling (NO prose written yet)
  const modelRes = await input.providers.generator.generateVerificationModel(
    {
      composition,
      requiresDiagram,
      ...(input.recentPublishedStems && input.recentPublishedStems.length > 0
        ? { recentPublishedStems: input.recentPublishedStems }
        : {}),
    },
    {
      questionId: composition.questionId,
      batchId: composition.batchId,
      stage: 'stage2_code_model',
      costTracker: input.costTracker,
    },
  );

  // 2 & 3. Sandbox verification + prose wrapping
  return executeSympyModelVerificationAndWrapProse({
    composition,
    modelSpec: modelRes.data,
    modelMeta: modelRes.meta,
    providers: input.providers,
    costTracker: input.costTracker,
    runSympySandbox: input.runSympySandbox,
    sandboxOptions: input.sandboxOptions,
  });
}
