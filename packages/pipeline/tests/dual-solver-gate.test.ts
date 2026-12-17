import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  runSympySandbox,
  type SympySandboxExecutionResult,
} from '@jeelab/sandbox-orchestrator';
import { QuestionCostTracker } from '../src/llm/cost-tracker.js';
import {
  createGeminiProviders,
  type GoogleGenAIClientLike,
} from '../src/llm/gemini-provider.js';
import { createMockProviders } from '../src/llm/mock-providers.js';
import type { SolverLlmProvider } from '../src/llm/provider.js';
import type { SqlQueryable } from '../src/stage1/atomic-concept-sampler.js';
import {
  createInMemoryGateLogWriter,
  createPostgresGateLogWriter,
} from '../src/stage3/vlm-consistency-gate.js';
import {
  AntiWrongPhysicsError,
  DualSolverGateError,
  assertDualSolverGatePassed,
  runDualSolverGate,
  solverMatchesStage2Answer,
} from '../src/stage4/dual-solver-gate.js';
import {
  createMockQuestionDraft,
  createMockSolverPayload,
} from './helpers/mock-factories.js';

function createPassingMockSandbox() {
  return vi.fn(
    async (input): Promise<SympySandboxExecutionResult> => ({
      ok: true,
      status: 'passed',
      question_type: input.question_type ?? null,
      stdout: 'verified_in_repl',
      stderr: '',
      duration_ms: 8,
      diagram_svg: null,
      containerName: 'jeelab-sandbox-sympy-mock',
      image: 'jeelab-sympy-sandbox',
      exitCode: 0,
      timedOut: false,
      oomKilled: false,
      orchestratorDurationMs: 12,
    }),
  );
}

describe('Task 3.7 (dual-solver): Stage 4 Assumption-First Dual Solvers & Symbolic Tie-Breaker', () => {
  it('solves blind without leaking Stage 2 answer/solution, supports @google/genai dual configs, and logs unanimous pass', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft({
      question_type: 'numerical',
      options: null,
      correct_answer: 4.0,
      numerical_tolerance: { min: 3.99, max: 4.01 },
      solution: 'SECRET_STAGE2_DERIVATION',
      verification_script: 'SECRET_STAGE2_SCRIPT = 4',
    });

    const receivedInputs: unknown[] = [];
    const stubClient: GoogleGenAIClientLike = {
      models: {
        generateContent: vi.fn(async ({ model, contents }) => {
          const parsedInput = JSON.parse(String(contents)) as Record<string, unknown>;
          receivedInputs.push(parsedInput);
          const isA = model === 'gemini-2.5-pro';
          return {
            text: JSON.stringify({
              solver_id: isA ? 'solver_a' : 'solver_b',
              model,
              assumptions: ['Motion occurs in a single vertical plane without slipping'],
              boundary_conditions: ['Block starts from rest at t = 0'],
              conservation_laws: ['Conservation of mechanical energy'],
              reasoning_before_code:
                'Establish Lagrangian/Newtonian constraint equations before executing SymPy.',
              python_script: 'import sympy as sp\nans = sp.Rational(4, 1)',
              final_answer: isA ? 4.0 : 4.005,
              is_underspecified: false,
            }),
            usageMetadata: {
              promptTokenCount: 400,
              candidatesTokenCount: 200,
              totalTokenCount: 600,
            },
          };
        }),
        embedContent: vi.fn(),
      },
    };

    const geminiProviders = createGeminiProviders({
      apiKey: 'test-gemini-key',
      client: stubClient,
      models: { solverA: 'gemini-2.5-pro', solverB: 'gemini-2.5-flash' },
    });

    const sandboxSpy = createPassingMockSandbox();
    const gateWriter = createInMemoryGateLogWriter();
    const tracker = new QuestionCostTracker({ questionId });

    const output = await runDualSolverGate({
      questionId,
      draft,
      providers: geminiProviders,
      costTracker: tracker,
      runSympySandbox: sandboxSpy,
      gateLogWriter: gateWriter,
    });

    expect(output.passed).toBe(true);
    expect(output.agreement_type).toBe('unanimous');
    expect(output.is_rank_decider).toBe(false);
    expect(output.ambiguity_check_passed).toBe(true);
    expect(output.route_to_repair).toBe(false);
    expect(output.solver_a_model).toBe('gemini-2.5-pro');
    expect(output.solver_b_model).toBe('gemini-2.5-flash');
    expect(output.solver_a_sandbox_passed).toBe(true);
    expect(output.solver_b_sandbox_passed).toBe(true);
    expect(sandboxSpy).toHaveBeenCalledTimes(2);
    expect(tracker.getEntries()).toHaveLength(2);
    expect(gateWriter.getLogs()).toHaveLength(1);
    expect(output.gateLog.gate_name).toBe('dual_solver');
    expect(output.gateLog.solver_a_assumptions?.length).toBeGreaterThan(0);
    expect(output.gateLog.solver_b_assumptions?.length).toBeGreaterThan(0);

    // Ensure blind inputs NEVER leaked Stage 2 answer, solution, or script
    for (const blind of receivedInputs) {
      const serialized = JSON.stringify(blind);
      expect(serialized).not.toContain('correct_answer');
      expect(serialized).not.toContain('SECRET_STAGE2_DERIVATION');
      expect(serialized).not.toContain('SECRET_STAGE2_SCRIPT');
    }

    // Verify Postgres gate log writer SQL compatibility
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const mockDb: SqlQueryable = {
      async query(sql, params) {
        queries.push({ sql, params });
        return { rows: [] };
      },
    };
    await createPostgresGateLogWriter(mockDb).writeGateLog(output.gateLog);
    expect(queries[0]!.sql).toContain('INSERT INTO public.validation_gate_logs');
    expect(queries[0]!.params?.[1]).toBe('dual_solver');
    expect(queries[0]!.params?.[2]).toBe(true);
  });

  it('enforces Anti-"Wrong Physics" Rule: rejects empty assumptions, code-before-reasoning, missing boundary/conservation conditions, and identical solver models', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft({ sub_branch: 'physics' });
    const sandboxSpy = createPassingMockSandbox();

    // 1. Direct provider with empty assumptions[] (bypassing mock-providers parse)
    const emptyAssumptionsSolverA: SolverLlmProvider = {
      solverId: 'solver_a',
      model: 'gemini-2.5-pro',
      async solveBlind() {
        return {
          data: {
            solver_id: 'solver_a',
            model: 'gemini-2.5-pro',
            assumptions: [],
            boundary_conditions: ['t = 0'],
            conservation_laws: ['Energy conservation'],
            reasoning_before_code: 'Solve energy balance before coding.',
            python_script: 'print("A")',
            final_answer: 'A',
            is_underspecified: false,
          },
          meta: {
            model: 'gemini-2.5-pro',
            role: 'solver_a',
            stage: 'stage4_solver_a',
            latencyMs: 1,
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
            estimatedCostUsd: 0.001,
          },
        };
      },
    };

    const validProviders = createMockProviders();

    await expect(
      runDualSolverGate({
        questionId,
        draft,
        providers: { solverA: emptyAssumptionsSolverA, solverB: validProviders.solverB },
        runSympySandbox: sandboxSpy,
      }),
    ).rejects.toBeInstanceOf(AntiWrongPhysicsError);

    // 2. Writes Python code directly into reasoning_before_code
    const codeFirstProviders = createMockProviders({
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-2.5-pro',
          reasoning_before_code: 'import sympy as sp\nans = sp.solve(x - 1)',
          python_script: 'import sympy as sp\nans = sp.solve(x - 1)',
        }),
    });

    await expect(
      runDualSolverGate({
        questionId,
        draft,
        providers: codeFirstProviders,
        runSympySandbox: sandboxSpy,
      }),
    ).rejects.toThrow(/reasoning_before_code/i);

    // 3. Omits boundary_conditions or conservation_laws in physics
    const missingBoundaryProviders = createMockProviders({
      solveBlindB: () =>
        createMockSolverPayload({
          solver_id: 'solver_b',
          model: 'gemini-2.5-flash',
          boundary_conditions: [],
        }),
    });

    await expect(
      runDualSolverGate({
        questionId,
        draft,
        providers: missingBoundaryProviders,
        runSympySandbox: sandboxSpy,
      }),
    ).rejects.toThrow(/boundary_conditions/i);

    const missingConservationProviders = createMockProviders({
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-2.5-pro',
          conservation_laws: [],
        }),
    });

    await expect(
      runDualSolverGate({
        questionId,
        draft,
        providers: missingConservationProviders,
        runSympySandbox: sandboxSpy,
      }),
    ).rejects.toThrow(/conservation_laws/i);

    // 4. Rejects non-independent identical Solver A and Solver B models
    const duplicateModelProviders = createMockProviders({
      solverAModel: 'gemini-2.5-pro',
      solverBModel: 'gemini-2.5-pro',
    });

    await expect(
      runDualSolverGate({
        questionId,
        draft,
        providers: duplicateModelProviders,
        runSympySandbox: sandboxSpy,
      }),
    ).rejects.toThrow(/distinct Solver A and Solver B/i);
  });

  it('handles Solver A + Stage 2 tiebreak (Rank-Decider) and routes ambiguity or dual disagreement to repair', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft({
      question_type: 'multi_correct',
      options: [
        { key: 'A', text: 'First true statement' },
        { key: 'B', text: 'Second true statement' },
        { key: 'C', text: 'Trap option', misconception: 'Ignored pseudo-force' },
        { key: 'D', text: 'Wrong sign', misconception: 'Sign error' },
      ],
      correct_answer: ['A', 'B'],
    });
    const sandboxSpy = createPassingMockSandbox();

    // 1. Solver A matches ['B', 'A'] (order-independent) while Solver B gets tricked by ['C']
    const rankDeciderProviders = createMockProviders({
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-2.5-pro',
          final_answer: ['B', 'A'],
        }),
      solveBlindB: () =>
        createMockSolverPayload({
          solver_id: 'solver_b',
          model: 'gemini-2.5-flash',
          final_answer: ['C'],
          ambiguity_notes: 'Chose C by ignoring non-inertial frame pseudo-force.',
        }),
    });

    const tiebreakOut = await runDualSolverGate({
      questionId,
      draft,
      providers: rankDeciderProviders,
      runSympySandbox: sandboxSpy,
    });

    expect(tiebreakOut.passed).toBe(true);
    expect(tiebreakOut.agreement_type).toBe('symbolic_tiebreak');
    expect(tiebreakOut.is_rank_decider).toBe(true);
    expect(tiebreakOut.ambiguity_check_passed).toBe(true);
    expect(tiebreakOut.route_to_repair).toBe(false);

    // 2. If ambiguity check detects missing condition/ambiguity, symbolic tiebreak fails -> repair
    const ambiguousTiebreakProviders = createMockProviders({
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-2.5-pro',
          final_answer: ['A', 'B'],
        }),
      solveBlindB: () =>
        createMockSolverPayload({
          solver_id: 'solver_b',
          model: 'gemini-2.5-flash',
          final_answer: ['C'],
          ambiguity_notes: 'Problem is ambiguous due to missing parameter.',
        }),
    });

    const ambiguousOut = await runDualSolverGate({
      questionId,
      draft,
      providers: ambiguousTiebreakProviders,
      runSympySandbox: sandboxSpy,
    });
    expect(ambiguousOut.passed).toBe(false);
    expect(ambiguousOut.agreement_type).toBeNull();
    expect(ambiguousOut.ambiguity_check_passed).toBe(false);
    expect(ambiguousOut.route_to_repair).toBe(true);

    // 3. Both solvers disagree with Stage 2 -> route to repair loop
    const bothWrongProviders = createMockProviders({
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-2.5-pro',
          final_answer: ['C'],
        }),
      solveBlindB: () =>
        createMockSolverPayload({
          solver_id: 'solver_b',
          model: 'gemini-2.5-flash',
          final_answer: ['D'],
        }),
    });

    const failOut = await runDualSolverGate({
      questionId,
      draft,
      providers: bothWrongProviders,
      runSympySandbox: sandboxSpy,
    });
    expect(failOut.passed).toBe(false);
    expect(failOut.route_to_repair).toBe(true);
    expect(failOut.agreement_type).toBeNull();
    expect(() => assertDualSolverGatePassed(failOut)).toThrow(DualSolverGateError);

    // 4. Underspecified problem flagged by either solver -> route to repair loop
    const underspecifiedProviders = createMockProviders({
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-2.5-pro',
          final_answer: ['A', 'B'],
          is_underspecified: true,
          ambiguity_notes: 'Coefficient of restitution is omitted.',
        }),
      solveBlindB: () =>
        createMockSolverPayload({
          solver_id: 'solver_b',
          model: 'gemini-2.5-flash',
          final_answer: ['A', 'B'],
        }),
    });

    const underspecOut = await runDualSolverGate({
      questionId,
      draft,
      providers: underspecifiedProviders,
      runSympySandbox: sandboxSpy,
    });
    expect(underspecOut.passed).toBe(false);
    expect(underspecOut.route_to_repair).toBe(true);
    expect(underspecOut.discrepancy_summary).toContain('underspecified');
  });

  it('wires both solvers to the real Phase 2 jeelab-sympy-sandbox REPL and routes sandbox crashes to repair', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft({
      sub_branch: 'math',
      subject: 'Mathematics',
      chapter: 'Definite Integration',
      statement: 'Evaluate $\\int_0^1 (3x^2 + 2) dx$.',
      question_type: 'numerical',
      options: null,
      correct_answer: 3,
      numerical_tolerance: { min: 2.99, max: 3.01 },
      declared_constants: {},
    });

    const realDockerProviders = createMockProviders({
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-2.5-pro',
          assumptions: ['Integrand is continuous polynomial on [0, 1]'],
          boundary_conditions: ['x in [0, 1]'],
          conservation_laws: [],
          reasoning_before_code: 'Integrate 3x^2 + 2 symbolically over [0, 1].',
          python_script: [
            'import sympy as sp',
            'x = sp.Symbol("x")',
            'val = sp.integrate(3*x**2 + 2, (x, 0, 1))',
            'assert val == 3',
            'print(val)',
          ].join('\n'),
          final_answer: 3,
        }),
      solveBlindB: () =>
        createMockSolverPayload({
          solver_id: 'solver_b',
          model: 'gemini-2.5-flash',
          assumptions: ['Fundamental theorem of calculus applies'],
          boundary_conditions: ['Evaluate antiderivative at x=1 and x=0'],
          conservation_laws: [],
          reasoning_before_code: 'Evaluate F(1) - F(0) for F(x) = x^3 + 2x.',
          python_script: [
            'import sympy as sp',
            'F = lambda t: t**3 + 2*t',
            'ans = F(1) - F(0)',
            'assert ans == 3',
          ].join('\n'),
          final_answer: 3,
        }),
    });

    const realOut = await runDualSolverGate({
      questionId,
      draft,
      providers: realDockerProviders,
      runSympySandbox,
    });

    expect(realOut.passed).toBe(true);
    expect(realOut.agreement_type).toBe('unanimous');
    expect(realOut.solver_a_sandbox_passed).toBe(true);
    expect(realOut.solver_b_sandbox_passed).toBe(true);
    expect(String(realOut.solver_a_output.sandbox_output?.containerName)).toMatch(
      /^jeelab-sandbox-sympy-/,
    );
    expect(String(realOut.solver_a_output.sandbox_output?.stdout).trim()).toBe('3');

    // Crashing Python REPL script on Solver A fails the gate and routes to repair
    const crashingProviders = createMockProviders({
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-2.5-pro',
          assumptions: ['Integrand is continuous'],
          boundary_conditions: ['x in [0, 1]'],
          conservation_laws: [],
          reasoning_before_code: 'Check value via SymPy assertion.',
          python_script: 'import sympy as sp\nassert 1 == 2, "broken derivation"',
          final_answer: 3,
        }),
      solveBlindB: async (inp, ctx) =>
        (await realDockerProviders.solverB.solveBlind(inp, ctx)).data,
    });

    const crashOut = await runDualSolverGate({
      questionId,
      draft,
      providers: crashingProviders,
      runSympySandbox,
    });
    expect(crashOut.passed).toBe(false);
    expect(crashOut.solver_a_sandbox_passed).toBe(false);
    expect(crashOut.route_to_repair).toBe(true);

    // Check paragraph matching helper
    const paragraphDraft = createMockQuestionDraft({
      question_type: 'paragraph',
      options: {
        stem: 'Consider an ideal gas ($R = 8.314$).',
        sub_questions: [
          {
            id: 'q1',
            prompt: 'Select sign.',
            question_type: 'single_choice',
            options: [
              { key: 'A', text: 'Zero' },
              { key: 'B', text: 'Positive' },
            ],
          },
          {
            id: 'q2',
            prompt: 'Numeric value.',
            question_type: 'numerical',
            numerical_tolerance: { min: 0.99, max: 1.01 },
          },
        ],
      },
      correct_answer: { q1: 'A', q2: 1 },
      declared_constants: { R: 8.314 },
    });
    expect(solverMatchesStage2Answer(paragraphDraft, { q1: 'A', q2: 1.005 })).toBe(true);
    expect(solverMatchesStage2Answer(paragraphDraft, { q1: 'A', q2: 1.2 })).toBe(false);
  });

  it('runs Solver A and Pro Solver B concurrently in parallel even when Solver A disagrees (returning full Solver B reasoning)', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft({
      sub_branch: 'physics',
      question_type: 'numerical',
      correct_answer: 12,
      numerical_tolerance: { min: 11.9, max: 12.1 },
    });

    // 1. Solver A disagrees AND Solver B runs concurrently -> returns disagreement from both solvers
    const solveBlindBWrongSpy = vi.fn(async () =>
      createMockSolverPayload({
        solver_id: 'solver_b',
        model: 'gemini-3.1-pro-preview',
        final_answer: 12,
      }),
    );
    const gateWriterWrong = createInMemoryGateLogWriter();
    const wrongProviders = createMockProviders({
      solverAModel: 'gemini-3.8-flash',
      solverBModel: 'gemini-3.1-pro-preview',
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-3.8-flash',
          final_answer: 99,
        }),
      solveBlindB: solveBlindBWrongSpy,
    });

    const wrongOut = await runDualSolverGate({
      questionId,
      draft,
      providers: { solverA: wrongProviders.solverA, solverB: wrongProviders.solverB },
      runSympySandbox: createPassingMockSandbox(),
      gateLogWriter: gateWriterWrong,
    });
    expect(wrongOut.passed).toBe(false);
    expect(wrongOut.route_to_repair).toBe(true);
    expect(solveBlindBWrongSpy).toHaveBeenCalledTimes(1);
    expect(wrongOut.solver_b_output.final_answer).toBe(12);
    expect(wrongOut.discrepancy_summary).toContain('Solver A answered 99 != Stage 2 12');

    // 2. Concurrent Promise.all execution verifies Solver B starts before Solver A resolves
    let resolveA!: (val: ReturnType<typeof createMockSolverPayload>) => void;
    let solverBStartedWhileAPending = false;
    const parallelGate = runDualSolverGate({
      questionId,
      draft,
      providers: {
        solverA: {
          solverId: 'solver_a',
          model: 'gemini-3.8-flash',
          solveBlind: () =>
            new Promise<ReturnType<typeof createMockSolverPayload>>((resolve) => {
              resolveA = resolve;
            }).then((data) => ({
              data,
              meta: {
                model: 'gemini-3.8-flash',
                role: 'solver_a' as const,
                stage: 'stage4_solver_a',
                latencyMs: 1,
                usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                estimatedCostUsd: 0.001,
              },
            })),
        },
        solverB: {
          solverId: 'solver_b',
          model: 'gemini-3.1-pro-preview',
          solveBlind: async () => {
            solverBStartedWhileAPending = true;
            return {
              data: createMockSolverPayload({
                solver_id: 'solver_b',
                model: 'gemini-3.1-pro-preview',
                final_answer: 12,
              }),
              meta: {
                model: 'gemini-3.1-pro-preview',
                role: 'solver_b' as const,
                stage: 'stage4_solver_b',
                latencyMs: 1,
                usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                estimatedCostUsd: 0.002,
              },
            };
          },
        },
      },
      runSympySandbox: createPassingMockSandbox(),
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(solverBStartedWhileAPending).toBe(true);
    resolveA(
      createMockSolverPayload({
        solver_id: 'solver_a',
        model: 'gemini-3.8-flash',
        final_answer: 12,
      }),
    );
    const parallelOut = await parallelGate;
    expect(parallelOut.passed).toBe(true);
    expect(parallelOut.agreement_type).toBe('unanimous');
  });
});
