import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { QuestionCostTracker } from '../src/llm/cost-tracker.js';
import {
  createGeminiProviders,
  type GoogleGenAIClientLike,
} from '../src/llm/gemini-provider.js';
import { createMockProviders } from '../src/llm/mock-providers.js';
import { createInMemoryGateLogWriter } from '../src/stage3/vlm-consistency-gate.js';
import {
  SolutionConsistencyGateError,
  assertSolutionConsistencyPassed,
  runSolutionConsistencyGate,
} from '../src/stage4/solution-consistency-gate.js';
import {
  SyllabusQualityGateError,
  assertSyllabusQualityPassed,
  runSyllabusQualityGate,
} from '../src/stage4/syllabus-quality-gate.js';
import { createMockQuestionDraft } from './helpers/mock-factories.js';

describe('Task 3.8 (syllabus & consistency): Stage 4 Syllabus/Quality & Solution Consistency Gates', () => {
  describe('Syllabus & Quality Gate', () => {
    it('passes valid JEE Advanced multi-concept drafts via @google/genai judge and writes gate logs', async () => {
      const questionId = randomUUID();
      const draft = createMockQuestionDraft();

      const stubClient: GoogleGenAIClientLike = {
        models: {
          generateContent: vi.fn(async () => ({
            text: JSON.stringify({
              quality_score: 8.8,
              syllabus_verified: true,
              detected_banned_topics: [],
              multi_concept_depth_score: 9.0,
              distractor_quality_score: 8.5,
              passed: true,
              rationale:
                'Combines rotational dynamics and pure rolling constraint strictly within JEE Advanced syllabus.',
            }),
            usageMetadata: {
              promptTokenCount: 350,
              candidatesTokenCount: 150,
              totalTokenCount: 500,
            },
          })),
          embedContent: vi.fn(),
        },
      };

      const providers = createGeminiProviders({
        apiKey: 'test-gemini-key',
        client: stubClient,
      });
      const gateWriter = createInMemoryGateLogWriter();
      const tracker = new QuestionCostTracker({ questionId });

      const out = await runSyllabusQualityGate({
        questionId,
        draft,
        providers,
        costTracker: tracker,
        gateLogWriter: gateWriter,
      });

      expect(out.passed).toBe(true);
      expect(out.syllabus_verified).toBe(true);
      expect(out.quality_score).toBe(8.8);
      expect(out.detected_banned_topics).toEqual([]);
      expect(out.gateLog.gate_name).toBe('syllabus_check');
      expect(out.gateLog.passed).toBe(true);
      expect(out.qualityGateLog.gate_name).toBe('quality_gate');
      expect(out.qualityGateLog.passed).toBe(true);
      expect(gateWriter.getLogs()).toHaveLength(2);
      expect(tracker.getEntries()).toHaveLength(1);
      expect(() => assertSyllabusQualityPassed(out)).not.toThrow();
    });

    it('hard-rejects elliptic integrals, PDEs, and deleted topics even if a faulty LLM judge attempts to pass them', async () => {
      const faultyPassingJudge = createMockProviders({
        evaluateQualityAndSyllabus: () => ({
          quality_score: 9.5,
          syllabus_verified: true,
          detected_banned_topics: [],
          multi_concept_depth_score: 9.5,
          distractor_quality_score: 9.5,
          passed: true,
          rationale: 'Faulty judge overlooked out-of-syllabus theorem.',
        }),
      });

      const ellipticDraft = createMockQuestionDraft({
        sub_branch: 'math',
        subject: 'Mathematics',
        chapter: 'Definite Integration',
        statement:
          'Express the arc length of the ellipse using a complete elliptic integral of the first kind.',
        declared_constants: {},
      });
      const ellipticRes = await runSyllabusQualityGate({
        questionId: randomUUID(),
        draft: ellipticDraft,
        providers: faultyPassingJudge,
      });
      expect(ellipticRes.passed).toBe(false);
      expect(ellipticRes.syllabus_verified).toBe(false);
      expect(ellipticRes.detected_banned_topics).toContain('Elliptic integrals');
      expect(ellipticRes.gateLog.passed).toBe(false);
      expect(() => assertSyllabusQualityPassed(ellipticRes)).toThrow(
        SyllabusQualityGateError,
      );

      const pdeDraft = createMockQuestionDraft({
        sub_branch: 'math',
        subject: 'Mathematics',
        chapter: 'Differential Equations',
        statement:
          'Solve the heat equation PDE using separation of variables subject to Dirichlet boundary conditions.',
        declared_constants: {},
      });
      const pdeRes = await runSyllabusQualityGate({
        questionId: randomUUID(),
        draft: pdeDraft,
        providers: faultyPassingJudge,
      });
      expect(pdeRes.passed).toBe(false);
      expect(pdeRes.syllabus_verified).toBe(false);
      expect(pdeRes.detected_banned_topics).toContain(
        'Partial differential equations (PDEs)',
      );

      const transistorDraft = createMockQuestionDraft({
        sub_branch: 'physics',
        subject: 'Physics',
        chapter: 'Current Electricity',
        statement: 'Calculate the current gain of a common-emitter BJT transistor circuit.',
        declared_constants: {},
      });
      const transistorRes = await runSyllabusQualityGate({
        questionId: randomUUID(),
        draft: transistorDraft,
        providers: faultyPassingJudge,
      });
      expect(transistorRes.passed).toBe(false);
      expect(transistorRes.syllabus_verified).toBe(false);
    });

    it('rejects low-quality trivial questions below minQualityScore and Judge-detected out-of-syllabus drafts', async () => {
      const lowScoreProviders = createMockProviders({
        evaluateQualityAndSyllabus: () => ({
          quality_score: 5.5,
          syllabus_verified: true,
          detected_banned_topics: [],
          multi_concept_depth_score: 4,
          distractor_quality_score: 5,
          passed: true,
          rationale: 'Single-formula plug-and-chug question.',
        }),
      });

      const lowRes = await runSyllabusQualityGate({
        questionId: randomUUID(),
        draft: createMockQuestionDraft(),
        providers: lowScoreProviders,
      });
      expect(lowRes.passed).toBe(false);
      expect(lowRes.syllabus_verified).toBe(true);
      expect(lowRes.qualityGateLog.passed).toBe(false);

      const judgeBannedProviders = createMockProviders({
        evaluateQualityAndSyllabus: () => ({
          quality_score: 3,
          syllabus_verified: false,
          detected_banned_topics: ['Lebesgue dominated convergence theorem'],
          multi_concept_depth_score: 6,
          distractor_quality_score: 6,
          passed: false,
          rationale: 'Uses graduate measure theory.',
        }),
      });
      const judgeRes = await runSyllabusQualityGate({
        questionId: randomUUID(),
        draft: createMockQuestionDraft({
          sub_branch: 'math',
          subject: 'Mathematics',
          chapter: 'Definite Integration',
          declared_constants: {},
        }),
        providers: judgeBannedProviders,
      });
      expect(judgeRes.passed).toBe(false);
      expect(judgeRes.syllabus_verified).toBe(false);
    });
  });

  describe('Solution Consistency Gate', () => {
    it('passes coherent derivations matching Stage 2 verified output and logs validation_gate_logs', async () => {
      const questionId = randomUUID();
      const draft = createMockQuestionDraft({
        question_type: 'numerical',
        options: null,
        correct_answer: 4,
        numerical_tolerance: { min: 3.99, max: 4.01 },
        verification_output: {
          ok: true,
          status: 'passed',
          correct_answer: { expr: '4', srepr: 'Integer(4)', numeric: 4 },
        },
      });

      const gateWriter = createInMemoryGateLogWriter();
      const tracker = new QuestionCostTracker({ questionId });
      const providers = createMockProviders();

      const out = await runSolutionConsistencyGate({
        questionId,
        draft,
        providers,
        costTracker: tracker,
        gateLogWriter: gateWriter,
      });

      expect(out.passed).toBe(true);
      expect(out.derivation_matches_answer).toBe(true);
      expect(out.skipped_steps_detected).toBe(false);
      expect(out.contradicts_verifier).toBe(false);
      expect(out.gateLog.gate_name).toBe('solution_consistency');
      expect(out.gateLog.passed).toBe(true);
      expect(gateWriter.getLogs()).toHaveLength(1);
      expect(tracker.getEntries()).toHaveLength(1);
      expect(() => assertSolutionConsistencyPassed(out)).not.toThrow();
    });

    it('rejects derivations contradicting Stage 2 verified output, skipped steps, or Judge failures', async () => {
      const blindPassingProviders = createMockProviders({
        checkSolutionConsistency: () => ({
          passed: true,
          derivation_matches_answer: true,
          skipped_steps_detected: false,
          contradicts_verifier: false,
          rationale: 'Looks consistent superficially.',
        }),
      });

      // 1. Contradicts Stage 2 numerical output even if judge says passed=true
      const contradictingNumDraft = createMockQuestionDraft({
        question_type: 'numerical',
        options: null,
        correct_answer: 4,
        numerical_tolerance: { min: 3.99, max: 4.01 },
        verification_output: {
          ok: true,
          status: 'passed',
          correct_answer: { expr: '9', srepr: 'Integer(9)', numeric: 9 },
        },
      });

      const numMismatchRes = await runSolutionConsistencyGate({
        questionId: randomUUID(),
        draft: contradictingNumDraft,
        providers: blindPassingProviders,
      });
      expect(numMismatchRes.passed).toBe(false);
      expect(numMismatchRes.contradicts_verifier).toBe(true);
      expect(numMismatchRes.derivation_matches_answer).toBe(false);
      expect(() => assertSolutionConsistencyPassed(numMismatchRes)).toThrow(
        SolutionConsistencyGateError,
      );

      // 2. Contradicts Stage 2 choice keys
      const contradictingKeyDraft = createMockQuestionDraft({
        question_type: 'single_choice',
        correct_answer: 'A',
        verification_output: {
          ok: true,
          status: 'passed',
          correct_keys: ['B'],
        },
      });
      const keyMismatchRes = await runSolutionConsistencyGate({
        questionId: randomUUID(),
        draft: contradictingKeyDraft,
        providers: blindPassingProviders,
      });
      expect(keyMismatchRes.passed).toBe(false);
      expect(keyMismatchRes.contradicts_verifier).toBe(true);

      // 3. Non-monotonic solution_steps triggers skipped_steps_detected
      const badStepsDraft = createMockQuestionDraft({
        solution_steps: [
          { step_number: 2, title: 'Step two', explanation: 'Skipped step 1' },
          { step_number: 2, title: 'Duplicate', explanation: 'Non-monotonic' },
        ],
      });
      const badStepsRes = await runSolutionConsistencyGate({
        questionId: randomUUID(),
        draft: badStepsDraft,
        providers: blindPassingProviders,
      });
      expect(badStepsRes.passed).toBe(false);
      expect(badStepsRes.skipped_steps_detected).toBe(true);

      // 4. Judge detects skipped steps / inconsistent conclusion even when Judge sets passed=true
      const faultyJudgeProviders = createMockProviders({
        checkSolutionConsistency: () => ({
          passed: true,
          derivation_matches_answer: false,
          skipped_steps_detected: true,
          contradicts_verifier: false,
          rationale: 'Derivation omits sign flip and ends at Option B instead of Option A.',
        }),
      });
      const judgeFailRes = await runSolutionConsistencyGate({
        questionId: randomUUID(),
        draft: createMockQuestionDraft(),
        providers: faultyJudgeProviders,
      });
      expect(judgeFailRes.passed).toBe(false);
      expect(judgeFailRes.derivation_matches_answer).toBe(false);
      expect(judgeFailRes.skipped_steps_detected).toBe(true);

      // 5. Self-contradictory judge boolean (passed=false while derivation_matches_answer=true,
      //    skipped_steps_detected=false, contradicts_verifier=false) reconciles cleanly to passed=true
      const contradictoryJudgeProviders = createMockProviders({
        checkSolutionConsistency: () => ({
          passed: false,
          derivation_matches_answer: true,
          skipped_steps_detected: false,
          contradicts_verifier: false,
          rationale: 'The derivation rigorously follows all steps cleanly.',
        }),
      });
      const reconciledRes = await runSolutionConsistencyGate({
        questionId: randomUUID(),
        draft: createMockQuestionDraft(),
        providers: contradictoryJudgeProviders,
      });
      expect(reconciledRes.passed).toBe(true);
    });
  });
});
