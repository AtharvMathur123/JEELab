import {
  QuestionDraftSchema,
  ValidationGateLogSchema,
  VlmConsistencyVerdictSchema,
  type QuestionDraft,
  type ValidationGateLog,
  type VlmConsistencyVerdict,
} from '@jeelab/shared';
import type { QuestionCostTracker } from '../llm/cost-tracker.js';
import type {
  GeneratorLlmProvider,
  LlmResponseMetadata,
  PipelineProviders,
  VerificationModelSpec,
} from '../llm/provider.js';
import type { SqlQueryable } from '../stage1/atomic-concept-sampler.js';
import {
  DiagramSynthesisError,
  assertCleanStandaloneSvg,
  requiresQuestionDiagram,
  synthesizeDiagram,
  type SynthesizeDiagramInput,
  type SynthesizeDiagramResult,
} from './diagram-synthesizer.js';

export const VLM_CRITIQUE_FAIL_CRITERIA = [
  'IMMEDIATE FAIL CRITERIA (set "passed": false and list the exact defect in "critique" and "issues"):',
  '(a) Angle arc inversion / exterior placement: fail immediately if ANY angle arc is drawn outside the wedge/prism or below the ground line (set "angles_and_geometry_match": false).',
  '(b) Jagged trajectory approximation: fail immediately if a parabolic/projectile trajectory is rendered as jagged straight line segments instead of a smooth parabola (set "angles_and_geometry_match": false).',
  '(c) Label rendering & overlap: fail immediately if ANY text label contains raw underscores ("_") or LaTeX syntax, or overlaps lines, arrows, dots, or geometry (set "labels_match": false and/or "has_visual_overlap": true).',
  '(d) Canvas clipping or title overlap: fail immediately if ANY label, tick, or title is clipped/cut off at the canvas border OR overlaps diagram geometry such as lenses or solenoids (set "has_visual_overlap": true).',
].join('\n');

export interface ValidationGateLogWriter {
  writeGateLog(log: ValidationGateLog): Promise<void>;
}

/**
 * Persists gate verification proofs to `public.validation_gate_logs` so
 * Phase 1 DB triggers (`enforce_question_state_machine()`) can verify them
 * before allowing transitions to `auto_validated` or `published`.
 */
export function createPostgresGateLogWriter(db: SqlQueryable): ValidationGateLogWriter {
  return {
    async writeGateLog(rawLog: ValidationGateLog) {
      const log = ValidationGateLogSchema.parse(rawLog);
      await db.query(
        `INSERT INTO public.validation_gate_logs (
          question_id,
          gate_name,
          passed,
          solver_a_assumptions,
          solver_b_assumptions,
          details
        ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          log.question_id,
          log.gate_name,
          log.passed,
          log.solver_a_assumptions ?? null,
          log.solver_b_assumptions ?? null,
          log.details ?? null,
        ],
      );
    },
  };
}

export function createInMemoryGateLogWriter(): ValidationGateLogWriter & {
  getLogs(): readonly ValidationGateLog[];
} {
  const logs: ValidationGateLog[] = [];
  return {
    async writeGateLog(rawLog: ValidationGateLog) {
      logs.push(ValidationGateLogSchema.parse(rawLog));
    },
    getLogs() {
      return [...logs];
    },
  };
}

export class VlmConsistencyGateError extends Error {
  readonly retryable = false as const;
  readonly gateResult: VlmGateResult;
  readonly diagramPrimitives?: Record<string, unknown> | null;

  constructor(
    message: string,
    gateResult: VlmGateResult,
    diagramPrimitives?: Record<string, unknown> | null,
  ) {
    super(message);
    this.name = 'VlmConsistencyGateError';
    this.gateResult = gateResult;
    this.diagramPrimitives = diagramPrimitives ?? null;
  }
}

export interface VlmGateInput {
  questionId: string;
  draft: Pick<
    QuestionDraft,
    'batch_id' | 'statement' | 'sub_branch' | 'options' | 'diagram_source' | 'diagram_url'
  >;
  diagramSvg?: string | null;
  providers: Pick<PipelineProviders, 'vlm'>;
  costTracker?: QuestionCostTracker;
  expectedLabels?: string[];
  stereocenters?: Record<string, string>;
  gateLogWriter?: ValidationGateLogWriter;
}

export interface VlmGateResult {
  readonly skipped: boolean;
  readonly passed: boolean;
  readonly vlmVerified: boolean;
  readonly routeToRepair: boolean;
  readonly verdict: VlmConsistencyVerdict | null;
  readonly gateLog: ValidationGateLog | null;
  readonly critique: string | null;
  readonly issues: readonly string[];
  readonly llmMeta: LlmResponseMetadata | null;
}

/**
 * Stage 3 VLM Consistency Gate.
 * Passes the rendered SVG diagram alongside the problem statement to the VLM
 * provider to verify labels, angles/geometry, circuit elements, and stereocenters
 * match the text without visual overlap, and logs the verdict (`gate_name = 'vlm'`)
 * to `validation_gate_logs`.
 */
export async function runVlmConsistencyGate(
  input: VlmGateInput,
): Promise<VlmGateResult> {
  const candidateSvg = (input.diagramSvg ?? input.draft.diagram_source ?? '').trim() || null;
  const hasDiagramUrl = Boolean(input.draft.diagram_url && input.draft.diagram_url.trim().length > 0);

  if (!candidateSvg && !hasDiagramUrl) {
    return {
      skipped: true,
      passed: true,
      vlmVerified: false,
      routeToRepair: false,
      verdict: null,
      gateLog: null,
      critique: null,
      issues: [],
      llmMeta: null,
    };
  }

  if (!candidateSvg && hasDiagramUrl) {
    const critique = 'diagram_url is present without verifiable inline SVG diagram markup';
    const verdict = VlmConsistencyVerdictSchema.parse({
      passed: false,
      labels_match: false,
      angles_and_geometry_match: false,
      stereocenters_match: false,
      has_visual_overlap: false,
      critique,
      issues: [critique],
    });
    const gateLog = ValidationGateLogSchema.parse({
      question_id: input.questionId,
      gate_name: 'vlm',
      passed: false,
      solver_a_assumptions: null,
      solver_b_assumptions: null,
      details: {
        reason: 'missing_inline_svg_for_diagram_url',
        critique,
        issues: verdict.issues,
      },
    });
    if (input.gateLogWriter) {
      await input.gateLogWriter.writeGateLog(gateLog);
    }
    return {
      skipped: false,
      passed: false,
      vlmVerified: false,
      routeToRepair: true,
      verdict,
      gateLog,
      critique,
      issues: verdict.issues,
      llmMeta: null,
    };
  }

  let validatedSvg: string;
  try {
    validatedSvg = assertCleanStandaloneSvg(candidateSvg!);
  } catch (err) {
    const msg =
      err instanceof DiagramSynthesisError
        ? err.message
        : 'Rendered diagram failed SVG security validation';
    const verdict = VlmConsistencyVerdictSchema.parse({
      passed: false,
      labels_match: false,
      angles_and_geometry_match: false,
      stereocenters_match: false,
      has_visual_overlap: false,
      critique: msg,
      issues: [msg],
    });
    const gateLog = ValidationGateLogSchema.parse({
      question_id: input.questionId,
      gate_name: 'vlm',
      passed: false,
      solver_a_assumptions: null,
      solver_b_assumptions: null,
      details: {
        reason: 'svg_security_validation_failed',
        critique: msg,
        issues: [msg],
      },
    });
    if (input.gateLogWriter) {
      await input.gateLogWriter.writeGateLog(gateLog);
    }
    return {
      skipped: false,
      passed: false,
      vlmVerified: false,
      routeToRepair: true,
      verdict,
      gateLog,
      critique: msg,
      issues: verdict.issues,
      llmMeta: null,
    };
  }

  const vlmRes = await input.providers.vlm.verifyDiagramConsistency(
    {
      questionId: input.questionId,
      statement: input.draft.statement,
      sub_branch: input.draft.sub_branch,
      options: input.draft.options,
      diagramSvg: validatedSvg,
      expectedLabels: input.expectedLabels,
      stereocenters: input.stereocenters,
    },
    {
      questionId: input.questionId,
      batchId: input.draft.batch_id ?? undefined,
      stage: 'stage3_vlm_consistency',
      costTracker: input.costTracker,
    },
  );

  const rawVerdict = VlmConsistencyVerdictSchema.parse(vlmRes.data);
  const overallPassed =
    rawVerdict.passed &&
    rawVerdict.labels_match &&
    rawVerdict.angles_and_geometry_match &&
    rawVerdict.stereocenters_match &&
    !rawVerdict.has_visual_overlap &&
    rawVerdict.leaks_answer !== true;

  const verdict: VlmConsistencyVerdict = VlmConsistencyVerdictSchema.parse({
    ...rawVerdict,
    passed: overallPassed,
  });

  const gateLog = ValidationGateLogSchema.parse({
    question_id: input.questionId,
    gate_name: 'vlm',
    passed: overallPassed,
    solver_a_assumptions: null,
    solver_b_assumptions: null,
    details: {
      model: vlmRes.meta.model,
      labels_match: verdict.labels_match,
      angles_and_geometry_match: verdict.angles_and_geometry_match,
      stereocenters_match: verdict.stereocenters_match,
      has_visual_overlap: verdict.has_visual_overlap,
      leaks_answer: verdict.leaks_answer ?? false,
      critique: verdict.critique,
      issues: verdict.issues,
      expected_labels: input.expectedLabels ?? [],
      stereocenters: input.stereocenters ?? {},
      tokens_used: vlmRes.meta.usage.totalTokens,
      estimated_cost_usd: vlmRes.meta.estimatedCostUsd,
    },
  });

  if (input.gateLogWriter) {
    await input.gateLogWriter.writeGateLog(gateLog);
  }

  return {
    skipped: false,
    passed: overallPassed,
    vlmVerified: overallPassed,
    routeToRepair: !overallPassed,
    verdict,
    gateLog,
    critique: verdict.critique,
    issues: verdict.issues,
    llmMeta: vlmRes.meta,
  };
}

export function assertVlmGatePassed(
  result: VlmGateResult,
  diagramPrimitives?: Record<string, unknown> | null,
): void {
  if (!result.passed) {
    throw new VlmConsistencyGateError(
      `VLM consistency gate failed: ${result.critique ?? 'diagram mismatch detected'}`,
      result,
      diagramPrimitives,
    );
  }
}

export interface Stage3RunInput {
  questionId: string;
  draft: QuestionDraft;
  providers: Pick<PipelineProviders, 'vlm'> & {
    generator?: Pick<GeneratorLlmProvider, 'synthesizeDiagramPrimitives'>;
  };
  requiresDiagram?: boolean;
  diagramPrimitives?: SynthesizeDiagramInput['diagramPrimitives'];
  rdkitSpec?: SynthesizeDiagramInput['rdkitSpec'];
  modelSpec?: VerificationModelSpec | null;
  allowFallbackTemplate?: boolean;
  expectedLabels?: string[];
  stereocenters?: Record<string, string>;
  costTracker?: QuestionCostTracker;
  gateLogWriter?: ValidationGateLogWriter;
  runSympySandbox?: SynthesizeDiagramInput['runSympySandbox'];
  runRdkitSandbox?: SynthesizeDiagramInput['runRdkitSandbox'];
}

export interface Stage3RunResult {
  readonly draft: QuestionDraft;
  readonly vlmVerified: boolean;
  readonly synthesis: SynthesizeDiagramResult;
  readonly vlmGate: VlmGateResult;
}

/**
 * Convenience Stage 3 orchestrator: synthesizes/validates the programmatic SVG
 * diagram (when applicable) and runs the VLM consistency gate + gate logging.
 */
export async function executeStage3DiagramAndVlm(
  input: Stage3RunInput,
): Promise<Stage3RunResult> {
  const requiresDiagram =
    input.requiresDiagram ??
    requiresQuestionDiagram({
      questionId: input.questionId,
      sub_branch: input.draft.sub_branch,
      chapter: input.draft.chapter,
      statement: input.draft.statement,
      modelingNotes: input.modelSpec?.modeling_notes ?? null,
      atomicConcepts: input.draft.atomic_concepts,
      apparatusOrObject: input.draft.apparatus_or_object,
    });

  const synthesis = await synthesizeDiagram({
    questionId: input.questionId,
    sub_branch: input.draft.sub_branch,
    requiresDiagram,
    diagramPrimitives: input.diagramPrimitives,
    rdkitSpec: input.rdkitSpec,
    existingDiagramSource: input.draft.diagram_source ?? null,
    draft: input.draft,
    modelSpec: input.modelSpec ?? null,
    synthesizeDiagramPrimitives: input.providers.generator?.synthesizeDiagramPrimitives
      ? (synthInput) =>
          input.providers.generator!.synthesizeDiagramPrimitives!(synthInput, {
            questionId: input.questionId,
            batchId: input.draft.batch_id ?? undefined,
            stage: 'stage3_diagram_synthesis',
            costTracker: input.costTracker,
          })
      : undefined,
    allowFallbackTemplate: input.allowFallbackTemplate,
    runSympySandbox: input.runSympySandbox,
    runRdkitSandbox: input.runRdkitSandbox,
  });

  const updatedDraft = QuestionDraftSchema.parse({
    ...input.draft,
    diagram_source: synthesis.diagramSvg ?? input.draft.diagram_source ?? null,
  });

  const vlmGate = await runVlmConsistencyGate({
    questionId: input.questionId,
    draft: updatedDraft,
    diagramSvg: synthesis.diagramSvg,
    providers: input.providers,
    costTracker: input.costTracker,
    expectedLabels: input.expectedLabels,
    stereocenters: input.stereocenters,
    gateLogWriter: input.gateLogWriter,
  });

  return {
    draft: updatedDraft,
    vlmVerified: vlmGate.vlmVerified,
    synthesis,
    vlmGate,
  };
}
