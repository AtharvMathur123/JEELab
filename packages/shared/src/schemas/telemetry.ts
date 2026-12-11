import { z } from 'zod';
import {
  BATCH_STATUSES,
  MAX_REPAIR_ATTEMPTS,
} from '../constants/state-machine.js';
import { QuestionTypeSchema, SubBranchSchema } from './question.js';

/**
 * Batch telemetry, per-question cost budget, repair loop, and queue payload schemas.
 */

export const BatchStatusSchema = z.enum(BATCH_STATUSES);
export type BatchStatus = z.infer<typeof BatchStatusSchema>;

export const GenerationBatchSchema = z.object({
  id: z.uuid(),
  status: BatchStatusSchema,
  enqueued: z.number().int().nonnegative().default(0),
  generated: z.number().int().nonnegative().default(0),
  repaired: z.number().int().nonnegative().default(0),
  published: z.number().int().nonnegative().default(0),
  failed: z.number().int().nonnegative().default(0),
  total_cost_usd: z.number().nonnegative().default(0),
  max_cost_usd: z.number().nonnegative().default(10),
  max_failure_rate: z.number().min(0).max(1).default(0.5),
  circuit_breaker_tripped: z.boolean().default(false),
  tripped_reason: z.string().nullable().optional(),
  created_at: z.string().datetime({ offset: true }).optional(),
  completed_at: z.string().datetime({ offset: true }).nullable().optional(),
});
export type GenerationBatch = z.infer<typeof GenerationBatchSchema>;

export const QuestionCostBudgetSchema = z.object({
  questionId: z.uuid(),
  maxTokens: z.number().int().positive(),
  maxCostUsd: z.number().positive(),
  totalInputTokens: z.number().int().nonnegative().default(0),
  totalOutputTokens: z.number().int().nonnegative().default(0),
  totalTokensUsed: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative().default(0),
});
export type QuestionCostBudget = z.infer<typeof QuestionCostBudgetSchema>;

export const RepairAttemptLogSchema = z.object({
  iteration: z.number().int().min(1).max(MAX_REPAIR_ATTEMPTS),
  failure_stage: z.string().trim().min(1),
  feedback: z.string().trim().min(1),
  tokens_used: z.number().int().nonnegative(),
  cost_usd: z.number().nonnegative(),
  succeeded: z.boolean(),
});
export type RepairAttemptLog = z.infer<typeof RepairAttemptLogSchema>;

export const PIPELINE_QUEUE_STAGES = [
  'ideation',
  'generation',
  'verification',
  'diagram',
  'validation',
  'repair',
  'publish',
] as const;
export const PipelineQueueStageSchema = z.enum(PIPELINE_QUEUE_STAGES);
export type PipelineQueueStage = z.infer<typeof PipelineQueueStageSchema>;

export const PipelineJobPayloadSchema = z.object({
  batchId: z.uuid(),
  questionId: z.uuid(),
  stage: PipelineQueueStageSchema,
  sub_branch: SubBranchSchema,
  question_type: QuestionTypeSchema.optional(),
  chapter: z.string().trim().min(1).optional(),
  repairAttempt: z.number().int().min(0).max(MAX_REPAIR_ATTEMPTS).default(0),
  correlationId: z.string().trim().min(1).optional(),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type PipelineJobPayload = z.infer<typeof PipelineJobPayloadSchema>;
