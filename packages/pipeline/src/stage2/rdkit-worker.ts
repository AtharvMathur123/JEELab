import {
  IdeationCompositionSchema,
  QuestionDraftSchema,
  SUB_BRANCH_TO_ROUTE,
  ValidationGateLogSchema,
  type IdeationComposition,
  type QuestionDraft,
  type ValidationGateLog,
} from '@jeelab/shared';
import {
  assertSandboxPassed,
  runRdkitSandbox,
  type QuestionType,
  type RdkitMoleculeEntry,
  type RdkitMoleculeSummary,
  type RdkitSandboxExecutionResult,
  type RdkitSandboxInput,
  type SandboxExecutionOptions,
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
import { normalizeDraftLatex } from '../stage4/structural-validator.js';

export const MAX_RDKIT_CIP_RECURSIVE_ITERATIONS = 100 as const;

export class RdkitVerificationError extends Error {
  readonly retryable = false as const;
  readonly route = 'rdkit' as const;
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
    this.name = 'RdkitVerificationError';
    this.failureStage = options.failureStage ?? 'rdkit_sandbox';
    this.errorType = options.errorType ?? 'RdkitVerificationError';
    this.traceback = options.traceback ?? null;
  }
}

export interface RdkitWorkerInput {
  composition: IdeationComposition;
  providers: Pick<PipelineProviders, 'generator'>;
  costTracker?: QuestionCostTracker;
  runRdkitSandbox?: typeof runRdkitSandbox;
  maxRecursiveIterations?: number;
  sandboxOptions?: SandboxExecutionOptions;
  recentPublishedStems?: readonly string[];
}

export interface RdkitWorkerResult {
  readonly route: 'rdkit';
  readonly usedPythonSandbox: true;
  readonly draft: QuestionDraft;
  readonly modelSpec: VerificationModelSpec;
  readonly sandboxOutput: Extract<RdkitSandboxExecutionResult, { ok: true }>;
  readonly gateLog: ValidationGateLog;
  readonly llmCalls: readonly LlmResponseMetadata[];
}

function validateCipCap(rawCap: number | undefined): number {
  const cap = rawCap ?? MAX_RDKIT_CIP_RECURSIVE_ITERATIONS;
  if (
    !Number.isInteger(cap) ||
    cap < 1 ||
    cap > MAX_RDKIT_CIP_RECURSIVE_ITERATIONS
  ) {
    throw new RdkitVerificationError(
      `RDKit AssignCIPLabels maxRecursiveIterations (${cap}) violates Section 5 Rule 3 cap [1, ${MAX_RDKIT_CIP_RECURSIVE_ITERATIONS}]`,
      { failureStage: 'stage2_rdkit_policy', errorType: 'CipRecursionCapError' },
    );
  }
  return cap;
}

function collectMoleculeSummaries(
  output: Extract<RdkitSandboxExecutionResult, { ok: true }>,
): RdkitMoleculeSummary[] {
  const list: RdkitMoleculeSummary[] = [];
  if (output.molecule) {
    list.push(output.molecule);
  }
  if (Array.isArray(output.molecules)) {
    list.push(...output.molecules);
  } else if (output.molecules && typeof output.molecules === 'object') {
    list.push(...Object.values(output.molecules));
  }
  if (Array.isArray(output.product_details)) {
    list.push(...output.product_details);
  }
  return list;
}

function collectRoleReactantsFromEntries(
  entries: Iterable<RdkitMoleculeEntry>,
): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string' && entry.role === 'reactant') {
      const smi = entry.smiles.trim();
      if (smi.length > 0) {
        out.push(smi);
      }
    }
  }
  return out;
}

/**
 * Extracts ONLY explicitly designated stem/reactant SMILES eligible for diagram
 * rendering (`stem_smiles`, or `molecules` entries tagged `role: 'reactant'`).
 * Un-annotated `smiles`, plain `molecules` strings, `options_smiles`, and
 * `role: 'product'` entries are NEVER eligible for diagram rendering.
 */
export function extractDesignatedStemSmiles(
  payload: VerificationModelSpec['rdkit_payload'],
): string[] {
  if (!payload) {
    return [];
  }
  if (payload.stem_smiles !== undefined) {
    return payload.stem_smiles
      .map((smi) => smi.trim())
      .filter((smi) => smi.length > 0);
  }
  if (!payload.molecules) {
    return [];
  }
  return Array.isArray(payload.molecules)
    ? collectRoleReactantsFromEntries(payload.molecules)
    : collectRoleReactantsFromEntries(Object.values(payload.molecules));
}

export function buildRdkitSandboxInputFromPayload(
  questionType: QuestionType,
  payload: NonNullable<VerificationModelSpec['rdkit_payload']>,
  cipCap: number = MAX_RDKIT_CIP_RECURSIVE_ITERATIONS,
): RdkitSandboxInput {
  if (
    Array.isArray(payload.steps) &&
    payload.steps.length === 0 &&
    (!payload.reaction_smarts || payload.reaction_smarts.trim().length === 0)
  ) {
    throw new RdkitVerificationError(
      'rdkit_payload.steps cannot be empty; provide at least 1 reaction step object or a non-empty reaction_smarts',
      { failureStage: 'stage2_code_model', errorType: 'ValidationError' },
    );
  }
  const designatedStem = extractDesignatedStemSmiles(payload);
  return {
    question_type: questionType,
    smiles: payload.smiles,
    stem_smiles: payload.stem_smiles,
    molecules: payload.molecules,
    reaction_smarts: payload.reaction_smarts,
    ...(payload.steps && payload.steps.length > 0 ? { steps: payload.steps } : {}),
    options_smiles: payload.options_smiles,
    correct_answer_smiles: payload.correct_answer_smiles,
    render_svg: Boolean(payload.render_svg) && designatedStem.length > 0,
    stem_only_svg: true,
    max_recursive_iterations: cipCap,
    strict_cip: true,
  };
}

/**
 * Resolves the SVG emitted for an organic-chemistry question draft.
 * Only designated `stem_smiles` / `role: 'reactant'` diagrams are accepted;
 * `reaction_svg` or un-designated product SVGs are rejected -> `null`.
 */
export function resolveStemOnlyRdkitDiagramSvg(
  rdkitPayload: VerificationModelSpec['rdkit_payload'] | undefined,
  rawSandboxResult: Pick<RdkitSandboxExecutionResult, 'ok'> & {
    diagram_svg?: string;
    reaction_svg?: string;
  },
): string | null {
  if (!rawSandboxResult.ok) {
    return null;
  }
  if (rdkitPayload) {
    const designatedStem = extractDesignatedStemSmiles(rdkitPayload);
    if (!rdkitPayload.render_svg || designatedStem.length === 0) {
      return null;
    }
  }
  return rawSandboxResult.diagram_svg ?? null;
}

function buildRdkitSandboxInput(
  modelSpec: VerificationModelSpec,
  cipCap: number,
): RdkitSandboxInput {
  const payload = modelSpec.rdkit_payload;
  if (payload) {
    return buildRdkitSandboxInputFromPayload(modelSpec.question_type, payload, cipCap);
  }

  return {
    script: modelSpec.verification_script,
    question_type: modelSpec.question_type,
    stem_only_svg: true,
    max_recursive_iterations: cipCap,
    strict_cip: true,
  };
}

export function assertRdkitSandboxResultValid(
  sandboxInput: RdkitSandboxInput,
  rawSandboxResult: Extract<RdkitSandboxExecutionResult, { ok: true }>,
  cipCap: number = MAX_RDKIT_CIP_RECURSIVE_ITERATIONS,
): void {
  assertSandboxPassed(rawSandboxResult);

  if (rawSandboxResult.cip_max_recursive_iterations > cipCap) {
    throw new RdkitVerificationError(
      `RDKit sandbox reported uncapped CIP iterations: ${rawSandboxResult.cip_max_recursive_iterations}`,
      { failureStage: 'stage2_rdkit_sandbox', errorType: 'CipRecursionCapError' },
    );
  }

  for (const molSummary of collectMoleculeSummaries(rawSandboxResult)) {
    if (molSummary.cip_cap_exceeded) {
      throw new RdkitVerificationError(
        `RDKit CIP assignment exceeded maxRecursiveIterations=${molSummary.max_recursive_iterations} on "${molSummary.canonical_smiles}"`,
        { failureStage: 'stage2_rdkit_sandbox', errorType: 'CipRecursionCapError' },
      );
    }
  }

  if (sandboxInput.options_smiles && rawSandboxResult.distractors_verified !== true) {
    throw new RdkitVerificationError(
      'RDKit sandbox did not verify canonical uniqueness of options_smiles',
      { failureStage: 'stage2_rdkit_sandbox', errorType: 'ValidationError' },
    );
  }
}

/**
 * Executes RDKit sandbox verification on an already-generated `VerificationModelSpec`
 * and wraps problem prose ONLY after sanitization, reaction smarts, and capped CIP pass.
 */
export async function executeRdkitModelVerificationAndWrapProse(params: {
  composition: IdeationComposition;
  modelSpec: VerificationModelSpec;
  modelMeta?: LlmResponseMetadata;
  providers: Pick<PipelineProviders, 'generator'>;
  costTracker?: QuestionCostTracker;
  runRdkitSandbox?: typeof runRdkitSandbox;
  maxRecursiveIterations?: number;
  sandboxOptions?: SandboxExecutionOptions;
}): Promise<RdkitWorkerResult> {
  const composition = IdeationCompositionSchema.parse(params.composition);
  const { modelSpec } = params;
  const cipCap = validateCipCap(params.maxRecursiveIterations);

  if (modelSpec.verification_route !== 'rdkit') {
    throw new RdkitVerificationError(
      `Generator returned incompatible verification_route "${modelSpec.verification_route}" for rdkitWorker`,
      { failureStage: 'stage2_code_model' },
    );
  }

  // Hardened RDKit Docker sandbox execution BEFORE prose wrapping
  const sandboxInput = buildRdkitSandboxInput(modelSpec, cipCap);
  const executeRdkit = params.runRdkitSandbox ?? runRdkitSandbox;
  const rawSandboxResult = await executeRdkit(sandboxInput, params.sandboxOptions);

  if (!rawSandboxResult.ok) {
    throw new RdkitVerificationError(
      `RDKit sandbox verification failed (${rawSandboxResult.error_type}): ${rawSandboxResult.error}`,
      {
        failureStage: 'stage2_rdkit_sandbox',
        errorType: rawSandboxResult.error_type,
        traceback: rawSandboxResult.traceback || rawSandboxResult.stderr,
      },
    );
  }

  assertRdkitSandboxResultValid(sandboxInput, rawSandboxResult, cipCap);

  const renderedSvg = resolveStemOnlyRdkitDiagramSvg(
    modelSpec.rdkit_payload,
    rawSandboxResult,
  );

  const rawSandboxRecord = rawSandboxResult as unknown as Record<string, unknown>;
  const verifiedOptionKeyMap = extractVerifiedOptionKeyMap({
    questionType: modelSpec.question_type,
    sandboxOutput: rawSandboxRecord,
    modelSpec,
  });
  const lockedLayout: TargetAnswerLayout | null = deriveTargetLayoutFromOptionKeyMap(
    modelSpec.question_type,
    verifiedOptionKeyMap,
  );
  if (isAllOptionsCorrectLayout(lockedLayout)) {
    throw new RdkitVerificationError(ALL_OPTIONS_CORRECT_MESSAGE, {
      failureStage: 'stage2_rdkit_sandbox',
      errorType: 'DistractorEquivalenceError',
    });
  }
  const answerLayout =
    lockedLayout ??
    rollTargetAnswerLayout({
      questionType: modelSpec.question_type,
      modelSpec,
    });

  // Prose wrapping ONLY after RDKit sanitization, reaction transforms, and CIP pass
  const proseRes = await params.providers.generator.wrapVerifiedProblemProse(
    {
      composition,
      modelSpec,
      sandboxOutput: rawSandboxRecord,
      diagramSvg: renderedSvg,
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
    ...(lockedLayout && verifiedOptionKeyMap?.correct_keys
      ? { correct_keys: verifiedOptionKeyMap.correct_keys }
      : {}),
    ...(lockedLayout && verifiedOptionKeyMap?.options
      ? { options: verifiedOptionKeyMap.options }
      : {}),
  };

  const draft = normalizeDraftLatex(
    QuestionDraftSchema.parse({
      ...proseRes.data,
      verification_output: mergedVerificationOutput,
      diagram_source: renderedSvg,
    }),
  );

  if (
    lockedLayout &&
    ((draft.question_type === 'single_choice' ||
      (draft.question_type === 'match_list' && typeof draft.correct_answer === 'string')) &&
    lockedLayout.targetCorrectKey
      ? draft.correct_answer !== lockedLayout.targetCorrectKey
      : draft.question_type === 'multi_correct' && lockedLayout.targetCorrectKeys
        ? (() => {
            const exp = [...lockedLayout.targetCorrectKeys].sort();
            const act = Array.isArray(draft.correct_answer)
              ? [...draft.correct_answer].map((k) => String(k).trim()).sort()
              : [];
            return exp.length !== act.length || !exp.every((k, i) => k === act[i]);
          })()
        : false)
  ) {
    throw new RdkitVerificationError(
      `Wrapped draft correct_answer (${JSON.stringify(draft.correct_answer)}) mismatches RDKit-verified keys (${JSON.stringify(verifiedOptionKeyMap?.correct_keys)})`,
      { failureStage: 'stage2_prose_consistency', errorType: 'ValidationError' },
    );
  }

  const paragraphMismatch = getParagraphCorrectAnswerMismatch(draft);
  if (paragraphMismatch) {
    throw new RdkitVerificationError(paragraphMismatch, {
      failureStage: 'stage2_prose_consistency',
      errorType: 'ValidationError',
    });
  }

  if (draft.verification_route !== 'rdkit') {
    throw new RdkitVerificationError(
      `Wrapped draft verification_route "${draft.verification_route}" does not match "rdkit"`,
      { failureStage: 'stage2_prose_consistency' },
    );
  }
  if (draft.sub_branch !== 'organic_chem' || draft.subject !== 'Chemistry') {
    throw new RdkitVerificationError(
      `Wrapped draft taxonomy (${draft.subject}/${draft.sub_branch}) must be Chemistry/organic_chem`,
      { failureStage: 'stage2_prose_consistency' },
    );
  }

  const gateLog = ValidationGateLogSchema.parse({
    question_id: composition.questionId,
    gate_name: 'subject_verifier',
    passed: true,
    solver_a_assumptions: null,
    solver_b_assumptions: null,
    details: {
      route: 'rdkit',
      sub_branch: composition.sub_branch,
      cip_max_recursive_iterations: rawSandboxResult.cip_max_recursive_iterations,
      distractors_verified: rawSandboxResult.distractors_verified ?? true,
      has_diagram_svg: Boolean(renderedSvg),
      container_name: rawSandboxResult.containerName,
      generator_model: params.modelMeta?.model ?? params.providers.generator.model,
    },
  });

  return {
    route: 'rdkit',
    usedPythonSandbox: true,
    draft,
    modelSpec,
    sandboxOutput: rawSandboxResult,
    gateLog,
    llmCalls: params.modelMeta ? [params.modelMeta, proseRes.meta] : [proseRes.meta],
  };
}

/**
 * Stage 2 Route B (`rdkitWorker`) for Organic Chemistry.
 * Executes `Chem.SanitizeMol`, `AllChem.ReactionFromSmarts`, and capped
 * `Chem.AssignCIPLabels(..., maxRecursiveIterations <= 100)` inside the hardened
 * RDKit Docker sandbox BEFORE wrapping problem prose.
 */
export async function runRdkitWorker(input: RdkitWorkerInput): Promise<RdkitWorkerResult> {
  const composition = IdeationCompositionSchema.parse(input.composition);
  if (
    SUB_BRANCH_TO_ROUTE[composition.sub_branch] !== 'rdkit' ||
    composition.verification_route !== 'rdkit'
  ) {
    throw new RdkitVerificationError(
      `rdkitWorker cannot handle sub_branch "${composition.sub_branch}" (route="${composition.verification_route}")`,
      { failureStage: 'stage2_route_guard', errorType: 'SubjectRoutingError' },
    );
  }

  validateCipCap(input.maxRecursiveIterations);

  // 1. Generate SMILES / reaction model specification BEFORE prose wrapping
  const modelRes = await input.providers.generator.generateVerificationModel(
    {
      composition,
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
  return executeRdkitModelVerificationAndWrapProse({
    composition,
    modelSpec: modelRes.data,
    modelMeta: modelRes.meta,
    providers: input.providers,
    costTracker: input.costTracker,
    runRdkitSandbox: input.runRdkitSandbox,
    maxRecursiveIterations: input.maxRecursiveIterations,
    sandboxOptions: input.sandboxOptions,
  });
}
