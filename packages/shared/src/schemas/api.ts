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

/** Published question counts per chapter. Public: holds nothing about any student. */
export const QuestionCoverageResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  chapters: z.array(
    z.object({
      subject: SubjectSchema,
      sub_branch: SubBranchSchema,
      chapter: z.string().min(1),
      total: z.number().int().positive(),
    }),
  ),
});
export type QuestionCoverageResponse = z.infer<typeof QuestionCoverageResponseSchema>;

export const PROGRESS_ACTIVITY_DAYS = 14;
export const PROGRESS_REDO_LIMIT = 5;

export const StudentProgressQuerySchema = z.object({
  /** IANA time zone used to decide which day an answer belongs to. */
  tz: z
    .string()
    .trim()
    .max(64)
    .refine((value) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: value });
        return /^[A-Za-z]/.test(value);
      } catch {
        return false;
      }
    }, 'Unknown time zone')
    .default('Asia/Kolkata'),
});
export type StudentProgressQuery = z.infer<typeof StudentProgressQuerySchema>;

/**
 * One student's standing on published questions. A question counts once, by its
 * latest answer, so a mistake that is later solved moves from wrong to correct.
 */
export const StudentProgressResponseSchema = z.object({
  correct: z.number().int().nonnegative(),
  wrong: z.number().int().nonnegative(),
  chapters: z.array(
    z.object({
      sub_branch: SubBranchSchema,
      chapter: z.string().min(1),
      correct: z.number().int().nonnegative(),
      wrong: z.number().int().nonnegative(),
    }),
  ),
  /** Every answer given on each of the last 14 days, oldest day first. */
  daily: z.array(
    z.object({
      date: z.iso.date(),
      correct: z.number().int().nonnegative(),
      wrong: z.number().int().nonnegative(),
    }),
  ),
  /** Questions whose latest answer is wrong, most recent first. */
  redo: z.array(
    z.object({
      question_id: z.uuid(),
      subject: SubjectSchema,
      chapter: z.string().min(1),
      statement: z.string().min(1),
    }),
  ),
});
export type StudentProgressResponse = z.infer<typeof StudentProgressResponseSchema>;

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

export const MOCK_TEST_ATTEMPT_STATUSES = [
  'in_progress',
  'submitted',
  'expired',
] as const;
export type MockTestAttemptStatus = (typeof MOCK_TEST_ATTEMPT_STATUSES)[number];
export const MockTestAttemptStatusSchema = z.enum(MOCK_TEST_ATTEMPT_STATUSES);

export const MockTestResponsesMapSchema = z.record(z.string(), z.unknown());
export const MockTestBooleanMapSchema = z.record(z.string(), z.boolean());

export const MockTestAttemptSummarySchema = z.object({
  id: z.uuid(),
  status: MockTestAttemptStatusSchema,
  started_at: z.string(),
  expires_at: z.string(),
  submitted_at: z.string().nullable(),
  total_score: z.number().finite().nullable(),
  max_score: z.number().finite().nullable(),
});
export type MockTestAttemptSummary = z.infer<typeof MockTestAttemptSummarySchema>;

export const MockTestSummarySchema = z.object({
  id: z.uuid(),
  title: z.string().min(1),
  description: z.string().nullable(),
  duration_minutes: z.number().int().positive(),
  total_marks: z.number().nonnegative(),
  question_count: z.number().int().nonnegative(),
  section_counts: z.object({
    Physics: z.number().int().nonnegative(),
    Chemistry: z.number().int().nonnegative(),
    Mathematics: z.number().int().nonnegative(),
  }),
  latest_attempt: MockTestAttemptSummarySchema.nullable(),
});
export type MockTestSummary = z.infer<typeof MockTestSummarySchema>;

export const ListMockTestsResponseSchema = z.object({
  tests: z.array(MockTestSummarySchema),
});
export type ListMockTestsResponse = z.infer<typeof ListMockTestsResponseSchema>;

export const MockTestMetaSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1),
  description: z.string().nullable(),
  duration_minutes: z.number().int().positive(),
  total_marks: z.number().nonnegative(),
});
export type MockTestMeta = z.infer<typeof MockTestMetaSchema>;

export const MockTestQuestionItemSchema = z
  .object({
    question_id: z.uuid(),
    section: SubjectSchema,
    position: z.number().int().positive(),
    statement: z.string().min(1),
    question_type: QuestionTypeSchema,
    subject: SubjectSchema,
    sub_branch: SubBranchSchema,
    chapter: z.string().min(1),
    topic: z.string().nullable(),
    difficulty: DifficultyLevelSchema.nullable(),
    estimated_solve_time: z.number().int().nonnegative().nullable(),
    options: QuestionOptionsSchema,
    numerical_tolerance: NumericalToleranceSchema.nullable(),
    diagram_source: z.string().nullable(),
    diagram_url: z.string().nullable(),
    max_marks: z.number().nonnegative(),
  })
  .strict();
export type MockTestQuestionItem = z.infer<typeof MockTestQuestionItemSchema>;

export const StartMockTestResponseSchema = z.object({
  test: MockTestMetaSchema,
  attempt: z.object({
    id: z.uuid(),
    mock_test_id: z.uuid(),
    status: z.literal('in_progress'),
    started_at: z.string(),
    expires_at: z.string(),
    remaining_seconds: z.number().int().nonnegative(),
    responses: MockTestResponsesMapSchema,
    marked_for_review: MockTestBooleanMapSchema,
    visited: MockTestBooleanMapSchema,
  }),
  questions: z.array(MockTestQuestionItemSchema),
});
export type StartMockTestResponse = z.infer<typeof StartMockTestResponseSchema>;

export const SaveMockTestResponseRequestSchema = z.object({
  question_id: z.uuid(),
  response: z.unknown().optional(),
  marked_for_review: z.boolean().optional(),
  visited: z.boolean().optional(),
});
export type SaveMockTestResponseRequest = z.infer<typeof SaveMockTestResponseRequestSchema>;

export const SaveMockTestResponseResultSchema = z.object({
  attempt_id: z.uuid(),
  status: MockTestAttemptStatusSchema,
  remaining_seconds: z.number().int().nonnegative(),
  responses: MockTestResponsesMapSchema,
  marked_for_review: MockTestBooleanMapSchema,
  visited: MockTestBooleanMapSchema,
});
export type SaveMockTestResponseResult = z.infer<typeof SaveMockTestResponseResultSchema>;

export const MockTestSectionBreakdownSchema = z.object({
  section: SubjectSchema,
  score: z.number().finite(),
  max_score: z.number().nonnegative(),
  total: z.number().int().nonnegative(),
  attempted: z.number().int().nonnegative(),
  correct: z.number().int().nonnegative(),
  incorrect: z.number().int().nonnegative(),
  unattempted: z.number().int().nonnegative(),
});
export type MockTestSectionBreakdown = z.infer<typeof MockTestSectionBreakdownSchema>;

export const MockTestChapterBreakdownSchema = z.object({
  section: SubjectSchema,
  chapter: z.string().min(1),
  score: z.number().finite(),
  max_score: z.number().nonnegative(),
  total: z.number().int().nonnegative(),
  attempted: z.number().int().nonnegative(),
  correct: z.number().int().nonnegative(),
  incorrect: z.number().int().nonnegative(),
  unattempted: z.number().int().nonnegative(),
});
export type MockTestChapterBreakdown = z.infer<typeof MockTestChapterBreakdownSchema>;

export const MockTestScoreBreakdownSchema = z.object({
  total_score: z.number().finite(),
  max_score: z.number().nonnegative(),
  total_questions: z.number().int().nonnegative(),
  attempted_count: z.number().int().nonnegative(),
  correct_count: z.number().int().nonnegative(),
  incorrect_count: z.number().int().nonnegative(),
  unattempted_count: z.number().int().nonnegative(),
  accuracy_pct: z.number().min(0).max(100),
  sections: z.array(MockTestSectionBreakdownSchema),
  chapters: z.array(MockTestChapterBreakdownSchema),
});
export type MockTestScoreBreakdown = z.infer<typeof MockTestScoreBreakdownSchema>;

export const MockTestQuestionResultSchema = MockTestQuestionItemSchema.extend({
  selected_answer: z.unknown().nullable(),
  is_correct: z.boolean(),
  unattempted: z.boolean(),
  marks_awarded: z.number().finite(),
  correct_answer: CorrectAnswerSchema,
  solution: z.string().min(1),
  solution_steps: z.array(SolutionStepSchema),
});
export type MockTestQuestionResult = z.infer<typeof MockTestQuestionResultSchema>;

export const SubmitMockTestResponseSchema = z.object({
  test: MockTestMetaSchema,
  attempt: z.object({
    id: z.uuid(),
    mock_test_id: z.uuid(),
    status: z.enum(['submitted', 'expired']),
    started_at: z.string(),
    expires_at: z.string(),
    submitted_at: z.string().nullable(),
    total_score: z.number().finite(),
    max_score: z.number().nonnegative(),
    responses: MockTestResponsesMapSchema,
    marked_for_review: MockTestBooleanMapSchema,
    visited: MockTestBooleanMapSchema,
  }),
  score_breakdown: MockTestScoreBreakdownSchema,
  questions: z.array(MockTestQuestionResultSchema),
});
export type SubmitMockTestResponse = z.infer<typeof SubmitMockTestResponseSchema>;

export const MockTestAttemptDetailResponseSchema = z.union([
  StartMockTestResponseSchema,
  SubmitMockTestResponseSchema,
]);
export type MockTestAttemptDetailResponse = z.infer<typeof MockTestAttemptDetailResponseSchema>;
