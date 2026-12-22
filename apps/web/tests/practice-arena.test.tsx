import type {
  AuthUser,
  PublicQuestionDetail,
  PublicQuestionSummary,
  UserStats,
} from '@jeelab/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';

const Q_PHYSICS_ID = '11111111-1111-4111-8111-111111111111';
const Q_NUM_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const mockUser: AuthUser = {
  id: USER_ID,
  email: 'aarav@example.com',
  display_name: 'Aarav Sharma',
  created_at: '2026-12-01T00:00:00.000Z',
};

const summaries: PublicQuestionSummary[] = [
  {
    id: Q_PHYSICS_ID,
    statement: 'A solid cylinder rolls down an incline with $g = 10\\text{ m/s}^2$.',
    question_type: 'single_choice',
    subject: 'Physics',
    sub_branch: 'physics',
    chapter: 'Rotational Motion',
    topic: 'Pure Rolling',
    difficulty: 'hard',
    estimated_solve_time: 180,
    has_diagram: true,
    status: 'published',
    created_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: Q_NUM_ID,
    statement: 'Evaluate $\\int_0^1 (3x^2 + 2) dx$.',
    question_type: 'numerical',
    subject: 'Mathematics',
    sub_branch: 'math',
    chapter: 'Definite Integration',
    topic: 'Newton-Leibniz',
    difficulty: 'medium',
    estimated_solve_time: 120,
    has_diagram: false,
    status: 'published',
    created_at: '2026-12-01T00:00:00.000Z',
  },
];

const detailsById: Record<string, PublicQuestionDetail> = {
  [Q_PHYSICS_ID]: {
    ...summaries[0]!,
    options: [
      { key: 'A', text: '$\\frac{2}{3}g\\sin\\theta$' },
      { key: 'B', text: '$g\\sin\\theta$' },
      { key: 'C', text: '$\\frac{1}{2}g\\sin\\theta$' },
      { key: 'D', text: '$\\frac{1}{3}g\\sin\\theta$' },
    ],
    numerical_tolerance: null,
    diagram_source:
      '<svg viewBox="0 0 100 60" xmlns="http://www.w3.org/2000/svg"><line x1="10" y1="50" x2="90" y2="20" stroke="#0f172a" stroke-width="2" /></svg>',
    diagram_url: null,
  },
  [Q_NUM_ID]: {
    ...summaries[1]!,
    options: null,
    numerical_tolerance: { min: 2.99, max: 3.01 },
    diagram_source: null,
    diagram_url: null,
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderAppAt(route: string) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Phase 5 Practice Arena & Review Placeholder', () => {
  let signedIn = false;
  let statsState: UserStats = {
    user_id: USER_ID,
    display_name: 'Aarav Sharma',
    total_solved: 0,
    correct_count: 0,
    xp: 0,
    accuracy_pct: 0,
    global_rank: 12,
  };
  let quarantined = false;
  const fetchCalls: string[] = [];

  beforeEach(() => {
    signedIn = true;
    quarantined = false;
    statsState = {
      user_id: USER_ID,
      display_name: 'Aarav Sharma',
      total_solved: 0,
      correct_count: 0,
      xp: 0,
      accuracy_pct: 0,
      global_rank: 12,
    };
    fetchCalls.length = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = init?.method ?? 'GET';
        fetchCalls.push(`${method} ${url}`);

        if (url === '/health') {
          return jsonResponse({
            status: 'ok',
            service: 'jeelab-api',
            database: 'up',
            latency_ms: 4,
            timestamp: '2026-12-12T00:00:00.000Z',
          });
        }

        if (url === '/api/v1/auth/me') {
          return signedIn
            ? jsonResponse({ user: mockUser })
            : jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'Auth required' } }, 401);
        }

        if (url === '/api/v1/auth/logout' && method === 'POST') {
          signedIn = false;
          return jsonResponse({ success: true });
        }

        if (url === '/api/v1/stats/me') {
          return jsonResponse(statsState);
        }

        if (url.startsWith('/api/v1/questions?')) {
          const parsed = new URL(url, 'http://localhost');
          const subjectFilter = parsed.searchParams.get('subject');
          const visible = summaries.filter((q) => {
            if (quarantined && q.id === Q_PHYSICS_ID) {
              return false;
            }
            if (subjectFilter && q.subject !== subjectFilter) {
              return false;
            }
            return true;
          });
          return jsonResponse({
            items: visible,
            page: 1,
            limit: 20,
            total: visible.length,
          });
        }

        if (url === `/api/v1/questions/${Q_PHYSICS_ID}`) {
          return jsonResponse(detailsById[Q_PHYSICS_ID]);
        }

        if (url === `/api/v1/questions/${Q_NUM_ID}`) {
          return jsonResponse(detailsById[Q_NUM_ID]);
        }

        if (url === `/api/v1/questions/${Q_PHYSICS_ID}/submit` && method === 'POST') {
          statsState = {
            ...statsState,
            total_solved: 1,
            correct_count: 1,
            xp: 3,
            accuracy_pct: 100,
            global_rank: 4,
          };
          return jsonResponse(
            {
              submission_id: '33333333-3333-4333-8333-333333333333',
              question_id: Q_PHYSICS_ID,
              is_correct: true,
              marks_awarded: 3,
              correct_answer: 'A',
              numerical_tolerance: null,
              solution: 'Torque balance gives $a = \\frac{2}{3}g\\sin\\theta$.',
              solution_steps: [
                {
                  step_number: 1,
                  title: 'Pure rolling constraint',
                  explanation: 'Apply $\\tau = I\\alpha$ about the instantaneous center.',
                  latex: 'a = \\frac{2}{3} g \\sin\\theta',
                },
              ],
              options: [
                { key: 'A', text: '$\\frac{2}{3}g\\sin\\theta$' },
                {
                  key: 'B',
                  text: '$g\\sin\\theta$',
                  misconception: 'Ignored rotational inertia',
                },
              ],
            },
            201,
          );
        }

        if (url === `/api/v1/questions/${Q_PHYSICS_ID}/flag` && method === 'POST') {
          quarantined = true;
          return jsonResponse(
            {
              flag_id: '44444444-4444-4444-8444-444444444444',
              question_id: Q_PHYSICS_ID,
              flag_status: 'open',
              question_status: 'quarantined',
              auto_quarantined: true,
            },
            201,
          );
        }

        return jsonResponse({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404);
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('filters questions, submits an answer, refetches user_stats, reveals solution, and flags an issue', async () => {
    renderAppAt('/practice');

    await waitFor(() => {
      expect(screen.getByText('Problems (2)')).toBeInTheDocument();
    });

    // Stats loaded from /api/v1/stats/me
    expect(await screen.findByText('#12')).toBeInTheDocument();

    // Filter by Mathematics using @jeelab/shared subject filter
    const subjectSelect = screen.getByLabelText('Subject');
    fireEvent.change(subjectSelect, { target: { value: 'Mathematics' } });

    await waitFor(() => {
      expect(screen.getByText('Problems (1)')).toBeInTheDocument();
    });

    // Chapter dropdown narrows to Mathematics chapters from @jeelab/shared
    expect(screen.getByRole('option', { name: 'Definite Integration' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Rotational Motion' })).toBeNull();

    // Reset back to All subjects and solve Physics single_choice question
    fireEvent.change(subjectSelect, { target: { value: '' } });
    await waitFor(() => {
      expect(screen.getByText('Problems (2)')).toBeInTheDocument();
    });

    const optionA = await screen.findByRole('radio', { name: /\(A\)/i });
    const clearBtn = screen.getByRole('button', { name: 'Clear selection' });
    const submitBtn = screen.getByRole('button', { name: 'Submit Answer' });
    expect(clearBtn).toBeDisabled();
    expect(submitBtn).toBeDisabled();

    fireEvent.click(optionA);
    expect(optionA).toBeChecked();
    expect(clearBtn).toBeEnabled();
    expect(submitBtn).toBeEnabled();

    fireEvent.click(clearBtn);
    expect(optionA).not.toBeChecked();
    expect(clearBtn).toBeDisabled();
    expect(submitBtn).toBeDisabled();

    fireEvent.click(optionA);
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(screen.getByText('Correct answer!')).toBeInTheDocument();
    });
    expect(screen.getByText('+3 marks')).toBeInTheDocument();
    expect(screen.getByText('Step-by-step Derivation')).toBeInTheDocument();
    expect(screen.getByText('Ignored rotational inertia')).toBeInTheDocument();

    // Stats refetched from /api/v1/stats/me
    await waitFor(() => {
      expect(screen.getByText('#4')).toBeInTheDocument();
    });

    // Flag issue modal submits to /flag and removes auto-quarantined question
    fireEvent.click(screen.getByRole('button', { name: /Flag Issue/i }));
    fireEvent.change(screen.getByLabelText(/Details/i), {
      target: { value: 'Testing quarantine flow' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit flag' }));

    await waitFor(() => {
      expect(screen.getByText(/auto-quarantined/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    await waitFor(() => {
      expect(screen.getByText('Problems (1)')).toBeInTheDocument();
    });
  });

  it('renders /review as an isolation placeholder without calling invented admin routes', async () => {
    renderAppAt('/review');

    expect(
      await screen.findByRole('heading', {
        name: /Admin Quarantine Review Queue Unavailable on BFF/i,
      }),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/jeelab_bff/i).length).toBeGreaterThan(0);
    expect(fetchCalls.some((c) => /admin|quarantine|disagreements/i.test(c))).toBe(false);
  });

  it('supports login/logout and numerical submission format', async () => {
    signedIn = false;
    renderAppAt('/practice');

    // Unauthenticated prompt shows sign-in button
    const signInTrigger = await screen.findByRole('button', { name: 'Sign in to track XP' });
    fireEvent.click(signInTrigger);

    // Mock login endpoint
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = init?.method ?? 'GET';
        if (url === '/api/v1/auth/login' && method === 'POST') {
          signedIn = true;
          return jsonResponse({ user: mockUser });
        }
        if (url === `/api/v1/questions/${Q_NUM_ID}/submit` && method === 'POST') {
          return jsonResponse(
            {
              submission_id: '55555555-5555-4555-8555-555555555555',
              question_id: Q_NUM_ID,
              is_correct: true,
              marks_awarded: 4,
              correct_answer: 3,
              numerical_tolerance: { min: 2.99, max: 3.01 },
              solution: 'Antiderivative evaluated at 1 and 0 gives 3.',
              solution_steps: [
                {
                  step_number: 1,
                  title: 'Integrate',
                  explanation: 'Compute $[x^3 + 2x]_0^1 = 3$.',
                },
              ],
              options: null,
            },
            201,
          );
        }
        return origFetch(input, init);
      }),
    );

    fireEvent.change(screen.getByLabelText('Email address'), {
      target: { value: 'aarav@example.com' },
    });
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'StrongPassword123!' },
    });
    const dialogButtons = screen.getAllByRole('button', { name: 'Sign in' });
    fireEvent.click(dialogButtons[dialogButtons.length - 1]!);

    expect(await screen.findByText('Aarav Sharma')).toBeInTheDocument();

    // Select numerical Mathematics question
    const mathButton = await screen.findByRole('button', {
      name: /Mathematics · Definite Integration/i,
    });
    fireEvent.click(mathButton);

    const numInput = await screen.findByLabelText('Numerical Answer');
    fireEvent.change(numInput, { target: { value: '3.0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit Answer' }));

    expect(await screen.findByText('Correct answer!')).toBeInTheDocument();
    expect(screen.getByText('+4 marks')).toBeInTheDocument();
    expect(screen.getByText(/accepted range: \[2.99, 3.01\]/i)).toBeInTheDocument();
  });

  it('supports multi_correct, match_list matrix, and paragraph sub-question inputs', async () => {
    const Q_MULTI_ID = '66666666-6666-4666-8666-666666666666';
    const Q_MATCH_ID = '77777777-7777-4777-8777-777777777777';
    const Q_PARA_ID = '88888888-8888-4888-8888-888888888888';

    const formatSummaries: PublicQuestionSummary[] = [
      {
        id: Q_MULTI_ID,
        statement: 'Select all valid statements for $[\\text{Ni(CN)}_4]^{2-}$.',
        question_type: 'multi_correct',
        subject: 'Chemistry',
        sub_branch: 'inorganic_chem',
        chapter: 'Coordination Compounds',
        topic: 'Crystal Field Theory',
        difficulty: 'hard',
        estimated_solve_time: 180,
        has_diagram: false,
        status: 'published',
        created_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: Q_MATCH_ID,
        statement: 'Match List I reagents with List II stereochemical outcomes.',
        question_type: 'match_list',
        subject: 'Chemistry',
        sub_branch: 'organic_chem',
        chapter: 'Haloalkanes and Haloarenes',
        topic: 'Nucleophilic Substitution',
        difficulty: 'medium',
        estimated_solve_time: 150,
        has_diagram: false,
        status: 'published',
        created_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: Q_PARA_ID,
        statement: 'Answer the following two questions based on the passage.',
        question_type: 'paragraph',
        subject: 'Chemistry',
        sub_branch: 'physical_chem',
        chapter: 'Chemical Thermodynamics',
        topic: 'Isothermal Expansion',
        difficulty: 'rank_decider',
        estimated_solve_time: 240,
        has_diagram: false,
        status: 'published',
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ];

    const formatDetails: Record<string, PublicQuestionDetail> = {
      [Q_MULTI_ID]: {
        ...formatSummaries[0]!,
        options: [
          { key: 'A', text: 'Square planar' },
          { key: 'B', text: 'Diamagnetic' },
          { key: 'C', text: 'Paramagnetic' },
        ],
        numerical_tolerance: null,
        diagram_source: null,
        diagram_url: null,
      },
      [Q_MATCH_ID]: {
        ...formatSummaries[1]!,
        options: {
          list_i: [
            { key: 'P', text: 'SN2' },
            { key: 'Q', text: 'E2' },
          ],
          list_ii: [
            { key: '1', text: 'Inversion' },
            { key: '2', text: 'Anti-periplanar' },
          ],
        },
        numerical_tolerance: null,
        diagram_source: null,
        diagram_url: null,
      },
      [Q_PARA_ID]: {
        ...formatSummaries[2]!,
        options: {
          stem: 'One mole of ideal gas expands isothermally at $300\\text{ K}$.',
          sub_questions: [
            {
              id: 'q1',
              prompt: 'Change in $\\Delta U$?',
              question_type: 'single_choice',
              options: [
                { key: 'A', text: 'Zero' },
                { key: 'B', text: 'Positive' },
              ],
            },
            {
              id: 'q2',
              prompt: 'Value of $W/(RT)$ when $V_2 = eV_1$?',
              question_type: 'numerical',
              numerical_tolerance: { min: 0.99, max: 1.01 },
            },
          ],
        },
        numerical_tolerance: null,
        diagram_source: null,
        diagram_url: null,
      },
    };

    const submittedPayloads: Array<{ id: string; selected_answer: unknown }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = init?.method ?? 'GET';

        if (url === '/health') {
          return jsonResponse({
            status: 'ok',
            service: 'jeelab-api',
            database: 'up',
            latency_ms: 4,
            timestamp: '2026-12-12T00:00:00.000Z',
          });
        }
        if (url === '/api/v1/auth/me') {
          return jsonResponse({ user: mockUser });
        }
        if (url === '/api/v1/stats/me') {
          return jsonResponse(statsState);
        }
        if (url.startsWith('/api/v1/questions?')) {
          return jsonResponse({
            items: formatSummaries,
            page: 1,
            limit: 20,
            total: formatSummaries.length,
          });
        }
        for (const id of [Q_MULTI_ID, Q_MATCH_ID, Q_PARA_ID]) {
          if (url === `/api/v1/questions/${id}`) {
            return jsonResponse(formatDetails[id]);
          }
          if (url === `/api/v1/questions/${id}/submit` && method === 'POST') {
            const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
              selected_answer: unknown;
            };
            submittedPayloads.push({ id, selected_answer: parsedBody.selected_answer });
            return jsonResponse(
              {
                submission_id: '99999999-9999-4999-8999-999999999999',
                question_id: id,
                is_correct: true,
                marks_awarded: 3,
                correct_answer: parsedBody.selected_answer,
                numerical_tolerance: null,
                solution: 'Verified solution.',
                solution_steps: [
                  { step_number: 1, title: 'Step', explanation: 'Verified.' },
                ],
                options: formatDetails[id]!.options,
              },
              201,
            );
          }
        }
        return jsonResponse({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404);
      }),
    );

    renderAppAt('/practice');

    // 1. multi_correct
    const checkA = await screen.findByRole('checkbox', { name: /\(A\)/i });
    const checkB = screen.getByRole('checkbox', { name: /\(B\)/i });
    fireEvent.click(checkA);
    fireEvent.click(checkB);
    fireEvent.click(screen.getByRole('button', { name: 'Submit Answer' }));
    expect(await screen.findByText('Correct answer!')).toBeInTheDocument();

    // 2. match_list matrix
    fireEvent.click(
      screen.getByRole('button', { name: /Chemistry · Haloalkanes and Haloarenes/i }),
    );
    fireEvent.click(await screen.findByLabelText('Match P to 1'));
    fireEvent.click(screen.getByLabelText('Match Q to 2'));
    fireEvent.click(screen.getByRole('button', { name: 'Submit Answer' }));
    expect(await screen.findByText('Correct answer!')).toBeInTheDocument();

    // 3. paragraph
    fireEvent.click(
      screen.getByRole('button', { name: /Chemistry · Chemical Thermodynamics/i }),
    );
    fireEvent.click(await screen.findByRole('radio', { name: /\(A\)/i }));
    fireEvent.change(screen.getByLabelText('Numerical answer for sub-question q2'), {
      target: { value: '1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit Answer' }));
    expect(await screen.findByText('Correct answer!')).toBeInTheDocument();

    expect(submittedPayloads).toEqual([
      { id: Q_MULTI_ID, selected_answer: ['A', 'B'] },
      { id: Q_MATCH_ID, selected_answer: { P: ['1'], Q: ['2'] } },
      { id: Q_PARA_ID, selected_answer: { q1: 'A', q2: 1 } },
    ]);
  });
});
