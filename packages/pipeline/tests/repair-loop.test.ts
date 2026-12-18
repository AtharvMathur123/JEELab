import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type {
  RdkitSandboxExecutionResult,
  SympySandboxExecutionResult,
} from '@jeelab/sandbox-orchestrator';
import {
  PIPELINE_QUEUE_NAMES,
  type PipelineQueueMap,
} from '../src/config/queues.js';
import {
  QuestionBudgetExceededError,
  QuestionCostTracker,
} from '../src/llm/cost-tracker.js';
import { createRepairPayloadSchemaWithFallbackDifficulty } from '../src/llm/gemini-provider.js';
import { createMockProviders } from '../src/llm/mock-providers.js';
import type { RepairDraftInput, VerificationModelSpec } from '../src/llm/provider.js';
import {
  createInMemoryIdeationDataSource,
  type SqlQueryable,
} from '../src/stage1/atomic-concept-sampler.js';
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
import { SimilarityGateError } from '../src/stage4/similarity-gate.js';
import {
  createInMemoryRepairStateStore,
  createPostgresRepairStateStore,
  extractRepairFeedback,
  isDuplicateSimilarityRejection,
  runRepairLoop,
} from '../src/stage4/repair-loop.js';
import { createInMemorySimilarityDataSource } from '../src/stage4/similarity-gate.js';
import { createInMemoryBatchRepository } from '../src/stage5/batch-circuit-breaker.js';
import {
  createInMemoryPipelineQuestionStore,
  createPipelineJobHandlers,
} from '../src/workers/job-handlers.js';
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

  it('instructs scenario replacement on SimilarityGateError and normalizes LaTeX delimiters in repaired drafts', async () => {
    const questionId = randomUUID();
    const batchId = randomUUID();
    const composition = createMockIdeationComposition({
      questionId,
      batchId,
      sub_branch: 'physical_chem',
      question_type: 'match_list',
    });
    const draft = createMockQuestionDraft({
      batch_id: batchId,
      subject: 'Chemistry',
      sub_branch: 'physical_chem',
      question_type: 'match_list',
      declared_constants: {},
      options: {
        list_i: [
          { key: 'P', text: 'Item P' },
          { key: 'Q', text: 'Item Q' },
        ],
        list_ii: [
          { key: '1', text: 'Outcome 1' },
          { key: '2', text: 'Outcome 2' },
        ],
        choices: [
          { key: 'A', text: 'P -> 1, Q -> 2' },
          { key: 'B', text: 'P -> 2, Q -> 1' },
        ],
      },
      correct_answer: 'A',
    });

    const similarityErr = new SimilarityGateError(
      'PYQ similarity 0.8710 exceeds hard ceiling 0.85',
      {
        embedding_model: 'gemini-embedding-001',
        dimensions: 1536,
        pyq_similarity_score: 0.871,
        duplicate_similarity_score: 0.2,
        nearest_published_question_id: null,
        passed: false,
        rejection_reason: 'PYQ similarity 0.8710 exceeds hard ceiling 0.85',
        embedding: new Array<number>(1536).fill(0),
        gateLog: {
          question_id: questionId,
          gate_name: 'pyq_similarity',
          passed: false,
          solver_a_assumptions: null,
          solver_b_assumptions: null,
          details: {},
        },
        duplicateGateLog: {
          question_id: questionId,
          gate_name: 'duplicate_similarity',
          passed: true,
          solver_a_assumptions: null,
          solver_b_assumptions: null,
          details: {},
        },
        llmMeta: {
          model: 'gemini-embedding-001',
          role: 'embedder',
          stage: 'stage4_similarity_embedding',
          latencyMs: 5,
          usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
          estimatedCostUsd: 0,
        },
      },
    );

    const feedback = extractRepairFeedback(similarityErr);
    expect(feedback.failureStage).toBe('stage4_similarity');
    expect(feedback.feedback).toContain('Do NOT lightly paraphrase');
    expect(feedback.feedback).toContain('Replace the underlying physical/chemical/mathematical scenario');
    expect(feedback.feedback).toContain('updatedVerificationSpec');

    const receivedRepairInputs: RepairDraftInput[] = [];
    const providers = createMockProviders({
      repairDraft: (input) => {
        receivedRepairInputs.push(input);
        return {
          draft: {
            ...input.previousDraft,
            solution: 'Compute $$\\Delta U = \\left( n C_V \\Delta T$$ for $n = 1$ mol.',
          },
          repairSummary: 'Switched scenario and fixed solution.',
        };
      },
    });

    const repairRes = await runRepairLoop({
      questionId,
      batchId,
      composition,
      initialDraft: draft,
      initialFailure: similarityErr,
      providers,
      costTracker: new QuestionCostTracker({ questionId }),
      verifyCandidate: async ({ draft: repaired }) => {
        // Repaired draft already has normalized LaTeX delimiters before verification
        expect(repaired.solution).toBe(
          'Compute $$\\Delta U = \\left( n C_V \\Delta T\\right.$$ for $n = 1$ mol.',
        );
        return { passed: true };
      },
    });

    expect(repairRes.repaired).toBe(true);
    expect(receivedRepairInputs[0]!.feedback).toContain('Do NOT lightly paraphrase');
    expect(repairRes.finalDraft.solution).toBe(
      'Compute $$\\Delta U = \\left( n C_V \\Delta T\\right.$$ for $n = 1$ mol.',
    );
  });

  it('verifies RDKit fallback inside repair handler when !hasSubjectGateLog and updatedVerificationSpec is omitted', async () => {
    const questionId = randomUUID();
    const batchId = randomUUID();
    const composition = createMockIdeationComposition({
      questionId,
      batchId,
      sub_branch: 'organic_chem',
      question_type: 'multi_correct',
    });
    const initialDraft = createMockQuestionDraft({
      batch_id: batchId,
      subject: 'Chemistry',
      sub_branch: 'organic_chem',
      chapter: composition.chapter,
      question_type: 'multi_correct',
      verification_route: 'rdkit',
      statement:
        'When $(3R)$-3-bromo-2,2-dimethylbutane is treated with $\\text{NaOEt}$ in $\\text{EtOH}$ (E2) or $\\text{H}_2\\text{O}$ (SN1/E1), which statements hold?',
      declared_constants: {},
      options: [
        { key: 'A', text: 'E2 elimination yields 3,3-dimethylbut-1-ene' },
        { key: 'B', text: 'SN1 solvolysis undergoes 1,2-methyl shift' },
        { key: 'C', text: 'Direct SN2 dominates at $25^\\circ\\text{C}$', misconception: 'Neopentyl-like steric hindrance' },
      ],
      correct_answer: ['A', 'B'],
      solution: 'Both E2 Hofmann-like elimination and SN1 carbocation rearrangement occur.',
      verification_script: 'from rdkit import Chem\nraise ValueError("broken initial script")',
      verification_output: { status: 'failed' },
      distractors_verified: true,
    });

    const batchRepo = createInMemoryBatchRepository();
    await batchRepo.createBatch({
      id: batchId,
      enqueued: 1,
      maxCostUsd: 2.0,
      maxFailureRate: 0.5,
    });

    const questionStore = createInMemoryPipelineQuestionStore();
    const enqueuedPublishJobs: Array<{ name: string; data: unknown }> = [];
    const queues = Object.fromEntries(
      PIPELINE_QUEUE_NAMES.map((stage) => [
        stage,
        {
          name: stage,
          add: vi.fn(async (name: string, data: unknown) => {
            if (stage === 'publish') {
              enqueuedPublishJobs.push({ name, data });
            }
            return { id: `${stage}-${randomUUID()}` };
          }),
          pause: vi.fn(async () => undefined),
          getWaiting: vi.fn(async () => []),
          getDelayed: vi.fn(async () => []),
        },
      ]),
    ) as unknown as PipelineQueueMap;

    const rdkitCalls: unknown[] = [];
    const runRdkitMock = vi.fn(
      async (input): Promise<RdkitSandboxExecutionResult> => {
        rdkitCalls.push(input);
        if (rdkitCalls.length === 1) {
          return {
            ok: false,
            status: 'error',
            error_type: 'InvalidSmilesError',
            error: 'Explicit valence error on attempt 1',
            traceback: 'InvalidSmilesError: bad valence',
            stdout: '',
            stderr: '',
            duration_ms: 5,
            containerName: 'jeelab-rdkit-mock-1',
            image: 'jeelab-rdkit-sandbox',
            exitCode: 1,
            timedOut: false,
            oomKilled: false,
            orchestratorDurationMs: 10,
          };
        }
        return {
          ok: true,
          status: 'passed',
          question_type: 'multi_correct',
          stdout: 'ok',
          stderr: '',
          duration_ms: 5,
          diagram_svg: undefined,
          reaction_svg: undefined,
          cip_max_recursive_iterations: 100,
          distractors_verified: true,
          containerName: 'jeelab-rdkit-mock-2',
          image: 'jeelab-rdkit-sandbox',
          exitCode: 0,
          timedOut: false,
          oomKilled: false,
          orchestratorDurationMs: 12,
        };
      },
    );

    const providers = createMockProviders({
      repairDraft: (input) => ({
        draft: {
          ...input.previousDraft,
          verification_script:
            input.attempt === 1
              ? 'from rdkit import Chem\n# bad SMILES on attempt 1'
              : 'from rdkit import Chem\nRESULT = {"correct_answer": ["A", "B"]}',
          verification_output: { correct_answer: ['A', 'B'] },
        },
        // Intentionally omitted so job-handlers exercises `!hasSubjectGateLog` RDKit branch
        updatedVerificationSpec: undefined,
        repairSummary: `Repaired RDKit script attempt ${input.attempt}.`,
      }),
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-2.5-pro',
          python_script: null,
          final_answer: ['A', 'B'],
        }),
      solveBlindB: () =>
        createMockSolverPayload({
          solver_id: 'solver_b',
          model: 'gemini-2.5-flash',
          python_script: null,
          final_answer: ['A', 'B'],
        }),
    });

    const publishedResults: string[] = [];
    const handlers = createPipelineJobHandlers({
      queues,
      providers,
      ideationDataSource: createInMemoryIdeationDataSource({
        concepts: composition.selected_concepts,
        blueprints: [composition.blueprint],
      }),
      similarityDataSource: createInMemorySimilarityDataSource({
        pyqEmbeddings: [],
        publishedQuestions: [],
      }),
      batchRepository: batchRepo,
      questionStore,
      sandboxExecutors: {
        runSympySandbox: createMockPassingSympyRepl(),
        runRdkitSandbox: runRdkitMock,
      },
      onQuestionPublished: (res) => publishedResults.push(res.questionId),
    });

    const repairResult = await handlers.repair!({
      data: {
        batchId,
        questionId,
        stage: 'repair',
        sub_branch: 'organic_chem',
        question_type: 'multi_correct',
        chapter: composition.chapter,
        repairAttempt: 1,
        data: {
          composition,
          draft: initialDraft,
          gateLogs: [],
          repairFeedback: {
            failureStage: 'stage2_rdkit_sandbox',
            feedback: 'Initial RDKit script failed',
          },
          currentStatus: 'draft',
        },
      },
    } as unknown as Parameters<NonNullable<typeof handlers.repair>>[0]);

    expect(repairResult).toEqual({
      stage: 'repair',
      repaired: true,
      attemptsUsed: 2,
    });
    expect(rdkitCalls).toHaveLength(2);
    expect(enqueuedPublishJobs).toHaveLength(1);

    const subjectLogs = questionStore
      .getGateLogs(questionId)
      .filter((l) => l.gate_name === 'subject_verifier');
    expect(subjectLogs).toHaveLength(1);
    expect(subjectLogs[0]!.passed).toBe(true);
    expect(subjectLogs[0]!.details).toMatchObject({ route: 'rdkit', repaired: true });

    const publishPayload = enqueuedPublishJobs[0]!.data as Parameters<
      NonNullable<typeof handlers.publish>
    >[0]['data'];
    const publishResult = await handlers.publish!({
      data: publishPayload,
    } as unknown as Parameters<NonNullable<typeof handlers.publish>>[0]);

    expect(publishResult).toMatchObject({
      questionId,
      status: 'published',
    });
    expect(publishedResults).toEqual([questionId]);
    expect(questionStore.getPublishedQuestion(questionId)?.status).toBe('published');
  });

  it('preserves existing difficulty across stage4_repair (and defaults missing difficulty to medium) while persisting difficulty in Postgres SQL', async () => {
    const questionId = randomUUID();
    const batchId = randomUUID();
    const inorgComp = createMockIdeationComposition({
      questionId,
      batchId,
      sub_branch: 'inorganic_chem',
      question_type: 'single_choice',
    });

    const mediumDraft = createMockQuestionDraft({
      batch_id: batchId,
      subject: 'Chemistry',
      sub_branch: 'inorganic_chem',
      chapter: inorgComp.chapter,
      verification_route: 'rag',
      declared_constants: {},
      difficulty: 'medium',
      diagram_source: null,
    });

    // Simulate repair provider returning null difficulty despite draft originally having 'medium'
    const providers = createMockProviders({
      repairDraft: (input) => ({
        draft: {
          ...input.previousDraft,
          statement: 'Repaired inorganic chemistry statement.',
          difficulty: null as unknown as 'medium',
        },
        repairSummary: 'Fixed inorganic chemistry wording while omitting difficulty.',
      }),
    });

    const sqlLog: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const mockDb: SqlQueryable = {
      async query(sql, params) {
        sqlLog.push({ sql, params });
        return { rows: [{ id: randomUUID() }] };
      },
    };
    const pgRepairStore = createPostgresRepairStateStore(mockDb);

    const preservedRes = await runRepairLoop({
      questionId,
      batchId,
      composition: inorgComp,
      initialDraft: mediumDraft,
      initialFailure: { failureStage: 'stage4_structural', feedback: 'Minor typo' },
      providers,
      costTracker: new QuestionCostTracker({ questionId }),
      stateStore: pgRepairStore,
      verifyCandidate: async () => ({ passed: true, gateLogs: [] }),
    });

    expect(preservedRes.repaired).toBe(true);
    expect(preservedRes.finalDraft.difficulty).toBe('medium');

    const repairingUpdate = sqlLog.find((q) => q.sql.includes("SET status = 'repairing'"));
    const afterRepairUpdate = sqlLog.find((q) => q.sql.includes('SET statement = $1'));
    expect(repairingUpdate?.sql).toContain('difficulty =');
    expect(repairingUpdate?.params).toContain('medium');
    expect(afterRepairUpdate?.sql).toContain('difficulty =');
    expect(afterRepairUpdate?.params).toContain('medium');

    // If initialDraft itself lacked difficulty (e.g. null from legacy draft), default cleanly to 'medium'
    const draftWithNullDifficulty = {
      ...mediumDraft,
      difficulty: null,
    } as unknown as Parameters<typeof runRepairLoop>[0]['initialDraft'];
    const defaultedRes = await runRepairLoop({
      questionId: randomUUID(),
      batchId,
      composition: inorgComp,
      initialDraft: draftWithNullDifficulty,
      initialFailure: { failureStage: 'stage4_structural', feedback: 'Minor typo' },
      providers,
      costTracker: new QuestionCostTracker({ questionId }),
      verifyCandidate: async () => ({ passed: true, gateLogs: [] }),
    });

    expect(defaultedRes.repaired).toBe(true);
    expect(defaultedRes.finalDraft.difficulty).toBe('medium');
  });

  it('caps pyq_similarity repair retries at 1 attempt while failing fast directly to retired on duplicate_similarity rejection', async () => {
    const questionId = randomUUID();
    const batchId = randomUUID();
    const inorgComp = createMockIdeationComposition({
      questionId,
      batchId,
      sub_branch: 'inorganic_chem',
      question_type: 'single_choice',
    });
    const inorgDraft = createMockQuestionDraft({
      batch_id: batchId,
      subject: 'Chemistry',
      sub_branch: 'inorganic_chem',
      chapter: inorgComp.chapter,
      verification_route: 'rag',
      declared_constants: {},
      difficulty: 'medium',
      diagram_source: null,
    });

    const repeatPyqErr = new SimilarityGateError(
      'PYQ similarity 0.8700 exceeds hard ceiling 0.85',
      {
        embedding_model: 'gemini-embedding-001',
        dimensions: 1536,
        pyq_similarity_score: 0.87,
        duplicate_similarity_score: 0.25,
        nearest_published_question_id: null,
        passed: false,
        rejection_reason: 'PYQ similarity 0.8700 exceeds hard ceiling 0.85',
        embedding: new Array<number>(1536).fill(0),
        gateLog: {
          question_id: questionId,
          gate_name: 'pyq_similarity',
          passed: false,
          solver_a_assumptions: null,
          solver_b_assumptions: null,
          details: {},
        },
        duplicateGateLog: {
          question_id: questionId,
          gate_name: 'duplicate_similarity',
          passed: true,
          solver_a_assumptions: null,
          solver_b_assumptions: null,
          details: {},
        },
        llmMeta: {
          model: 'gemini-embedding-001',
          role: 'embedder',
          stage: 'stage4_similarity_embedding',
          latencyMs: 5,
          usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
          estimatedCostUsd: 0,
        },
      },
    );

    const pyqRepairSpy = vi.fn((input) => ({
      draft: input.previousDraft,
      repairSummary: 'Paraphrased.',
    }));
    const pyqStore = createInMemoryRepairStateStore();

    expect(isDuplicateSimilarityRejection(repeatPyqErr)).toBe(false);
    const pyqHaltedRes = await runRepairLoop({
      questionId,
      batchId,
      composition: inorgComp,
      initialDraft: inorgDraft,
      initialFailure: repeatPyqErr,
      providers: createMockProviders({ repairDraft: pyqRepairSpy }),
      costTracker: new QuestionCostTracker({ questionId }),
      stateStore: pyqStore,
      verifyCandidate: async () => ({ passed: false, failure: repeatPyqErr }),
    });

    expect(pyqRepairSpy).toHaveBeenCalledTimes(1);
    expect(pyqHaltedRes.repaired).toBe(false);
    expect(pyqHaltedRes.status).toBe('retired');
    expect(pyqHaltedRes.haltedReason).toBe('max_attempts_exhausted');
    expect(pyqHaltedRes.attemptsUsed).toBe(1);
    expect(pyqStore.getDisagreements()).toHaveLength(1);
    expect(pyqStore.getDisagreements()[0]!.failure_stage).toBe('stage4_similarity');

    // Internal duplicate rejection skips stage4_repair completely and retires immediately
    const dupQuestionId = randomUUID();
    const dupErr = new SimilarityGateError(
      'Internal duplicate detected (cosine similarity 0.9200 >= 0.9)',
      {
        embedding_model: 'gemini-embedding-001',
        dimensions: 1536,
        pyq_similarity_score: 0.4,
        duplicate_similarity_score: 0.92,
        nearest_published_question_id: randomUUID(),
        passed: false,
        rejection_reason: 'Internal duplicate detected (cosine similarity 0.9200 >= 0.9)',
        embedding: new Array<number>(1536).fill(0),
        gateLog: {
          question_id: dupQuestionId,
          gate_name: 'pyq_similarity',
          passed: true,
          solver_a_assumptions: null,
          solver_b_assumptions: null,
          details: {},
        },
        duplicateGateLog: {
          question_id: dupQuestionId,
          gate_name: 'duplicate_similarity',
          passed: false,
          solver_a_assumptions: null,
          solver_b_assumptions: null,
          details: {},
        },
        llmMeta: {
          model: 'gemini-embedding-001',
          role: 'embedder',
          stage: 'stage4_similarity_embedding',
          latencyMs: 5,
          usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
          estimatedCostUsd: 0,
        },
      },
    );

    expect(isDuplicateSimilarityRejection(dupErr)).toBe(true);
    expect(isDuplicateSimilarityRejection(extractRepairFeedback(dupErr))).toBe(true);

    const dupRepairSpy = vi.fn((input) => ({
      draft: input.previousDraft,
      repairSummary: 'Should never be called.',
    }));
    const dupStore = createInMemoryRepairStateStore();
    const dupHaltedRes = await runRepairLoop({
      questionId: dupQuestionId,
      batchId,
      composition: { ...inorgComp, questionId: dupQuestionId },
      initialDraft: inorgDraft,
      initialFailure: dupErr,
      providers: createMockProviders({ repairDraft: dupRepairSpy }),
      costTracker: new QuestionCostTracker({ questionId: dupQuestionId }),
      stateStore: dupStore,
      verifyCandidate: async () => ({ passed: false, failure: dupErr }),
    });

    expect(dupRepairSpy).not.toHaveBeenCalled();
    expect(dupHaltedRes.repaired).toBe(false);
    expect(dupHaltedRes.status).toBe('retired');
    expect(dupHaltedRes.attemptsUsed).toBe(0);
    expect(dupStore.getTransitions()).toHaveLength(1);
    expect(dupStore.getTransitions()[0]!.toStatus).toBe('retired');
    expect(dupStore.getDisagreements()).toHaveLength(1);
    expect(dupStore.getDisagreements()[0]!.failure_stage).toBe('stage4_similarity');

    // Validation job handler also skips queues.repair and retires straight to validation_disagreements
    const handlerBatchId = randomUUID();
    const handlerQId = randomUUID();
    const handlerComp = createMockIdeationComposition({
      questionId: handlerQId,
      batchId: handlerBatchId,
      sub_branch: 'inorganic_chem',
      question_type: 'single_choice',
    });
    const chunkIds = handlerComp.inorganic_chunks.map((c) => c.id);
    const handlerDraft = createMockQuestionDraft({
      batch_id: handlerBatchId,
      subject: 'Chemistry',
      sub_branch: 'inorganic_chem',
      chapter: handlerComp.chapter,
      question_type: 'single_choice',
      verification_route: 'rag',
      verification_script: `rag:${chunkIds.join(',')}`,
      verification_output: { grounded_chunks: chunkIds },
      apparatus_or_object: null,
      declared_constants: {},
      diagram_source: null,
      statement:
        'Which complex ion exhibits square planar geometry and diamagnetic behaviour per NCERT crystal field theory?',
      options: [
        { key: 'A', text: '$[\\text{Ni}(\\text{CN})_4]^{2-}$' },
        { key: 'B', text: '$[\\text{NiCl}_4]^{2-}$', misconception: 'Weak field tetrahedral' },
        { key: 'C', text: '$[\\text{CoF}_6]^{3-}$', misconception: 'High-spin octahedral' },
        { key: 'D', text: '$[\\text{Fe}(\\text{H}_2\\text{O})_6]^{2+}$', misconception: 'Paramagnetic aqua complex' },
      ],
      correct_answer: 'A',
      solution:
        'Strong-field $\\text{CN}^-$ causes pairing in $\\text{Ni}^{2+}$, yielding square planar $[\\text{Ni}(\\text{CN})_4]^{2-}$.',
      solution_steps: [
        {
          step_number: 1,
          title: 'Assess ligand field strength',
          explanation: '$\\text{CN}^-$ is a strong-field ligand forcing $dsp^2$ hybridization.',
        },
      ],
    });

    const dupVector = new Array<number>(1536).fill(0);
    dupVector[2] = 1;
    const pyqVector = new Array<number>(1536).fill(0);
    pyqVector[0] = 1;

    const batchRepo = createInMemoryBatchRepository();
    await batchRepo.createBatch({
      id: handlerBatchId,
      enqueued: 1,
      maxCostUsd: 2.0,
      maxFailureRate: 0.8,
    });
    const qStore = createInMemoryPipelineQuestionStore();
    const handlerQueues = Object.fromEntries(
      PIPELINE_QUEUE_NAMES.map((stage) => [
        stage,
        {
          name: stage,
          add: vi.fn(async () => ({ id: `${stage}-${randomUUID()}` })),
          pause: vi.fn(async () => undefined),
          getWaiting: vi.fn(async () => []),
          getDelayed: vi.fn(async () => []),
        },
      ]),
    ) as unknown as PipelineQueueMap;

    const handlerProviders = createMockProviders({
      embedText: () => dupVector,
      solveBlindA: () =>
        createMockSolverPayload({
          solver_id: 'solver_a',
          model: 'gemini-3.8-flash',
          python_script: null,
          final_answer: 'A',
        }),
      solveBlindB: () =>
        createMockSolverPayload({
          solver_id: 'solver_b',
          model: 'gemini-3.8-flash',
          python_script: null,
          final_answer: 'A',
        }),
    });

    const handlers = createPipelineJobHandlers({
      queues: handlerQueues,
      providers: handlerProviders,
      ideationDataSource: createInMemoryIdeationDataSource({
        concepts: handlerComp.selected_concepts,
        blueprints: [handlerComp.blueprint],
      }),
      similarityDataSource: createInMemorySimilarityDataSource({
        pyqEmbeddings: [pyqVector],
        publishedQuestions: [{ id: randomUUID(), embedding: dupVector }],
      }),
      batchRepository: batchRepo,
      questionStore: qStore,
      sandboxExecutors: {
        runSympySandbox: createMockPassingSympyRepl(),
      },
    });

    await expect(
      handlers.validation!({
        data: {
          batchId: handlerBatchId,
          questionId: handlerQId,
          stage: 'validation',
          sub_branch: 'inorganic_chem',
          question_type: 'single_choice',
          chapter: handlerComp.chapter,
          repairAttempt: 0,
          data: {
            composition: handlerComp,
            draft: handlerDraft,
            currentStatus: 'draft',
            gateLogs: [],
          },
        },
      } as unknown as Parameters<NonNullable<typeof handlers.validation>>[0]),
    ).rejects.toThrow(/failed at stage4_similarity/);

    expect(handlerQueues.repair.add).not.toHaveBeenCalled();
    expect(handlerQueues.publish.add).not.toHaveBeenCalled();
    expect(qStore.getDisagreements()).toHaveLength(1);
    expect(qStore.getDisagreements()[0]!.question_id).toBe(handlerQId);
    expect(qStore.getDisagreements()[0]!.failure_stage).toBe('stage4_similarity');
  });

  it('passes originalModelSpec through handlers.repair and forbids flipping rdkit render_svg from true to false during repair', async () => {
    const questionId = randomUUID();
    const batchId = randomUUID();
    const orgComp = createMockIdeationComposition({
      questionId,
      batchId,
      sub_branch: 'organic_chem',
      question_type: 'single_choice',
    });
    const originalSpec = {
      verification_route: 'rdkit' as const,
      question_type: 'single_choice' as const,
      sub_branch: 'organic_chem' as const,
      chapter: orgComp.chapter,
      verification_script: 'rdkit:step',
      declared_constants: {},
      numerical_tolerance: null,
      expected_sanity_checks: ['SanitizeMol'],
      correct_answer_preview: 'A',
      rdkit_payload: {
        smiles: 'CC=O',
        stem_smiles: ['CC=O'],
        molecules: [
          { smiles: 'CC=O', role: 'reactant' as const, label: 'Compound 1' },
          { smiles: 'CCO', role: 'product' as const, label: 'Product' },
        ],
        reaction_smarts: '[C:1]=[O:2]>>[C:1][O:2]',
        steps: [{ reaction_smarts: '[C:1]=[O:2]>>[C:1][O:2]', reactants: ['CC=O'] }],
        render_svg: true,
      },
      modeling_notes: 'Original diagram spec.',
    };
    const fallbackDraft = createMockQuestionDraft({
      batch_id: batchId,
      subject: 'Chemistry',
      sub_branch: 'organic_chem',
      chapter: orgComp.chapter,
      verification_route: 'rdkit',
      declared_constants: {},
      diagram_source: null,
    });

    const repairSpy = vi.fn((input: RepairDraftInput) => ({
      draft: input.previousDraft,
      updatedVerificationSpec: {
        ...originalSpec,
        rdkit_payload: {
          ...originalSpec.rdkit_payload,
          render_svg: false,
        },
      },
      repairSummary: 'Tried disabling render_svg.',
    }));

    const batchRepo = createInMemoryBatchRepository();
    await batchRepo.createBatch({
      id: batchId,
      enqueued: 1,
      maxCostUsd: 2.0,
      maxFailureRate: 0.8,
    });
    const qStore = createInMemoryPipelineQuestionStore();
    const queues = Object.fromEntries(
      PIPELINE_QUEUE_NAMES.map((stage) => [
        stage,
        {
          name: stage,
          add: vi.fn(async () => ({ id: `${stage}-${randomUUID()}` })),
          pause: vi.fn(async () => undefined),
          getWaiting: vi.fn(async () => []),
          getDelayed: vi.fn(async () => []),
        },
      ]),
    ) as unknown as PipelineQueueMap;

    const handlers = createPipelineJobHandlers({
      queues,
      providers: createMockProviders({ repairDraft: repairSpy }),
      ideationDataSource: createInMemoryIdeationDataSource({
        concepts: orgComp.selected_concepts,
        blueprints: [orgComp.blueprint],
      }),
      similarityDataSource: createInMemorySimilarityDataSource({
        pyqEmbeddings: [],
        publishedQuestions: [],
      }),
      batchRepository: batchRepo,
      questionStore: qStore,
    });

    const repairResult = await handlers.repair!({
      data: {
        batchId,
        questionId,
        stage: 'repair',
        sub_branch: 'organic_chem',
        question_type: 'single_choice',
        chapter: orgComp.chapter,
        repairAttempt: 1,
        data: {
          composition: orgComp,
          modelSpec: originalSpec,
          draft: fallbackDraft,
          gateLogs: [],
          repairFeedback: {
            failureStage: 'stage2_rdkit_sandbox',
            feedback: 'steps must be non-empty',
          },
          currentStatus: 'draft',
        },
      },
    } as unknown as Parameters<NonNullable<typeof handlers.repair>>[0]);

    expect(repairResult).toEqual({
      stage: 'repair',
      repaired: false,
      haltedReason: 'max_attempts_exhausted',
    });

    expect(repairSpy).toHaveBeenCalledTimes(3);
    for (const call of repairSpy.mock.calls) {
      expect(call[0].originalModelSpec).toEqual(originalSpec);
    }
    expect(qStore.getDisagreements()).toHaveLength(1);
    expect(qStore.getDisagreements()[0]!.traceback).toContain(
      'cannot flip rdkit_payload.render_svg to false',
    );
  });

  it('locks Physics diagrams during repair and rejects attempts that strip diagram_primitives or null out diagram_source', async () => {
    const questionId = randomUUID();
    const batchId = randomUUID();
    const physComp = createMockIdeationComposition({
      questionId,
      batchId,
      sub_branch: 'physics',
      chapter: 'Rotational Motion',
      question_type: 'numerical',
    });
    const originalSpec = {
      verification_route: 'sympy' as const,
      question_type: 'numerical' as const,
      sub_branch: 'physics' as const,
      chapter: physComp.chapter,
      verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4, "numerical_tolerance": {"min": 3.99, "max": 4.01}, "constants_used": {"g": 10}}',
      declared_constants: { g: 10 },
      numerical_tolerance: { min: 3.99, max: 4.01 },
      expected_sanity_checks: [],
      correct_answer_preview: 4,
      diagram_primitives: {
        width: 480,
        height: 300,
        primitives: [
          { type: 'polygon', points: [[80, 240], [380, 240], [380, 100]] },
          { type: 'circle', cx: 220, cy: 150, r: 20, label: 'm' },
        ],
      },
      modeling_notes: 'Rolling cylinder diagram.',
    };
    const initialDraft = createMockQuestionDraft({
      batch_id: batchId,
      sub_branch: 'physics',
      subject: 'Physics',
      chapter: physComp.chapter,
      question_type: 'numerical',
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
      diagram_source: '<svg viewBox="0 0 480 300"><circle cx="220" cy="150" r="20"/></svg>',
    });

    // Case 1: repair tries to strip diagram_primitives via updatedVerificationSpec
    const stripPrimitivesSpy = vi.fn((input: RepairDraftInput) => ({
      draft: input.previousDraft,
      updatedVerificationSpec: {
        ...originalSpec,
        diagram_primitives: { width: 480, height: 300, primitives: [] },
      },
      repairSummary: 'Stripped primitives.',
    }));
    const haltedStrip = await runRepairLoop({
      questionId,
      batchId,
      composition: physComp,
      initialDraft,
      originalModelSpec: originalSpec,
      requiresDiagram: true,
      initialFailure: {
        failureStage: 'stage3_vlm_consistency',
        feedback: 'Label overlaps edge.',
      },
      providers: createMockProviders({ repairDraft: stripPrimitivesSpy }),
      costTracker: new QuestionCostTracker({ questionId }),
      stateStore: createInMemoryRepairStateStore(),
      verifyCandidate: async () => ({ passed: true }),
    });
    expect(haltedStrip.repaired).toBe(false);
    expect(haltedStrip.disagreement?.traceback).toContain('cannot strip or empty diagram_primitives');
    for (const call of stripPrimitivesSpy.mock.calls) {
      expect(call[0].requiresDiagram).toBe(true);
    }

    // Case 2: repair tries to null out diagram_source without updatedVerificationSpec
    const nullSourceSpy = vi.fn((input: RepairDraftInput) => ({
      draft: {
        ...input.previousDraft,
        diagram_source: null,
      },
      repairSummary: 'Nulled diagram_source.',
    }));
    const haltedNull = await runRepairLoop({
      questionId: randomUUID(),
      batchId,
      composition: physComp,
      initialDraft,
      originalModelSpec: null,
      requiresDiagram: true,
      initialFailure: {
        failureStage: 'stage3_vlm_consistency',
        feedback: 'Fix overlapping label.',
      },
      providers: createMockProviders({ repairDraft: nullSourceSpy }),
      costTracker: new QuestionCostTracker({ questionId: randomUUID() }),
      stateStore: createInMemoryRepairStateStore(),
      verifyCandidate: async () => ({ passed: true }),
    });
    expect(haltedNull.repaired).toBe(false);
    expect(haltedNull.disagreement?.traceback).toContain('cannot null out diagram_source');
  });

  it('prevents stage4_repair from stripping plot_2d diagram_primitives on physical_chem and math drafts', async () => {
    const qId = randomUUID();
    const batchId = randomUUID();
    const pchemComp = createMockIdeationComposition({
      questionId: qId,
      batchId,
      sub_branch: 'physical_chem',
      chapter: 'Chemical Kinetics',
      question_type: 'numerical',
    });
    const originalPlotSpec = {
      verification_route: 'sympy' as const,
      question_type: 'numerical' as const,
      sub_branch: 'physical_chem' as const,
      chapter: 'Chemical Kinetics',
      verification_script:
        'import sympy as sp\nRESULT = {"correct_answer": 2, "numerical_tolerance": {"min": 1.99, "max": 2.01}, "constants_used": {}}',
      declared_constants: {},
      numerical_tolerance: { min: 1.99, max: 2.01 },
      expected_sanity_checks: [],
      correct_answer_preview: 2,
      diagram_primitives: {
        width: 520,
        height: 340,
        primitives: [
          {
            type: 'plot_2d',
            x_range: [0, 4],
            y_range: [0, 2],
            curves: [{ expr: '2*exp(-x)' }],
          },
        ],
      },
      modeling_notes: 'First-order decay plot_2d.',
    };
    const pchemDraft = createMockQuestionDraft({
      batch_id: batchId,
      sub_branch: 'physical_chem',
      subject: 'Chemistry',
      chapter: 'Chemical Kinetics',
      question_type: 'numerical',
      options: null,
      correct_answer: 2,
      numerical_tolerance: { min: 1.99, max: 2.01 },
      declared_constants: {},
      diagram_source: '<svg viewBox="0 0 520 340"><path d="M 10 10 L 20 20"/></svg>',
    });

    const haltedStrip = await runRepairLoop({
      questionId: qId,
      batchId,
      composition: pchemComp,
      initialDraft: pchemDraft,
      originalModelSpec: originalPlotSpec,
      requiresDiagram: true,
      initialFailure: {
        failureStage: 'stage3_vlm_consistency',
        feedback: 'Marker label overlaps curve.',
      },
      providers: createMockProviders({
        repairDraft: (input) => ({
          draft: input.previousDraft,
          updatedVerificationSpec: {
            ...originalPlotSpec,
            diagram_primitives: undefined,
          },
          repairSummary: 'Attempted to drop plot_2d diagram.',
        }),
      }),
      costTracker: new QuestionCostTracker({ questionId: qId }),
      stateStore: createInMemoryRepairStateStore(),
      verifyCandidate: async () => ({ passed: true }),
    });

    expect(haltedStrip.repaired).toBe(false);
    expect(haltedStrip.disagreement?.traceback).toContain(
      'cannot strip or empty diagram_primitives on a physical_chem question',
    );
  });

  it('runs full verification (subject verifier + VLM + parallel Dual-Solver) on every repair without skipping solver_b', async () => {
    const qId = randomUUID();
    const comp = createMockIdeationComposition({
      questionId: qId,
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'numerical',
    });
    const batchId = comp.batchId;
    const origSpec = {
      verification_route: 'sympy' as const,
      question_type: 'numerical' as const,
      sub_branch: 'physics' as const,
      chapter: 'Electrostatics',
      verification_script:
        'import sympy as sp\ng = sp.Integer(10)\nRESULT = {"correct_answer": 4, "constants_used": {"g": 10}}',
      declared_constants: { g: 10 },
      numerical_tolerance: { min: 3.99, max: 4.01 },
      expected_sanity_checks: [],
      correct_answer_preview: 4,
      diagram_primitives: {
        width: 400,
        height: 300,
        primitives: [{ type: 'rect', x: 40, y: 40, width: 80, height: 40 }],
      },
      modeling_notes: 'Flux setup.',
    };
    const verifiedDraft = createMockQuestionDraft({
      batch_id: batchId,
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'numerical',
      options: null,
      statement: 'Find the electric flux across $x = 2$ (take $g = 10\\text{ m/s}^2$).',
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
      declared_constants: { g: 10 },
      verification_script: origSpec.verification_script,
      diagram_source:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><rect x="40" y="40" width="80" height="40"/></svg>',
    });

    const solveBlindASpy = vi.fn(async () =>
      createMockSolverPayload({ solver_id: 'solver_a', model: 'gemini-3.8-flash', final_answer: 4 }),
    );
    const solveBlindBSpy = vi.fn(async () =>
      createMockSolverPayload({ solver_id: 'solver_b', model: 'gemini-3.1-pro-preview', final_answer: 4 }),
    );
    const vlmSpy = vi.fn(async () => ({
      passed: true,
      labels_match: true,
      angles_and_geometry_match: true,
      stereocenters_match: true,
      has_visual_overlap: false,
      critique: 'Clean diagram coordinates.',
      issues: [],
    }));
    const repairDraftSpy = vi.fn();

    const baseProviders = createMockProviders({
      solverAModel: 'gemini-3.8-flash',
      solverBModel: 'gemini-3.1-pro-preview',
      repairDraft: (input) => {
        repairDraftSpy(input);
        return {
          draft: input.previousDraft,
          updatedVerificationSpec: {
            ...origSpec,
            diagram_primitives: {
              width: 400,
              height: 300,
              primitives: [{ type: 'rect', x: 80, y: 80, width: 80, height: 40 }],
            },
          },
          repairSummary: 'Shifted box coordinates to clear label overlap.',
        };
      },
      verifyDiagramConsistency: vlmSpy,
    });
    baseProviders.solverA.solveBlind = async () => ({
      data: await solveBlindASpy(),
      meta: {
        model: 'gemini-3.8-flash',
        role: 'solver_a',
        stage: 'stage4_solver_a',
        latencyMs: 1,
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        estimatedCostUsd: 0.001,
      },
    });
    baseProviders.solverB.solveBlind = async () => ({
      data: await solveBlindBSpy(),
      meta: {
        model: 'gemini-3.1-pro-preview',
        role: 'solver_b',
        stage: 'stage4_solver_b',
        latencyMs: 1,
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        estimatedCostUsd: 0.002,
      },
    });

    const queues = Object.fromEntries(
      PIPELINE_QUEUE_NAMES.map((stage) => [
        stage,
        {
          name: stage,
          add: vi.fn(async () => ({ id: `${stage}-${randomUUID()}` })),
          pause: vi.fn(async () => undefined),
          getWaiting: vi.fn(async () => []),
          getDelayed: vi.fn(async () => []),
        },
      ]),
    ) as unknown as PipelineQueueMap;

    const batchRepo = createInMemoryBatchRepository();
    await batchRepo.createBatch({
      id: batchId,
      enqueued: 1,
      maxCostUsd: 2.0,
      maxFailureRate: 0.8,
    });
    const questionStore = createInMemoryPipelineQuestionStore();
    await questionStore.ensureDraftQuestion({ questionId: qId, batchId, composition: comp });

    const handlers = createPipelineJobHandlers({
      providers: baseProviders,
      batchRepository: batchRepo,
      questionStore,
      ideationDataSource: createInMemoryIdeationDataSource({
        concepts: comp.selected_concepts,
        blueprints: [comp.blueprint],
      }),
      similarityDataSource: createInMemorySimilarityDataSource({
        pyqEmbeddings: [],
        publishedQuestions: [],
      }),
      queues,
      sandboxExecutors: {
        runSympySandbox: vi.fn(async () => ({
          ok: true as const,
          status: 'passed' as const,
          question_type: 'numerical' as const,
          stdout: 'ok',
          stderr: '',
          duration_ms: 5,
          correct_answer: { expr: '4', srepr: 'Integer(4)', numeric: 4 },
          constants_verified: true,
          tolerance_verified: true,
          sanity_verified: true,
          numerical_tolerance: { min: 3.99, max: 4.01 },
          diagram_svg:
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><rect x="80" y="80" width="80" height="40"/></svg>',
          containerName: 'sympy-test',
          image: 'jeelab-sympy-sandbox' as const,
          exitCode: 0,
          timedOut: false,
          oomKilled: false,
          orchestratorDurationMs: 10,
        })),
      },
    });

    const repairJobRes = await handlers.repair!({
      id: 'repair-full-reverify-job',
      data: {
        batchId,
        questionId: qId,
        stage: 'repair',
        sub_branch: 'physics',
        question_type: 'numerical',
        chapter: 'Electrostatics',
        repairAttempt: 1,
        data: {
          composition: comp,
          draft: verifiedDraft,
          modelSpec: origSpec,
          requiresDiagram: true,
          diagramPrimitives: origSpec.diagram_primitives,
          vlmVerified: false,
          gateLogs: [
            { question_id: qId, gate_name: 'subject_verifier' as const, passed: true, details: {} },
          ],
          repairFeedback: {
            failureStage: 'stage3_vlm_consistency',
            feedback: 'Label overlapped box coordinate.',
          },
        },
      },
      attemptsMade: 0,
    } as never);

    expect(repairJobRes).toMatchObject({ stage: 'repair', repaired: true });
    expect(repairDraftSpy).toHaveBeenCalledTimes(1);
    expect(vlmSpy).toHaveBeenCalledTimes(1);
    expect(solveBlindASpy).toHaveBeenCalledTimes(1);
    expect(solveBlindBSpy).toHaveBeenCalledTimes(1);
  });

  it('completes downstream Stage 4 quality/consistency gates and stage5_publish in c1a5b84 order ([dual_solver, similarity, syllabus_quality]) when an explicit deadline expires after Dual-Solver', async () => {
    const qId = randomUUID();
    const comp = createMockIdeationComposition({
      questionId: qId,
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'numerical',
    });
    const batchId = comp.batchId;
    const draft = createMockQuestionDraft({
      batch_id: batchId,
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'numerical',
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
    });

    const t0 = 1_750_000_000_000;
    let fakeNow = t0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const deadlineMs = t0 + 1_000;

    try {
      const callOrder: string[] = [];
      const providers = createMockProviders({
        solveBlindA: () => {
          callOrder.push('solver_a');
          return createMockSolverPayload({
            solver_id: 'solver_a',
            model: 'gemini-2.5-pro',
            final_answer: 4,
          });
        },
        solveBlindB: () => {
          callOrder.push('solver_b');
          // Simulate wall-clock deadline expiring while Pro Solver B executes
          fakeNow = t0 + 5_000;
          return createMockSolverPayload({
            solver_id: 'solver_b',
            model: 'gemini-2.5-flash',
            final_answer: 4,
          });
        },
      });

      const origEmbed = providers.embedder.embedText;
      const embedSpy = vi.fn(async (text: string, ctx) => {
        callOrder.push('similarity_embed');
        expect(Date.now()).toBeLessThanOrEqual(deadlineMs);
        ctx?.costTracker?.assertCanProceed(0, 0);
        return origEmbed(text, ctx);
      });
      providers.embedder.embedText = embedSpy;

      const origJudgeQuality = providers.judge.evaluateQualityAndSyllabus;
      const qualitySpy = vi.fn(async (input, ctx) => {
        callOrder.push('syllabus_quality');
        expect(Date.now()).toBeGreaterThan(deadlineMs);
        expect(ctx?.costTracker?.isDeadlineBypassed()).toBe(true);
        ctx?.costTracker?.assertCanProceed(0, 0);
        return origJudgeQuality(input, ctx);
      });
      providers.judge.evaluateQualityAndSyllabus = qualitySpy;

      const queues = Object.fromEntries(
        PIPELINE_QUEUE_NAMES.map((stage) => [
          stage,
          {
            name: stage,
            add: vi.fn(async () => ({ id: `${stage}-${randomUUID()}` })),
            pause: vi.fn(async () => undefined),
            getWaiting: vi.fn(async () => []),
            getDelayed: vi.fn(async () => []),
          },
        ]),
      ) as unknown as PipelineQueueMap;
      const batchRepo = createInMemoryBatchRepository();
      await batchRepo.createBatch({ id: batchId, enqueued: 1, maxCostUsd: 2.0, maxFailureRate: 0.8 });
      const questionStore = createInMemoryPipelineQuestionStore();
      await questionStore.ensureDraftQuestion({ questionId: qId, batchId, composition: comp });

      const handlers = createPipelineJobHandlers({
        providers,
        batchRepository: batchRepo,
        questionStore,
        ideationDataSource: createInMemoryIdeationDataSource({
          concepts: comp.selected_concepts,
          blueprints: [comp.blueprint],
        }),
        similarityDataSource: createInMemorySimilarityDataSource({
          pyqEmbeddings: [],
          publishedQuestions: [],
        }),
        queues,
        sandboxExecutors: { runSympySandbox: createMockPassingSympyRepl() },
      });

      const validationRes = await handlers.validation!({
        id: 'val-deadline-survival',
        data: {
          batchId,
          questionId: qId,
          stage: 'validation',
          sub_branch: 'physics',
          question_type: 'numerical',
          chapter: 'Electrostatics',
          repairAttempt: 0,
          data: {
            composition: comp,
            draft,
            deadlineMs,
            gateLogs: [{ question_id: qId, gate_name: 'subject_verifier' as const, passed: true, details: {} }],
          },
        },
        attemptsMade: 0,
      } as never);
      expect(validationRes).toEqual({ stage: 'validation', passed: true });
      expect(embedSpy).toHaveBeenCalledTimes(1);
      expect(qualitySpy).toHaveBeenCalledTimes(1);
      expect(callOrder.slice(0, 4)).toEqual([
        'similarity_embed',
        'solver_a',
        'solver_b',
        'syllabus_quality',
      ]);

      const publishEnqueuedPayload = (queues.publish.add as ReturnType<typeof vi.fn>).mock.calls[0]![1] as {
        data: Record<string, unknown>;
      };
      const publishRes = await handlers.publish!({
        id: 'pub-deadline-survival',
        data: {
          batchId,
          questionId: qId,
          stage: 'publish',
          sub_branch: 'physics',
          question_type: 'numerical',
          chapter: 'Electrostatics',
          repairAttempt: 0,
          data: publishEnqueuedPayload.data,
        },
        attemptsMade: 0,
      } as never);
      expect(publishRes).toMatchObject({ questionId: qId });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('retries a transient MAX_TOKENS / JSON truncation once in-place inside repair-loop and dual-solver without restarting repair from attempt=1', async () => {
    const comp = createMockIdeationComposition({
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'numerical',
    });
    const draft = createMockQuestionDraft({
      batch_id: comp.batchId,
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'numerical',
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
    });

    let repairCalls = 0;
    const providers = createMockProviders({
      repairDraft: (input) => {
        repairCalls += 1;
        if (repairCalls === 1) {
          throw new Error('Gemini repair response was truncated (finishReason=MAX_TOKENS)');
        }
        return {
          draft: input.previousDraft,
          repairSummary: 'Recovered on in-place retry.',
        };
      },
      solveBlindA: (() => {
        let solverCalls = 0;
        return () => {
          solverCalls += 1;
          if (solverCalls === 1) {
            throw new Error('Gemini solver_a returned invalid JSON: Unexpected end of JSON input');
          }
          return createMockSolverPayload({
            solver_id: 'solver_a',
            model: 'gemini-3.8-flash',
            final_answer: 4,
          });
        };
      })(),
      solveBlindB: () =>
        createMockSolverPayload({
          solver_id: 'solver_b',
          model: 'gemini-3.1-pro-preview',
          final_answer: 4,
        }),
    });

    const repairRes = await runRepairLoop({
      questionId: comp.questionId,
      batchId: comp.batchId,
      composition: comp,
      initialDraft: draft,
      initialFailure: {
        failureStage: 'stage4_dual_solver',
        feedback: 'Initial mismatch.',
      },
      providers,
      costTracker: new QuestionCostTracker({ questionId: comp.questionId }),
      stateStore: createInMemoryRepairStateStore(),
      verifyCandidate: async ({ draft: d }) => {
        const gateOut = await runDualSolverGate({
          questionId: comp.questionId,
          draft: d,
          providers: { solverA: providers.solverA, solverB: providers.solverB },
          runSympySandbox: createMockPassingSympyRepl(),
        });
        assertDualSolverGatePassed(gateOut);
        return { passed: true, gateLogs: [gateOut.gateLog] };
      },
    });

    expect(repairRes.repaired).toBe(true);
    // In-place retry succeeded within iteration 1 without bumping repair attempt to 2!
    expect(repairRes.attemptsUsed).toBe(1);
    expect(repairCalls).toBe(2);
  });

  it('runs stage4_similarity before runDualSolverGate in handlers.validation so PYQ/duplicate rejections skip Solver A and Solver B calls', async () => {
    const qId = randomUUID();
    const comp = createMockIdeationComposition({
      questionId: qId,
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'numerical',
    });
    const draft = createMockQuestionDraft({
      batch_id: comp.batchId,
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'numerical',
      options: null,
      correct_answer: 4,
      numerical_tolerance: { min: 3.99, max: 4.01 },
    });

    const dupVec = new Array<number>(1536).fill(0);
    dupVec[4] = 1;

    const solverASpy = vi.fn(() =>
      createMockSolverPayload({ solver_id: 'solver_a', final_answer: 4 }),
    );
    const solverBSpy = vi.fn(() =>
      createMockSolverPayload({ solver_id: 'solver_b', final_answer: 4 }),
    );

    const providers = createMockProviders({
      embedText: () => dupVec,
      solveBlindA: solverASpy,
      solveBlindB: solverBSpy,
    });

    const batchRepo = createInMemoryBatchRepository();
    await batchRepo.createBatch({
      id: comp.batchId,
      enqueued: 1,
      maxCostUsd: 2.0,
      maxFailureRate: 0.8,
    });
    const questionStore = createInMemoryPipelineQuestionStore();
    await questionStore.ensureDraftQuestion({
      questionId: qId,
      batchId: comp.batchId,
      composition: comp,
    });

    const queues = Object.fromEntries(
      PIPELINE_QUEUE_NAMES.map((stage) => [
        stage,
        {
          name: stage,
          add: vi.fn(async () => ({ id: `${stage}-${randomUUID()}` })),
          pause: vi.fn(async () => undefined),
          getWaiting: vi.fn(async () => []),
          getDelayed: vi.fn(async () => []),
        },
      ]),
    ) as unknown as PipelineQueueMap;

    const handlers = createPipelineJobHandlers({
      providers,
      batchRepository: batchRepo,
      questionStore,
      ideationDataSource: createInMemoryIdeationDataSource({
        concepts: comp.selected_concepts,
        blueprints: [comp.blueprint],
      }),
      similarityDataSource: createInMemorySimilarityDataSource({
        pyqEmbeddings: [dupVec],
        publishedQuestions: [],
      }),
      queues,
      sandboxExecutors: { runSympySandbox: createMockPassingSympyRepl() },
    });

    await handlers.validation!({
      id: 'val-sim-before-solver',
      data: {
        batchId: comp.batchId,
        questionId: qId,
        stage: 'validation',
        sub_branch: 'physics',
        question_type: 'numerical',
        chapter: 'Electrostatics',
        repairAttempt: 0,
        data: {
          composition: comp,
          draft,
          gateLogs: [
            { question_id: qId, gate_name: 'subject_verifier' as const, passed: true, details: {} },
          ],
        },
      },
      attemptsMade: 0,
    } as never);

    expect(solverASpy).not.toHaveBeenCalled();
    expect(solverBSpy).not.toHaveBeenCalled();
    expect(queues.repair.add).toHaveBeenCalledTimes(1);
  });

  it('skips redundant stage2_prose_wrap during stage3_vlm_consistency repair when math/prose is unchanged while re-rendering SVG via runSympySandbox and running VLM + Dual-Solver', async () => {
    const qId = randomUUID();
    const comp = createMockIdeationComposition({
      questionId: qId,
      sub_branch: 'physics',
      chapter: 'Laws of Motion',
      question_type: 'numerical',
    });

    const originalPrimitives = {
      width: 520,
      height: 320,
      background: '#ffffff',
      primitives: [
        { type: 'polygon', points: [[80, 260], [380, 260], [380, 100]] },
        { type: 'angle_arc', vertex: [80, 260], p1: [380, 260], p2: [380, 100], radius: 32, label: 'θ' },
      ],
    };
    const updatedPrimitives = {
      ...originalPrimitives,
      title: 'Fixed Wedge Geometry',
    };
    const originalModelSpec = {
      verification_route: 'sympy' as const,
      question_type: 'numerical' as const,
      sub_branch: 'physics' as const,
      chapter: 'Laws of Motion',
      verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 5, "numerical_tolerance": {"min": 4.99, "max": 5.01}, "constants_used": {"g": 10}}',
      declared_constants: { g: 10 },
      numerical_tolerance: { min: 4.99, max: 5.01 },
      expected_sanity_checks: ['positive acceleration'],
      correct_answer_preview: 5,
      diagram_primitives: originalPrimitives,
      modeling_notes: 'Incline plane model.',
    };

    const initialDraft = createMockQuestionDraft({
      batch_id: comp.batchId,
      sub_branch: 'physics',
      chapter: 'Laws of Motion',
      question_type: 'numerical',
      statement: 'A block slides down a smooth wedge of angle theta with g = 10 m/s^2.',
      options: null,
      correct_answer: 5,
      numerical_tolerance: { min: 4.99, max: 5.01 },
      declared_constants: { g: 10 },
      verification_script: originalModelSpec.verification_script,
      diagram_source: '<svg viewBox="0 0 520 320"><rect x="10" y="10" width="20" height="20"/></svg>',
    });

    const wrapProseSpy = vi.fn(async () => initialDraft);
    const vlmSpy = vi.fn(() => ({
      passed: true,
      labels_match: true,
      angles_and_geometry_match: true,
      stereocenters_match: true,
      has_visual_overlap: false,
      critique: 'Re-rendered wedge diagram passes all visual checks.',
      issues: [],
    }));
    const solverASpy = vi.fn(() =>
      createMockSolverPayload({ solver_id: 'solver_a', final_answer: 5 }),
    );
    const solverBSpy = vi.fn(() =>
      createMockSolverPayload({ solver_id: 'solver_b', final_answer: 5 }),
    );
    const freshSvg =
      '<svg viewBox="0 0 520 320"><title>Fixed Wedge Geometry</title><polygon points="80,260 380,260 380,100"/></svg>';
    const baseSympyRepl = createMockPassingSympyRepl();
    const sympySandboxSpy = vi.fn(
      async (_input: Record<string, unknown>): Promise<SympySandboxExecutionResult> => {
        const res = await baseSympyRepl();
        if (!res.ok) {
          return res;
        }
        return {
          ...res,
          diagram_svg: freshSvg,
        };
      },
    );

    const providers = createMockProviders({
      wrapVerifiedProblemProse: wrapProseSpy,
      repairDraft: (input) => ({
        draft: input.previousDraft,
        updatedVerificationSpec: {
          ...originalModelSpec,
          diagram_primitives: updatedPrimitives,
        },
        repairSummary: 'Adjusted diagram title band without touching verified math/prose.',
      }),
      verifyDiagramConsistency: vlmSpy,
      solveBlindA: solverASpy,
      solveBlindB: solverBSpy,
    });

    const batchRepo = createInMemoryBatchRepository();
    await batchRepo.createBatch({
      id: comp.batchId,
      enqueued: 1,
      maxCostUsd: 2.0,
      maxFailureRate: 0.8,
    });
    const questionStore = createInMemoryPipelineQuestionStore();
    await questionStore.ensureDraftQuestion({
      questionId: qId,
      batchId: comp.batchId,
      composition: comp,
    });

    const queues = Object.fromEntries(
      PIPELINE_QUEUE_NAMES.map((stage) => [
        stage,
        {
          name: stage,
          add: vi.fn(async () => ({ id: `${stage}-${randomUUID()}` })),
          pause: vi.fn(async () => undefined),
          getWaiting: vi.fn(async () => []),
          getDelayed: vi.fn(async () => []),
        },
      ]),
    ) as unknown as PipelineQueueMap;

    const handlers = createPipelineJobHandlers({
      providers,
      batchRepository: batchRepo,
      questionStore,
      ideationDataSource: createInMemoryIdeationDataSource({
        concepts: comp.selected_concepts,
        blueprints: [comp.blueprint],
      }),
      similarityDataSource: createInMemorySimilarityDataSource({
        pyqEmbeddings: [],
        publishedQuestions: [],
      }),
      queues,
      sandboxExecutors: { runSympySandbox: sympySandboxSpy },
    });

    await handlers.repair!({
      id: 'repair-vlm-diagram-only',
      data: {
        batchId: comp.batchId,
        questionId: qId,
        stage: 'repair',
        sub_branch: 'physics',
        question_type: 'numerical',
        chapter: 'Laws of Motion',
        repairAttempt: 1,
        data: {
          composition: comp,
          draft: initialDraft,
          modelSpec: originalModelSpec,
          diagramPrimitives: originalPrimitives,
          requiresDiagram: true,
          currentStatus: 'draft',
          gateLogs: [
            { question_id: qId, gate_name: 'subject_verifier' as const, passed: true, details: {} },
          ],
          repairFeedback: {
            failureStage: 'stage3_vlm_consistency',
            feedback: 'Label overlapped top edge.',
            traceback: null,
          },
        },
      },
      attemptsMade: 0,
    } as never);

    expect(wrapProseSpy).not.toHaveBeenCalled();
    const diagramRenderCalls = sympySandboxSpy.mock.calls.filter(
      ([input]) => input.diagram_primitives !== undefined,
    );
    expect(diagramRenderCalls).toHaveLength(1);
    expect(sympySandboxSpy).toHaveBeenCalledTimes(3); // 1 Stage 3 SVG render + 2 Dual-Solver REPL calls
    expect(vlmSpy).toHaveBeenCalledTimes(1);
    expect(solverASpy).toHaveBeenCalledTimes(1);
    expect(solverBSpy).toHaveBeenCalledTimes(1);
    expect(queues.publish.add).toHaveBeenCalledTimes(1);
  });

  it('freezes verified math, options, and verification_script during stage3_vlm_consistency repair even when repairDraft mutates options_preview or omits verification_script', async () => {
    const qId = randomUUID();
    const comp = createMockIdeationComposition({
      questionId: qId,
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'single_choice',
    });
    const originalPrimitives = {
      width: 520,
      height: 320,
      primitives: [{ type: 'circle', cx: 260, cy: 160, r: 40, label: 'q' }],
    };
    const updatedPrimitives = {
      width: 520,
      height: 340,
      primitives: [
        { type: 'circle', cx: 260, cy: 170, r: 40 },
        { type: 'text', x: 315, y: 150, text: '+q' },
      ],
    };
    const verifiedScript =
      'import sympy as sp\nE = sp.Symbol("E")\nRESULT = {"correct_answer": "A", "options": {"A": "q/(4*pi*epsilon_0*r**2)", "B": "q/(2*pi*epsilon_0*r**2)", "C": "q/(4*pi*epsilon_0*r)", "D": "q/(8*pi*epsilon_0*r**2)"}, "constants_used": {}}';
    const originalModelSpec: VerificationModelSpec = {
      verification_route: 'sympy',
      question_type: 'single_choice',
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      verification_script: verifiedScript,
      declared_constants: {},
      numerical_tolerance: null,
      expected_sanity_checks: ['field positive'],
      correct_answer_preview: 'A',
      options_preview: {
        A: 'q/(4*pi*epsilon_0*r**2)',
        B: 'q/(2*pi*epsilon_0*r**2)',
        C: 'q/(4*pi*epsilon_0*r)',
        D: 'q/(8*pi*epsilon_0*r**2)',
      },
      diagram_primitives: originalPrimitives,
      modeling_notes: 'Point charge electrostatics setup.',
    };
    const initialDraft = createMockQuestionDraft({
      batch_id: comp.batchId,
      sub_branch: 'physics',
      chapter: 'Electrostatics',
      question_type: 'single_choice',
      statement: 'A point charge $q$ is at origin. Find the electric field at distance $r$.',
      options: [
        { key: 'A', text: '$\\frac{q}{4\\pi\\varepsilon_0 r^2}$' },
        { key: 'B', text: '$\\frac{q}{2\\pi\\varepsilon_0 r^2}$', misconception: 'Factor 2' },
        { key: 'C', text: '$\\frac{q}{4\\pi\\varepsilon_0 r}$', misconception: 'Wrong power of r' },
        { key: 'D', text: '$\\frac{q}{8\\pi\\varepsilon_0 r^2}$', misconception: 'Factor 8' },
      ],
      correct_answer: 'A',
      numerical_tolerance: null,
      declared_constants: {},
      verification_script: verifiedScript,
      verification_output: {
        status: 'passed',
        correct_keys: 'A',
        constants_verified: true,
      },
      distractors_verified: true,
      diagram_source: '<svg viewBox="0 0 520 320"><circle cx="260" cy="160" r="40"/></svg>',
    });

    // Verify Gemini repair schema merges only diagram_primitives onto frozen SymPy spec
    // even when updatedVerificationSpec omits verification_script and mutates options_preview.
    const schema = createRepairPayloadSchemaWithFallbackDifficulty('hard', originalModelSpec);
    const parsedFromSchema = schema.parse({
      draft: initialDraft,
      updatedVerificationSpec: {
        diagram_primitives: updatedPrimitives,
        options_preview: { A: '\\frac{q}{4\\pi\\varepsilon_0 r^2}' },
        declared_constants: { g: 9.8 },
      },
      repairSummary: 'Moved +q label outside circle.',
    });
    expect(parsedFromSchema.updatedVerificationSpec?.verification_script).toBe(verifiedScript);
    expect(parsedFromSchema.updatedVerificationSpec?.options_preview).toEqual(
      originalModelSpec.options_preview,
    );
    expect(parsedFromSchema.updatedVerificationSpec?.declared_constants).toEqual({});
    expect(parsedFromSchema.updatedVerificationSpec?.diagram_primitives).toEqual(updatedPrimitives);

    const wrapProseSpy = vi.fn(async () => initialDraft);
    const vlmSpy = vi.fn(() => ({
      passed: true,
      labels_match: true,
      angles_and_geometry_match: true,
      stereocenters_match: true,
      has_visual_overlap: false,
      critique: 'Label +q is clear and unobstructed.',
      issues: [],
    }));
    const solverASpy = vi.fn(() =>
      createMockSolverPayload({ solver_id: 'solver_a', final_answer: 'A' }),
    );
    const solverBSpy = vi.fn(() =>
      createMockSolverPayload({ solver_id: 'solver_b', final_answer: 'A' }),
    );
    const freshSvg =
      '<svg viewBox="0 0 520 340"><circle cx="260" cy="170" r="40"/><text x="315" y="150">+q</text></svg>';
    const baseSympyRepl = createMockPassingSympyRepl();
    const sympySandboxSpy = vi.fn(
      async (sandboxInput: Record<string, unknown>): Promise<SympySandboxExecutionResult> => {
        if (sandboxInput.options !== undefined) {
          throw new Error('Unexpected SymPy option math re-verification during VLM diagram repair');
        }
        const res = await baseSympyRepl();
        if (!res.ok) {
          return res;
        }
        return {
          ...res,
          diagram_svg: freshSvg,
        };
      },
    );

    const providers = createMockProviders({
      wrapVerifiedProblemProse: wrapProseSpy,
      repairDraft: (input) => ({
        // Mutate math fields and options_preview while omitting verification_script on updatedVerificationSpec
        draft: {
          ...input.previousDraft,
          correct_answer: 'B',
          declared_constants: { g: 9.8 },
          verification_script: 'BROKEN_SCRIPT = 1/0',
          verification_output: { status: 'corrupted' },
          options: [
            { key: 'A', text: '$0$' },
            { key: 'B', text: '$1$' },
          ],
        },
        updatedVerificationSpec: {
          diagram_primitives: updatedPrimitives,
          options_preview: { A: '\\broken{latex' },
          declared_constants: { g: 9.8 },
        } as unknown as VerificationModelSpec,
        repairSummary: 'Adjusted label coordinates for +q.',
      }),
      verifyDiagramConsistency: vlmSpy,
      solveBlindA: solverASpy,
      solveBlindB: solverBSpy,
    });

    const batchRepo = createInMemoryBatchRepository();
    await batchRepo.createBatch({
      id: comp.batchId,
      enqueued: 1,
      maxCostUsd: 2.0,
      maxFailureRate: 0.8,
    });
    const questionStore = createInMemoryPipelineQuestionStore();
    await questionStore.ensureDraftQuestion({
      questionId: qId,
      batchId: comp.batchId,
      composition: comp,
    });

    const queues = Object.fromEntries(
      PIPELINE_QUEUE_NAMES.map((stage) => [
        stage,
        {
          name: stage,
          add: vi.fn(async () => ({ id: `${stage}-${randomUUID()}` })),
          pause: vi.fn(async () => undefined),
          getWaiting: vi.fn(async () => []),
          getDelayed: vi.fn(async () => []),
        },
      ]),
    ) as unknown as PipelineQueueMap;

    const handlers = createPipelineJobHandlers({
      providers,
      batchRepository: batchRepo,
      questionStore,
      ideationDataSource: createInMemoryIdeationDataSource({
        concepts: comp.selected_concepts,
        blueprints: [comp.blueprint],
      }),
      similarityDataSource: createInMemorySimilarityDataSource({
        pyqEmbeddings: [],
        publishedQuestions: [],
      }),
      queues,
      sandboxExecutors: { runSympySandbox: sympySandboxSpy },
    });

    const repairRes = await handlers.repair!({
      id: 'repair-frozen-vlm-math',
      data: {
        batchId: comp.batchId,
        questionId: qId,
        stage: 'repair',
        sub_branch: 'physics',
        question_type: 'single_choice',
        chapter: 'Electrostatics',
        repairAttempt: 1,
        data: {
          composition: comp,
          draft: initialDraft,
          modelSpec: originalModelSpec,
          diagramPrimitives: originalPrimitives,
          requiresDiagram: true,
          currentStatus: 'draft',
          gateLogs: [
            { question_id: qId, gate_name: 'subject_verifier' as const, passed: true, details: {} },
          ],
          repairFeedback: {
            failureStage: 'stage3_vlm_consistency',
            feedback: 'Label +q overlapped circle perimeter.',
            traceback: null,
          },
        },
      },
      attemptsMade: 0,
    } as never);

    expect(repairRes).toMatchObject({ stage: 'repair', repaired: true });
    expect(wrapProseSpy).not.toHaveBeenCalled();
    const diagramRenderCalls = sympySandboxSpy.mock.calls.filter(
      ([input]) => input.diagram_primitives !== undefined,
    );
    expect(diagramRenderCalls).toHaveLength(1);
    expect(diagramRenderCalls[0]![0].diagram_primitives).toEqual(updatedPrimitives);
    expect(sympySandboxSpy.mock.calls.filter(([input]) => input.options !== undefined)).toHaveLength(
      0,
    );
    expect(sympySandboxSpy).toHaveBeenCalledTimes(3); // 1 Stage 3 SVG render + 2 Dual-Solver REPL calls
    expect(vlmSpy).toHaveBeenCalledTimes(1);
    expect(solverASpy).toHaveBeenCalledTimes(1);
    expect(solverBSpy).toHaveBeenCalledTimes(1);
    expect(queues.publish.add).toHaveBeenCalledTimes(1);

    const publishJobData = (
      (queues.publish.add as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as {
        data: { draft: typeof initialDraft };
      }
    ).data;
    expect(publishJobData.draft.correct_answer).toBe('A');
    expect(publishJobData.draft.options).toEqual(initialDraft.options);
    expect(publishJobData.draft.verification_script).toBe(verifiedScript);
    expect(publishJobData.draft.declared_constants).toEqual({});
    expect(publishJobData.draft.verification_output).toEqual(initialDraft.verification_output);
    expect(publishJobData.draft.diagram_source).toBe(freshSvg);
  });
});
