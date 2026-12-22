import { createHash } from 'node:crypto';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  FactCheckJudgeResultSchema,
  QuestionDraftSchema,
  SolutionConsistencyGateResultSchema,
  SolverAssumptionPayloadSchema,
  SyllabusQualityGateResultSchema,
  VlmConsistencyVerdictSchema,
  findBannedTopicMatches,
  type FactCheckJudgeResult,
  type IdeationComposition,
  type QuestionDraft,
  type SolutionConsistencyGateResult,
  type SolverAssumptionPayload,
  type SyllabusQualityGateResult,
  type VlmConsistencyVerdict,
} from '@jeelab/shared';
import {
  calculateTokenCostUsd,
  type LlmRole,
  type TokenUsage,
} from './cost-tracker.js';
import type {
  BlindSolveInput,
  DiagramPrimitivesPayload,
  EmbeddingProvider,
  EmbeddingResponse,
  GenerateModelInput,
  GenerateRagQuestionInput,
  GeneratorLlmProvider,
  InorganicFactCheckInput,
  JudgeLlmProvider,
  LlmCallContext,
  LlmResponse,
  PipelineProviders,
  QualitySyllabusJudgeInput,
  RepairDiagramPrimitivesInput,
  RepairDraftInput,
  RepairedDraftPayload,
  SolutionConsistencyInput,
  SolverLlmProvider,
  VerificationModelSpec,
  VlmLlmProvider,
  VlmVerifyInput,
  WrapProseInput,
} from './provider.js';

/**
 * Generates a deterministic, unit-normalized 1536-dimensional embedding vector
 * from input text for offline similarity-gate and pipeline tests.
 */
export function createDeterministicEmbedding(
  text: string,
  dimensions = EMBEDDING_DIMENSIONS,
): number[] {
  const vec = new Array<number>(dimensions);
  let normSq = 0;

  // Fill 8 floats per SHA-256 digest block deterministically.
  for (let i = 0; i < dimensions; i += 8) {
    const blockDigest = createHash('sha256')
      .update(`${text}::${i}`)
      .digest();
    for (let j = 0; j < 8 && i + j < dimensions; j += 1) {
      const signedInt = blockDigest.readInt32BE(j * 4);
      const val = signedInt / 2_147_483_648;
      vec[i + j] = val;
      normSq += val * val;
    }
  }

  const norm = Math.sqrt(normSq) || 1;
  return vec.map((v) => Number((v / norm).toFixed(8)));
}

function buildDefaultSympySpec(composition: IdeationComposition): VerificationModelSpec {
  const isNumerical = composition.question_type === 'numerical';
  if (isNumerical) {
    return {
      verification_route: 'sympy',
      question_type: 'numerical',
      sub_branch: composition.sub_branch,
      chapter: composition.chapter,
      verification_script: [
        'import sympy as sp',
        'g = sp.Integer(10)',
        'ans = sp.Rational(4, 1)',
        'assert ans > 0',
      ].join('\n'),
      declared_constants: { g: 10 },
      numerical_tolerance: { min: 3.99, max: 4.01 },
      expected_sanity_checks: ['ans > 0'],
      correct_answer_preview: 4,
      diagram_primitives: { kind: 'mechanics_incline', angleDeg: 30 },
      modeling_notes: 'Deterministic SymPy numerical model.',
    };
  }

  return {
    verification_route: 'sympy',
    question_type: composition.question_type,
    sub_branch: composition.sub_branch,
    chapter: composition.chapter,
    verification_script: [
      'import sympy as sp',
      'g = sp.Integer(10)',
      'A = sp.Rational(2, 3) * g',
      'B = g',
      'C = sp.Rational(1, 2) * g',
      'D = sp.Rational(1, 3) * g',
      'assert sp.simplify(B - A) != 0',
    ].join('\n'),
    declared_constants: { g: 10 },
    numerical_tolerance: null,
    expected_sanity_checks: ['A > 0'],
    correct_answer_preview: composition.question_type === 'multi_correct' ? ['A'] : 'A',
    options_preview: { A: '20/3', B: '10', C: '5', D: '10/3' },
    diagram_primitives: { kind: 'mechanics_incline', angleDeg: 30 },
    modeling_notes: 'Deterministic SymPy option model.',
  };
}

function buildDefaultRdkitSpec(composition: IdeationComposition): VerificationModelSpec {
  return {
    verification_route: 'rdkit',
    question_type:
      composition.question_type === 'numerical' ? 'single_choice' : composition.question_type,
    sub_branch: 'organic_chem',
    chapter: composition.chapter,
    verification_script: 'rdkit:CC(Cl)CC -> SN2_inversion',
    declared_constants: {},
    numerical_tolerance: null,
    expected_sanity_checks: ['SanitizeMol passed', 'AssignCIPLabels capped at 100'],
    correct_answer_preview: composition.question_type === 'multi_correct' ? ['A'] : 'A',
    rdkit_payload: {
      smiles: 'C[C@H](Cl)CC',
      stem_smiles: ['C[C@H](Cl)CC'],
      molecules: [
        { smiles: 'C[C@H](Cl)CC', role: 'reactant', label: 'Substrate' },
        { smiles: 'C[C@@H](I)CC', role: 'product', label: 'Major Product' },
      ],
      reaction_smarts: '[C:1][Cl:2]>>[C:1][I:2]',
      options_smiles: {
        A: 'C[C@@H](I)CC',
        B: 'C[C@H](I)CC',
        C: 'CC=CC',
        D: 'CCC(I)C',
      },
      correct_answer_smiles: 'C[C@@H](I)CC',
      render_svg: true,
    },
    modeling_notes: 'Deterministic RDKit Finkelstein SN2 inversion model.',
  };
}

function buildDefaultDraftFromComposition(
  composition: IdeationComposition,
  verificationScript = 'import sympy as sp\nassert True',
  verificationOutput: Record<string, unknown> = { status: 'passed' },
  diagramSvg?: string | null,
): QuestionDraft {
  const concepts = composition.selected_concepts.map((c) => c.concept_name);
  const baseSteps = [
    {
      step_number: 1,
      title: 'Identify governing principles',
      explanation: `Combine ${concepts.join(' and ')} under standard JEE Advanced assumptions.`,
    },
    {
      step_number: 2,
      title: 'Evaluate verified result',
      explanation: 'Solve symbolically and substitute declared constants.',
    },
  ];

  if (composition.question_type === 'numerical') {
    return QuestionDraftSchema.parse({
      batch_id: composition.batchId,
      statement: `For a ${composition.chapter} system (${concepts.join(', ')}), compute the dimensionless ratio with $g = 10\\text{ m/s}^2$.`,
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
      question_type: 'numerical',
      solution: 'Using the verified symbolic derivation yields 4.',
      solution_steps: baseSteps,
      declared_constants: { g: 10 },
      diagram_source: diagramSvg ?? null,
      verification_route: composition.verification_route,
      atomic_concepts: concepts,
      apparatus_or_object: composition.apparatus_or_object?.concept_name ?? null,
      blueprint_id: composition.blueprint.id,
      verification_script: verificationScript,
      verification_output: verificationOutput,
      distractors_verified: true,
      subject: composition.subject,
      sub_branch: composition.sub_branch,
      chapter: composition.chapter,
      difficulty: 'hard',
      estimated_solve_time: 180,
    });
  }

  if (composition.question_type === 'match_list') {
    return QuestionDraftSchema.parse({
      batch_id: composition.batchId,
      statement: `Match List I with List II for ${composition.chapter}.`,
      options: {
        list_i: [
          { key: 'P', text: concepts[0] ?? 'Condition P' },
          { key: 'Q', text: concepts[1] ?? 'Condition Q' },
        ],
        list_ii: [
          { key: '1', text: 'Outcome 1' },
          { key: '2', text: 'Outcome 2' },
        ],
        choices: [
          { key: 'A', text: 'P-1, Q-2' },
          { key: 'B', text: 'P-2, Q-1', misconception: 'Inverted pairing' },
        ],
      },
      correct_answer: 'A',
      question_type: 'match_list',
      solution: 'Matching conditions yields P-1, Q-2 (Option A).',
      solution_steps: baseSteps,
      declared_constants: {},
      diagram_source: diagramSvg ?? null,
      verification_route: composition.verification_route,
      atomic_concepts: concepts,
      apparatus_or_object: composition.apparatus_or_object?.concept_name ?? null,
      blueprint_id: composition.blueprint.id,
      verification_script: verificationScript,
      verification_output: verificationOutput,
      distractors_verified: true,
      subject: composition.subject,
      sub_branch: composition.sub_branch,
      chapter: composition.chapter,
      difficulty: 'hard',
      estimated_solve_time: 180,
    });
  }

  if (composition.question_type === 'paragraph') {
    return QuestionDraftSchema.parse({
      batch_id: composition.batchId,
      statement: `Paragraph on ${composition.chapter} combining ${concepts.join(', ')}.`,
      options: {
        stem: `Consider a system governed by ${concepts.join(' and ')} with $g = 10\\text{ m/s}^2$.`,
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Identify the conserved quantity.',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: 'Angular momentum' },
              { key: 'B', text: 'Kinetic energy only' },
            ],
          },
          {
            id: 'q2',
            prompt: 'Find the numerical value.',
            question_type: 'numerical',
            numerical_tolerance: { min: 3.99, max: 4.01 },
          },
        ],
      },
      correct_answer: { q1: 'A', q2: 4 },
      question_type: 'paragraph',
      solution: 'Sub-question 1 is A and sub-question 2 evaluates to 4.',
      solution_steps: baseSteps,
      declared_constants: { g: 10 },
      diagram_source: diagramSvg ?? null,
      verification_route: composition.verification_route,
      atomic_concepts: concepts,
      apparatus_or_object: composition.apparatus_or_object?.concept_name ?? null,
      blueprint_id: composition.blueprint.id,
      verification_script: verificationScript,
      verification_output: verificationOutput,
      distractors_verified: true,
      subject: composition.subject,
      sub_branch: composition.sub_branch,
      chapter: composition.chapter,
      difficulty: 'hard',
      estimated_solve_time: 240,
    });
  }

  const isMulti = composition.question_type === 'multi_correct';
  return QuestionDraftSchema.parse({
    batch_id: composition.batchId,
    statement: `Consider a ${composition.chapter} problem involving ${concepts.join(' and ')} ($g = 10\\text{ m/s}^2$).`,
    options: [
      { key: 'A', text: 'Verified exact expression $20/3$' },
      { key: 'B', text: 'Distractor $10$', misconception: 'Ignored rotational term' },
      { key: 'C', text: 'Distractor $5$', misconception: 'Used wrong factor of 2' },
      { key: 'D', text: 'Distractor $10/3$', misconception: 'Sign inversion in constraint' },
    ],
    correct_answer: isMulti ? ['A'] : 'A',
    question_type: composition.question_type,
    solution: 'Solving the verified system yields option A.',
    solution_steps: baseSteps,
    declared_constants: { g: 10 },
    diagram_source: diagramSvg ?? null,
    verification_route: composition.verification_route,
    atomic_concepts: concepts,
    apparatus_or_object: composition.apparatus_or_object?.concept_name ?? null,
    blueprint_id: composition.blueprint.id,
    verification_script: verificationScript,
    verification_output: verificationOutput,
    distractors_verified: true,
    subject: composition.subject,
    sub_branch: composition.sub_branch,
    chapter: composition.chapter,
    difficulty: 'hard',
    estimated_solve_time: 180,
  });
}

function defaultCorrectAnswerForBlindSolve(input: BlindSolveInput) {
  if (input.question_type === 'numerical') {
    if (input.numerical_tolerance) {
      return Number(
        ((input.numerical_tolerance.min + input.numerical_tolerance.max) / 2).toFixed(4),
      );
    }
    return 4;
  }
  if (input.question_type === 'multi_correct') {
    return ['A'];
  }
  if (input.question_type === 'paragraph' && input.options && 'sub_questions' in input.options) {
    return Object.fromEntries(
      input.options.sub_questions.map((sub) => [
        sub.id,
        sub.question_type === 'numerical'
          ? sub.numerical_tolerance
            ? (sub.numerical_tolerance.min + sub.numerical_tolerance.max) / 2
            : 4
          : sub.question_type === 'multi_correct'
            ? ['A']
            : 'A',
      ]),
    );
  }
  return 'A';
}

export interface MockProvidersOverrides {
  generatorModel?: string;
  solverAModel?: string;
  solverBModel?: string;
  vlmModel?: string;
  judgeModel?: string;
  usagePerCall?: TokenUsage;
  generateVerificationModel?: (
    input: GenerateModelInput,
    ctx?: LlmCallContext,
  ) => Promise<VerificationModelSpec> | VerificationModelSpec;
  wrapVerifiedProblemProse?: (
    input: WrapProseInput,
    ctx?: LlmCallContext,
  ) => Promise<QuestionDraft> | QuestionDraft;
  generateRagQuestion?: (
    input: GenerateRagQuestionInput,
    ctx?: LlmCallContext,
  ) => Promise<QuestionDraft> | QuestionDraft;
  repairDraft?: (
    input: RepairDraftInput,
    ctx?: LlmCallContext,
  ) => Promise<RepairedDraftPayload> | RepairedDraftPayload;
  repairDiagramPrimitives?: (
    input: RepairDiagramPrimitivesInput,
    ctx?: LlmCallContext,
  ) => Promise<DiagramPrimitivesPayload> | DiagramPrimitivesPayload;
  solveBlindA?: (
    input: BlindSolveInput,
    ctx?: LlmCallContext,
  ) => Promise<SolverAssumptionPayload> | SolverAssumptionPayload;
  solveBlindB?: (
    input: BlindSolveInput,
    ctx?: LlmCallContext,
  ) => Promise<SolverAssumptionPayload> | SolverAssumptionPayload;
  verifyDiagramConsistency?: (
    input: VlmVerifyInput,
    ctx?: LlmCallContext,
  ) => Promise<VlmConsistencyVerdict> | VlmConsistencyVerdict;
  evaluateQualityAndSyllabus?: (
    input: QualitySyllabusJudgeInput,
    ctx?: LlmCallContext,
  ) => Promise<SyllabusQualityGateResult> | SyllabusQualityGateResult;
  checkSolutionConsistency?: (
    input: SolutionConsistencyInput,
    ctx?: LlmCallContext,
  ) => Promise<SolutionConsistencyGateResult> | SolutionConsistencyGateResult;
  verifyInorganicFacts?: (
    input: InorganicFactCheckInput,
    ctx?: LlmCallContext,
  ) => Promise<FactCheckJudgeResult> | FactCheckJudgeResult;
  embedText?: (text: string, ctx?: LlmCallContext) => Promise<number[]> | number[];
}

function recordMockCall<T>(params: {
  model: string;
  role: LlmRole;
  stage: string;
  usage: TokenUsage;
  data: T;
  ctx?: LlmCallContext;
}): LlmResponse<T> {
  const estimatedCostUsd = calculateTokenCostUsd(params.model, params.usage);
  params.ctx?.costTracker?.recordUsage({
    model: params.model,
    role: params.role,
    stage: params.ctx.stage ?? params.stage,
    usage: params.usage,
    costUsd: estimatedCostUsd,
  });

  return {
    data: params.data,
    meta: {
      model: params.model,
      role: params.role,
      stage: params.ctx?.stage ?? params.stage,
      latencyMs: 1,
      usage: params.usage,
      estimatedCostUsd,
    },
  };
}

/**
 * Deterministic offline mock providers implementing the full `PipelineProviders`
 * contract with realistic token/USD cost accounting and schema validation.
 */
export function createMockProviders(
  overrides: MockProvidersOverrides = {},
): PipelineProviders {
  const generatorModel = overrides.generatorModel ?? 'gemini-2.5-pro';
  const solverAModel = overrides.solverAModel ?? 'gemini-2.5-pro';
  const solverBModel = overrides.solverBModel ?? 'gemini-2.5-flash';
  const vlmModel = overrides.vlmModel ?? 'gemini-2.5-flash';
  const judgeModel = overrides.judgeModel ?? 'gemini-2.5-pro';
  const defaultUsage: TokenUsage = overrides.usagePerCall ?? {
    inputTokens: 1_000,
    outputTokens: 500,
    totalTokens: 1_500,
  };

  const generator: GeneratorLlmProvider = {
    model: generatorModel,

    async generateVerificationModel(input, ctx) {
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
      const data = overrides.generateVerificationModel
        ? await overrides.generateVerificationModel(input, ctx)
        : input.composition.verification_route === 'rdkit'
          ? buildDefaultRdkitSpec(input.composition)
          : buildDefaultSympySpec(input.composition);
      return recordMockCall({
        model: generatorModel,
        role: 'generator',
        stage: 'stage2_code_model',
        usage: defaultUsage,
        data,
        ctx,
      });
    },

    async wrapVerifiedProblemProse(input, ctx) {
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
      const data = overrides.wrapVerifiedProblemProse
        ? QuestionDraftSchema.parse(await overrides.wrapVerifiedProblemProse(input, ctx))
        : buildDefaultDraftFromComposition(
            input.composition,
            input.modelSpec.verification_script,
            input.sandboxOutput,
            input.diagramSvg,
          );
      return recordMockCall({
        model: generatorModel,
        role: 'generator',
        stage: 'stage2_prose_wrap',
        usage: defaultUsage,
        data,
        ctx,
      });
    },

    async generateRagQuestion(input, ctx) {
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
      const chunkIds = input.composition.inorganic_chunks.map((c) => c.id);
      const data = overrides.generateRagQuestion
        ? QuestionDraftSchema.parse(await overrides.generateRagQuestion(input, ctx))
        : buildDefaultDraftFromComposition(
            input.composition,
            `rag:${chunkIds.join(',')}`,
            { grounded_chunks: chunkIds },
          );
      return recordMockCall({
        model: generatorModel,
        role: 'generator',
        stage: 'stage2_rag_synthesis',
        usage: defaultUsage,
        data,
        ctx,
      });
    },

    async repairDraft(input, ctx) {
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
      const data: RepairedDraftPayload = overrides.repairDraft
        ? await overrides.repairDraft(input, ctx)
        : {
            draft: input.previousDraft,
            repairSummary: `Repaired attempt ${input.attempt} for ${input.failureStage}`,
          };
      return recordMockCall({
        model: generatorModel,
        role: 'repair',
        stage: `stage4_repair_attempt_${input.attempt}`,
        usage: defaultUsage,
        data,
        ctx,
      });
    },

    ...(overrides.repairDiagramPrimitives || !overrides.repairDraft
      ? {
          async repairDiagramPrimitives(
            input: RepairDiagramPrimitivesInput,
            ctx?: LlmCallContext,
          ): Promise<LlmResponse<DiagramPrimitivesPayload>> {
            ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
            const data: DiagramPrimitivesPayload = overrides.repairDiagramPrimitives
              ? await overrides.repairDiagramPrimitives(input, ctx)
              : {
                  width: 520,
                  height: 340,
                  primitives: [
                    { type: 'rect', x: 180, y: 180, width: 60, height: 40, label: 'm' },
                    { type: 'text', x: 210, y: 155, text: 'g = 10 m/s²' },
                  ],
                };
            return recordMockCall({
              model: generatorModel,
              role: 'repair',
              stage: `stage4_repair_diagram_attempt_${input.attempt}`,
              usage: defaultUsage,
              data,
              ctx,
            });
          },
        }
      : {}),
  };

  function makeMockSolver(
    solverId: 'solver_a' | 'solver_b',
    model: string,
    overrideFn?: MockProvidersOverrides['solveBlindA'],
  ): SolverLlmProvider {
    return {
      solverId,
      model,
      async solveBlind(input, ctx) {
        ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
        const raw = overrideFn
          ? await overrideFn(input, ctx)
          : {
              solver_id: solverId,
              model,
              assumptions: [
                'System is isolated and non-relativistic mechanics apply',
                'All physical constants match declared values exactly',
              ],
              boundary_conditions: ['Initial state starts from rest unless stated'],
              conservation_laws: ['Conservation of energy / momentum / mass'],
              reasoning_before_code:
                'Establish free-body/governing equations and verify boundary limits before coding.',
              python_script: 'import sympy as sp\n# blind verification script',
              final_answer: defaultCorrectAnswerForBlindSolve(input),
              is_underspecified: false,
            };
        const data = SolverAssumptionPayloadSchema.parse(raw);
        return recordMockCall({
          model,
          role: solverId,
          stage: `stage4_${solverId}`,
          usage: defaultUsage,
          data,
          ctx,
        });
      },
    };
  }

  const solverA = makeMockSolver('solver_a', solverAModel, overrides.solveBlindA);
  const solverB = makeMockSolver('solver_b', solverBModel, overrides.solveBlindB);

  const vlm: VlmLlmProvider = {
    model: vlmModel,
    async verifyDiagramConsistency(input, ctx) {
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
      const raw = overrides.verifyDiagramConsistency
        ? await overrides.verifyDiagramConsistency(input, ctx)
        : {
            passed: true,
            labels_match: true,
            angles_and_geometry_match: true,
            stereocenters_match: true,
            has_visual_overlap: false,
            critique: 'Diagram labels, geometry, and stereocenters match problem text cleanly.',
            issues: [],
          };
      const data = VlmConsistencyVerdictSchema.parse(raw);
      return recordMockCall({
        model: vlmModel,
        role: 'vlm',
        stage: 'stage3_vlm_consistency',
        usage: defaultUsage,
        data,
        ctx,
      });
    },
  };

  const judge: JudgeLlmProvider = {
    model: judgeModel,
    async evaluateQualityAndSyllabus(input, ctx) {
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
      const bannedMatches = findBannedTopicMatches(
        `${input.draft.statement} ${input.draft.solution}`,
        input.draft.sub_branch,
      );
      const raw = overrides.evaluateQualityAndSyllabus
        ? await overrides.evaluateQualityAndSyllabus(input, ctx)
        : {
            quality_score: bannedMatches.length === 0 ? 8.5 : 2,
            syllabus_verified: bannedMatches.length === 0,
            detected_banned_topics: bannedMatches.map((m) => m.topic),
            multi_concept_depth_score: 8.5,
            distractor_quality_score: 8.5,
            linked_concepts: ['Concept one', 'Concept two'],
            is_pure_recall: false,
            gives_away_answer: false,
            passed: bannedMatches.length === 0,
            rationale:
              bannedMatches.length === 0
                ? 'Rigorous multi-concept JEE Advanced problem within current syllabus.'
                : `Detected banned topics: ${bannedMatches.map((m) => m.topic).join(', ')}`,
          };
      const data = SyllabusQualityGateResultSchema.parse(raw);
      return recordMockCall({
        model: judgeModel,
        role: 'judge',
        stage: 'stage4_syllabus_quality_gate',
        usage: defaultUsage,
        data,
        ctx,
      });
    },

    async checkSolutionConsistency(input, ctx) {
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
      const raw = overrides.checkSolutionConsistency
        ? await overrides.checkSolutionConsistency(input, ctx)
        : {
            passed: true,
            derivation_matches_answer: true,
            skipped_steps_detected: false,
            contradicts_verifier: false,
            rationale: 'Written solution steps coherently reach the verified correct_answer.',
          };
      const data = SolutionConsistencyGateResultSchema.parse(raw);
      return recordMockCall({
        model: judgeModel,
        role: 'judge',
        stage: 'stage4_solution_consistency',
        usage: defaultUsage,
        data,
        ctx,
      });
    },

    async verifyInorganicFacts(input, ctx) {
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
      const raw = overrides.verifyInorganicFacts
        ? await overrides.verifyInorganicFacts(input, ctx)
        : {
            passed: input.composition.inorganic_chunks.length >= 2,
            grounded_chunk_ids: input.composition.inorganic_chunks.map((c) => c.id),
            hallucinated_claims: [],
            rationale: 'Every factual claim traces directly to retrieved NCERT chunks.',
          };
      const data = FactCheckJudgeResultSchema.parse(raw);
      return recordMockCall({
        model: judgeModel,
        role: 'fact_checker',
        stage: 'stage2_rag_fact_check',
        usage: defaultUsage,
        data,
        ctx,
      });
    },
  };

  const embedder: EmbeddingProvider = {
    model: EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    async embedText(text, ctx): Promise<EmbeddingResponse> {
      ctx?.costTracker?.assertCanProceed(ctx.estimatedTokens ?? 0);
      const embedding = overrides.embedText
        ? await overrides.embedText(text, ctx)
        : createDeterministicEmbedding(text, EMBEDDING_DIMENSIONS);
      const embedUsage: TokenUsage = {
        inputTokens: Math.max(1, Math.ceil(text.length / 4)),
        outputTokens: 0,
        totalTokens: Math.max(1, Math.ceil(text.length / 4)),
      };
      const recorded = recordMockCall({
        model: EMBEDDING_MODEL,
        role: 'embedder',
        stage: 'stage4_embedding',
        usage: embedUsage,
        data: embedding,
        ctx,
      });

      return {
        embedding: recorded.data,
        model: EMBEDDING_MODEL,
        dimensions: EMBEDDING_DIMENSIONS,
        meta: recorded.meta,
      };
    },
  };

  return {
    generator,
    solverA,
    solverB,
    vlm,
    judge,
    embedder,
  };
}
