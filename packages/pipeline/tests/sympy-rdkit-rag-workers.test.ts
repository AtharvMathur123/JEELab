import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  runRdkitSandbox,
  runSympySandbox,
  type RdkitSandboxExecutionResult,
  type SympySandboxExecutionResult,
} from '@jeelab/sandbox-orchestrator';
import { PIPELINE_QUEUE_NAMES, type PipelineQueueMap } from '../src/config/queues.js';
import { QuestionCostTracker } from '../src/llm/cost-tracker.js';
import type {
  GenerateModelInput,
  GenerateRagQuestionInput,
  InorganicFactCheckInput,
  VerificationModelSpec,
  WrapProseInput,
} from '../src/llm/provider.js';
import { createMockProviders } from '../src/llm/mock-providers.js';
import { createInMemoryIdeationDataSource } from '../src/stage1/atomic-concept-sampler.js';
import {
  RagFactCheckError,
  runRagFactWorker,
  verifyRagDraftFacts,
} from '../src/stage2/rag-fact-worker.js';
import {
  RdkitVerificationError,
  buildRdkitSandboxInputFromPayload,
  runRdkitWorker,
} from '../src/stage2/rdkit-worker.js';
import {
  SympyVerificationError,
  normalizeSympyOptionsForSandbox,
  runSympyWorker,
} from '../src/stage2/sympy-worker.js';
import { createInMemorySimilarityDataSource } from '../src/stage4/similarity-gate.js';
import { createInMemoryBatchRepository } from '../src/stage5/batch-circuit-breaker.js';
import {
  createInMemoryPipelineQuestionStore,
  createPipelineJobHandlers,
} from '../src/workers/job-handlers.js';
import {
  createMockIdeationComposition,
  createMockInorganicChunks,
  createMockQuestionDraft,
} from './helpers/mock-factories.js';

describe('Task 3.5: Stage 2 Workers (sympyWorker, rdkitWorker, ragFactWorker)', () => {
  describe('sympyWorker (Rules 2 & 4 — Sandbox First Before Prose Wrapping)', () => {
    it('executes code-first model -> SymPy sandbox -> prose wrap in strict sequence', async () => {
      const callOrder: string[] = [];
      const composition = createMockIdeationComposition({
        sub_branch: 'physics',
        question_type: 'numerical',
      });
      const baseProviders = createMockProviders();

      const providers = {
        generator: {
          ...baseProviders.generator,
          generateVerificationModel: vi.fn(async (input, ctx) => {
            callOrder.push('generateVerificationModel');
            return baseProviders.generator.generateVerificationModel(input, ctx);
          }),
          wrapVerifiedProblemProse: vi.fn(async (input, ctx) => {
            callOrder.push('wrapVerifiedProblemProse');
            return baseProviders.generator.wrapVerifiedProblemProse(input, ctx);
          }),
        },
      };

      const sandboxSpy = vi.fn(async (): Promise<SympySandboxExecutionResult> => {
        callOrder.push('runSympySandbox');
        return {
          ok: true,
          status: 'passed',
          question_type: 'numerical',
          stdout: 'ans=4',
          stderr: '',
          duration_ms: 15,
          diagram_svg: null,
          distractors_verified: true,
          constants_verified: true,
          tolerance_verified: true,
          sanity_verified: true,
          declared_constants: { g: 10 },
          numerical_tolerance: { min: 3.99, max: 4.01 },
          correct_keys: null,
          correct_answer: { expr: '4', srepr: 'Integer(4)', numeric: 4 },
          options: null,
          sanity_checks: [{ name: 'ans > 0', passed: true }],
          containerName: 'jeelab-sandbox-sympy-order-1',
          image: 'jeelab-sympy-sandbox',
          exitCode: 0,
          timedOut: false,
          oomKilled: false,
          orchestratorDurationMs: 25,
        };
      });

      const tracker = new QuestionCostTracker({ questionId: composition.questionId });
      const result = await runSympyWorker({
        composition,
        providers,
        costTracker: tracker,
        runSympySandbox: sandboxSpy,
      });

      expect(callOrder).toEqual([
        'generateVerificationModel',
        'runSympySandbox',
        'wrapVerifiedProblemProse',
      ]);
      expect(result.route).toBe('sympy');
      expect(result.usedPythonSandbox).toBe(true);
      expect(result.draft.numerical_tolerance).toEqual({ min: 3.99, max: 4.01 });
      expect(result.gateLog.passed).toBe(true);
      expect(tracker.getEntries()).toHaveLength(2);
    });

    it('fails hard and NEVER calls wrapVerifiedProblemProse when SymPy sandbox fails or distractors collide', async () => {
      const composition = createMockIdeationComposition({
        sub_branch: 'math',
        question_type: 'single_choice',
      });
      const baseProviders = createMockProviders();
      const wrapSpy = vi.fn(baseProviders.generator.wrapVerifiedProblemProse);

      const failingSandbox = vi.fn(async (): Promise<SympySandboxExecutionResult> => ({
        ok: false,
        status: 'error',
        error_type: 'DistractorEquivalenceError',
        error: 'Algebraically equivalent options detected: 1/sqrt(2) == sqrt(2)/2',
        traceback: 'DistractorEquivalenceError: option A == option B',
        stdout: '',
        stderr: '',
        duration_ms: 10,
        containerName: 'jeelab-sandbox-sympy-fail-1',
        image: 'jeelab-sympy-sandbox',
        exitCode: 1,
        timedOut: false,
        oomKilled: false,
        orchestratorDurationMs: 20,
      }));

      await expect(
        runSympyWorker({
          composition,
          providers: {
            generator: {
              ...baseProviders.generator,
              wrapVerifiedProblemProse: wrapSpy,
            },
          },
          runSympySandbox: failingSandbox,
        }),
      ).rejects.toBeInstanceOf(SympyVerificationError);

      expect(wrapSpy).not.toHaveBeenCalled();
    });

    it('rejects wrapped draft if it drops declared physical constants or mutates numerical_tolerance', async () => {
      const composition = createMockIdeationComposition({
        sub_branch: 'physical_chem',
        question_type: 'numerical',
      });
      const providers = createMockProviders({
        wrapVerifiedProblemProse: () =>
          createMockQuestionDraft({
            sub_branch: 'physical_chem',
            subject: 'Chemistry',
            question_type: 'numerical',
            options: null,
            correct_answer: 4,
            numerical_tolerance: { min: 3.99, max: 4.01 },
            declared_constants: {}, // dropped g=10!
          }),
      });

      const sandboxSpy = vi.fn(async (): Promise<SympySandboxExecutionResult> => ({
        ok: true,
        status: 'passed',
        question_type: 'numerical',
        stdout: '',
        stderr: '',
        duration_ms: 5,
        diagram_svg: null,
        distractors_verified: true,
        constants_verified: true,
        tolerance_verified: true,
        sanity_verified: true,
        declared_constants: { g: 10 },
        numerical_tolerance: { min: 3.99, max: 4.01 },
        containerName: 'jeelab-sandbox-sympy-const-1',
        image: 'jeelab-sympy-sandbox',
        exitCode: 0,
        timedOut: false,
        oomKilled: false,
        orchestratorDurationMs: 12,
      }));

      await expect(
        runSympyWorker({ composition, providers, runSympySandbox: sandboxSpy }),
      ).rejects.toThrow(/omitted verified physical constant/i);
    });

    it('executes real hardened jeelab-sympy-sandbox Docker verification and blocks equivalent distractors before prose', async () => {
      const composition = createMockIdeationComposition({
        sub_branch: 'physics',
        question_type: 'single_choice',
      });

      const passingProviders = createMockProviders({
        generateVerificationModel: () => ({
          verification_route: 'sympy',
          question_type: 'single_choice',
          sub_branch: 'physics',
          chapter: composition.chapter,
          verification_script: [
            'import sympy as sp',
            'g = sp.Integer(10)',
            'theta = sp.Symbol("theta", positive=True)',
            'ans = sp.Rational(2, 3) * g * sp.sin(theta)',
            'RESULT = {',
            '    "correct_answer": "A",',
            '    "correct_answer_expr": ans,',
            '    "options": {',
            '        "A": sp.Rational(2, 3) * g * sp.sin(theta),',
            '        "B": g * sp.sin(theta),',
            '        "C": sp.Rational(1, 2) * g * sp.sin(theta),',
            '        "D": sp.Rational(1, 3) * g * sp.sin(theta),',
            '    },',
            '    "constants_used": {"g": 10},',
            '    "sanity_checks": [{"name": "accel_positive", "expr": sp.Rational(2, 3) * g, "condition": "> 0"}],',
            '}',
          ].join('\n'),
          declared_constants: { g: 10 },
          numerical_tolerance: null,
          expected_sanity_checks: ['accel_positive'],
          correct_answer_preview: 'A',
          modeling_notes: 'Real Docker SymPy verification test.',
        }),
      });

      const okRes = await runSympyWorker({
        composition,
        providers: passingProviders,
        runSympySandbox,
      });
      expect(okRes.sandboxOutput.ok).toBe(true);
      expect(okRes.sandboxOutput.distractors_verified).toBe(true);
      expect(okRes.sandboxOutput.constants_verified).toBe(true);
      expect(okRes.draft.verification_route).toBe('sympy');

      // Now test real Docker rejection on algebraically equivalent distractors: 1/sqrt(2) vs sqrt(2)/2
      const badProviders = createMockProviders({
        generateVerificationModel: () => ({
          verification_route: 'sympy',
          question_type: 'single_choice',
          sub_branch: 'math',
          chapter: 'Trigonometry',
          verification_script: [
            'import sympy as sp',
            'RESULT = {',
            '    "correct_answer": "A",',
            '    "options": {',
            '        "A": 1 / sp.sqrt(2),',
            '        "B": sp.sqrt(2) / 2,',
            '        "C": sp.Rational(1, 2),',
            '        "D": sp.Integer(1),',
            '    },',
            '}',
          ].join('\n'),
          declared_constants: {},
          numerical_tolerance: null,
          expected_sanity_checks: [],
          correct_answer_preview: 'A',
          modeling_notes: 'Equivalent distractor trap.',
        }),
      });
      const wrapSpy = vi.fn(badProviders.generator.wrapVerifiedProblemProse);

      await expect(
        runSympyWorker({
          composition: createMockIdeationComposition({
            sub_branch: 'math',
            chapter: 'Trigonometry',
            question_type: 'single_choice',
          }),
          providers: {
            generator: {
              ...badProviders.generator,
              wrapVerifiedProblemProse: wrapSpy,
            },
          },
          runSympySandbox,
        }),
      ).rejects.toThrow(/DistractorEquivalenceError/);
      expect(wrapSpy).not.toHaveBeenCalled();
    });

    it('normalizes {key, text} arrays and match_list {list_i, list_ii, choices} options for SymPy sandbox and never passes null options for choice questions', async () => {
      // 1. [{ key, text }] array -> flat { A: expr, ... } map verified in real Docker SymPy
      const keyTextNormalized = normalizeSympyOptionsForSandbox({
        question_type: 'single_choice',
        verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
        correct_answer_preview: 'A',
        options_preview: [
          { key: 'A', text: '2*g' },
          { key: 'B', text: 'g' },
          { key: 'C', text: 'g/2' },
          { key: 'D', text: '4*g' },
        ],
      });
      expect(keyTextNormalized).toEqual({
        A: '2*g',
        B: 'g',
        C: 'g/2',
        D: '4*g',
      });

      const choiceComp = createMockIdeationComposition({
        sub_branch: 'physics',
        question_type: 'single_choice',
      });
      const choiceProviders = createMockProviders({
        generateVerificationModel: () => ({
          verification_route: 'sympy',
          question_type: 'single_choice',
          sub_branch: 'physics',
          chapter: choiceComp.chapter,
          verification_script: [
            'import sympy as sp',
            'g = sp.Integer(10)',
            'theta = sp.Symbol("theta", positive=True)',
            'ans = 2 * g * sp.sin(theta)',
            'RESULT = {',
            '    "correct_answer": "A",',
            '    "correct_answer_expr": ans,',
            '    "constants_used": {"g": 10},',
            '    "sanity_checks": [{"name": "pos", "expr": 2 * g, "condition": "> 0"}],',
            '}',
          ].join('\n'),
          declared_constants: { g: 10 },
          numerical_tolerance: null,
          expected_sanity_checks: ['pos'],
          correct_answer_preview: 'A',
          options_preview: [
            { key: 'A', text: '20*sin(theta)' },
            { key: 'B', text: '10*sin(theta)' },
            { key: 'C', text: '5*sin(theta)' },
            { key: 'D', text: '40*sin(theta)' },
          ],
          modeling_notes: 'Array of {key, text} SymPy options.',
        }),
      });
      const choiceRes = await runSympyWorker({
        composition: choiceComp,
        providers: choiceProviders,
        runSympySandbox,
      });
      expect(choiceRes.sandboxOutput.ok).toBe(true);
      expect(choiceRes.sandboxOutput.distractors_verified).toBe(true);

      // 2. match_list { list_i, list_ii } without choices -> { left, right } verified in real Docker SymPy
      const matchLeftRight = normalizeSympyOptionsForSandbox({
        question_type: 'match_list',
        verification_script: 'import sympy as sp\nRESULT = {"correct_answer": {"P": "1", "Q": "2"}}',
        correct_answer_preview: { P: '1', Q: '2' },
        options_preview: {
          list_i: [
            { key: 'P', text: 'g' },
            { key: 'Q', text: '2*g' },
          ],
          list_ii: [
            { key: '1', text: '10' },
            { key: '2', text: '20' },
          ],
        },
      });
      expect(matchLeftRight).toEqual({
        left: { P: 'g', Q: '2*g' },
        right: { '1': '10', '2': '20' },
      });

      const matchComp = createMockIdeationComposition({
        sub_branch: 'physics',
        question_type: 'match_list',
      });
      const matchProviders = createMockProviders({
        generateVerificationModel: () => ({
          verification_route: 'sympy',
          question_type: 'match_list',
          sub_branch: 'physics',
          chapter: matchComp.chapter,
          verification_script: [
            'import sympy as sp',
            'g = sp.Integer(10)',
            'RESULT = {',
            '    "correct_answer": {"P": "1", "Q": "2"},',
            '    "constants_used": {"g": 10},',
            '}',
          ].join('\n'),
          declared_constants: { g: 10 },
          numerical_tolerance: null,
          expected_sanity_checks: [],
          correct_answer_preview: { P: '1', Q: '2' },
          options_preview: {
            list_i: [
              { key: 'P', text: 'g' },
              { key: 'Q', text: '2*g' },
            ],
            list_ii: [
              { key: '1', text: '10' },
              { key: '2', text: '20' },
            ],
          },
          modeling_notes: 'Match list {list_i, list_ii} normalization test.',
        }),
        wrapVerifiedProblemProse: ({ composition, modelSpec, sandboxOutput }) =>
          createMockQuestionDraft({
            batch_id: composition.batchId,
            sub_branch: 'physics',
            subject: 'Physics',
            chapter: composition.chapter,
            question_type: 'match_list',
            options: {
              list_i: [
                { key: 'P', text: '$g$' },
                { key: 'Q', text: '$2g$' },
              ],
              list_ii: [
                { key: '1', text: '$10$' },
                { key: '2', text: '$20$' },
              ],
            },
            correct_answer: { P: '1', Q: '2' },
            numerical_tolerance: null,
            declared_constants: { g: 10 },
            verification_route: 'sympy',
            verification_script: modelSpec.verification_script,
            verification_output: sandboxOutput,
            distractors_verified: true,
          }),
      });
      const matchRes = await runSympyWorker({
        composition: matchComp,
        providers: matchProviders,
        runSympySandbox,
      });
      expect(matchRes.sandboxOutput.ok).toBe(true);
      expect(matchRes.sandboxOutput.distractors_verified).toBe(true);

      // 3. match_list { list_i, list_ii, choices } with string answer -> flat choices map
      expect(
        normalizeSympyOptionsForSandbox({
          question_type: 'match_list',
          verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
          correct_answer_preview: 'A',
          options_preview: {
            list_i: [{ key: 'P', text: '1' }],
            list_ii: [{ key: '1', text: '1' }],
            choices: [
              { key: 'A', text: '(1, 2)' },
              { key: 'B', text: '(2, 1)' },
            ],
          },
        }),
      ).toEqual({
        A: '(1, 2)',
        B: '(2, 1)',
      });

      // 4. Null options for choice questions fail fast when RESULT["options"] is absent, and never forward null
      expect(() =>
        normalizeSympyOptionsForSandbox({
          question_type: 'single_choice',
          verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
          correct_answer_preview: 'A',
          options_preview: null,
        }),
      ).toThrow(SympyVerificationError);

      expect(
        normalizeSympyOptionsForSandbox({
          question_type: 'single_choice',
          verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A", "options": {"A": 1, "B": 2}}',
          correct_answer_preview: 'A',
          options_preview: null,
        }),
      ).toBeUndefined();

      expect(
        normalizeSympyOptionsForSandbox({
          question_type: 'numerical',
          verification_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
          correct_answer_preview: 4,
          options_preview: null,
        }),
      ).toBeUndefined();
    });
  });

  describe('rdkitWorker (Rules 2 & 3 — SanitizeMol, ReactionFromSmarts & Capped CIP)', () => {
    it('enforces maxRecursiveIterations <= 100 and rejects cip_cap_exceeded before prose wrapping', async () => {
      const composition = createMockIdeationComposition({
        sub_branch: 'organic_chem',
        chapter: 'Haloalkanes and Haloarenes',
        question_type: 'single_choice',
      });
      const providers = createMockProviders();

      await expect(
        runRdkitWorker({
          composition,
          providers,
          maxRecursiveIterations: 101,
        }),
      ).rejects.toBeInstanceOf(RdkitVerificationError);

      const wrapSpy = vi.fn(providers.generator.wrapVerifiedProblemProse);
      const cappedExceededMock = vi.fn(async (): Promise<RdkitSandboxExecutionResult> => ({
        ok: true,
        status: 'passed',
        cip_max_recursive_iterations: 100,
        question_type: 'single_choice',
        stdout: '',
        stderr: '',
        duration_ms: 12,
        molecule: {
          input_smiles: 'C12C3C4C1C5C2C3C45[C@H](C)F',
          canonical_smiles: 'C12C3C4C1C5C2C3C45[C@H](C)F',
          molecular_formula: 'C10H11F',
          num_atoms: 11,
          num_heavy_atoms: 11,
          cip_cap_exceeded: true,
          max_recursive_iterations: 100,
          chiral_centers: [],
          double_bond_stereo: [],
          cip_labels: {},
          bond_cip_labels: {},
        },
        distractors_verified: true,
        containerName: 'jeelab-sandbox-rdkit-cap-1',
        image: 'jeelab-rdkit-sandbox',
        exitCode: 0,
        timedOut: false,
        oomKilled: false,
        orchestratorDurationMs: 22,
      }));

      await expect(
        runRdkitWorker({
          composition,
          providers: {
            generator: {
              ...providers.generator,
              wrapVerifiedProblemProse: wrapSpy,
            },
          },
          runRdkitSandbox: cappedExceededMock,
        }),
      ).rejects.toThrow(/exceeded maxRecursiveIterations/i);
      expect(wrapSpy).not.toHaveBeenCalled();
    });

    it('executes real hardened jeelab-rdkit-sandbox for SanitizeMol, ReactionFromSmarts, and capped CIP', async () => {
      const composition = createMockIdeationComposition({
        sub_branch: 'organic_chem',
        chapter: 'Haloalkanes and Haloarenes',
        question_type: 'single_choice',
      });
      const providers = createMockProviders();

      const okRes = await runRdkitWorker({
        composition,
        providers,
        runRdkitSandbox,
      });
      expect(okRes.route).toBe('rdkit');
      expect(okRes.sandboxOutput.cip_max_recursive_iterations).toBe(100);
      expect(okRes.sandboxOutput.distractors_verified).toBe(true);
      expect(okRes.draft.diagram_source).toContain('<svg');

      // Invalid valency SMILES fails SanitizeMol inside real Docker and skips prose wrapping
      const invalidValencyProviders = createMockProviders({
        generateVerificationModel: () => ({
          verification_route: 'rdkit',
          question_type: 'single_choice',
          sub_branch: 'organic_chem',
          chapter: 'Haloalkanes and Haloarenes',
          verification_script: 'rdkit:pentavalent_carbon',
          declared_constants: {},
          numerical_tolerance: null,
          expected_sanity_checks: ['SanitizeMol'],
          correct_answer_preview: 'A',
          rdkit_payload: {
            smiles: 'C(C)(C)(C)(C)C',
            render_svg: true,
          },
          modeling_notes: 'Invalid valency test.',
        }),
      });
      const wrapSpy = vi.fn(invalidValencyProviders.generator.wrapVerifiedProblemProse);

      await expect(
        runRdkitWorker({
          composition,
          providers: {
            generator: {
              ...invalidValencyProviders.generator,
              wrapVerifiedProblemProse: wrapSpy,
            },
          },
          runRdkitSandbox,
        }),
      ).rejects.toThrow(/InvalidSmilesError/);
      expect(wrapSpy).not.toHaveBeenCalled();
    });

    it('verifies both reactant and product SMILES in Docker RDKit but excludes products from diagram_source and returns null when no stem molecules are designated', async () => {
      const composition = createMockIdeationComposition({
        sub_branch: 'organic_chem',
        chapter: 'Haloalkanes and Haloarenes',
        question_type: 'single_choice',
      });

      // 1. Role-annotated molecules: BOTH reactant and product are verified,
      //    while diagram_source matches ONLY the reactant (no reaction arrow or product).
      const roleProviders = createMockProviders({
        generateVerificationModel: () => ({
          verification_route: 'rdkit',
          question_type: 'single_choice',
          sub_branch: 'organic_chem',
          chapter: composition.chapter,
          verification_script: 'rdkit:CC[C@H](Br)C -> CC[C@@H](F)C',
          declared_constants: {},
          numerical_tolerance: null,
          expected_sanity_checks: ['SanitizeMol', 'AssignCIPLabels<=100'],
          correct_answer_preview: 'A',
          rdkit_payload: {
            molecules: [
              { smiles: 'CC[C@H](Br)C', role: 'reactant', label: 'Substrate' },
              { smiles: 'CC[C@@H](F)C', role: 'product', label: 'Major Product' },
            ],
            reaction_smarts: '[C:1][Br:2]>>[C:1][F:2]',
            options_smiles: {
              A: 'CC[C@@H](F)C',
              B: 'CC[C@H](F)C',
              C: 'CC=CC',
              D: 'CCCCF',
            },
            correct_answer_smiles: 'CC[C@@H](F)C',
            render_svg: true,
          },
          modeling_notes: 'Verify reactant + product while rendering only reactant.',
        }),
      });

      const directReactantOnly = await runRdkitSandbox({
        smiles: 'CC[C@H](Br)C',
        render: { kind: 'molecule', legend: 'Substrate' },
      });
      expect(directReactantOnly.ok).toBe(true);

      const roleRes = await runRdkitWorker({
        composition,
        providers: roleProviders,
        runRdkitSandbox,
      });
      expect(roleRes.sandboxOutput.ok).toBe(true);
      expect(roleRes.sandboxOutput.distractors_verified).toBe(true);
      expect(Array.isArray(roleRes.sandboxOutput.molecules)).toBe(true);
      expect(roleRes.sandboxOutput.molecules).toHaveLength(2);
      expect(roleRes.sandboxOutput.reaction_svg).toBeUndefined();
      expect(roleRes.draft.diagram_source).toBe(
        directReactantOnly.ok ? directReactantOnly.diagram_svg : null,
      );

      // 2. Product molecules MUST still be verified even if they are not drawn:
      //    an invalid product SMILES must still fail RDKit verification hard.
      const badProductProviders = createMockProviders({
        generateVerificationModel: () => ({
          verification_route: 'rdkit',
          question_type: 'single_choice',
          sub_branch: 'organic_chem',
          chapter: composition.chapter,
          verification_script: 'rdkit:bad_product_valence',
          declared_constants: {},
          numerical_tolerance: null,
          expected_sanity_checks: ['SanitizeMol'],
          correct_answer_preview: 'A',
          rdkit_payload: {
            molecules: [
              { smiles: 'CC[C@H](Br)C', role: 'reactant' },
              { smiles: 'C(C)(C)(C)(C)C', role: 'product' },
            ],
            render_svg: true,
          },
          modeling_notes: 'Invalid product valency must fail hard.',
        }),
      });
      await expect(
        runRdkitWorker({
          composition,
          providers: badProductProviders,
          runRdkitSandbox,
        }),
      ).rejects.toThrow(/InvalidSmilesError/);

      // 3. When NO stem molecules are designated (e.g. product-only molecules or
      //    legacy un-annotated smiles + reaction_smarts without stem_smiles/role),
      //    RDKit verifies all SMILES but draft.diagram_source MUST be null — even
      //    if prose wrapping attempts to inject a diagram_source.
      const noStemProviders = createMockProviders({
        generateVerificationModel: () => ({
          verification_route: 'rdkit',
          question_type: 'single_choice',
          sub_branch: 'organic_chem',
          chapter: composition.chapter,
          verification_script: 'rdkit:no_stem_designated',
          declared_constants: {},
          numerical_tolerance: null,
          expected_sanity_checks: ['SanitizeMol'],
          correct_answer_preview: 'A',
          rdkit_payload: {
            smiles: 'CC[C@H](Br)C',
            molecules: [
              { smiles: 'CC[C@@H](F)C', role: 'product', label: 'Major Product' },
            ],
            reaction_smarts: '[C:1][Br:2]>>[C:1][F:2]',
            options_smiles: {
              A: 'CC[C@@H](F)C',
              B: 'CC[C@H](F)C',
              C: 'CC=CC',
              D: 'CCCCF',
            },
            correct_answer_smiles: 'CC[C@@H](F)C',
            render_svg: true,
          },
          modeling_notes: 'No stem_smiles or role=reactant provided -> diagram_source null.',
        }),
        wrapVerifiedProblemProse: ({ composition: comp, modelSpec, sandboxOutput }) =>
          createMockQuestionDraft({
            batch_id: comp.batchId,
            sub_branch: 'organic_chem',
            subject: 'Chemistry',
            chapter: comp.chapter,
            question_type: 'single_choice',
            declared_constants: {},
            verification_route: 'rdkit',
            verification_script: modelSpec.verification_script,
            verification_output: sandboxOutput,
            distractors_verified: true,
            diagram_source: '<svg viewBox="0 0 100 100"><text>LEAKED</text></svg>',
          }),
      });

      const noStemRes = await runRdkitWorker({
        composition,
        providers: noStemProviders,
        runRdkitSandbox,
      });
      expect(noStemRes.sandboxOutput.ok).toBe(true);
      expect(noStemRes.sandboxOutput.distractors_verified).toBe(true);
      expect(noStemRes.draft.diagram_source).toBeNull();
    });
  });

  describe('ragFactWorker (Inorganic Chemistry — No Python Sandbox + Fact-Check Judge)', () => {
    it('bypasses Python sandboxes, grounds synthesis in NCERT chunks, and logs grounded proof', async () => {
      const composition = createMockIdeationComposition({
        sub_branch: 'inorganic_chem',
        chapter: 'Coordination Compounds',
        question_type: 'multi_correct',
      });
      const providers = createMockProviders();
      const tracker = new QuestionCostTracker({ questionId: composition.questionId });

      const result = await runRagFactWorker({
        composition,
        providers,
        costTracker: tracker,
      });

      expect(result.route).toBe('rag');
      expect(result.usedPythonSandbox).toBe(false);
      expect(result.factCheck.passed).toBe(true);
      expect(result.groundedChunks).toHaveLength(2);
      expect(result.groundedChunks.every((c) => c.source === 'NCERT')).toBe(true);
      expect(result.gateLog.gate_name).toBe('subject_verifier');
      expect(result.gateLog.passed).toBe(true);
      expect(result.draft.verification_output.grounded).toBe(true);
      expect(tracker.getEntries()).toHaveLength(2);
    });

    it('excludes non-NCERT (JD_Lee) chunks before generateRagQuestion and fact-check verification', async () => {
      const ncertChunks = createMockInorganicChunks('Chemical Bonding & Molecular Structure');
      const jdLeeChunk = {
        id: randomUUID(),
        chapter: 'Chemical Bonding & Molecular Structure',
        source: 'JD_Lee' as const,
        fact_text: 'Bent rule states more electronegative substituents prefer orbitals with less s-character.',
      };
      const composition = createMockIdeationComposition({
        sub_branch: 'inorganic_chem',
        chapter: 'Chemical Bonding & Molecular Structure',
        question_type: 'multi_correct',
        inorganic_chunks: [ncertChunks[0]!, jdLeeChunk, ncertChunks[1]!],
      });

      const capturedGenChunks: GenerateRagQuestionInput[] = [];
      const capturedJudgeChunks: InorganicFactCheckInput[] = [];
      const baseProviders = createMockProviders();
      const providers = {
        ...baseProviders,
        generator: {
          ...baseProviders.generator,
          generateRagQuestion: vi.fn(async (input: GenerateRagQuestionInput, ctx) => {
            capturedGenChunks.push(input);
            return baseProviders.generator.generateRagQuestion(input, ctx);
          }),
        },
        judge: {
          ...baseProviders.judge,
          verifyInorganicFacts: vi.fn(async (input: InorganicFactCheckInput, ctx) => {
            capturedJudgeChunks.push(input);
            return baseProviders.judge.verifyInorganicFacts(input, ctx);
          }),
        },
      };

      const result = await runRagFactWorker({
        composition,
        providers,
      });

      expect(capturedGenChunks).toHaveLength(1);
      expect(capturedGenChunks[0]!.composition.inorganic_chunks.map((c) => c.id)).toEqual([
        ncertChunks[0]!.id,
        ncertChunks[1]!.id,
      ]);
      expect(
        capturedGenChunks[0]!.composition.inorganic_chunks.every((c) => c.source === 'NCERT'),
      ).toBe(true);

      expect(capturedJudgeChunks).toHaveLength(1);
      expect(capturedJudgeChunks[0]!.composition.inorganic_chunks.map((c) => c.id)).toEqual([
        ncertChunks[0]!.id,
        ncertChunks[1]!.id,
      ]);
      expect(result.groundedChunks.map((c) => c.id)).toEqual([
        ncertChunks[0]!.id,
        ncertChunks[1]!.id,
      ]);
      expect(result.draft.verification_output.sources).toEqual(['NCERT']);

      // Direct verification via verifyRagDraftFacts must reject citing the stripped JD_Lee chunk ID
      await expect(
        verifyRagDraftFacts({
          composition,
          draft: result.draft,
          providers: createMockProviders({
            verifyInorganicFacts: () => ({
              passed: true,
              grounded_chunk_ids: [ncertChunks[0]!.id, jdLeeChunk.id],
              hallucinated_claims: [],
              rationale: 'Attempted to cite filtered JD_Lee chunk.',
            }),
          }),
        }),
      ).rejects.toThrow(/unretrieved chunk IDs/i);

      // Generation job handler must also strip JD_Lee chunks before generateRagQuestion and forward NCERT-only state
      const generationSpy = vi.fn(async (input: GenerateRagQuestionInput, ctx) =>
        baseProviders.generator.generateRagQuestion(input, ctx),
      );
      const addedVerificationJobs: unknown[] = [];
      const queues = Object.fromEntries(
        PIPELINE_QUEUE_NAMES.map((stage) => [
          stage,
          {
            name: stage,
            add: vi.fn(async (_name: string, payload: unknown) => {
              if (stage === 'verification') {
                addedVerificationJobs.push(payload);
              }
              return { id: `${stage}-${randomUUID()}` };
            }),
            pause: vi.fn(async () => undefined),
            getWaiting: vi.fn(async () => []),
            getDelayed: vi.fn(async () => []),
          },
        ]),
      ) as unknown as PipelineQueueMap;
      const batchRepo = createInMemoryBatchRepository();
      await batchRepo.createBatch({
        id: composition.batchId,
        enqueued: 1,
        maxCostUsd: 2,
      });
      const questionStore = createInMemoryPipelineQuestionStore();
      await questionStore.ensureDraftQuestion({
        questionId: composition.questionId,
        batchId: composition.batchId,
        composition,
      });
      const handlers = createPipelineJobHandlers({
        queues,
        providers: {
          ...baseProviders,
          generator: {
            ...baseProviders.generator,
            generateRagQuestion: generationSpy,
          },
        },
        ideationDataSource: createInMemoryIdeationDataSource({
          concepts: composition.selected_concepts,
          blueprints: [composition.blueprint],
          inorganicChunks: composition.inorganic_chunks,
        }),
        similarityDataSource: createInMemorySimilarityDataSource({
          pyqEmbeddings: [],
          publishedQuestions: [],
        }),
        batchRepository: batchRepo,
        questionStore,
      });

      await handlers.generation!({
        data: {
          batchId: composition.batchId,
          questionId: composition.questionId,
          stage: 'generation',
          sub_branch: 'inorganic_chem',
          question_type: composition.question_type,
          chapter: composition.chapter,
          repairAttempt: 0,
          data: {
            composition,
            currentStatus: 'draft',
          },
        },
      } as unknown as Parameters<NonNullable<typeof handlers.generation>>[0]);

      expect(generationSpy).toHaveBeenCalledTimes(1);
      const genCallArg = generationSpy.mock.calls[0]![0];
      expect(genCallArg.composition.inorganic_chunks.map((c) => c.id)).toEqual([
        ncertChunks[0]!.id,
        ncertChunks[1]!.id,
      ]);
      expect(addedVerificationJobs).toHaveLength(1);
      const forwardedComp = (
        addedVerificationJobs[0] as { data: { composition: { inorganic_chunks: Array<{ source: string }> } } }
      ).data.composition;
      expect(forwardedComp.inorganic_chunks.every((c) => c.source === 'NCERT')).toBe(true);

      // Rejects cleanly before calling generateRagQuestion if filtering JD_Lee leaves < 2 NCERT chunks
      const insufficientNcertComp = createMockIdeationComposition({
        sub_branch: 'inorganic_chem',
        chapter: 'Chemical Bonding & Molecular Structure',
        question_type: 'multi_correct',
        inorganic_chunks: [ncertChunks[0]!, jdLeeChunk],
      });
      const neverCalledGenSpy = vi.fn(baseProviders.generator.generateRagQuestion);
      await expect(
        runRagFactWorker({
          composition: insufficientNcertComp,
          providers: {
            ...baseProviders,
            generator: {
              ...baseProviders.generator,
              generateRagQuestion: neverCalledGenSpy,
            },
          },
        }),
      ).rejects.toThrow(RagFactCheckError);
      expect(neverCalledGenSpy).not.toHaveBeenCalled();
    });

    it('rejects hallucinated inorganic claims or unretrieved chunk citations via Fact-Check Judge', async () => {
      const composition = createMockIdeationComposition({
        sub_branch: 'inorganic_chem',
        chapter: 'p-Block Elements (Groups 13-14)',
        question_type: 'multi_correct',
      });

      const hallucinatingProviders = createMockProviders({
        verifyInorganicFacts: () => ({
          passed: false,
          grounded_chunk_ids: [composition.inorganic_chunks[0]!.id],
          hallucinated_claims: [
            'Claimed BF3 is a stronger Lewis acid than BI3 (contradicts back-bonding NCERT chunk).',
          ],
          rationale: 'Draft contradicts retrieved NCERT 2p-2p pi back-bonding trend.',
        }),
      });

      let caught: unknown;
      try {
        await runRagFactWorker({
          composition,
          providers: hallucinatingProviders,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(RagFactCheckError);
      expect((caught as RagFactCheckError).hallucinatedClaims).toHaveLength(1);

      const unretrievedChunkProviders = createMockProviders({
        verifyInorganicFacts: () => ({
          passed: true,
          grounded_chunk_ids: ['99999999-0001-4000-8000-000000000099'],
          hallucinated_claims: [],
          rationale: 'Fabricated chunk ID.',
        }),
      });

      await expect(
        runRagFactWorker({
          composition,
          providers: unretrievedChunkProviders,
        }),
      ).rejects.toThrow(/unretrieved chunk IDs/i);
    });
  });

  describe('Target Answer Layout Rolling Across Stage 2 Workers', () => {
    it('passes rolled targetCorrectKey / targetCorrectKeys / targetSubQuestionKeys from sympyWorker, rdkitWorker, and ragFactWorker into prose wrap and RAG synthesis', async () => {
      const capturedWrapInputs: WrapProseInput[] = [];
      const capturedRagInputs: GenerateRagQuestionInput[] = [];

      const passingSympyMock = vi.fn(
        async (input): Promise<SympySandboxExecutionResult> => ({
          ok: true,
          status: 'passed',
          question_type: input.question_type ?? 'single_choice',
          stdout: '',
          stderr: '',
          duration_ms: 5,
          diagram_svg: null,
          distractors_verified: true,
          constants_verified: true,
          tolerance_verified: true,
          sanity_verified: true,
          declared_constants: (input.declared_constants ?? {}) as Record<string, number>,
          numerical_tolerance: null,
          containerName: 'jeelab-sympy-layout-mock',
          image: 'jeelab-sympy-sandbox',
          exitCode: 0,
          timedOut: false,
          oomKilled: false,
          orchestratorDurationMs: 8,
        }),
      );

      const passingRdkitMock = vi.fn(async (): Promise<RdkitSandboxExecutionResult> => ({
        ok: true,
        status: 'passed',
        cip_max_recursive_iterations: 100,
        question_type: 'single_choice',
        stdout: '',
        stderr: '',
        duration_ms: 5,
        distractors_verified: true,
        diagram_svg: '<svg viewBox="0 0 100 100"></svg>',
        containerName: 'jeelab-rdkit-layout-mock',
        image: 'jeelab-rdkit-sandbox',
        exitCode: 0,
        timedOut: false,
        oomKilled: false,
        orchestratorDurationMs: 8,
      }));

      const baseProviders = createMockProviders();
      const spyProviders = {
        ...baseProviders,
        generator: {
          ...baseProviders.generator,
          wrapVerifiedProblemProse: vi.fn(async (input: WrapProseInput, ctx) => {
            capturedWrapInputs.push(input);
            const wrapped = await baseProviders.generator.wrapVerifiedProblemProse(input, ctx);
            return {
              ...wrapped,
              data: {
                ...wrapped.data,
                declared_constants: input.modelSpec.declared_constants,
              },
            };
          }),
          generateRagQuestion: vi.fn(async (input: GenerateRagQuestionInput, ctx) => {
            capturedRagInputs.push(input);
            return baseProviders.generator.generateRagQuestion(input, ctx);
          }),
        },
      };

      // SymPy: single_choice, match_list, multi_correct, paragraph
      await runSympyWorker({
        composition: createMockIdeationComposition({ sub_branch: 'physics', question_type: 'single_choice' }),
        providers: spyProviders,
        runSympySandbox: passingSympyMock,
      });
      await runSympyWorker({
        composition: createMockIdeationComposition({ sub_branch: 'math', question_type: 'match_list' }),
        providers: spyProviders,
        runSympySandbox: passingSympyMock,
      });
      await runSympyWorker({
        composition: createMockIdeationComposition({ sub_branch: 'physical_chem', question_type: 'multi_correct' }),
        providers: spyProviders,
        runSympySandbox: passingSympyMock,
      });
      await runSympyWorker({
        composition: createMockIdeationComposition({ sub_branch: 'physics', question_type: 'paragraph' }),
        providers: spyProviders,
        runSympySandbox: passingSympyMock,
      });

      // RDKit: organic_chem single_choice
      await runRdkitWorker({
        composition: createMockIdeationComposition({ sub_branch: 'organic_chem', question_type: 'single_choice' }),
        providers: spyProviders,
        runRdkitSandbox: passingRdkitMock,
      });

      // RAG: inorganic_chem multi_correct
      await runRagFactWorker({
        composition: createMockIdeationComposition({ sub_branch: 'inorganic_chem', question_type: 'multi_correct' }),
        providers: spyProviders,
      });

      expect(capturedWrapInputs).toHaveLength(5);
      expect(['A', 'B', 'C', 'D']).toContain(capturedWrapInputs[0]!.targetCorrectKey);
      expect(['A', 'B', 'C', 'D']).toContain(capturedWrapInputs[1]!.targetCorrectKey);
      expect(capturedWrapInputs[2]!.targetCorrectKeys!.length).toBeGreaterThanOrEqual(1);
      expect(capturedWrapInputs[2]!.targetCorrectKeys!.length).toBeLessThanOrEqual(4);
      expect(Object.keys(capturedWrapInputs[3]!.targetSubQuestionKeys!).length).toBeGreaterThanOrEqual(2);
      expect(['A', 'B', 'C', 'D']).toContain(capturedWrapInputs[4]!.targetCorrectKey);

      expect(capturedRagInputs).toHaveLength(1);
      expect(capturedRagInputs[0]!.targetCorrectKeys!.length).toBeGreaterThanOrEqual(1);
      expect(capturedRagInputs[0]!.targetCorrectKeys!.length).toBeLessThanOrEqual(4);
    });

    it('locks sympyWorker wrapVerifiedProblemProse option key 1-to-1 to SymPy correct_keys, preserves options in verification_output, and omits empty rdkit steps safely', async () => {
      const compMatch = createMockIdeationComposition({
        sub_branch: 'physical_chem',
        chapter: 'Solid State',
        question_type: 'match_list',
      });
      const symSandboxOut: SympySandboxExecutionResult = {
        ok: true,
        status: 'passed',
        question_type: 'match_list',
        stdout: '',
        stderr: '',
        duration_ms: 5,
        diagram_svg: null,
        distractors_verified: true,
        constants_verified: true,
        tolerance_verified: true,
        sanity_verified: true,
        declared_constants: {},
        numerical_tolerance: null,
        correct_keys: ['A'],
        options: {
          A: { expr: '(4, 3, 1, 2)', srepr: 'Tuple(Integer(4), Integer(3), Integer(1), Integer(2))' },
          B: { expr: '(2, 1, 4, 3)', srepr: 'Tuple(Integer(2), Integer(1), Integer(4), Integer(3))' },
          C: { expr: '(3, 4, 1, 2)', srepr: 'Tuple(Integer(3), Integer(4), Integer(1), Integer(2))' },
          D: { expr: '(1, 2, 3, 4)', srepr: 'Tuple(Integer(1), Integer(2), Integer(3), Integer(4))' },
        },
        containerName: 'jeelab-sympy-lock-mock',
        image: 'jeelab-sympy-sandbox',
        exitCode: 0,
        timedOut: false,
        oomKilled: false,
        orchestratorDurationMs: 8,
      };

      const matchModelSpec = {
        verification_route: 'sympy' as const,
        question_type: 'match_list' as const,
        sub_branch: 'physical_chem' as const,
        chapter: 'Solid State',
        verification_script: 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
        declared_constants: {},
        numerical_tolerance: null,
        expected_sanity_checks: [],
        correct_answer_preview: 'A',
        options_preview: {
          A: '(4, 3, 1, 2)',
          B: '(2, 1, 4, 3)',
          C: '(3, 4, 1, 2)',
          D: '(1, 2, 3, 4)',
        },
        modeling_notes: 'Locked A match_list spec.',
      };
      const matchOptions = {
        list_i: [
          { key: 'P', text: 'SC' },
          { key: 'Q', text: 'BCC' },
        ],
        list_ii: [
          { key: '1', text: 'CN 6' },
          { key: '2', text: 'CN 8' },
        ],
        choices: [
          { key: 'A', text: 'P->4, Q->3, R->1, S->2' },
          { key: 'B', text: 'P->2, Q->1, R->4, S->3', misconception: 'Swapped' },
        ],
      };

      const capturedLayouts: Array<string | undefined> = [];
      const alignedProviders = createMockProviders({
        generateVerificationModel: () => matchModelSpec,
        wrapVerifiedProblemProse: (input) => {
          capturedLayouts.push(input.targetCorrectKey);
          return createMockQuestionDraft({
            batch_id: compMatch.batchId,
            subject: 'Chemistry',
            sub_branch: 'physical_chem',
            chapter: 'Solid State',
            question_type: 'match_list',
            declared_constants: {},
            options: matchOptions,
            correct_answer: input.targetCorrectKey ?? 'A',
            verification_output: { status: 'passed' },
          });
        },
      });

      const okRes = await runSympyWorker({
        composition: compMatch,
        providers: alignedProviders,
        runSympySandbox: vi.fn(async () => symSandboxOut),
      });
      expect(capturedLayouts).toEqual(['A']);
      expect(okRes.draft.correct_answer).toBe('A');
      expect(okRes.draft.verification_output.correct_keys).toEqual(['A']);
      expect(okRes.draft.verification_output.options).toEqual(symSandboxOut.options);

      // Re-lettering prose correct_answer away from SymPy-verified key fails fast in stage2_prose_consistency
      const mismatchedProviders = createMockProviders({
        generateVerificationModel: () => matchModelSpec,
        wrapVerifiedProblemProse: () =>
          createMockQuestionDraft({
            batch_id: compMatch.batchId,
            subject: 'Chemistry',
            sub_branch: 'physical_chem',
            chapter: 'Solid State',
            question_type: 'match_list',
            declared_constants: {},
            options: matchOptions,
            correct_answer: 'B',
          }),
      });
      await expect(
        runSympyWorker({
          composition: compMatch,
          providers: mismatchedProviders,
          runSympySandbox: vi.fn(async () => symSandboxOut),
        }),
      ).rejects.toThrow(/re-lettered correct_answer to "B" instead of SymPy-verified option key "A"/i);

      // RDKit buildRdkitSandboxInputFromPayload omits empty steps=[] when reaction_smarts is present,
      // and throws ValidationError when steps=[] has no reaction_smarts fallback.
      const withReactionSmarts = buildRdkitSandboxInputFromPayload('single_choice', {
        smiles: 'CC=O',
        stem_smiles: ['CC=O'],
        reaction_smarts: '[C:1]=[O:2]>>[C:1][O:2]',
        steps: [],
        render_svg: true,
      });
      expect('steps' in withReactionSmarts).toBe(false);
      expect(withReactionSmarts.reaction_smarts).toBe('[C:1]=[O:2]>>[C:1][O:2]');

      expect(() =>
        buildRdkitSandboxInputFromPayload('single_choice', {
          smiles: 'CC=O',
          stem_smiles: ['CC=O'],
          steps: [],
          render_svg: true,
        }),
      ).toThrow(RdkitVerificationError);
    });

    it('fetches 8 recent published stems in Stage 1 ideation and injects them into Stage 2 generation handlers (with direct Stage 2 fallback)', async () => {
      const baseComp = createMockIdeationComposition({
        sub_branch: 'physics',
        chapter: 'Rotational Motion',
        question_type: 'numerical',
      });
      const publishedFixtures = Array.from({ length: 10 }, (_, idx) => ({
        sub_branch: 'physics',
        chapter: 'Rotational Motion',
        status: 'published',
        statement: `Published Ring Scenario ${idx + 1}: ${'z'.repeat(210)}`,
        updated_at: new Date(Date.UTC(2026, 11, 1 + idx)).toISOString(),
      }));
      publishedFixtures.push({
        sub_branch: 'physics',
        chapter: 'Rotational Motion',
        status: 'quarantined',
        statement: 'Quarantined Scenario must never appear',
        updated_at: '2026-12-20T00:00:00Z',
      });

      const ideationDataSource = createInMemoryIdeationDataSource({
        concepts: [
          ...baseComp.selected_concepts,
          ...(baseComp.apparatus_or_object ? [baseComp.apparatus_or_object] : []),
        ],
        blueprints: [baseComp.blueprint],
        publishedQuestions: publishedFixtures,
      });

      const baseProviders = createMockProviders();
      const capturedModelInputs: GenerateModelInput[] = [];
      const capturedRagInputs: GenerateRagQuestionInput[] = [];
      const enqueuedGenerationPayloads: Array<Record<string, unknown>> = [];

      const queues = Object.fromEntries(
        PIPELINE_QUEUE_NAMES.map((stage) => [
          stage,
          {
            name: stage,
            add: vi.fn(async (_name: string, payload: Record<string, unknown>) => {
              if (stage === 'generation') {
                enqueuedGenerationPayloads.push(payload);
              }
              return { id: `${stage}-${randomUUID()}` };
            }),
            pause: vi.fn(async () => undefined),
            getWaiting: vi.fn(async () => []),
            getDelayed: vi.fn(async () => []),
          },
        ]),
      ) as unknown as PipelineQueueMap;

      const batchRepo = createInMemoryBatchRepository();
      await batchRepo.createBatch({
        id: baseComp.batchId,
        enqueued: 2,
        maxCostUsd: 5,
      });
      const questionStore = createInMemoryPipelineQuestionStore();

      const handlers = createPipelineJobHandlers({
        queues,
        providers: {
          ...baseProviders,
          generator: {
            ...baseProviders.generator,
            generateVerificationModel: vi.fn(async (input: GenerateModelInput, ctx) => {
              capturedModelInputs.push(input);
              return baseProviders.generator.generateVerificationModel(input, ctx);
            }),
            generateRagQuestion: vi.fn(async (input: GenerateRagQuestionInput, ctx) => {
              capturedRagInputs.push(input);
              return baseProviders.generator.generateRagQuestion(input, ctx);
            }),
          },
        },
        ideationDataSource,
        similarityDataSource: createInMemorySimilarityDataSource({
          pyqEmbeddings: [],
          publishedQuestions: [],
        }),
        batchRepository: batchRepo,
        questionStore,
      });

      // 1. Stage 1 ideation fetches 8 most recent published stems and forwards them to generation
      await handlers.ideation!({
        data: {
          batchId: baseComp.batchId,
          questionId: baseComp.questionId,
          stage: 'ideation',
          sub_branch: 'physics',
          question_type: 'numerical',
          chapter: 'Rotational Motion',
          repairAttempt: 0,
          data: {},
        },
      } as unknown as Parameters<NonNullable<typeof handlers.ideation>>[0]);

      expect(enqueuedGenerationPayloads).toHaveLength(1);
      const genPayload = enqueuedGenerationPayloads[0]!;
      const genState = genPayload.data as { recentPublishedStems?: string[] };
      expect(genState.recentPublishedStems).toHaveLength(8);
      expect(genState.recentPublishedStems![0]).toMatch(/^Published Ring Scenario 10:/);
      expect(genState.recentPublishedStems![7]).toMatch(/^Published Ring Scenario 3:/);
      expect(genState.recentPublishedStems!.every((s) => s.length <= 200)).toBe(true);
      expect(
        genState.recentPublishedStems!.some((s) => s.includes('Quarantined Scenario')),
      ).toBe(false);

      // 2. Stage 2 generation receives state.recentPublishedStems and passes it to generateVerificationModel
      await handlers.generation!({
        data: genPayload,
      } as unknown as Parameters<NonNullable<typeof handlers.generation>>[0]);

      expect(capturedModelInputs).toHaveLength(1);
      expect(capturedModelInputs[0]!.recentPublishedStems).toEqual(genState.recentPublishedStems);

      // 3. Direct Stage 2 generation fallback (without ideation state.recentPublishedStems) also fetches stems
      await handlers.generation!({
        data: {
          batchId: baseComp.batchId,
          questionId: randomUUID(),
          stage: 'generation',
          sub_branch: 'physics',
          question_type: 'numerical',
          chapter: 'Rotational Motion',
          repairAttempt: 0,
          data: {
            composition: baseComp,
            currentStatus: 'draft',
          },
        },
      } as unknown as Parameters<NonNullable<typeof handlers.generation>>[0]);

      expect(capturedModelInputs).toHaveLength(2);
      expect(capturedModelInputs[1]!.recentPublishedStems).toEqual(genState.recentPublishedStems);

      // 4. Inorganic RAG generation also receives recentPublishedStems when published questions exist
      const inorgComp = createMockIdeationComposition({
        batchId: baseComp.batchId,
        sub_branch: 'inorganic_chem',
        chapter: 'Coordination Compounds',
        question_type: 'multi_correct',
      });
      const ragDataSource = createInMemoryIdeationDataSource({
        concepts: inorgComp.selected_concepts,
        blueprints: [inorgComp.blueprint],
        inorganicChunks: inorgComp.inorganic_chunks,
        publishedQuestions: [
          {
            sub_branch: 'inorganic_chem',
            chapter: 'Coordination Compounds',
            status: 'published',
            statement: 'Identify magnetic behavior of [Fe(CN)6]3- vs [FeF6]3-.',
          },
        ],
      });
      const ragHandlers = createPipelineJobHandlers({
        queues,
        providers: {
          ...baseProviders,
          generator: {
            ...baseProviders.generator,
            generateRagQuestion: vi.fn(async (input: GenerateRagQuestionInput, ctx) => {
              capturedRagInputs.push(input);
              return baseProviders.generator.generateRagQuestion(input, ctx);
            }),
          },
        },
        ideationDataSource: ragDataSource,
        similarityDataSource: createInMemorySimilarityDataSource({
          pyqEmbeddings: [],
          publishedQuestions: [],
        }),
        batchRepository: batchRepo,
        questionStore,
      });

      await ragHandlers.generation!({
        data: {
          batchId: inorgComp.batchId,
          questionId: inorgComp.questionId,
          stage: 'generation',
          sub_branch: 'inorganic_chem',
          question_type: 'multi_correct',
          chapter: 'Coordination Compounds',
          repairAttempt: 0,
          data: {
            composition: inorgComp,
            currentStatus: 'draft',
          },
        },
      } as unknown as Parameters<NonNullable<typeof ragHandlers.generation>>[0]);

      expect(capturedRagInputs).toHaveLength(1);
      expect(capturedRagInputs[0]!.recentPublishedStems).toEqual([
        'Identify magnetic behavior of [Fe(CN)6]3- vs [FeF6]3-.',
      ]);
    });

    it('enforces paragraph verification_output.correct_keys lock in Stage 2 verification handler before persisting', async () => {
      const paraComp = createMockIdeationComposition({
        sub_branch: 'physics',
        chapter: 'Electrostatics',
        question_type: 'paragraph',
      });
      const verifiedKeys = { q1: 'B', q2: 'D', q3: 'C' };
      const paraModelSpec: VerificationModelSpec = {
        verification_route: 'sympy',
        question_type: 'paragraph',
        sub_branch: 'physics',
        chapter: paraComp.chapter,
        verification_script: 'import sympy as sp\nRESULT = {"correct_keys": {"q1": "B", "q2": "D", "q3": "C"}}',
        declared_constants: { g: 10 },
        numerical_tolerance: null,
        expected_sanity_checks: ['finite'],
        correct_answer_preview: verifiedKeys,
        options_preview: {
          stem: 'Paragraph context.',
          sub_questions: [
            { id: 'q1', question_type: 'single_choice' },
            { id: 'q2', question_type: 'single_choice' },
            { id: 'q3', question_type: 'single_choice' },
          ],
        },
        modeling_notes: 'Paragraph key lock handler test.',
      };

      const paraSandboxOut: SympySandboxExecutionResult = {
        ok: true,
        status: 'passed',
        question_type: 'paragraph',
        stdout: 'ok',
        stderr: '',
        duration_ms: 10,
        diagram_svg: null,
        distractors_verified: true,
        constants_verified: true,
        tolerance_verified: true,
        sanity_verified: true,
        declared_constants: { g: 10 },
        numerical_tolerance: null,
        correct_keys: verifiedKeys,
        correct_answer: { expr: JSON.stringify(verifiedKeys), srepr: 'Dict()', numeric: null },
        options: null,
        sanity_checks: [],
        containerName: 'sympy-mock',
        image: 'jeelab-sympy-sandbox',
        exitCode: 0,
        timedOut: false,
        oomKilled: false,
        orchestratorDurationMs: 12,
      };

      const makeParaDraft = (correctAnswer: Record<string, string>) =>
        createMockQuestionDraft({
          batch_id: paraComp.batchId,
          sub_branch: 'physics',
          subject: 'Physics',
          chapter: paraComp.chapter,
          question_type: 'paragraph',
          options: {
            stem: 'Consider an isolated conducting shell.',
            sub_questions: [
              {
                id: 'q1',
                prompt: 'Q1 prompt',
                question_type: 'single_choice',
                options: [
                  { key: 'A', text: 'Wrong' },
                  { key: 'B', text: 'Right' },
                ],
              },
              {
                id: 'q2',
                prompt: 'Q2 prompt',
                question_type: 'single_choice',
                options: [
                  { key: 'C', text: 'Wrong' },
                  { key: 'D', text: 'Right' },
                ],
              },
              {
                id: 'q3',
                prompt: 'Q3 prompt',
                question_type: 'single_choice',
                options: [
                  { key: 'A', text: 'Wrong' },
                  { key: 'C', text: 'Right' },
                ],
              },
            ],
          },
          correct_answer: correctAnswer,
          verification_output: { ok: true, correct_keys: verifiedKeys },
        });

      const baseProviders = createMockProviders();
      const capturedTargetSubKeys: Array<Record<string, string> | undefined> = [];
      let returnMismatched = true;

      const enqueuedRepairJobs: Array<Record<string, unknown>> = [];
      const enqueuedDiagramJobs: Array<Record<string, unknown>> = [];
      const queues = Object.fromEntries(
        PIPELINE_QUEUE_NAMES.map((stage) => [
          stage,
          {
            name: stage,
            add: vi.fn(async (_name: string, payload: Record<string, unknown>) => {
              if (stage === 'repair') {
                enqueuedRepairJobs.push(payload);
              }
              if (stage === 'diagram') {
                enqueuedDiagramJobs.push(payload);
              }
              return { id: `${stage}-${randomUUID()}` };
            }),
            pause: vi.fn(async () => undefined),
            getWaiting: vi.fn(async () => []),
            getDelayed: vi.fn(async () => []),
          },
        ]),
      ) as unknown as PipelineQueueMap;

      const batchRepo = createInMemoryBatchRepository();
      await batchRepo.createBatch({
        id: paraComp.batchId,
        enqueued: 2,
        maxCostUsd: 5,
      });

      const baseStore = createInMemoryPipelineQuestionStore();
      const updateSnapshotSpy = vi.fn(baseStore.updateDraftSnapshot);
      const questionStore = {
        ...baseStore,
        updateDraftSnapshot: updateSnapshotSpy,
      };

      const handlers = createPipelineJobHandlers({
        queues,
        providers: {
          ...baseProviders,
          generator: {
            ...baseProviders.generator,
            wrapVerifiedProblemProse: vi.fn(async (input: WrapProseInput, ctx) => {
              capturedTargetSubKeys.push(input.targetSubQuestionKeys);
              const draft = returnMismatched
                ? makeParaDraft({ q1: 'A', q2: 'D', q3: 'C' })
                : makeParaDraft(verifiedKeys);
              return {
                data: draft,
                meta: {
                  model: 'gemini-2.5-pro',
                  role: 'generator' as const,
                  stage: ctx?.stage ?? 'stage2_prose_wrap',
                  latencyMs: 1,
                  usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                  estimatedCostUsd: 0.001,
                },
              };
            }),
          },
        },
        ideationDataSource: createInMemoryIdeationDataSource({
          concepts: paraComp.selected_concepts,
          blueprints: [paraComp.blueprint],
        }),
        similarityDataSource: createInMemorySimilarityDataSource({
          pyqEmbeddings: [],
          publishedQuestions: [],
        }),
        batchRepository: batchRepo,
        questionStore,
        sandboxExecutors: {
          runSympySandbox: vi.fn(async () => paraSandboxOut),
        },
      });

      // 1. Mismatched paragraph draft must NOT be persisted; must route to repair with stage2_prose_consistency
      const mismatchRes = await handlers.verification!({
        data: {
          batchId: paraComp.batchId,
          questionId: paraComp.questionId,
          stage: 'verification',
          sub_branch: 'physics',
          question_type: 'paragraph',
          chapter: paraComp.chapter,
          repairAttempt: 0,
          data: {
            composition: paraComp,
            modelSpec: paraModelSpec,
            currentStatus: 'draft',
          },
        },
      } as unknown as Parameters<NonNullable<typeof handlers.verification>>[0]);

      expect(mismatchRes).toEqual({ stage: 'verification', routedToRepair: true });
      expect(capturedTargetSubKeys[0]).toEqual(verifiedKeys);
      expect(updateSnapshotSpy).not.toHaveBeenCalled();
      expect(enqueuedRepairJobs).toHaveLength(1);
      const repairFeedback = (
        enqueuedRepairJobs[0]!.data as { repairFeedback?: { failureStage: string; feedback: string } }
      ).repairFeedback;
      expect(repairFeedback?.failureStage).toBe('stage2_prose_consistency');
      expect(repairFeedback?.feedback).toMatch(/mismatches SymPy-verified key/i);

      // 2. Exact matching paragraph draft passes verification and persists
      returnMismatched = false;
      const okRes = await handlers.verification!({
        data: {
          batchId: paraComp.batchId,
          questionId: paraComp.questionId,
          stage: 'verification',
          sub_branch: 'physics',
          question_type: 'paragraph',
          chapter: paraComp.chapter,
          repairAttempt: 0,
          data: {
            composition: paraComp,
            modelSpec: paraModelSpec,
            currentStatus: 'draft',
          },
        },
      } as unknown as Parameters<NonNullable<typeof handlers.verification>>[0]);

      expect(okRes).toEqual({ stage: 'verification', route: 'sympy', passed: true });
      expect(capturedTargetSubKeys[1]).toEqual(verifiedKeys);
      expect(updateSnapshotSpy).toHaveBeenCalledTimes(1);
      expect(updateSnapshotSpy.mock.calls[0]![0].draft.correct_answer).toEqual(verifiedKeys);
      expect(enqueuedDiagramJobs).toHaveLength(1);
    });
  });
});
