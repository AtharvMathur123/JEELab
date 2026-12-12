import type {
  AuthSessionResponse,
  AuthUser,
  CreateFlagRequest,
  CreateFlagResponse,
  LoginRequest,
  QuestionListQuery,
  QuestionSolutionResponse,
  SignupRequest,
  SubmitAnswerRequest,
  SubmitAnswerResponse,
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
  getMyStats,
  getOptionalMe,
  getQuestionById,
  getQuestionSolution,
  listQuestions,
  login,
  logout,
  signup,
  submitAnswer,
} from './api';

export const queryKeys = {
  health: ['health'] as const,
  auth: {
    me: ['auth', 'me'] as const,
  },
  questions: {
    all: ['questions'] as const,
    list: (filters: Partial<QuestionListQuery>) => ['questions', 'list', filters] as const,
    detail: (id: string) => ['questions', 'detail', id] as const,
    solution: (id: string) => ['questions', 'solution', id] as const,
  },
  stats: {
    me: ['stats', 'me'] as const,
    leaderboard: (limit: number) => ['stats', 'leaderboard', limit] as const,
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
      void queryClient.invalidateQueries({ queryKey: ['stats', 'leaderboard'] });
      window.setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.stats.me });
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
