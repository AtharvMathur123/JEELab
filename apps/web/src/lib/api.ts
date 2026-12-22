import {
  ApiErrorResponseSchema,
  AuthSessionResponseSchema,
  CreateFlagRequestSchema,
  CreateFlagResponseSchema,
  LeaderboardResponseSchema,
  ListMockTestsResponseSchema,
  LoginRequestSchema,
  MockTestAttemptDetailResponseSchema,
  OAuthRequestSchema,
  PaginatedQuestionsResponseSchema,
  PublicQuestionDetailSchema,
  QuestionCoverageResponseSchema,
  QuestionSolutionResponseSchema,
  SaveMockTestResponseRequestSchema,
  SaveMockTestResponseResultSchema,
  SignupRequestSchema,
  StartMockTestResponseSchema,
  StudentProgressResponseSchema,
  SubmitAnswerRequestSchema,
  SubmitAnswerResponseSchema,
  SubmitMockTestResponseSchema,
  UserStatsSchema,
  type AuthSessionResponse,
  type AuthUser,
  type CreateFlagRequest,
  type CreateFlagResponse,
  type LeaderboardQuery,
  type LeaderboardResponse,
  type ListMockTestsResponse,
  type LoginRequest,
  type MockTestAttemptDetailResponse,
  type OAuthRequest,
  type PaginatedQuestionsResponse,
  type PublicQuestionDetail,
  type QuestionCoverageResponse,
  type QuestionListQuery,
  type QuestionSolutionResponse,
  type SaveMockTestResponseRequest,
  type SaveMockTestResponseResult,
  type SignupRequest,
  type StartMockTestResponse,
  type StudentProgressResponse,
  type SubmitAnswerRequest,
  type SubmitAnswerResponse,
  type SubmitMockTestResponse,
  type UserStats,
} from '@jeelab/shared';
import { z } from 'zod';

const HealthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  service: z.string(),
  database: z.enum(['up', 'down']),
  latency_ms: z.number(),
  timestamp: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

const LogoutResponseSchema = z.object({
  success: z.boolean(),
});
export type LogoutResponse = z.infer<typeof LogoutResponseSchema>;

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '');

function buildUrl(path: string, params?: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && String(value).trim() !== '') {
        search.set(key, String(value));
      }
    }
  }
  const qs = search.toString();
  const suffix = qs ? `?${qs}` : '';
  return `${API_BASE_URL}${path}${suffix}`;
}

async function requestJson<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH';
    body?: unknown;
    params?: Record<string, string | number | undefined>;
    signal?: AbortSignal;
    schema: z.ZodType<T>;
  },
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  let serializedBody: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(options.body);
  }

  const response = await fetch(buildUrl(path, options.params), {
    method: options.method ?? 'GET',
    credentials: 'include',
    headers,
    body: serializedBody,
    signal: options.signal,
  });

  const text = await response.text();
  let parsedJson: unknown = null;
  if (text.length > 0) {
    try {
      parsedJson = JSON.parse(text);
    } catch {
      parsedJson = null;
    }
  }

  if (!response.ok) {
    const apiErr = ApiErrorResponseSchema.safeParse(parsedJson);
    if (apiErr.success) {
      throw new ApiClientError(
        response.status,
        apiErr.data.error.code,
        apiErr.data.error.message,
      );
    }
    throw new ApiClientError(
      response.status,
      `HTTP_${response.status}`,
      response.statusText || 'Request failed',
    );
  }

  return options.schema.parse(parsedJson);
}

export async function getHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return requestJson('/health', {
    method: 'GET',
    signal,
    schema: HealthResponseSchema,
  });
}

export async function getMe(signal?: AbortSignal): Promise<AuthSessionResponse> {
  return requestJson('/api/v1/auth/me', {
    method: 'GET',
    signal,
    schema: AuthSessionResponseSchema,
  });
}

export async function getOptionalMe(signal?: AbortSignal): Promise<AuthUser | null> {
  try {
    const session = await getMe(signal);
    return session.user;
  } catch (err) {
    if (err instanceof ApiClientError && err.status === 401) {
      return null;
    }
    throw err;
  }
}

export async function signup(input: SignupRequest): Promise<AuthSessionResponse> {
  const payload = SignupRequestSchema.parse(input);
  return requestJson('/api/v1/auth/signup', {
    method: 'POST',
    body: payload,
    schema: AuthSessionResponseSchema,
  });
}

export async function login(input: LoginRequest): Promise<AuthSessionResponse> {
  const payload = LoginRequestSchema.parse(input);
  return requestJson('/api/v1/auth/login', {
    method: 'POST',
    body: payload,
    schema: AuthSessionResponseSchema,
  });
}

export async function oauthLogin(input: OAuthRequest): Promise<AuthSessionResponse> {
  const payload = OAuthRequestSchema.parse(input);
  return requestJson('/api/v1/auth/oauth', {
    method: 'POST',
    body: payload,
    schema: AuthSessionResponseSchema,
  });
}

export async function logout(): Promise<LogoutResponse> {
  return requestJson('/api/v1/auth/logout', {
    method: 'POST',
    schema: LogoutResponseSchema,
  });
}

export async function listQuestions(
  query: Partial<QuestionListQuery> = {},
  signal?: AbortSignal,
): Promise<PaginatedQuestionsResponse> {
  return requestJson('/api/v1/questions', {
    method: 'GET',
    params: {
      q: query.q,
      subject: query.subject,
      sub_branch: query.sub_branch,
      chapter: query.chapter,
      difficulty: query.difficulty,
      question_type: query.question_type,
      page: query.page,
      limit: query.limit,
    },
    signal,
    schema: PaginatedQuestionsResponseSchema,
  });
}

export async function getQuestionById(
  questionId: string,
  signal?: AbortSignal,
): Promise<PublicQuestionDetail> {
  return requestJson(`/api/v1/questions/${encodeURIComponent(questionId)}`, {
    method: 'GET',
    signal,
    schema: PublicQuestionDetailSchema,
  });
}

export async function getQuestionSolution(
  questionId: string,
  signal?: AbortSignal,
): Promise<QuestionSolutionResponse> {
  return requestJson(`/api/v1/questions/${encodeURIComponent(questionId)}/solution`, {
    method: 'GET',
    signal,
    schema: QuestionSolutionResponseSchema,
  });
}

export async function submitAnswer(
  questionId: string,
  input: SubmitAnswerRequest,
): Promise<SubmitAnswerResponse> {
  const payload = SubmitAnswerRequestSchema.parse(input);
  return requestJson(`/api/v1/questions/${encodeURIComponent(questionId)}/submit`, {
    method: 'POST',
    body: payload,
    schema: SubmitAnswerResponseSchema,
  });
}

export async function getMyStats(signal?: AbortSignal): Promise<UserStats> {
  return requestJson('/api/v1/stats/me', {
    method: 'GET',
    signal,
    schema: UserStatsSchema,
  });
}

export async function getQuestionCoverage(
  signal?: AbortSignal,
): Promise<QuestionCoverageResponse> {
  return requestJson('/api/v1/coverage', {
    method: 'GET',
    signal,
    schema: QuestionCoverageResponseSchema,
  });
}

export async function getMyProgress(signal?: AbortSignal): Promise<StudentProgressResponse> {
  return requestJson('/api/v1/progress', {
    method: 'GET',
    params: { tz: Intl.DateTimeFormat().resolvedOptions().timeZone },
    signal,
    schema: StudentProgressResponseSchema,
  });
}

export async function getLeaderboard(
  query: Partial<LeaderboardQuery> = {},
  signal?: AbortSignal,
): Promise<LeaderboardResponse> {
  return requestJson('/api/v1/leaderboard', {
    method: 'GET',
    params: {
      limit: query.limit,
    },
    signal,
    schema: LeaderboardResponseSchema,
  });
}

export async function flagQuestion(
  questionId: string,
  input: CreateFlagRequest,
): Promise<CreateFlagResponse> {
  const payload = CreateFlagRequestSchema.parse(input);
  return requestJson(`/api/v1/questions/${encodeURIComponent(questionId)}/flag`, {
    method: 'POST',
    body: payload,
    schema: CreateFlagResponseSchema,
  });
}

export async function listMockTests(signal?: AbortSignal): Promise<ListMockTestsResponse> {
  return requestJson('/api/tests', {
    method: 'GET',
    signal,
    schema: ListMockTestsResponseSchema,
  });
}

export async function startMockTest(testId: string): Promise<StartMockTestResponse> {
  return requestJson(`/api/tests/${encodeURIComponent(testId)}/start`, {
    method: 'POST',
    schema: StartMockTestResponseSchema,
  });
}

export async function getMockTestAttempt(
  testId: string,
  attemptId: string,
  signal?: AbortSignal,
): Promise<MockTestAttemptDetailResponse> {
  return requestJson(
    `/api/tests/${encodeURIComponent(testId)}/attempts/${encodeURIComponent(attemptId)}`,
    {
      method: 'GET',
      signal,
      schema: MockTestAttemptDetailResponseSchema,
    },
  );
}

export async function saveMockTestResponse(
  testId: string,
  attemptId: string,
  input: SaveMockTestResponseRequest,
): Promise<SaveMockTestResponseResult> {
  const payload = SaveMockTestResponseRequestSchema.parse(input);
  return requestJson(
    `/api/tests/${encodeURIComponent(testId)}/attempts/${encodeURIComponent(attemptId)}/response`,
    {
      method: 'PATCH',
      body: payload,
      schema: SaveMockTestResponseResultSchema,
    },
  );
}

export async function submitMockTestAttempt(
  testId: string,
  attemptId: string,
): Promise<SubmitMockTestResponse> {
  return requestJson(
    `/api/tests/${encodeURIComponent(testId)}/attempts/${encodeURIComponent(attemptId)}/submit`,
    {
      method: 'POST',
      schema: SubmitMockTestResponseSchema,
    },
  );
}
