import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  SUB_BRANCHES,
  SUB_BRANCH_TO_ROUTE,
  type SubBranch,
  type ValidationGateLog,
} from '@jeelab/shared';
import type {
  RdkitSandboxExecutionResult,
  SympySandboxExecutionResult,
} from '@jeelab/sandbox-orchestrator';
import { QuestionCostTracker } from '../src/llm/cost-tracker.js';
import { createMockProviders } from '../src/llm/mock-providers.js';
import {
  SubjectRoutingError,
  assertCompositionRouteConsistency,
  resolveVerificationRoute,
  routeAndExecuteStage2,
} from '../src/stage2/subject-router.js';
import { createMockIdeationComposition } from './helpers/mock-factories.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const STAGE2_FILES = [
  '../src/stage2/subject-router.ts',
  '../src/stage2/sympy-worker.ts',
  '../src/stage2/rdkit-worker.ts',
  '../src/stage2/rag-fact-worker.ts',
].map((rel) => resolve(THIS_DIR, rel));

function buildMockSympySuccess(
  questionType: 'single_choice' | 'numerical' = 'single_choice',
): Extract<SympySandboxExecutionResult, { ok: true }> {
  return {
    ok: true,
    status: 'passed',
    question_type: questionType,
    stdout: 'verified',
    stderr: '',
    duration_ms: 12,
    diagram_svg: null,
    distractors_verified: true,
    constants_verified: true,
    tolerance_verified: true,
    sanity_verified: true,
    declared_constants: { g: 10 },
    numerical_tolerance: questionType === 'numerical' ? { min: 3.99, max: 4.01 } : null,
    correct_keys: questionType === 'numerical' ? null : ['A'],
    correct_answer: { expr: '4', srepr: 'Integer(4)', numeric: 4 },
    options: null,
    sanity_checks: [],
    containerName: 'jeelab-sandbox-sympy-mock-1',
    image: 'jeelab-sympy-sandbox',
    exitCode: 0,
    timedOut: false,
    oomKilled: false,
    orchestratorDurationMs: 25,
  };
}

function buildMockRdkitSuccess(): Extract<RdkitSandboxExecutionResult, { ok: true }> {
  return {
    ok: true,
    status: 'passed',
    cip_max_recursive_iterations: 100,
    question_type: 'single_choice',
    stdout: '',
    stderr: '',
    duration_ms: 14,
    molecule: {
      input_smiles: 'C[C@H](Cl)CC',
      canonical_smiles: 'CC[C@@H](C)Cl',
      molecular_formula: 'C4H9Cl',
      num_atoms: 5,
      num_heavy_atoms: 5,
      cip_cap_exceeded: false,
      max_recursive_iterations: 100,
      chiral_centers: [{ atom_idx: 2, symbol: 'C', cip_label: 'S', chiral_tag: 'CHI_TETRAHEDRAL_CW' }],
      double_bond_stereo: [],
      cip_labels: { '2': 'S' },
      bond_cip_labels: {},
    },
    distractors_verified: true,
    diagram_svg: '<svg viewBox="0 0 420 280"><rect x="0" y="0" width="10" height="10"/></svg>',
    containerName: 'jeelab-sandbox-rdkit-mock-1',
    image: 'jeelab-rdkit-sandbox',
    exitCode: 0,
    timedOut: false,
    oomKilled: false,
    orchestratorDurationMs: 30,
  };
}

describe('Task 3.5: Stage 2 Subject Router', () => {
  it('maps every JEE sub_branch strictly to its canonical worker route', () => {
    expect(resolveVerificationRoute('physics')).toBe('sympy');
    expect(resolveVerificationRoute('math')).toBe('sympy');
    expect(resolveVerificationRoute('physical_chem')).toBe('sympy');
    expect(resolveVerificationRoute('organic_chem')).toBe('rdkit');
    expect(resolveVerificationRoute('inorganic_chem')).toBe('rag');

    for (const branch of SUB_BRANCHES) {
      expect(resolveVerificationRoute(branch)).toBe(SUB_BRANCH_TO_ROUTE[branch]);
    }
  });

  it('rejects mismatched verification_route vs sub_branch compositions', async () => {
    const comp = createMockIdeationComposition({ sub_branch: 'organic_chem' });
    const mismatched = { ...comp, verification_route: 'sympy' as const };
    expect(() => assertCompositionRouteConsistency(mismatched)).toThrow(SubjectRoutingError);

    await expect(
      routeAndExecuteStage2({
        composition: mismatched,
        providers: createMockProviders(),
      }),
    ).rejects.toBeInstanceOf(SubjectRoutingError);
  });

  it('dispatches each sub_branch exclusively to its dedicated worker without cross-calling', async () => {
    const providers = createMockProviders();

    const expectedRouteByBranch: Record<SubBranch, 'sympy' | 'rdkit' | 'rag'> = {
      physics: 'sympy',
      math: 'sympy',
      physical_chem: 'sympy',
      organic_chem: 'rdkit',
      inorganic_chem: 'rag',
    };

    for (const subBranch of SUB_BRANCHES) {
      const sympySpy = vi.fn(async () => ({
        route: 'sympy' as const,
        usedPythonSandbox: true as const,
        draft: (await providers.generator.wrapVerifiedProblemProse({
          composition: createMockIdeationComposition({ sub_branch: subBranch === 'inorganic_chem' || subBranch === 'organic_chem' ? 'physics' : subBranch }),
          modelSpec: (await providers.generator.generateVerificationModel({
            composition: createMockIdeationComposition({ sub_branch: 'physics' }),
          })).data,
          sandboxOutput: { status: 'passed' },
        })).data,
        modelSpec: (await providers.generator.generateVerificationModel({
          composition: createMockIdeationComposition({ sub_branch: 'physics' }),
        })).data,
        sandboxOutput: buildMockSympySuccess(),
        gateLog: {
          question_id: '10000001-0001-4000-8000-000000000001',
          gate_name: 'subject_verifier' as const,
          passed: true,
        },
        llmCalls: [],
      }));
      const rdkitSpy = vi.fn(async () => ({
        route: 'rdkit' as const,
        usedPythonSandbox: true as const,
        draft: (await providers.generator.wrapVerifiedProblemProse({
          composition: createMockIdeationComposition({ sub_branch: 'organic_chem' }),
          modelSpec: (await providers.generator.generateVerificationModel({
            composition: createMockIdeationComposition({ sub_branch: 'organic_chem' }),
          })).data,
          sandboxOutput: { status: 'passed' },
        })).data,
        modelSpec: (await providers.generator.generateVerificationModel({
          composition: createMockIdeationComposition({ sub_branch: 'organic_chem' }),
        })).data,
        sandboxOutput: buildMockRdkitSuccess(),
        gateLog: {
          question_id: '10000001-0001-4000-8000-000000000001',
          gate_name: 'subject_verifier' as const,
          passed: true,
        },
        llmCalls: [],
      }));
      const ragSpy = vi.fn(async () => {
        const inorganicComp = createMockIdeationComposition({ sub_branch: 'inorganic_chem' });
        return {
          route: 'rag' as const,
          usedPythonSandbox: false as const,
          draft: (await providers.generator.generateRagQuestion({ composition: inorganicComp })).data,
          factCheck: {
            passed: true,
            grounded_chunk_ids: inorganicComp.inorganic_chunks.map((c) => c.id),
            hallucinated_claims: [],
            rationale: 'Grounded',
          },
          groundedChunks: inorganicComp.inorganic_chunks,
          gateLog: {
            question_id: inorganicComp.questionId,
            gate_name: 'subject_verifier' as const,
            passed: true,
          },
          llmCalls: [],
        };
      });

      const comp = createMockIdeationComposition({ sub_branch: subBranch });
      const res = await routeAndExecuteStage2({
        composition: comp,
        providers,
        workers: { sympy: sympySpy, rdkit: rdkitSpy, rag: ragSpy },
      });

      const expected = expectedRouteByBranch[subBranch];
      expect(res.route).toBe(expected);
      expect(sympySpy).toHaveBeenCalledTimes(expected === 'sympy' ? 1 : 0);
      expect(rdkitSpy).toHaveBeenCalledTimes(expected === 'rdkit' ? 1 : 0);
      expect(ragSpy).toHaveBeenCalledTimes(expected === 'rag' ? 1 : 0);
    }
  });

  it('executes full Stage 2 routing across all 5 sub_branches and persists subject_verifier gate logs', async () => {
    const providers = createMockProviders();
    const writtenLogs: ValidationGateLog[] = [];
    const sympyMock = vi.fn(async () => buildMockSympySuccess('single_choice'));
    const rdkitMock = vi.fn(async () => buildMockRdkitSuccess());

    for (const subBranch of SUB_BRANCHES) {
      const comp = createMockIdeationComposition({
        sub_branch: subBranch,
        question_type: subBranch === 'inorganic_chem' ? 'multi_correct' : 'single_choice',
      });
      const tracker = new QuestionCostTracker({ questionId: comp.questionId });

      const result = await routeAndExecuteStage2({
        composition: comp,
        providers,
        costTracker: tracker,
        sandboxExecutors: {
          runSympySandbox: sympyMock,
          runRdkitSandbox: rdkitMock,
        },
        gateLogWriter: {
          async writeGateLog(log) {
            writtenLogs.push(log);
          },
        },
      });

      expect(result.route).toBe(SUB_BRANCH_TO_ROUTE[subBranch]);
      expect(result.gateLog.gate_name).toBe('subject_verifier');
      expect(result.gateLog.passed).toBe(true);
      expect(result.gateLog.question_id).toBe(comp.questionId);
      expect(tracker.getSnapshot().totalTokensUsed).toBeGreaterThan(0);
    }

    expect(writtenLogs).toHaveLength(5);
    expect(sympyMock).toHaveBeenCalledTimes(3); // physics, math, physical_chem
    expect(rdkitMock).toHaveBeenCalledTimes(1); // organic_chem
  });

  it('contains zero mathjs or regex math evaluation inside Stage 2 workers (Section 5 Rule 2)', () => {
    for (const path of STAGE2_FILES) {
      const src = readFileSync(path, 'utf8');
      expect(src).not.toMatch(/mathjs|new Function\s*\(|\beval\s*\(/);
    }
  });
});
