import type { SubBranch } from './syllabus.js';

/**
 * Core enums, question lifecycle state machine, routing map, and JEE Advanced
 * marking constants aligned with `supabase/migrations/0001_extensions_and_enums.sql`
 * and `0006_state_machine_and_quarantine_triggers.sql`.
 */

export const QUESTION_STATUSES = [
  'draft',
  'repairing',
  'auto_validated',
  'published',
  'quarantined',
  'fixed',
  'retired',
] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

export const QUESTION_TYPES = [
  'single_choice',
  'multi_correct',
  'numerical',
  'match_list',
  'paragraph',
] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

export const VERIFICATION_ROUTES = ['sympy', 'rdkit', 'rag'] as const;
export type VerificationRoute = (typeof VERIFICATION_ROUTES)[number];

export const SOLVER_AGREEMENT_TYPES = ['unanimous', 'symbolic_tiebreak'] as const;
export type SolverAgreementType = (typeof SOLVER_AGREEMENT_TYPES)[number];

export const FLAG_REASONS = [
  'wrong_answer',
  'diagram_error',
  'typo',
  'ambiguous',
] as const;
export type FlagReason = (typeof FLAG_REASONS)[number];

export const FLAG_STATUSES = [
  'open',
  'investigating',
  'confirmed',
  'dismissed',
  'resolved',
] as const;
export type FlagStatus = (typeof FLAG_STATUSES)[number];

export const ANSWER_MODES = ['practice', 'test_session'] as const;
export type AnswerMode = (typeof ANSWER_MODES)[number];

export const BATCH_STATUSES = ['running', 'completed', 'tripped', 'failed'] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];

export const DIFFICULTY_LEVELS = [
  'easy',
  'medium',
  'hard',
  'rank_decider',
] as const;
export type DifficultyLevel = (typeof DIFFICULTY_LEVELS)[number];

export const SUB_BRANCH_TO_ROUTE: Record<SubBranch, VerificationRoute> = {
  physics: 'sympy',
  math: 'sympy',
  physical_chem: 'sympy',
  organic_chem: 'rdkit',
  inorganic_chem: 'rag',
};

/**
 * Exact transition map enforced by Postgres trigger `enforce_question_state_machine()`.
 */
export const ALLOWED_QUESTION_STATUS_TRANSITIONS: Record<
  QuestionStatus,
  readonly QuestionStatus[]
> = {
  draft: ['repairing', 'auto_validated', 'retired'],
  repairing: ['repairing', 'auto_validated', 'retired'],
  auto_validated: ['published', 'retired'],
  published: ['quarantined', 'retired'],
  quarantined: ['fixed', 'published', 'retired'],
  fixed: ['auto_validated', 'published', 'retired'],
  retired: [],
};

export function canTransitionQuestionStatus(
  from: QuestionStatus,
  to: QuestionStatus,
): boolean {
  return ALLOWED_QUESTION_STATUS_TRANSITIONS[from].includes(to);
}

export function assertValidQuestionStatusTransition(
  from: QuestionStatus,
  to: QuestionStatus,
): void {
  if (!canTransitionQuestionStatus(from, to)) {
    throw new Error(`Illegal question status transition: ${from} -> ${to}`);
  }
}

export const REQUIRED_GATE_NAMES_FOR_PUBLISH = [
  'subject_verifier',
  'dual_solver',
  'pyq_similarity',
  'syllabus_check',
] as const;

export const PYQ_SIMILARITY_CEILING = 0.85 as const;
export const EMBEDDING_MODEL = 'gemini-embedding-001' as const;
export const EMBEDDING_DIMENSIONS = 1536 as const;
export const MAX_REPAIR_ATTEMPTS = 3 as const;
export const AUTO_QUARANTINE_FLAG_THRESHOLD = 2 as const;

export interface SingleChoiceMarkingRule {
  readonly fullMarks: number;
  readonly negativeMarks: number;
  readonly unattemptedMarks: number;
}

export interface MultiCorrectMarkingRule {
  readonly fullMarks: number;
  readonly partialPerCorrectOption: number;
  readonly negativeMarks: number;
  readonly unattemptedMarks: number;
}

export interface NumericalMarkingRule {
  readonly fullMarks: number;
  readonly negativeMarks: number;
  readonly unattemptedMarks: number;
}

export const JEE_MARKING_RULES = {
  single_choice: {
    fullMarks: 3,
    negativeMarks: -1,
    unattemptedMarks: 0,
  } satisfies SingleChoiceMarkingRule,
  multi_correct: {
    fullMarks: 4,
    partialPerCorrectOption: 1,
    negativeMarks: -2,
    unattemptedMarks: 0,
  } satisfies MultiCorrectMarkingRule,
  numerical: {
    fullMarks: 4,
    negativeMarks: 0,
    unattemptedMarks: 0,
  } satisfies NumericalMarkingRule,
  match_list: {
    fullMarks: 3,
    negativeMarks: -1,
    unattemptedMarks: 0,
  } satisfies SingleChoiceMarkingRule,
  paragraph: {
    fullMarks: 3,
    negativeMarks: -1,
    unattemptedMarks: 0,
  } satisfies SingleChoiceMarkingRule,
} as const;
