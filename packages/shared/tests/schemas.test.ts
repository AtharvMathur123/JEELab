import { readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_QUESTION_STATUS_TRANSITIONS,
  AtomicConceptSchema,
  BANNED_OUT_OF_SYLLABUS_TOPICS,
  CURRENT_SYLLABUS_YEAR,
  DualSolverGateResultSchema,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  GenerationBatchSchema,
  IdeationCompositionSchema,
  JEE_MARKING_RULES,
  PYQ_SIMILARITY_CEILING,
  ParagraphOptionsSchema,
  PipelineJobPayloadSchema,
  PublicQuestionDetailSchema,
  QuestionCostBudgetSchema,
  QuestionDraftSchema,
  QuestionOptionItemSchema,
  QuestionRecordSchema,
  RepairAttemptLogSchema,
  SUB_BRANCH_TO_ROUTE,
  SimilarityGateResultSchema,
  SolverAssumptionPayloadSchema,
  SubmitAnswerRequestSchema,
  SyllabusQualityGateResultSchema,
  assertValidQuestionStatusTransition,
  canTransitionQuestionStatus,
  findBannedTopicMatches,
  isOutOfSyllabusTopic,
} from '../src/index.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '../../..');

function findForbiddenSrcTestsDirs(dir: string, acc: string[] = []): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.vitest') {
      continue;
    }
    const fullPath = join(dir, entry.name);
    const relPath = relative(REPO_ROOT, fullPath).replace(/\\/g, '/');
    if (relPath === 'src/tests' || relPath.endsWith('/src/tests')) {
      acc.push(relPath);
    }
    findForbiddenSrcTestsDirs(fullPath, acc);
  }
  return acc;
}

const VALID_UUID_1 = '10000001-0001-4000-8000-000000000001';
const VALID_UUID_2 = '10000001-0001-4000-8000-000000000002';
const VALID_UUID_3 = '10000001-0001-4000-8000-000000000003';
const VALID_UUID_4 = '20000001-0001-4000-8000-000000000001';

describe('Section 5 Rule 10 repository test-layout guard', () => {
  it('asserts zero src/tests/ directories exist anywhere in the repository', () => {
    const forbiddenDirs = findForbiddenSrcTestsDirs(REPO_ROOT);
    expect(forbiddenDirs).toEqual([]);
  });
});

describe('JEE Advanced syllabus constants and banned-topic guards', () => {
  it('locks CURRENT_SYLLABUS_YEAR to 2026 and defines explicit out-of-syllabus topics', () => {
    expect(CURRENT_SYLLABUS_YEAR).toBe(2026);
    const topicNames = BANNED_OUT_OF_SYLLABUS_TOPICS.map((t) => t.topic.toLowerCase());
    expect(topicNames.some((t) => t.includes('elliptic integrals'))).toBe(true);
    expect(topicNames.some((t) => t.includes('partial differential equations'))).toBe(true);
    expect(topicNames.some((t) => t.includes('transistors'))).toBe(true);
  });

  it('flags banned topics via token-bounded matching without false-positiving valid concepts', () => {
    expect(isOutOfSyllabusTopic('Evaluate using complete elliptic integral of first kind', 'math')).toBe(true);
    expect(isOutOfSyllabusTopic('Solve the heat equation PDE with separation of variables', 'math')).toBe(true);
    expect(isOutOfSyllabusTopic('Common-emitter BJT transistor amplifier gain', 'physics')).toBe(true);
    expect(findBannedTopicMatches('Apply Gauss law and pure rolling without slipping', 'physics')).toEqual([]);
    expect(isOutOfSyllabusTopic('Carnot reversible cycle and Gauss law', 'physics')).toBe(false);
  });
});

describe('Question lifecycle state machine & marking rules', () => {
  it('permits valid state-machine transitions and rejects illegal jumps', () => {
    expect(canTransitionQuestionStatus('draft', 'repairing')).toBe(true);
    expect(canTransitionQuestionStatus('repairing', 'repairing')).toBe(true);
    expect(canTransitionQuestionStatus('draft', 'auto_validated')).toBe(true);
    expect(canTransitionQuestionStatus('auto_validated', 'published')).toBe(true);
    expect(canTransitionQuestionStatus('published', 'quarantined')).toBe(true);
    expect(canTransitionQuestionStatus('quarantined', 'fixed')).toBe(true);
    expect(canTransitionQuestionStatus('fixed', 'published')).toBe(true);

    expect(canTransitionQuestionStatus('draft', 'published')).toBe(false);
    expect(canTransitionQuestionStatus('published', 'draft')).toBe(false);
    expect(canTransitionQuestionStatus('retired', 'published')).toBe(false);
    expect(ALLOWED_QUESTION_STATUS_TRANSITIONS.retired).toEqual([]);

    expect(() => assertValidQuestionStatusTransition('draft', 'published')).toThrow(
      /Illegal question status transition/,
    );
  });

  it('defines deterministic subject routing and JEE Advanced marking rules', () => {
    expect(SUB_BRANCH_TO_ROUTE).toEqual({
      physics: 'sympy',
      math: 'sympy',
      physical_chem: 'sympy',
      organic_chem: 'rdkit',
      inorganic_chem: 'rag',
    });
    expect(JEE_MARKING_RULES.multi_correct).toEqual({
      fullMarks: 4,
      partialPerCorrectOption: 1,
      negativeMarks: -2,
      unattemptedMarks: 0,
    });
    expect(PYQ_SIMILARITY_CEILING).toBe(0.78);
    expect(EMBEDDING_MODEL).toBe('gemini-embedding-001');
    expect(EMBEDDING_DIMENSIONS).toBe(1536);
  });
});

describe('Question Zod schemas across all 5 JEE Advanced formats', () => {
  const baseSteps = [
    {
      step_number: 1,
      title: 'Apply conservation law',
      explanation: 'Use conservation of angular momentum about contact point.',
      latex: 'L_i = L_f',
    },
  ];

  it('validates single_choice, multi_correct, numerical, match_list, and paragraph drafts', () => {
    const singleChoice = QuestionDraftSchema.parse({
      statement: 'A solid cylinder rolls without slipping down an incline. Take $g = 10\\text{ m/s}^2$.',
      question_type: 'single_choice',
      options: [
        { key: 'A', text: '$2g/3 \\sin\\theta$' },
        { key: 'B', text: '$g\\sin\\theta$', misconception: 'Ignored rotational inertia' },
        { key: 'C', text: '$g/2 \\sin\\theta$', misconception: 'Used hollow cylinder inertia' },
        { key: 'D', text: '$g/3 \\sin\\theta$', misconception: 'Forgot factor of 2' },
      ],
      correct_answer: 'A',
      solution: 'Torque balance yields $a = 2g\\sin\\theta/3$.',
      solution_steps: baseSteps,
      declared_constants: { g: 10 },
      verification_route: 'sympy',
      atomic_concepts: ['Pure Rolling Without Slipping Kinematic Constraint'],
      verification_script: 'import sympy as sp\nprint("ok")',
      verification_output: { status: 'passed' },
      distractors_verified: true,
      subject: 'Physics',
      sub_branch: 'physics',
      chapter: 'Rotational Motion',
    });
    expect(singleChoice.question_type).toBe('single_choice');

    const multiCorrect = QuestionDraftSchema.parse({
      statement: 'Which statements hold for $[\\text{Ni(CN)}_4]^{2-}$ and $[\\text{NiCl}_4]^{2-}$?',
      question_type: 'multi_correct',
      options: [
        { key: 'A', text: '$[\\text{Ni(CN)}_4]^{2-}$ is square planar and diamagnetic' },
        { key: 'B', text: '$[\\text{NiCl}_4]^{2-}$ is tetrahedral and paramagnetic' },
        { key: 'C', text: 'Both have zero unpaired electrons', misconception: 'Confused weak-field Cl-' },
        { key: 'D', text: 'Both are $sp^3$ hybridized', misconception: 'Ignored strong-field CN-' },
      ],
      correct_answer: ['A', 'B'],
      solution: 'Strong-field CN- pairs d8 electrons into dsp2; weak-field Cl- gives sp3.',
      solution_steps: baseSteps,
      verification_route: 'rag',
      atomic_concepts: ['Crystal Field Splitting'],
      verification_script: 'rag:30000001-0001-4000-8000-000000000006',
      verification_output: { grounded: true },
      distractors_verified: true,
      subject: 'Chemistry',
      sub_branch: 'inorganic_chem',
      chapter: 'Coordination Compounds',
    });
    expect(multiCorrect.correct_answer).toEqual(['A', 'B']);

    const numerical = QuestionDraftSchema.parse({
      statement: 'Compute $\\int_0^1 (3x^2 + 2) dx$.',
      question_type: 'numerical',
      options: null,
      correct_answer: 3,
      numerical_tolerance: { min: 2.99, max: 3.01 },
      solution: 'Antiderivative is $x^3 + 2x$, giving $1 + 2 = 3$.',
      solution_steps: baseSteps,
      verification_route: 'sympy',
      atomic_concepts: ['Newton-Leibniz Differentiation Under Variable Integral Limits'],
      verification_script: 'import sympy as sp\nassert sp.integrate(3*sp.Symbol("x")**2 + 2, ("x", 0, 1)) == 3',
      verification_output: { numeric: 3 },
      subject: 'Mathematics',
      sub_branch: 'math',
      chapter: 'Definite Integration',
    });
    expect(numerical.correct_answer).toBe(3);

    const matchList = QuestionDraftSchema.parse({
      statement: 'Match List I (reagent) with List II (stereochemical outcome).',
      question_type: 'match_list',
      options: {
        list_i: [
          { key: 'P', text: 'NaI in dry acetone' },
          { key: 'Q', text: 'OsO4 / NaHSO3' },
        ],
        list_ii: [
          { key: '1', text: 'SN2 inversion' },
          { key: '2', text: 'Syn dihydroxylation' },
        ],
        choices: [
          { key: 'A', text: 'P-1, Q-2' },
          { key: 'B', text: 'P-2, Q-1', misconception: 'Swapped SN2 and syn addition' },
        ],
      },
      correct_answer: 'A',
      solution: 'Finkelstein gives SN2 inversion; OsO4 gives syn diol.',
      solution_steps: baseSteps,
      verification_route: 'rdkit',
      atomic_concepts: ['Finkelstein SN2 Stereoinversion'],
      verification_script: 'rdkit:reaction_check',
      verification_output: { ok: true },
      distractors_verified: true,
      subject: 'Chemistry',
      sub_branch: 'organic_chem',
      chapter: 'Haloalkanes and Haloarenes',
    });
    expect(matchList.question_type).toBe('match_list');

    const paragraph = QuestionDraftSchema.parse({
      statement: 'Read the passage on an isothermal ideal gas piston.',
      question_type: 'paragraph',
      options: {
        stem: 'One mole of ideal gas expands isothermally at $300\\text{ K}$ ($R = 8.314$).',
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Sign of $\\Delta U$?',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: 'Zero' },
              { key: 'B', text: 'Positive' },
            ],
          },
          {
            id: 'q2',
            prompt: 'Ratio $W_{rev}/(RT)$ when $V_f = e V_i$?',
            question_type: 'numerical',
            numerical_tolerance: { min: 0.99, max: 1.01 },
          },
        ],
      },
      correct_answer: { q1: 'A', q2: 1 },
      solution: 'Internal energy of an ideal gas depends only on temperature.',
      solution_steps: baseSteps,
      declared_constants: { R: 8.314 },
      verification_route: 'sympy',
      atomic_concepts: ['First Law of Thermodynamics'],
      verification_script: 'import sympy as sp',
      verification_output: { ok: true },
      subject: 'Chemistry',
      sub_branch: 'physical_chem',
      chapter: 'Chemical Thermodynamics',
    });
    expect(paragraph.question_type).toBe('paragraph');
  });

  it('rejects invalid tolerances, mismatched subject/route, and out-of-range numerical answers', () => {
    expect(() =>
      QuestionDraftSchema.parse({
        statement: 'Bad numerical tolerance',
        question_type: 'numerical',
        options: null,
        correct_answer: 5,
        numerical_tolerance: { min: 6, max: 4 },
        solution: 's',
        solution_steps: baseSteps,
        verification_route: 'sympy',
        atomic_concepts: ['Test'],
        verification_script: 'pass',
        verification_output: {},
        subject: 'Physics',
        sub_branch: 'physics',
        chapter: 'Kinematics',
      }),
    ).toThrow();

    expect(() =>
      QuestionDraftSchema.parse({
        statement: 'Wrong route for organic chemistry',
        question_type: 'single_choice',
        options: [
          { key: 'A', text: '1' },
          { key: 'B', text: '2' },
        ],
        correct_answer: 'A',
        solution: 's',
        solution_steps: baseSteps,
        verification_route: 'sympy',
        atomic_concepts: ['Test'],
        verification_script: 'pass',
        verification_output: {},
        subject: 'Chemistry',
        sub_branch: 'organic_chem',
        chapter: 'Hydrocarbons',
      }),
    ).toThrow();
  });

  it('validates QuestionRecord embedding dimension 1536', () => {
    const validRecord = QuestionRecordSchema.parse({
      id: VALID_UUID_1,
      statement: 'Compute $x$.',
      question_type: 'numerical',
      options: null,
      correct_answer: 2,
      numerical_tolerance: { min: 1.99, max: 2.01 },
      solution: 'x = 2',
      solution_steps: baseSteps,
      verification_route: 'sympy',
      atomic_concepts: ['Algebra'],
      verification_script: 'print(2)',
      verification_output: { numeric: 2 },
      subject: 'Mathematics',
      sub_branch: 'math',
      chapter: 'Quadratic Equations',
      embedding: new Array(1536).fill(0),
    });
    expect(validRecord.embedding).toHaveLength(1536);
  });
});

describe('Ideation, validation, API DTO, and telemetry schemas', () => {
  it('enforces Rule 1 syllabus lock and disallows raw PYQ fields on IdeationCompositionSchema', () => {
    const c1 = AtomicConceptSchema.parse({
      id: VALID_UUID_1,
      sub_branch: 'physics',
      chapter: 'Rotational Motion',
      concept_name: 'Conservation of Angular Momentum',
      concept_category: 'law',
      syllabus_year: CURRENT_SYLLABUS_YEAR,
      is_active: true,
    });
    const c2 = AtomicConceptSchema.parse({
      id: VALID_UUID_2,
      sub_branch: 'physics',
      chapter: 'Rotational Motion',
      concept_name: 'Pure Rolling Without Slipping Kinematic Constraint',
      concept_category: 'law',
      syllabus_year: CURRENT_SYLLABUS_YEAR,
      is_active: true,
    });
    const obj = AtomicConceptSchema.parse({
      id: VALID_UUID_3,
      sub_branch: 'physics',
      chapter: 'Rotational Motion',
      concept_name: 'Solid Cylinder Rolling on a Free-Moving Inclined Wedge',
      concept_category: 'system',
      syllabus_year: CURRENT_SYLLABUS_YEAR,
      is_active: true,
    });

    const validComp = IdeationCompositionSchema.parse({
      batchId: VALID_UUID_4,
      questionId: VALID_UUID_1,
      subject: 'Physics',
      sub_branch: 'physics',
      chapter: 'Rotational Motion',
      question_type: 'numerical',
      verification_route: 'sympy',
      syllabus_year: CURRENT_SYLLABUS_YEAR,
      selected_concepts: [c1, c2],
      apparatus_or_object: obj,
      blueprint: {
        id: VALID_UUID_4,
        subject: 'Physics',
        sub_branch: 'physics',
        chapter: 'Rotational Motion',
        abstract_pattern: 'Couple rolling constraint with impulse elimination.',
        usage_count: 0,
      },
      inorganic_chunks: [],
    });
    expect(validComp.syllabus_year).toBe(2026);

    expect(() =>
      IdeationCompositionSchema.parse({
        ...validComp,
        raw_pyq_statement: 'Leaked PYQ text',
      }),
    ).toThrow();
  });

  it('enforces Anti-"Wrong Physics" assumptions, 0.78 PYQ ceiling, and syllabus check', () => {
    expect(() =>
      SolverAssumptionPayloadSchema.parse({
        solver_id: 'solver_a',
        model: 'gemini-2.5-pro',
        assumptions: [],
        reasoning_before_code: 'Solved directly.',
        final_answer: 'A',
      }),
    ).toThrow();

    const dualSolver = DualSolverGateResultSchema.parse({
      passed: true,
      solver_a_model: 'gemini-2.5-pro',
      solver_b_model: 'gemini-2.5-flash',
      solver_a_output: {
        solver_id: 'solver_a',
        model: 'gemini-2.5-pro',
        assumptions: ['Friction is sufficient for pure rolling'],
        boundary_conditions: ['v_cm(0) = 0'],
        conservation_laws: ['Mechanical energy conservation'],
        reasoning_before_code: 'List forces and torques before integrating.',
        final_answer: 'A',
      },
      solver_b_output: {
        solver_id: 'solver_b',
        model: 'gemini-2.5-flash',
        assumptions: ['Wedge moves on smooth horizontal floor'],
        boundary_conditions: ['Normal force stays positive'],
        conservation_laws: ['Horizontal linear momentum conservation'],
        reasoning_before_code: 'Apply Lagrangian/Newtonian constraint in inertial frame.',
        final_answer: 'A',
      },
      agreement_type: 'unanimous',
      is_rank_decider: false,
      ambiguity_check_passed: true,
      route_to_repair: false,
    });
    expect(dualSolver.agreement_type).toBe('unanimous');

    expect(() =>
      SimilarityGateResultSchema.parse({
        embedding_model: EMBEDDING_MODEL,
        dimensions: EMBEDDING_DIMENSIONS,
        pyq_similarity_score: 0.79,
        duplicate_similarity_score: 0.1,
        passed: true,
      }),
    ).toThrow();

    expect(() =>
      SyllabusQualityGateResultSchema.parse({
        quality_score: 8,
        syllabus_verified: false,
        detected_banned_topics: ['Elliptic integrals'],
        multi_concept_depth_score: 8,
        distractor_quality_score: 8,
        passed: true,
        rationale: 'Invalid override',
      }),
    ).toThrow();
  });

  it('validates BFF API DTOs and telemetry schemas', () => {
    const detail = PublicQuestionDetailSchema.parse({
      id: VALID_UUID_1,
      statement: 'Find acceleration.',
      question_type: 'single_choice',
      subject: 'Physics',
      sub_branch: 'physics',
      chapter: 'Laws of Motion',
      topic: null,
      difficulty: 'hard',
      estimated_solve_time: 180,
      has_diagram: false,
      status: 'published',
      created_at: '2026-01-01T00:00:00.000Z',
      options: [
        { key: 'A', text: '1' },
        { key: 'B', text: '2' },
      ],
      numerical_tolerance: null,
      diagram_source: null,
      diagram_url: null,
    });
    expect('correct_answer' in detail).toBe(false);
    expect('solution' in detail).toBe(false);

    expect(
      SubmitAnswerRequestSchema.parse({
        selected_answer: ['A', 'C'],
        time_spent_seconds: 95,
        mode: 'practice',
      }).mode,
    ).toBe('practice');

    expect(
      GenerationBatchSchema.parse({
        id: VALID_UUID_4,
        status: 'running',
        enqueued: 10,
        generated: 4,
        repaired: 1,
        published: 3,
        failed: 0,
        total_cost_usd: 0.125,
      }).circuit_breaker_tripped,
    ).toBe(false);

    expect(
      QuestionCostBudgetSchema.parse({
        questionId: VALID_UUID_1,
        maxTokens: 120_000,
        maxCostUsd: 0.5,
      }).totalTokensUsed,
    ).toBe(0);

    expect(
      RepairAttemptLogSchema.parse({
        iteration: 1,
        failure_stage: 'sympy_verifier',
        feedback: 'ZeroDivisionError at boundary',
        tokens_used: 1500,
        cost_usd: 0.004,
        succeeded: false,
      }).iteration,
    ).toBe(1);

    expect(
      PipelineJobPayloadSchema.parse({
        batchId: VALID_UUID_4,
        questionId: VALID_UUID_1,
        stage: 'ideation',
        sub_branch: 'physics',
      }).repairAttempt,
    ).toBe(0);
  });

  it('coerces null optional fields to undefined in QuestionOptionItemSchema, ParagraphOptionsSchema, MatchListOptionsSchema, and SolutionStepSchema', () => {
    const opt = QuestionOptionItemSchema.parse({
      key: 'A',
      text: 'Correct option',
      misconception: null,
    });
    expect(opt.misconception).toBeUndefined();

    const paragraphOpts = ParagraphOptionsSchema.parse({
      stem: 'A buffer solution is prepared with weak acid HA and NaA.',
      sub_questions: [
        {
          id: 'q1',
          prompt: 'Which statements hold?',
          question_type: 'multi_correct',
          options: [
            { key: 'A', text: 'pH resists dilution', misconception: null },
            { key: 'B', text: 'Buffer capacity peaks at pH = pKa', misconception: null },
          ],
          numerical_tolerance: null,
        },
        {
          id: 'q2',
          prompt: 'Find pH.',
          question_type: 'numerical',
          options: null,
          numerical_tolerance: { min: 4.7, max: 4.8 },
        },
      ],
    });
    expect(paragraphOpts.sub_questions[0]!.options![0]!.misconception).toBeUndefined();
    expect(paragraphOpts.sub_questions[0]!.numerical_tolerance).toBeUndefined();
    expect(paragraphOpts.sub_questions[1]!.options).toBeUndefined();

    const paragraphDraft = QuestionDraftSchema.parse({
      statement: 'Read the passage below.',
      question_type: 'paragraph',
      options: {
        stem: 'Gas expansion stem.',
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Select true statement.',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: 'True statement', misconception: null },
              { key: 'B', text: 'False statement', misconception: 'Sign error' },
            ],
            numerical_tolerance: null,
          },
          {
            id: 'q2',
            prompt: 'Compute ratio.',
            question_type: 'numerical',
            options: null,
            numerical_tolerance: { min: 0.99, max: 1.01 },
          },
        ],
      },
      correct_answer: { q1: 'A', q2: 1 },
      numerical_tolerance: null,
      solution: 'Step 1.',
      solution_steps: [
        {
          step_number: 1,
          title: 'Analyze',
          explanation: 'Reason directly.',
          latex: null,
        },
      ],
      declared_constants: {},
      verification_route: 'sympy',
      atomic_concepts: ['First Law of Thermodynamics'],
      verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
      verification_output: { status: 'passed' },
      distractors_verified: true,
      subject: 'Chemistry',
      sub_branch: 'physical_chem',
      chapter: 'Chemical Thermodynamics',
    });
    expect(paragraphDraft.solution_steps[0]!.latex).toBeUndefined();
    expect(paragraphDraft.question_type).toBe('paragraph');
    expect(paragraphDraft.options).toMatchObject({ sub_questions: [{ id: 'q1' }, { id: 'q2' }] });

    // ParagraphOptionsSchema must reject paragraph questions with fewer than 2 sub-questions
    expect(() =>
      ParagraphOptionsSchema.parse({
        stem: 'Single sub-question passage should fail.',
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Only one question',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: 'Opt A' },
              { key: 'B', text: 'Opt B' },
            ],
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      QuestionOptionItemSchema.parse({
        key: 'A',
        text: 'Invalid empty misconception',
        misconception: '',
      }),
    ).toThrow();
  });
});
