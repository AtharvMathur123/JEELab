import type {
  AuthSessionResponse,
  AuthUser,
  CreateFlagRequest,
  CreateFlagResponse,
  LoginRequest,
  MockTestAttemptDetailResponse,
  QuestionListQuery,
  QuestionSolutionResponse,
  SaveMockTestResponseRequest,
  SaveMockTestResponseResult,
  SignupRequest,
  StartMockTestResponse,
  SubmitAnswerRequest,
  SubmitAnswerResponse,
  SubmitMockTestResponse,
} from '@jeelab/shared';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  flagQuestion,
  getHealth,
  getLeaderboard,
  getMockTestAttempt,
  getMyProgress,
  getMyStats,
  getOptionalMe,
  getQuestionById,
  getQuestionCoverage,
  getQuestionSolution,
  listMockTests,
  listQuestions,
  login,
  logout,
  saveMockTestResponse,
  signup,
  startMockTest,
  submitAnswer,
  submitMockTestAttempt,
} from './api';

export const queryKeys = {
  health: ['health'] as const,
  auth: {
    me: ['auth', 'me'] as const,
  },
  questions: {
    all: ['questions'] as const,
    coverage: ['questions', 'coverage'] as const,
    list: (filters: Partial<QuestionListQuery>) => ['questions', 'list', filters] as const,
    detail: (id: string) => ['questions', 'detail', id] as const,
    solution: (id: string) => ['questions', 'solution', id] as const,
  },
  stats: {
    me: ['stats', 'me'] as const,
    progress: ['stats', 'progress'] as const,
    leaderboard: (limit: number) => ['stats', 'leaderboard', limit] as const,
  },
  tests: {
    list: ['tests', 'list'] as const,
    attempt: (testId: string, attemptId: string) =>
      ['tests', 'attempt', testId, attemptId] as const,
  },
};

export function useHealth() {
  return useQuery({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => getHealth(signal),
    staleTime: 30_000,
    retry: false,
  });
}

export function useSession() {
  return useQuery<AuthUser | null>({
    queryKey: queryKeys.auth.me,
    queryFn: ({ signal }) => getOptionalMe(signal),
    staleTime: 60_000,
    retry: false,
  });
}

export function useLogin() {
  const queryClient = useQueryClient();
  return useMutation<AuthSessionResponse, Error, LoginRequest>({
    mutationFn: login,
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.auth.me, data.user);
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats.me });
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats.progress });
      void queryClient.invalidateQueries({ queryKey: ['stats', 'leaderboard'] });
    },
  });
}

export function useSignup() {
  const queryClient = useQueryClient();
  return useMutation<AuthSessionResponse, Error, SignupRequest>({
    mutationFn: signup,
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.auth.me, data.user);
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats.me });
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats.progress });
      void queryClient.invalidateQueries({ queryKey: ['stats', 'leaderboard'] });
    },
  });
}

export function useLogout() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: logout,
    onSuccess: () => {
      queryClient.setQueryData(queryKeys.auth.me, null);
      queryClient.removeQueries({ queryKey: queryKeys.stats.me });
      queryClient.removeQueries({ queryKey: queryKeys.stats.progress });
      queryClient.removeQueries({ queryKey: ['stats', 'leaderboard'] });
      queryClient.removeQueries({
        predicate: (query) =>
          Array.isArray(query.queryKey) &&
          query.queryKey[0] === 'questions' &&
          query.queryKey[1] === 'solution',
      });
    },
  });
}

export function useQuestions(filters: Partial<QuestionListQuery>) {
  return useQuery({
    queryKey: queryKeys.questions.list(filters),
    queryFn: ({ signal }) => listQuestions(filters, signal),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
}

export function useQuestion(questionId: string | null) {
  return useQuery({
    queryKey: queryKeys.questions.detail(questionId ?? ''),
    queryFn: ({ signal }) => getQuestionById(questionId!, signal),
    enabled: Boolean(questionId),
    staleTime: 30_000,
  });
}

export function useQuestionSolution(questionId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.questions.solution(questionId ?? ''),
    queryFn: ({ signal }) => getQuestionSolution(questionId!, signal),
    enabled: Boolean(questionId) && enabled,
    retry: false,
    staleTime: 60_000,
  });
}

export function useMyStats(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.stats.me,
    queryFn: ({ signal }) => getMyStats(signal),
    enabled,
    retry: false,
    staleTime: 10_000,
  });
}

export function useQuestionCoverage() {
  return useQuery({
    queryKey: queryKeys.questions.coverage,
    queryFn: ({ signal }) => getQuestionCoverage(signal),
    staleTime: 60_000,
  });
}

export function useMyProgress(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.stats.progress,
    queryFn: ({ signal }) => getMyProgress(signal),
    enabled,
    staleTime: 10_000,
  });
}

export function useLeaderboard(enabled: boolean, limit = 25) {
  return useQuery({
    queryKey: queryKeys.stats.leaderboard(limit),
    queryFn: ({ signal }) => getLeaderboard({ limit }, signal),
    enabled,
    retry: false,
    staleTime: 15_000,
  });
}

export function useSubmitAnswer(questionId: string) {
  const queryClient = useQueryClient();
  return useMutation<SubmitAnswerResponse, Error, SubmitAnswerRequest>({
    mutationFn: (payload) => submitAnswer(questionId, payload),
    onSuccess: (result) => {
      const solutionPayload: QuestionSolutionResponse = {
        question_id: result.question_id,
        correct_answer: result.correct_answer,
        numerical_tolerance: result.numerical_tolerance,
        solution: result.solution,
        solution_steps: result.solution_steps,
        options: result.options,
      };
      queryClient.setQueryData(queryKeys.questions.solution(questionId), solutionPayload);

      // Immediate refetch + delayed follow-up after StatsRefreshJob's 150ms MV debounce.
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats.me });
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats.progress });
      void queryClient.invalidateQueries({ queryKey: ['stats', 'leaderboard'] });
      window.setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.stats.me });
        void queryClient.invalidateQueries({ queryKey: queryKeys.stats.progress });
        void queryClient.invalidateQueries({ queryKey: ['stats', 'leaderboard'] });
      }, 300);
    },
  });
}

export function useFlagQuestion(questionId: string) {
  return useMutation<CreateFlagResponse, Error, CreateFlagRequest>({
    mutationFn: (payload) => flagQuestion(questionId, payload),
  });
}

export function useMockTests() {
  return useQuery({
    queryKey: queryKeys.tests.list,
    queryFn: ({ signal }) => listMockTests(signal),
    staleTime: 15_000,
  });
}

export function useStartMockTest() {
  const queryClient = useQueryClient();
  return useMutation<StartMockTestResponse, Error, string>({
    mutationFn: (testId) => startMockTest(testId),
    onSuccess: (data, testId) => {
      queryClient.setQueryData(
        queryKeys.tests.attempt(testId, data.attempt.id),
        data,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.tests.list });
    },
  });
}

export function useMockTestAttempt(
  testId: string | undefined,
  attemptId: string | undefined,
  initialData?: MockTestAttemptDetailResponse,
) {
  return useQuery<MockTestAttemptDetailResponse>({
    queryKey: queryKeys.tests.attempt(testId ?? '', attemptId ?? ''),
    queryFn: ({ signal }) => getMockTestAttempt(testId!, attemptId!, signal),
    enabled: Boolean(testId && attemptId),
    initialData,
    staleTime: 5_000,
    retry: false,
  });
}

export function useSaveMockTestResponse(testId: string, attemptId: string) {
  const queryClient = useQueryClient();
  return useMutation<SaveMockTestResponseResult, Error, SaveMockTestResponseRequest>({
    mutationFn: (payload) => saveMockTestResponse(testId, attemptId, payload),
    onSuccess: (saved) => {
      queryClient.setQueryData<MockTestAttemptDetailResponse>(
        queryKeys.tests.attempt(testId, attemptId),
        (prev) => {
          if (!prev || prev.attempt.status !== 'in_progress') {
            return prev;
          }
          return {
            ...prev,
            attempt: {
              ...prev.attempt,
              remaining_seconds: saved.remaining_seconds,
              responses: saved.responses,
              marked_for_review: saved.marked_for_review,
              visited: saved.visited,
            },
          };
        },
      );
    },
  });
}

export function useSubmitMockTestAttempt(testId: string, attemptId: string) {
  const queryClient = useQueryClient();
  return useMutation<SubmitMockTestResponse, Error, void>({
    mutationFn: () => submitMockTestAttempt(testId, attemptId),
    onSuccess: (submitted) => {
      queryClient.setQueryData(
        queryKeys.tests.attempt(testId, attemptId),
        submitted,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.tests.list });
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats.me });
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats.progress });
      void queryClient.invalidateQueries({ queryKey: ['stats', 'leaderboard'] });
    },
  });
}
