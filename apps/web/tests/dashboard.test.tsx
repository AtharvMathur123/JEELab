import type {
  AuthUser,
  MockTestSummary,
  QuestionCoverageResponse,
  StudentProgressResponse,
} from '@jeelab/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REDO_ID = '11111111-1111-4111-8111-111111111111';
const TEST_ID = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';

const user: AuthUser = {
  id: USER_ID,
  email: 'aarav@example.com',
  display_name: 'Aarav Sharma',
  created_at: '2026-12-01T00:00:00.000Z',
};

const coverage: QuestionCoverageResponse = {
  total: 9,
  chapters: [
    { subject: 'Physics', sub_branch: 'physics', chapter: 'Rotational Motion', total: 4 },
    { subject: 'Physics', sub_branch: 'physics', chapter: 'Kinematics', total: 2 },
    { subject: 'Chemistry', sub_branch: 'organic_chem', chapter: 'Isomerism', total: 3 },
  ],
};

const emptyDaily = Array.from({ length: 14 }, (_, i) => ({
  date: `2026-12-${String(i + 1).padStart(2, '0')}`,
  correct: 0,
  wrong: 0,
}));
const newStudent: StudentProgressResponse = {
  correct: 0,
  wrong: 0,
  chapters: [],
  daily: emptyDaily,
  redo: [],
};
const activeStudent: StudentProgressResponse = {
  correct: 2,
  wrong: 1,
  chapters: [{ sub_branch: 'physics', chapter: 'Rotational Motion', correct: 2, wrong: 1 }],
  daily: [...emptyDaily.slice(0, 13), { date: '2026-12-14', correct: 2, wrong: 1 }],
  redo: [
    {
      question_id: REDO_ID,
      subject: 'Physics',
      chapter: 'Rotational Motion',
      statement: 'A cylinder rolls down an incline.',
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('Dashboard', () => {
  let signedIn: boolean;
  let progress: StudentProgressResponse;
  let tests: MockTestSummary[];
  let coverageFails: boolean;
  const calls: string[] = [];

  beforeEach(() => {
    signedIn = true;
    progress = activeStudent;
    tests = [];
    coverageFails = false;
    calls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input.toString();
        calls.push(url);
        if (url === '/api/v1/auth/me') {
          return signedIn ? jsonResponse({ user }) : jsonResponse({}, 401);
        }
        if (url === '/api/v1/coverage') {
          return coverageFails ? jsonResponse({}, 500) : jsonResponse(coverage);
        }
        if (url.startsWith('/api/v1/progress')) {
          return jsonResponse(progress);
        }
        if (url === '/api/tests') {
          return jsonResponse({ tests });
        }
        const stats = {
          user_id: USER_ID,
          display_name: 'Aarav Sharma',
          total_solved: 3,
          correct_count: 2,
          xp: 7,
          accuracy_pct: 66.67,
          global_rank: 5,
        };
        if (url === '/api/v1/stats/me') {
          return jsonResponse(stats);
        }
        if (url.startsWith('/api/v1/leaderboard')) {
          return jsonResponse({ entries: [stats] });
        }
        if (url.startsWith('/api/v1/questions?')) {
          return jsonResponse({ items: [], page: 1, limit: 20, total: 0 });
        }
        return jsonResponse({}, 404);
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderDashboard() {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={['/']}>
          <App />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('shows progress by chapter in syllabus order and sends the student to their latest mistake', async () => {
    renderDashboard();

    expect(
      await screen.findByRole('heading', { level: 1, name: '2 of 9 questions right' }),
    ).toBeInTheDocument();
    expect(screen.getByText('You have 1 to retry and 6 you haven’t tried.')).toBeInTheDocument();
    expect(await screen.findByText('66.7%')).toBeInTheDocument();

    const kinematics = screen.getByRole('link', {
      name: 'Kinematics: 0 right, 0 wrong, 2 not answered',
    });
    const rotation = screen.getByRole('link', {
      name: 'Rotational Motion: 2 right, 1 wrong, 1 not answered',
    });
    expect(
      kinematics.compareDocumentPosition(rotation) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByLabelText(/14 Dec: 2 right, 1 wrong/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: 'Retry Rotational Motion' }));
    expect(await screen.findByLabelText('Chapter')).toHaveValue('Rotational Motion');
    await waitFor(() => expect(calls).toContain(`/api/v1/questions/${REDO_ID}`));
  });

  it('puts a running mock test ahead of everything else', async () => {
    tests = [
      {
        id: TEST_ID,
        title: 'Full paper 1',
        description: null,
        duration_minutes: 180,
        total_marks: 180,
        question_count: 48,
        section_counts: { Physics: 16, Chemistry: 16, Mathematics: 16 },
        latest_attempt: {
          id: ATTEMPT_ID,
          status: 'in_progress',
          started_at: '2026-12-14T00:00:00.000Z',
          expires_at: '2026-12-14T03:00:00.000Z',
          submitted_at: null,
          total_score: null,
          max_score: null,
        },
      },
    ];
    renderDashboard();
    expect(await screen.findByRole('link', { name: 'Resume Full paper 1' })).toHaveAttribute(
      'href',
      `/tests/${TEST_ID}/attempts/${ATTEMPT_ID}`,
    );
  });

  it('gives a new student a first chapter to start', async () => {
    progress = newStudent;
    renderDashboard();
    expect(
      await screen.findByRole('heading', { name: '9 questions, none answered yet' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Start Kinematics' })).toBeInTheDocument();
  });

  it('shows visitors the chapters without asking for anyone’s progress', async () => {
    signedIn = false;
    renderDashboard();
    fireEvent.click(await screen.findByRole('button', { name: 'Create an account' }));
    expect(screen.getByLabelText('Email address')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Isomerism: 3 questions' })).toBeInTheDocument();
    expect(calls.some((url) => /progress|stats|leaderboard/.test(url))).toBe(false);
  });

  it('recovers from a failed load when the student tries again', async () => {
    coverageFails = true;
    renderDashboard();
    const retry = await screen.findByRole('button', { name: 'Try again' });
    coverageFails = false;
    fireEvent.click(retry);
    expect(
      await screen.findByRole('heading', { name: '2 of 9 questions right' }),
    ).toBeInTheDocument();
  });
});
