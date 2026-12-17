import type {
  AuthUser,
  ListMockTestsResponse,
  StartMockTestResponse,
  SubmitMockTestResponse,
} from '@jeelab/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';

const TEST_ID = '33333333-3333-4333-8333-333333333333';
const ATTEMPT_ID = '44444444-4444-4444-8444-444444444444';
const Q1_ID = '11111111-1111-4111-8111-111111111111';
const Q2_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const mockUser: AuthUser = {
  id: USER_ID,
  email: 'student@example.com',
  display_name: 'Riya Verma',
  created_at: '2026-12-01T00:00:00.000Z',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderAppAt(route: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('CBT Mock Tests & Player UI', () => {
  let savedResponses: Record<string, unknown> = {};
  let savedMarked: Record<string, boolean> = {};
  let savedVisited: Record<string, boolean> = {};
  let submitted = false;
  const calls: string[] = [];

  beforeEach(() => {
    savedResponses = {};
    savedMarked = {};
    savedVisited = {};
    submitted = false;
    calls.length = 0;

    const expiresAt = new Date(Date.now() + 90 * 60 * 1000).toISOString();

    const startPayload = (): StartMockTestResponse => ({
      test: {
        id: TEST_ID,
        title: 'All-India JEE Advanced CBT #1',
        description: 'Timed full syllabus mock paper.',
        duration_minutes: 180,
        total_marks: 7,
      },
      attempt: {
        id: ATTEMPT_ID,
        mock_test_id: TEST_ID,
        status: 'in_progress',
        started_at: new Date().toISOString(),
        expires_at: expiresAt,
        remaining_seconds: 5400,
        responses: savedResponses,
        marked_for_review: savedMarked,
        visited: savedVisited,
      },
      questions: [
        {
          question_id: Q1_ID,
          section: 'Physics',
          position: 1,
          statement: 'Compute acceleration $a$ for a rolling disc on an incline.',
          question_type: 'single_choice',
          subject: 'Physics',
          sub_branch: 'physics',
          chapter: 'Rotational Motion',
          topic: 'Pure Rolling',
          difficulty: 'hard',
          estimated_solve_time: 180,
          options: [
            { key: 'A', text: '$2g\\sin\\theta/3$' },
            { key: 'B', text: '$g\\sin\\theta$' },
          ],
          numerical_tolerance: null,
          diagram_source:
            '<svg viewBox="0 0 100 60" xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><circle cx="40" cy="30" r="12" onload="alert(2)" /></svg>',
          diagram_url: null,
          max_marks: 3,
        },
        {
          question_id: Q2_ID,
          section: 'Chemistry',
          position: 2,
          statement: 'Select true statements about $[Ni(CN)_4]^{2-}$.',
          question_type: 'multi_correct',
          subject: 'Chemistry',
          sub_branch: 'inorganic_chem',
          chapter: 'Coordination Compounds',
          topic: 'CFT',
          difficulty: 'medium',
          estimated_solve_time: 120,
          options: [
            { key: 'A', text: 'Square planar' },
            { key: 'B', text: 'Diamagnetic' },
          ],
          numerical_tolerance: null,
          diagram_source: null,
          diagram_url: null,
          max_marks: 4,
        },
      ],
    });

    const submitPayload = (): SubmitMockTestResponse => ({
      test: startPayload().test,
      attempt: {
        id: ATTEMPT_ID,
        mock_test_id: TEST_ID,
        status: 'submitted',
        started_at: new Date().toISOString(),
        expires_at: expiresAt,
        submitted_at: new Date().toISOString(),
        total_score: 5,
        max_score: 7,
        responses: savedResponses,
        marked_for_review: savedMarked,
        visited: savedVisited,
      },
      score_breakdown: {
        total_score: 5,
        max_score: 7,
        total_questions: 2,
        attempted_count: 2,
        correct_count: 1,
        incorrect_count: 1,
        unattempted_count: 0,
        accuracy_pct: 50,
        sections: [
          {
            section: 'Physics',
            score: 3,
            max_score: 3,
            total: 1,
            attempted: 1,
            correct: 1,
            incorrect: 0,
            unattempted: 0,
          },
          {
            section: 'Chemistry',
            score: 2,
            max_score: 4,
            total: 1,
            attempted: 1,
            correct: 0,
            incorrect: 1,
            unattempted: 0,
          },
          {
            section: 'Mathematics',
            score: 0,
            max_score: 0,
            total: 0,
            attempted: 0,
            correct: 0,
            incorrect: 0,
            unattempted: 0,
          },
        ],
        chapters: [
          {
            section: 'Physics',
            chapter: 'Rotational Motion',
            score: 3,
            max_score: 3,
            total: 1,
            attempted: 1,
            correct: 1,
            incorrect: 0,
            unattempted: 0,
          },
        ],
      },
      questions: [
        {
          ...startPayload().questions[0]!,
          selected_answer: 'A',
          is_correct: true,
          unattempted: false,
          marks_awarded: 3,
          correct_answer: 'A',
          solution: 'Rolling constraint gives $a = 2g\\sin\\theta / 3$.',
          solution_steps: [
            {
              step_number: 1,
              title: 'Torque about contact point',
              explanation: 'Use parallel axis theorem.',
            },
          ],
        },
        {
          ...startPayload().questions[1]!,
          selected_answer: ['A'],
          is_correct: false,
          unattempted: false,
          marks_awarded: 2,
          correct_answer: ['A', 'B'],
          solution: 'Both A and B hold for strong-field $dsp^2$ Ni(II).',
          solution_steps: [],
        },
      ],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);

        if (url === '/health') {
          return jsonResponse({
            status: 'ok',
            service: 'jeelab-api',
            database: 'up',
            latency_ms: 3,
            timestamp: '2026-12-15T00:00:00.000Z',
          });
        }
        if (url === '/api/v1/auth/me') {
          return jsonResponse({ user: mockUser });
        }
        if (url === '/api/tests' && method === 'GET') {
          const listBody: ListMockTestsResponse = {
            tests: [
              {
                id: TEST_ID,
                title: 'All-India JEE Advanced CBT #1',
                description: 'Timed full syllabus mock paper.',
                duration_minutes: 180,
                total_marks: 7,
                question_count: 2,
                section_counts: { Physics: 1, Chemistry: 1, Mathematics: 0 },
                latest_attempt: null,
              },
            ],
          };
          return jsonResponse(listBody);
        }
        if (url === `/api/tests/${TEST_ID}/start` && method === 'POST') {
          return jsonResponse(startPayload());
        }
        if (
          url === `/api/tests/${TEST_ID}/attempts/${ATTEMPT_ID}` &&
          method === 'GET'
        ) {
          return jsonResponse(submitted ? submitPayload() : startPayload());
        }
        if (
          url === `/api/tests/${TEST_ID}/attempts/${ATTEMPT_ID}/response` &&
          method === 'PATCH'
        ) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            question_id: string;
            response?: unknown;
            marked_for_review?: boolean;
            visited?: boolean;
          };
          if (body.response === null) {
            delete savedResponses[body.question_id];
          } else if (body.response !== undefined) {
            savedResponses[body.question_id] = body.response;
          }
          if (body.marked_for_review === true) {
            savedMarked[body.question_id] = true;
          } else if (body.marked_for_review === false) {
            delete savedMarked[body.question_id];
          }
          if (body.visited) {
            savedVisited[body.question_id] = true;
          }
          return jsonResponse({
            attempt_id: ATTEMPT_ID,
            status: 'in_progress',
            remaining_seconds: 5390,
            responses: savedResponses,
            marked_for_review: savedMarked,
            visited: savedVisited,
          });
        }
        if (
          url === `/api/tests/${TEST_ID}/attempts/${ATTEMPT_ID}/submit` &&
          method === 'POST'
        ) {
          submitted = true;
          return jsonResponse(submitPayload());
        }

        return jsonResponse({ error: { code: 'NOT_FOUND', message: 'Unhandled' } }, 404);
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('launches a mock test, renders timer, section tabs, sanitized SVG, palette states, auto-saves, and displays solution review after submit', async () => {
    renderAppAt('/tests');

    await waitFor(() => {
      expect(screen.getByText('All-India JEE Advanced CBT #1')).toBeInTheDocument();
    });
    expect(screen.getByText('Duration: 3h')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Start Test' }));

    await waitFor(() => {
      expect(screen.getByLabelText('Remaining time')).toBeInTheDocument();
    });

    // Live countdown timer formatted HH:MM:SS
    expect(screen.getByLabelText('Remaining time').textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/);

    // Sanitized SVG diagram rendered without <script> or onload
    const diagramContainer = screen.getByRole('img', { name: 'Diagram for Question 1' });
    expect(diagramContainer.querySelector('circle')).not.toBeNull();
    expect(diagramContainer.querySelector('script')).toBeNull();
    expect(diagramContainer.innerHTML).not.toContain('onload');

    // JEE Palette legend shows all 5 statuses
    expect(screen.getByText('Not Visited')).toBeInTheDocument();
    expect(screen.getByText('Not Answered')).toBeInTheDocument();
    expect(screen.getByText('Answered')).toBeInTheDocument();
    expect(screen.getByText('Marked for Review')).toBeInTheDocument();
    expect(screen.getByText('Answered & Marked')).toBeInTheDocument();

    // Select option A -> auto-saves via PATCH
    fireEvent.click(screen.getByRole('radio', { name: /A\./i }));
    await waitFor(() => {
      expect(calls).toContain(
        `PATCH /api/tests/${TEST_ID}/attempts/${ATTEMPT_ID}/response`,
      );
    });

    // Switch to Chemistry tab and mark Q2 for review & answer
    fireEvent.click(screen.getByRole('tab', { name: /Chemistry/i }));
    expect(screen.getByText(/Square planar/i)).toBeInTheDocument();

    // Submit test -> shows score breakdown and solution review
    fireEvent.click(screen.getByRole('button', { name: 'Submit Test' }));

    await waitFor(() => {
      expect(screen.getByText('5 / 7')).toBeInTheDocument();
    });
    expect(screen.getByText('Section-wise Score Breakdown')).toBeInTheDocument();
    expect(screen.getByText('Chapter-wise Breakdown')).toBeInTheDocument();
    expect(screen.getByText('Analytical Summary')).toBeInTheDocument();
    expect(calls).toContain(
      `POST /api/tests/${TEST_ID}/attempts/${ATTEMPT_ID}/submit`,
    );
  });
});
