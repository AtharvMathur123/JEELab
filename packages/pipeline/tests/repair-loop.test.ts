import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SympySandboxExecutionResult } from '@jeelab/sandbox-orchestrator';
import {
  QuestionBudgetExceededError,
  QuestionCostTracker,
} from '../src/llm/cost-tracker.js';
import { createMockProviders } from '../src/llm/mock-providers.js';
import type { RepairDraftInput } from '../src/llm/provider.js';
import type { SqlQueryable } from '../src/stage1/atomic-concept-sampler.js';
import { RdkitVerificationError } from '../src/stage2/rdkit-worker.js';
import { SympyVerificationError } from '../src/stage2/sympy-worker.js';
import {
  VlmConsistencyGateError,
  assertVlmGatePassed,
  createInMemoryGateLogWriter,
  runVlmConsistencyGate,
} from '../src/stage3/vlm-consistency-gate.js';
import {
  assertDualSolverGatePassed,
  runDualSolverGate,
} from '../src/stage4/dual-solver-gate.js';
import {
  createInMemoryRepairStateStore,
  createPostgresRepairStateStore,
  extractRepairFeedback,
  runRepairLoop,
} from '../src/stage4/repair-loop.js';
import {
  createMockIdeationComposition,
  createMockQuestionDraft,
  createMockSolverPayload,
} from './helpers/mock-factories.js';

function createMockPassingSympyRepl() {
  return vi.fn(
    async (): Promise<SympySandboxExecutionResult> => ({
      ok: true,
      status: 'passed',
      question_type: null,
      stdout: 'ok',
      stderr: '',
      duration_ms: 5,
      diagram_svg: null,
      containerName: 'jeelab-sandbox-sympy-repair-test',
      image: 'jeelab-sympy-sandbox',
      exitCode: 0,
      timedOut: false,
      oomKilled: false,
      orchestratorDurationMs: 10,
    }),
  );
}

describe('Task 3.9: Cost-Bounded 3-Iteration Verifier-Guided Repair Loop', () => {
  it('transitions draft -> repairing and feeds exact SymPy/RDKit tracebacks back to generator until verified', async () => {
    const composition = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'single_choice',
    });
    const initialDraft = createMockQuestionDraft({
      batch_id: composition.batchId,
      options: [
        { key: 'A', text: '$1/\\sqrt{2}$' },
        { key: 'B', text: '$\\sqrt{2}/2$' },
        { key: 'C', text: '$1/2$' },
        { key: 'D', text: '$1$' },
      ],
      distractors_verified: false,
    });

    const receivedInputs: RepairDraftInput[] = [];
    const providers = createMockProviders({
      repairDraft: (input) => {
        receivedInputs.push(input);
        if (input.attempt === 1) {
          // Still keeps a duplicate expression on attempt 1 to exercise repairing -> repairing
          return {
            draft: {
              ...input.previousDraft,
              statement: `${input.previousDraft.statement} (rev 1)`,
            },
            repairSummary: 'Attempt 1 adjusted wording but left distractor B.',
          };
        }
        return {
          draft: {
            ...input.previousDraft,
            options: [
              { key: 'A', text: '$1/\\sqrt{2}$' },
              { key: 'B', text: '$1/3$' },
              { key: 'C', text: '$1/2$' },
              { key: 'D', text: '$1$' },
            ],
            distractors_verified: true,
            verification_output: { status: 'passed', distractors_verified: true },
          },
          repairSummary: 'Attempt 2 replaced equivalent distractor B with 1/3.',
        };
      },
    });

    const store = createInMemoryRepairStateStore();
    const tracker = new QuestionCostTracker({
      questionId: composition.questionId,
      maxTokens: 20_000,
      maxCostUsd: 0.25,
    });

    const sympyFailure = new SympyVerificationError(
      'SymPy sandbox verification failed (DistractorEquivalenceError): option A == option B',
      {
        failureStage: 'stage2_sympy_sandbox',
        errorType: 'DistractorEquivalenceError',
        traceback: 'Traceback (most recent call last):\n  File "validators.py", line 42\nDistractorEquivalenceError: simplify(1/sqrt(2) - sqrt(2)/2) == 0',
      },
    );

    const result = await runRepairLoop({
      questionId: composition.questionId,
      batchId: composition.batchId,
      composition,
      initialDraft,
      initialStatus: 'draft',
      initialFailure: sympyFailure,
      providers,
      costTracker: tracker,
      stateStore: store,
      verifyCandidate: async ({ attempt, draft }) => {
        if (attempt === 1) {
          return {
            passed: false,
            failure: new RdkitVerificationError(
              'Secondary verification check failed on attempt 1',
              {
                failureStage: 'stage2_rdkit_sandbox',
                traceback: 'SanitizeMolError: Explicit valence for atom # 2 C is greater than permitted',
              },
            ),
          };
        }
        expect(draft.distractors_verified).toBe(true);
        return { passed: true };
      },
    });

    expect(result.repaired).toBe(true);
    expect(result.status).toBe('repairing');
    expect(result.haltedReason).toBeNull();
    expect(result.attemptsUsed).toBe(2);
    expect(result.disagreement).toBeNull();
    expect(receivedInputs).toHaveLength(2);
    expect(receivedInputs[0]!.failureStage).toBe('stage2_sympy_sandbox');
    expect(receivedInputs[0]!.traceback).toContain('DistractorEquivalenceError');
    expect(receivedInputs[0]!.feedback).toContain('simplify(1/sqrt(2) - sqrt(2)/2) == 0');
    expect(receivedInputs[1]!.failureStage).toBe('stage2_rdkit_sandbox');
    expect(receivedInputs[1]!.traceback).toContain('SanitizeMolError');

    expect(store.getTransitions()).toEqual([
      expect.objectContaining({
        questionId: composition.questionId,
        fromStatus: 'draft',
        toStatus: 'repairing',
        repairAttempt: 1,
      }),
      expect.objectContaining({
        questionId: composition.questionId,
        fromStatus: 'repairing',
        toStatus: 'repairing',
        repairAttempt: 2,
      }),
    ]);
    expect(store.getDisagreements()).toHaveLength(0);
  });

  it('feeds VLM visual critiques and Dual-Solver discrepancies back into generator and recovers', async () => {
    // 1. VLM visual critique recovery
    const vlmComp = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'single_choice',
    });
    const brokenSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><text x="10" y="20">alpha</text></svg>';
    const fixedSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><text x="10" y="20">theta</text></svg>';

    const vlmDraft = createMockQuestionDraft({
      batch_id: vlmComp.batchId,
      diagram_source: brokenSvg,
      statement: 'A block slides down a smooth incline of angle $\\theta = 30^\\circ$ ($g = 10\\text{ m/s}^2$).',
    });

    const vlmGateWriter = createInMemoryGateLogWriter();
    const vlmProviders = createMockProviders({
      verifyDiagramConsistency: ({ diagramSvg }) => {
        if (diagramSvg.includes('>alpha<')) {
          return {
            passed: false,
            labels_match: false,
            angles_and_geometry_match: true,
            stereocenters_match: true,
            has_visual_overlap: true,
            critique: 'Diagram labels incline angle as alpha instead of theta and overlaps force vector.',
            issues: ['Label mismatch: alpha vs theta', 'Overlapping label near wedge apex'],
          };
        }
        return {
          passed: true,
          labels_match: true,
          angles_and_geometry_match: true,
          stereocenters_match: true,
          has_visual_overlap: false,
          critique: 'Label theta and geometry match cleanly.',
          issues: [],
        };
      },
      repairDraft: (input) => ({
        draft: {
          ...input.previousDraft,
          diagram_source: fixedSvg,
        },
        repairSummary: 'Updated diagram SVG label from alpha to theta and resolved overlap.',
      }),
    });

    const initialVlmRes = await runVlmConsistencyGate({
      questionId: vlmComp.questionId,
      draft: vlmDraft,
      providers: vlmProviders,
    });
    let vlmError: unknown;
    try {
      assertVlmGatePassed(initialVlmRes);
    } catch (err) {
      vlmError = err;
    }
    expect(vlmError).toBeInstanceOf(VlmConsistencyGateError);

    const vlmRepairRes = await runRepairLoop({
      questionId: vlmComp.questionId,
      batchId: vlmComp.batchId,
      composition: vlmComp,
      initialDraft: vlmDraft,
      initialFailure: vlmError,
      providers: vlmProviders,
      costTracker: new QuestionCostTracker({ questionId: vlmComp.questionId }),
      verifyCandidate: async ({ draft, costTracker }) => {
        const res = await runVlmConsistencyGate({
          questionId: vlmComp.questionId,
          draft,
          providers: vlmProviders,
          costTracker,
          gateLogWriter: vlmGateWriter,
        });
        assertVlmGatePassed(res);
        return { passed: true, gateLogs: res.gateLog ? [res.gateLog] : [] };
      },
    });

    expect(vlmRepairRes.repaired).toBe(true);
    expect(vlmRepairRes.attemptsUsed).toBe(1);
    expect(vlmRepairRes.finalDraft.diagram_source).toContain('>theta<');
    expect(vlmRepairRes.gateLogs.some((g) => g.gate_name === 'vlm' && g.passed)).toBe(true);

    // 2. Dual-Solver discrepancy recovery
    const dsComp = createMockIdeationComposition({
      sub_branch: 'physics',
      question_type: 'numerical',
    });
    const wrongSignDraft = createMockQuestionDraft({
      batch_id: dsComp.batchId,
      question_type: 'numerical',
      options: null,
      correct_answer: -4,
      numerical_tolerance: { min: -4.01, max: -3.99 },
      statement: 'Find magnitude of acceleration ($g = 10\\text{ m/s}^2$).',
    });

    const solverPromptsReceived: string[] = [];
    const dsProviders = createMockProviders({
      solveBlindA: (input) =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-2.5-pro',
          final_answer: 4,
          assumptions: ['Magnitude must be strictly positive'],
        }),
      solveBlindB: () =>
        createMockSolverPayload({
          solver_id: 'solver_b',
          model: 'gemini-2.5-flash',
          final_answer: 4,
          assumptions: ['Positive downward coordinate axis along incline'],
        }),
      repairDraft: (input) => {
        solverPromptsReceived.push(input.feedback);
        return {
          draft: {
            ...input.previousDraft,
            correct_answer: 4,
            numerical_tolerance: { min: 3.99, max: 4.01 },
          },
          repairSummary: 'Fixed sign error in Stage 2 answer from -4 to +4.',
        };
      },
    });

    const dsMockRepl = createMockPassingSympyRepl();
    const initialDsRes = await runDualSolverGate({
      questionId: dsComp.questionId,
      draft: wrongSignDraft,
      providers: dsProviders,
      runSympySandbox: dsMockRepl,
    });
    let dsErr: unknown;
    try {
      assertDualSolverGatePassed(initialDsRes);
    } catch (err) {
      dsErr = err;
    }

    const dsRepairRes = await runRepairLoop({
      questionId: dsComp.questionId,
      batchId: dsComp.batchId,
      composition: dsComp,
      initialDraft: wrongSignDraft,
      initialFailure: dsErr,
      providers: dsProviders,
      costTracker: new QuestionCostTracker({ questionId: dsComp.questionId }),
      verifyCandidate: async ({ draft, costTracker }) => {
        const res = await runDualSolverGate({
          questionId: dsComp.questionId,
          draft,
          providers: dsProviders,
          costTracker,
          runSympySandbox: dsMockRepl,
        });
        assertDualSolverGatePassed(res);
        return { passed: true, gateLogs: [res.gateLog] };
      },
    });

    expect(dsRepairRes.repaired).toBe(true);
    expect(dsRepairRes.attemptsUsed).toBe(1);
    expect(dsRepairRes.finalDraft.correct_answer).toBe(4);
    expect(solverPromptsReceived[0]).toContain('Solver A answered 4 != Stage 2 -4');
    expect(dsRepairRes.gateLogs.some((g) => g.gate_name === 'dual_solver' && g.passed)).toBe(true);
  });

  it('checks cost-tracker.ts BEFORE every LLM call and halts immediately into validation_disagreements on budget exhaustion', async () => {
    const composition = createMockIdeationComposition({
      sub_branch: 'math',
      question_type: 'single_choice',
    });
    const draft = createMockQuestionDraft({
      batch_id: composition.batchId,
      sub_branch: 'math',
      subject: 'Mathematics',
    });

    // Case A: Budget already exhausted before attempt 1 -> 0 LLM calls made
    const repairSpyZero = vi.fn();
    const exhaustedTracker = new QuestionCostTracker({
      questionId: composition.questionId,
      maxTokens: 1_500,
      maxCostUsd: 0.5,
      initialTokensUsed: 1_500,
      initialInputTokens: 1_000,
      initialOutputTokens: 500,
      initialCostUsd: 0.006,
    });
    const zeroStore = createInMemoryRepairStateStore();
    const zeroProviders = createMockProviders({
      repairDraft: repairSpyZero,
    });

    const zeroRes = await runRepairLoop({
      questionId: composition.questionId,
      batchId: composition.batchId,
      composition,
      initialDraft: draft,
      initialFailure: {
        failureStage: 'stage2_sympy_sandbox',
        feedback: 'Initial traceback before budget exhaustion',
        traceback: 'ZeroDivisionError: division by zero',
      },
      providers: zeroProviders,
      costTracker: exhaustedTracker,
      stateStore: zeroStore,
      verifyCandidate: async () => ({ passed: false, failure: 'unreachable' }),
    });

    expect(zeroRes.repaired).toBe(false);
    expect(zeroRes.haltedReason).toBe('budget_exhausted');
    expect(zeroRes.attemptsUsed).toBe(0);
    expect(zeroRes.status).toBe('retired');
    expect(repairSpyZero).not.toHaveBeenCalled();
    expect(zeroStore.getDisagreements()).toHaveLength(1);
    expect(zeroStore.getDisagreements()[0]!.failure_stage).toBe(
      'budget_exhausted:stage2_sympy_sandbox',
    );
    expect(zeroStore.getDisagreements()[0]!.traceback).toContain('ZeroDivisionError');

    // Case B: Budget allows attempt 1 (1500 tokens), fails verification, then pre-call check halts BEFORE attempt 2
    let repairCalls = 0;
    const midBudgetTracker = new QuestionCostTracker({
      questionId: composition.questionId,
      maxTokens: 2_500,
      maxCostUsd: 0.5,
    });
    const midStore = createInMemoryRepairStateStore();
    const midProviders = createMockProviders({
      usagePerCall: { inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 },
      repairDraft: (input) => {
        repairCalls += 1;
        return {
          draft: input.previousDraft,
          repairSummary: `Attempt ${input.attempt}`,
        };
      },
    });

    const midRes = await runRepairLoop({
      questionId: composition.questionId,
      batchId: composition.batchId,
      composition,
      initialDraft: draft,
      initialFailure: {
        failureStage: 'stage4_dual_solver',
        feedback: 'Dual solver discrepancy',
      },
      providers: midProviders,
      costTracker: midBudgetTracker,
      stateStore: midStore,
      estimatedTokensPerRepairCall: 1_500,
      verifyCandidate: async () => ({
        passed: false,
        failure: {
          failureStage: 'stage4_dual_solver',
          feedback: 'Still disagrees on boundary condition',
        },
      }),
    });

    expect(midRes.repaired).toBe(false);
    expect(midRes.haltedReason).toBe('budget_exhausted');
    expect(repairCalls).toBe(1); // Halted BEFORE calling repairDraft on attempt 2!
    expect(midRes.attemptsUsed).toBe(1);
    expect(midRes.totalTokensUsed).toBe(1_500);
    expect(midStore.getDisagreements()).toHaveLength(1);
    expect(midStore.getDisagreements()[0]!.repair_attempts).toBe(1);
    expect(midStore.getDisagreements()[0]!.traceback).toContain('exceeded token budget');

    // Case C: Budget exceeded inside verifyCandidate (e.g. QuestionBudgetExceededError during verification LLM)
    const verifyBudgetTracker = new QuestionCostTracker({
      questionId: randomUUID(),
      maxTokens: 2_000,
      maxCostUsd: 0.5,
    });
    const verifyStore = createInMemoryRepairStateStore();
    const verifyRes = await runRepairLoop({
      questionId: verifyBudgetTracker.questionId,
      batchId: composition.batchId,
      composition,
      initialDraft: draft,
      providers: createMockProviders({
        usagePerCall: { inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 },
      }),
      initialFailure: {
        failureStage: 'stage3_vlm_consistency',
        feedback: 'VLM mismatch',
      },
      costTracker: verifyBudgetTracker,
      stateStore: verifyStore,
      verifyCandidate: async ({ costTracker }) => {
        // Simulates a solver/judge call exceeding the 2000-token budget
        costTracker.assertCanProceed(1_000);
        return { passed: true };
      },
    });

    expect(verifyRes.repaired).toBe(false);
    expect(verifyRes.haltedReason).toBe('budget_exhausted');
    expect(verifyStore.getDisagreements()).toHaveLength(1);
    expect(verifyStore.getDisagreements()[0]!.traceback).toContain('exceeded token budget');
    expect(() =>
      verifyBudgetTracker.assertCanProceed(1_000),
    ).toThrow(QuestionBudgetExceededError);
  });

  it('halts after 3 failed repair cycles, retires the question, and writes full tracebacks/solver logs to validation_disagreements (in-memory & Postgres SQL)', async () => {
    const questionId = randomUUID();
    const batchId = randomUUID();
    const composition = createMockIdeationComposition({
      questionId,
      batchId,
      sub_branch: 'physics',
    });
    const draft = createMockQuestionDraft({ batch_id: batchId });

    let repairCount = 0;
    const providers = createMockProviders({
      usagePerCall: { inputTokens: 400, outputTokens: 200, totalTokens: 600 },
      repairDraft: (input) => {
        repairCount += 1;
        return {
          draft: input.previousDraft,
          repairSummary: `Repair summary #${input.attempt}`,
        };
      },
    });

    const tracker = new QuestionCostTracker({
      questionId,
      maxTokens: 50_000,
      maxCostUsd: 1.0,
    });
    const store = createInMemoryRepairStateStore();

    const result = await runRepairLoop({
      questionId,
      batchId,
      composition,
      initialDraft: draft,
      initialFailure: new SympyVerificationError('Initial SymPy failure', {
        failureStage: 'stage2_sympy_sandbox',
        traceback: 'Initial traceback line 1',
      }),
      providers,
      costTracker: tracker,
      stateStore: store,
      verifyCandidate: async ({ attempt }) => ({
        passed: false,
        failure: {
          failureStage: 'stage4_dual_solver',
          feedback: `Cycle ${attempt} dual solver mismatch`,
          traceback: `Traceback cycle ${attempt}`,
          solverLogs: { cycle: attempt, solver_a: 'A', solver_b: 'B' },
        },
      }),
    });

    expect(result.repaired).toBe(false);
    expect(result.haltedReason).toBe('max_attempts_exhausted');
    expect(result.attemptsUsed).toBe(3);
    expect(repairCount).toBe(3);
    expect(result.status).toBe('retired');
    expect(result.attemptLogs).toHaveLength(3);
    expect(result.totalTokensUsed).toBe(1_800);
    expect(result.disagreement).not.toBeNull();
    expect(result.disagreement?.repair_attempts).toBe(3);
    expect(result.disagreement?.failure_stage).toBe('stage4_dual_solver');
    expect(result.disagreement?.traceback).toBe('Traceback cycle 3');
    expect(result.disagreement?.solver_logs).toMatchObject({
      halted_reason: 'max_attempts_exhausted',
      last_failure_stage: 'stage4_dual_solver',
    });

    expect(store.getTransitions().map((t) => `${t.fromStatus}->${t.toStatus}`)).toEqual([
      'draft->repairing',
      'repairing->repairing',
      'repairing->repairing',
      'repairing->retired',
    ]);
    expect(store.getDisagreements()).toHaveLength(1);

    // Verify Postgres repair state store SQL statements
    const sqlQueries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const mockDb: SqlQueryable = {
      async query(sql, params) {
        sqlQueries.push({ sql, params });
        return { rows: [{ id: randomUUID() }] };
      },
    };
    const pgStore = createPostgresRepairStateStore(mockDb);
    await pgStore.transitionToRepairing({
      questionId,
      fromStatus: 'draft',
      repairAttempt: 1,
      draft,
      totalTokensUsed: 600,
      estimatedCostUsd: 0.0025,
      reason: 'repair attempt 1',
    });
    await pgStore.markQuestionRetired!({
      questionId,
      fromStatus: 'repairing',
      repairAttempts: 3,
      totalTokensUsed: 1800,
      estimatedCostUsd: 0.0075,
      reason: 'max attempts exhausted',
    });
    await pgStore.writeDisagreement(result.disagreement!);

    expect(sqlQueries).toHaveLength(3);
    expect(sqlQueries[0]!.sql).toContain("SET status = 'repairing'");
    expect(sqlQueries[1]!.sql).toContain("SET status = 'retired'");
    expect(sqlQueries[2]!.sql).toContain('INSERT INTO public.validation_disagreements');

    // Sanity check extractRepairFeedback on generic error
    expect(extractRepairFeedback(new Error('Boom')).feedback).toBe('Boom');
  });
});
