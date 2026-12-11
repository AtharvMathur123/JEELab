import { randomUUID } from 'node:crypto';
import {
  CURRENT_SYLLABUS_YEAR,
  SUB_BRANCH_TO_ROUTE,
  SUB_BRANCH_TO_SUBJECT,
  type AtomicConcept,
  type IdeationComposition,
  type InorganicKnowledgeChunk,
  type PyqBlueprint,
  type QuestionDraft,
  type QuestionType,
  type SolverAssumptionPayload,
  type SubBranch,
} from '@jeelab/shared';
import {
  createDeterministicEmbedding,
  createMockProviders,
  type MockProvidersOverrides,
} from '../../src/llm/mock-providers.js';
import type { BlindSolveInput } from '../../src/llm/provider.js';

export function createMockAtomicConcept(
  overrides: Partial<AtomicConcept> = {},
): AtomicConcept {
  return {
    id: overrides.id ?? randomUUID(),
    sub_branch: overrides.sub_branch ?? 'physics',
    chapter: overrides.chapter ?? 'Rotational Motion',
    concept_name:
      overrides.concept_name ?? 'Conservation of Angular Momentum About Instantaneous Axis',
    concept_category: overrides.concept_category ?? 'law',
    syllabus_year: overrides.syllabus_year ?? CURRENT_SYLLABUS_YEAR,
    is_active: overrides.is_active ?? true,
  };
}

export function createMockBlueprint(
  overrides: Partial<PyqBlueprint> = {},
): PyqBlueprint {
  const subBranch = overrides.sub_branch ?? 'physics';
  return {
    id: overrides.id ?? randomUUID(),
    subject: overrides.subject ?? SUB_BRANCH_TO_SUBJECT[subBranch],
    sub_branch: subBranch,
    chapter: overrides.chapter ?? 'Rotational Motion',
    abstract_pattern:
      overrides.abstract_pattern ??
      'Couple two rigid-body constraints and eliminate internal reaction impulses via conserved generalized momentum.',
    usage_count: overrides.usage_count ?? 0,
  };
}

export function createMockInorganicChunks(
  chapter = 'Coordination Compounds',
): InorganicKnowledgeChunk[] {
  return [
    {
      id: randomUUID(),
      chapter,
      source: 'NCERT',
      fact_text:
        'In the spectrochemical series, CN- and CO are strong-field ligands whereas Cl- and I- are weak-field ligands.',
    },
    {
      id: randomUUID(),
      chapter,
      source: 'JD_Lee',
      fact_text:
        '[Ni(CN)4]2- is square planar (dsp2, diamagnetic) whereas [NiCl4]2- is tetrahedral (sp3, paramagnetic with 2 unpaired electrons).',
    },
  ];
}

export function createMockIdeationComposition(
  overrides: Partial<IdeationComposition> = {},
): IdeationComposition {
  const subBranch: SubBranch = overrides.sub_branch ?? 'physics';
  const chapter = overrides.chapter ?? 'Rotational Motion';
  const questionType: QuestionType = overrides.question_type ?? 'single_choice';

  const selectedConcepts = overrides.selected_concepts ?? [
    createMockAtomicConcept({ sub_branch: subBranch, chapter, concept_category: 'law' }),
    createMockAtomicConcept({
      sub_branch: subBranch,
      chapter,
      concept_category: 'law',
      concept_name: 'Pure Rolling Without Slipping Kinematic Constraint',
    }),
  ];

  const apparatusOrObject =
    overrides.apparatus_or_object !== undefined
      ? overrides.apparatus_or_object
      : subBranch === 'inorganic_chem'
        ? null
        : createMockAtomicConcept({
            sub_branch: subBranch,
            chapter,
            concept_category:
              subBranch === 'math'
                ? 'math_object'
                : subBranch === 'organic_chem'
                  ? 'scaffold'
                  : 'system',
            concept_name: 'Solid Cylinder on Moving Wedge',
          });

  return {
    batchId: overrides.batchId ?? randomUUID(),
    questionId: overrides.questionId ?? randomUUID(),
    subject: overrides.subject ?? SUB_BRANCH_TO_SUBJECT[subBranch],
    sub_branch: subBranch,
    chapter,
    question_type: questionType,
    verification_route: overrides.verification_route ?? SUB_BRANCH_TO_ROUTE[subBranch],
    syllabus_year: CURRENT_SYLLABUS_YEAR,
    selected_concepts: selectedConcepts,
    apparatus_or_object: apparatusOrObject,
    blueprint: overrides.blueprint ?? createMockBlueprint({ sub_branch: subBranch, chapter }),
    inorganic_chunks:
      overrides.inorganic_chunks ??
      (subBranch === 'inorganic_chem' ? createMockInorganicChunks(chapter) : []),
  };
}

export function createMockQuestionDraft(
  overrides: Partial<QuestionDraft> = {},
): QuestionDraft {
  const subBranch: SubBranch = overrides.sub_branch ?? 'physics';
  return {
    batch_id: overrides.batch_id ?? randomUUID(),
    statement:
      overrides.statement ??
      'A solid cylinder rolls without slipping down a movable smooth wedge. Take $g = 10\\text{ m/s}^2$.',
    options:
      overrides.options !== undefined
        ? overrides.options
        : [
            { key: 'A', text: '$2g/3 \\sin\\theta$' },
            { key: 'B', text: '$g\\sin\\theta$', misconception: 'Ignored rotational inertia' },
            { key: 'C', text: '$g/2 \\sin\\theta$', misconception: 'Used hollow cylinder inertia' },
            { key: 'D', text: '$g/3 \\sin\\theta$', misconception: 'Dropped factor of 2' },
          ],
    correct_answer: overrides.correct_answer ?? 'A',
    numerical_tolerance: overrides.numerical_tolerance ?? null,
    question_type: overrides.question_type ?? 'single_choice',
    solution:
      overrides.solution ??
      'Applying Newton second law, torque about CM, and pure rolling constraint gives $2g/3 \\sin\\theta$.',
    solution_steps: overrides.solution_steps ?? [
      {
        step_number: 1,
        title: 'Write equations of motion',
        explanation: 'Use translation and rotation about cylinder center of mass.',
      },
    ],
    declared_constants: overrides.declared_constants ?? { g: 10 },
    diagram_source: overrides.diagram_source ?? null,
    diagram_url: overrides.diagram_url ?? null,
    verification_route: overrides.verification_route ?? SUB_BRANCH_TO_ROUTE[subBranch],
    atomic_concepts: overrides.atomic_concepts ?? ['Pure Rolling Without Slipping'],
    apparatus_or_object: overrides.apparatus_or_object ?? 'Solid Cylinder on Wedge',
    blueprint_id: overrides.blueprint_id ?? randomUUID(),
    verification_script: overrides.verification_script ?? 'import sympy as sp\nassert True',
    verification_output: overrides.verification_output ?? { status: 'passed' },
    distractors_verified: overrides.distractors_verified ?? true,
    subject: overrides.subject ?? SUB_BRANCH_TO_SUBJECT[subBranch],
    sub_branch: subBranch,
    chapter: overrides.chapter ?? 'Rotational Motion',
    topic: overrides.topic ?? null,
    difficulty: overrides.difficulty ?? 'hard',
    estimated_solve_time: overrides.estimated_solve_time ?? 180,
  };
}

export function createMockBlindSolveInput(
  questionId: string = randomUUID(),
  draft: QuestionDraft = createMockQuestionDraft(),
): BlindSolveInput {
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

export function createMockSolverPayload(
  overrides: Partial<SolverAssumptionPayload> = {},
): SolverAssumptionPayload {
  return {
    solver_id: overrides.solver_id ?? 'solver_a',
    model: overrides.model ?? 'gemini-2.5-pro',
    assumptions: overrides.assumptions ?? ['Sufficient static friction for pure rolling'],
    boundary_conditions: overrides.boundary_conditions ?? ['Starts from rest at t=0'],
    conservation_laws: overrides.conservation_laws ?? ['Mechanical energy conservation'],
    reasoning_before_code:
      overrides.reasoning_before_code ?? 'Derive acceleration symbolically before running Python.',
    python_script: overrides.python_script ?? 'import sympy as sp\nprint("A")',
    sandbox_output: overrides.sandbox_output ?? null,
    final_answer: overrides.final_answer ?? 'A',
    is_underspecified: overrides.is_underspecified ?? false,
    ambiguity_notes: overrides.ambiguity_notes ?? null,
  };
}

export { createDeterministicEmbedding, createMockProviders };
export type { MockProvidersOverrides };
