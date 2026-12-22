import { z } from 'zod';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  MAX_REPAIR_ATTEMPTS,
  PYQ_SIMILARITY_CEILING,
} from '../constants/state-machine.js';
import {
  CorrectAnswerSchema,
  SolverAgreementTypeSchema,
} from './question.js';

/**
 * Stage 3 & Stage 4 Adversarial Validation Schemas (AGENTS.md Sections 2, 4, 5).
 */

export const GATE_NAMES = [
  'subject_verifier',
  'vlm',
  'dual_solver',
  'structural',
  'pyq_similarity',
  'duplicate_similarity',
  'syllabus_check',
  'quality_gate',
  'solution_consistency',
] as const;

export const GateNameSchema = z.enum(GATE_NAMES);
export type GateName = z.infer<typeof GateNameSchema>;

/**
 * Anti-"Wrong Physics" Rule payload: solvers MUST explicitly list physical/math
 * assumptions, boundary conditions, and conservation laws BEFORE writing code.
 */
export const SolverAssumptionPayloadSchema = z.object({
  solver_id: z.enum(['solver_a', 'solver_b']),
  model: z.string().trim().min(1),
  assumptions: z
    .array(z.string().trim().min(1))
    .min(1, 'Anti-"Wrong Physics" Rule requires at least one explicit assumption'),
  boundary_conditions: z.array(z.string().trim().min(1)).default([]),
  conservation_laws: z.array(z.string().trim().min(1)).default([]),
  reasoning_before_code: z.string().trim().min(1),
  python_script: z.string().trim().min(1).nullable().optional(),
  sandbox_output: z.record(z.string(), z.unknown()).nullable().optional(),
  final_answer: CorrectAnswerSchema,
  is_underspecified: z.boolean().default(false),
  ambiguity_notes: z.string().trim().min(1).nullable().optional(),
});
export type SolverAssumptionPayload = z.infer<typeof SolverAssumptionPayloadSchema>;

export const DualSolverGateResultSchema = z.object({
  passed: z.boolean(),
  solver_a_model: z.string().trim().min(1),
  solver_b_model: z.string().trim().min(1),
  solver_a_output: SolverAssumptionPayloadSchema,
  solver_b_output: SolverAssumptionPayloadSchema,
  agreement_type: SolverAgreementTypeSchema.nullable(),
  is_rank_decider: z.boolean().default(false),
  ambiguity_check_passed: z.boolean(),
  route_to_repair: z.boolean(),
  discrepancy_summary: z.string().trim().min(1).nullable().optional(),
});
export type DualSolverGateResult = z.infer<typeof DualSolverGateResultSchema>;

export const VlmConsistencyVerdictSchema = z.object({
  passed: z.boolean(),
  labels_match: z.boolean(),
  angles_and_geometry_match: z.boolean(),
  stereocenters_match: z.boolean(),
  has_visual_overlap: z.boolean(),
  leaks_answer: z.boolean().optional(),
  critique: z.string().trim().min(1),
  issues: z.array(z.string().trim().min(1)).default([]),
});
export type VlmConsistencyVerdict = z.infer<typeof VlmConsistencyVerdictSchema>;

export const StructuralValidationResultSchema = z.object({
  passed: z.boolean(),
  latex_balanced: z.boolean(),
  schema_valid: z.boolean(),
  constants_explicit: z.boolean(),
  options_and_tolerance_complete: z.boolean(),
  diagram_clean: z.boolean(),
  errors: z.array(z.string().trim().min(1)).default([]),
});
export type StructuralValidationResult = z.infer<typeof StructuralValidationResultSchema>;

export const SimilarityGateResultSchema = z
  .object({
    embedding_model: z.literal(EMBEDDING_MODEL),
    dimensions: z.literal(EMBEDDING_DIMENSIONS),
    pyq_similarity_score: z.number().min(-1).max(1),
    duplicate_similarity_score: z.number().min(-1).max(1),
    nearest_published_question_id: z.uuid().nullable().optional(),
    passed: z.boolean(),
    rejection_reason: z.string().trim().min(1).nullable().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.passed && val.pyq_similarity_score > PYQ_SIMILARITY_CEILING) {
      ctx.addIssue({
        code: 'custom',
        path: ['passed'],
        message: `Similarity gate cannot pass when pyq_similarity_score (${val.pyq_similarity_score}) exceeds ${PYQ_SIMILARITY_CEILING}`,
      });
    }
  });
export type SimilarityGateResult = z.infer<typeof SimilarityGateResultSchema>;

export const SyllabusQualityGateResultSchema = z
  .object({
    quality_score: z.number().min(1).max(10),
    syllabus_verified: z.boolean(),
    detected_banned_topics: z.array(z.string().trim().min(1)).default([]),
    multi_concept_depth_score: z.number().min(1).max(10),
    distractor_quality_score: z.number().min(1).max(10),
    linked_concepts: z.array(z.string().trim().min(1)),
    is_pure_recall: z.boolean(),
    gives_away_answer: z.boolean(),
    passed: z.boolean(),
    rationale: z.string().trim().min(1),
  })
  .superRefine((val, ctx) => {
    if (val.passed && (!val.syllabus_verified || val.detected_banned_topics.length > 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['passed'],
        message: 'SyllabusQualityGateResult cannot pass when syllabus_verified=false or banned topics exist',
      });
    }
  });
export type SyllabusQualityGateResult = z.infer<typeof SyllabusQualityGateResultSchema>;

export const SolutionConsistencyGateResultSchema = z.object({
  passed: z.boolean(),
  derivation_matches_answer: z.boolean(),
  skipped_steps_detected: z.boolean(),
  contradicts_verifier: z.boolean(),
  rationale: z.string().trim().min(1),
});
export type SolutionConsistencyGateResult = z.infer<
  typeof SolutionConsistencyGateResultSchema
>;

export const FactCheckJudgeResultSchema = z.object({
  passed: z.boolean(),
  grounded_chunk_ids: z.array(z.uuid()).min(1),
  hallucinated_claims: z.array(z.string().trim().min(1)).default([]),
  rationale: z.string().trim().min(1),
});
export type FactCheckJudgeResult = z.infer<typeof FactCheckJudgeResultSchema>;

export const ValidationGateLogSchema = z.object({
  id: z.uuid().optional(),
  question_id: z.uuid(),
  gate_name: GateNameSchema,
  passed: z.boolean(),
  solver_a_assumptions: z.array(z.string().trim().min(1)).nullable().optional(),
  solver_b_assumptions: z.array(z.string().trim().min(1)).nullable().optional(),
  details: z.record(z.string(), z.unknown()).nullable().optional(),
  created_at: z.string().datetime({ offset: true }).optional(),
});
export type ValidationGateLog = z.infer<typeof ValidationGateLogSchema>;

export const ValidationDisagreementSchema = z.object({
  id: z.uuid().optional(),
  question_id: z.uuid(),
  batch_id: z.uuid().nullable().optional(),
  failure_stage: z.string().trim().min(1),
  repair_attempts: z.number().int().min(0).max(MAX_REPAIR_ATTEMPTS),
  total_tokens_used: z.number().int().nonnegative(),
  estimated_cost_usd: z.number().nonnegative(),
  traceback: z.string().nullable().optional(),
  solver_logs: z.record(z.string(), z.unknown()).nullable().optional(),
  created_at: z.string().datetime({ offset: true }).optional(),
});
export type ValidationDisagreement = z.infer<typeof ValidationDisagreementSchema>;
