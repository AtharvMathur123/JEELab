import { z } from 'zod';
import {
  ANSWER_MODES,
  FLAG_REASONS,
  FLAG_STATUSES,
  QUESTION_STATUSES,
} from '../constants/state-machine.js';
import {
  CorrectAnswerSchema,
  DifficultyLevelSchema,
  NumericalToleranceSchema,
  QuestionOptionsSchema,
  QuestionTypeSchema,
  SolutionStepSchema,
  SubBranchSchema,
  SubjectSchema,
} from './question.js';

/**
 * Backend-for-Frontend (BFF) HTTP API DTO schemas (Phase 4 & Phase 5).
 */

export const FlagReasonSchema = z.enum(FLAG_REASONS);
export const FlagStatusSchema = z.enum(FLAG_STATUSES);
export const AnswerModeSchema = z.enum(ANSWER_MODES);

export const SignupRequestSchema = z.object({
  email: z.email(),
  password: z.string().min(8).max(128),
  display_name: z.string().trim().min(1).max(80).optional(),
});
export type SignupRequest = z.infer<typeof SignupRequestSchema>;

export const LoginRequestSchema = z.object({
  email: z.email(),
  password: z.string().min(1).max(128),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const OAuthRequestSchema = z.object({
  provider: z.enum(['google', 'github']),
  oauth_subject: z.string().trim().min(1),
  email: z.email(),
  display_name: z.string().trim().min(1).max(80).optional(),
});
export type OAuthRequest = z.infer<typeof OAuthRequestSchema>;

export const AuthUserSchema = z.object({
  id: z.uuid(),
  email: z.email(),
  display_name: z.string().nullable(),
  created_at: z.string(),
});
export type AuthUser = z.infer<typeof AuthUserSchema>;

export const AuthSessionResponseSchema = z.object({
  user: AuthUserSchema,
});
export type AuthSessionResponse = z.infer<typeof AuthSessionResponseSchema>;

export const QuestionListQuerySchema = z.object({
  q: z.string().trim().min(1).optional(),
  subject: SubjectSchema.optional(),
  sub_branch: SubBranchSchema.optional(),
  chapter: z.string().trim().min(1).optional(),
  difficulty: DifficultyLevelSchema.optional(),
  question_type: QuestionTypeSchema.optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type QuestionListQuery = z.infer<typeof QuestionListQuerySchema>;

export const PublicQuestionSummarySchema = z.object({
  id: z.uuid(),
  statement: z.string().min(1),
  question_type: QuestionTypeSchema,
  subject: SubjectSchema,
  sub_branch: SubBranchSchema,
  chapter: z.string().min(1),
  topic: z.string().nullable(),
  difficulty: DifficultyLevelSchema.nullable(),
  estimated_solve_time: z.number().int().nonnegative().nullable(),
  has_diagram: z.boolean(),
  status: z.literal('published'),
  created_at: z.string(),
});
export type PublicQuestionSummary = z.infer<typeof PublicQuestionSummarySchema>;

export const PublicQuestionDetailSchema = PublicQuestionSummarySchema.extend({
  options: QuestionOptionsSchema,
  numerical_tolerance: NumericalToleranceSchema.nullable(),
  diagram_source: z.string().nullable(),
  diagram_url: z.string().nullable(),
});
export type PublicQuestionDetail = z.infer<typeof PublicQuestionDetailSchema>;

export const PaginatedQuestionsResponseSchema = z.object({
  items: z.array(PublicQuestionSummarySchema),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
  total: z.number().int().nonnegative(),
});
export type PaginatedQuestionsResponse = z.infer<typeof PaginatedQuestionsResponseSchema>;

export const QuestionSolutionResponseSchema = z.object({
  question_id: z.uuid(),
  correct_answer: CorrectAnswerSchema,
  numerical_tolerance: NumericalToleranceSchema.nullable(),
  solution: z.string().min(1),
  solution_steps: z.array(SolutionStepSchema),
  options: QuestionOptionsSchema,
});
export type QuestionSolutionResponse = z.infer<typeof QuestionSolutionResponseSchema>;

export const SubmitAnswerRequestSchema = z.object({
  selected_answer: CorrectAnswerSchema,
  time_spent_seconds: z.number().int().nonnegative(),
  mode: AnswerModeSchema.default('practice'),
});
export type SubmitAnswerRequest = z.infer<typeof SubmitAnswerRequestSchema>;

export const SubmitAnswerResponseSchema = z.object({
  submission_id: z.uuid(),
  question_id: z.uuid(),
  is_correct: z.boolean(),
  marks_awarded: z.number().finite(),
  correct_answer: CorrectAnswerSchema,
  numerical_tolerance: NumericalToleranceSchema.nullable(),
  solution: z.string().min(1),
  solution_steps: z.array(SolutionStepSchema),
  options: QuestionOptionsSchema,
});
export type SubmitAnswerResponse = z.infer<typeof SubmitAnswerResponseSchema>;

export const UserStatsSchema = z.object({
  user_id: z.uuid(),
  display_name: z.string().nullable(),
  total_solved: z.number().int().nonnegative(),
  correct_count: z.number().int().nonnegative(),
  xp: z.number().nonnegative(),
  accuracy_pct: z.number().min(0).max(100),
  global_rank: z.number().int().positive(),
});
export type UserStats = z.infer<typeof UserStatsSchema>;

export const LeaderboardQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type LeaderboardQuery = z.infer<typeof LeaderboardQuerySchema>;

export const LeaderboardResponseSchema = z.object({
  entries: z.array(UserStatsSchema),
});
export type LeaderboardResponse = z.infer<typeof LeaderboardResponseSchema>;

export const CreateFlagRequestSchema = z.object({
  reason: FlagReasonSchema,
  details: z.string().trim().max(1000).optional(),
});
export type CreateFlagRequest = z.infer<typeof CreateFlagRequestSchema>;

export const CreateFlagResponseSchema = z.object({
  flag_id: z.uuid(),
  question_id: z.uuid(),
  flag_status: FlagStatusSchema,
  question_status: z.enum(QUESTION_STATUSES),
  auto_quarantined: z.boolean(),
});
export type CreateFlagResponse = z.infer<typeof CreateFlagResponseSchema>;

export const ApiErrorResponseSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
  }),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;
