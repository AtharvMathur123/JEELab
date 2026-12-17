import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { runRdkitSandbox, runSympySandbox } from '@jeelab/sandbox-orchestrator';
import { QuestionCostTracker } from '../src/llm/cost-tracker.js';
import { createMockProviders } from '../src/llm/mock-providers.js';
import type { SqlQueryable } from '../src/stage1/atomic-concept-sampler.js';
import {
  EXCLUDED_PHYSICAL_CHEM_DIAGRAM_CHAPTERS,
  GRAPH_MATH_CHAPTERS,
  GRAPH_PHYSICAL_CHEM_CHAPTERS,
  VISUAL_PHYSICS_CHAPTERS,
  DiagramSynthesisError,
  assertCleanStandaloneSvg,
  isPhysicalChemGraphEligibleChapter,
  requiresPhysicsDiagram,
  requiresQuestionDiagram,
  synthesizeDiagram,
} from '../src/stage3/diagram-synthesizer.js';
import {
  VlmConsistencyGateError,
  assertVlmGatePassed,
  createInMemoryGateLogWriter,
  createPostgresGateLogWriter,
  executeStage3DiagramAndVlm,
  runVlmConsistencyGate,
} from '../src/stage3/vlm-consistency-gate.js';
import { createMockQuestionDraft } from './helpers/mock-factories.js';

describe('Task 3.6: Stage 3 Programmatic Diagram Synthesis & VLM Consistency Gate', () => {
  it('synthesizes clean standalone Physics/Math SVGs via real jeelab-sympy-sandbox (diagram_svg.py)', async () => {
    const questionId = randomUUID();
    const result = await synthesizeDiagram({
      questionId,
      sub_branch: 'physics',
      diagramPrimitives: {
        width: 520,
        height: 320,
        title: 'Cylinder on movable incline',
        primitives: [
          { type: 'polygon', points: [[40, 260], [340, 260], [340, 110]], fill: '#f8fafc' },
          { type: 'circle', cx: 210, cy: 155, r: 22, label: 'M' },
          { type: 'arrow', x1: 210, y1: 155, x2: 165, y2: 177, label: 'a', stroke: '#dc2626' },
          { type: 'resistor', x1: 380, y1: 120, x2: 490, y2: 120, label: 'R' },
        ],
      },
      runSympySandbox,
    });

    expect(result.hasDiagram).toBe(true);
    expect(result.generatorKind).toBe('sympy_svg');
    expect(result.sanitized).toBe(true);
    expect(result.diagramSvg).toContain('<svg');
    expect(result.diagramSvg).toContain('viewBox="0 0 520 320"');
    expect(result.diagramSvg?.toLowerCase()).not.toContain('<script');
    expect(result.sandboxContainerName).toMatch(/^jeelab-sandbox-sympy-/);
  });

  it('synthesizes deterministic 2D molecular and reaction SVGs via real jeelab-rdkit-sandbox (MolDraw2DSVG)', async () => {
    const molResult = await synthesizeDiagram({
      questionId: randomUUID(),
      sub_branch: 'organic_chem',
      rdkitSpec: {
        kind: 'molecule',
        smiles: 'CC[C@@H](C)O',
        width: 400,
        height: 260,
        legend: '(R)-2-butanol',
        include_cip_labels: true,
      },
      runRdkitSandbox,
    });

    expect(molResult.hasDiagram).toBe(true);
    expect(molResult.generatorKind).toBe('rdkit_svg');
    expect(molResult.cipMaxRecursiveIterations).toBe(100);
    expect(molResult.diagramSvg).toContain('<svg');
    expect(molResult.diagramSvg).toContain('viewBox="0 0 400 260"');

    const rxnResult = await synthesizeDiagram({
      questionId: randomUUID(),
      sub_branch: 'organic_chem',
      rdkitSpec: {
        kind: 'reaction',
        reaction_smarts: '[C:1](=[O:2])[OH].[N:3]>>[C:1](=[O:2])[N:3].O',
        reactants: ['CC(=O)O', 'CCN'],
        width: 680,
        height: 240,
      },
      runRdkitSandbox,
    });

    expect(rxnResult.hasDiagram).toBe(true);
    expect(rxnResult.generatorKind).toBe('rdkit_svg');
    expect(rxnResult.diagramSvg).toContain('viewBox="0 0 680 240"');
  });

  it('rejects unsafe SVGs, uncapped CIP requests, and invalid rdkit branch routing', async () => {
    expect(() =>
      assertCleanStandaloneSvg('<svg viewBox="0 0 100 100"><script>alert(1)</script></svg>'),
    ).toThrow(DiagramSynthesisError);
    expect(() =>
      assertCleanStandaloneSvg('<svg><rect x="0" y="0" width="10" height="10"/></svg>'),
    ).toThrow(DiagramSynthesisError);
    expect(() =>
      assertCleanStandaloneSvg('<svg viewBox="0 0 100 100" onload="evil()"></svg>'),
    ).toThrow(DiagramSynthesisError);
    expect(() =>
      assertCleanStandaloneSvg(
        '<svg viewBox="0 0 100 100"><path fill="url(https://evil.example/x)"/></svg>',
      ),
    ).toThrow(DiagramSynthesisError);

    await expect(
      synthesizeDiagram({
        questionId: randomUUID(),
        sub_branch: 'physics',
        rdkitSpec: { kind: 'molecule', smiles: 'CCO' },
      }),
    ).rejects.toBeInstanceOf(DiagramSynthesisError);

    await expect(
      synthesizeDiagram({
        questionId: randomUUID(),
        sub_branch: 'organic_chem',
        rdkitSpec: { kind: 'molecule', smiles: 'CCO', max_recursive_iterations: 150 },
      }),
    ).rejects.toBeInstanceOf(DiagramSynthesisError);
  });

  it('skips VLM gate cleanly when no diagram is applicable', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft({ diagram_source: null, diagram_url: null });
    const vlmSpy = vi.fn(createMockProviders().vlm.verifyDiagramConsistency);

    const synthesis = await synthesizeDiagram({
      questionId,
      sub_branch: draft.sub_branch,
      existingDiagramSource: draft.diagram_source,
    });
    expect(synthesis.hasDiagram).toBe(false);
    expect(synthesis.generatorKind).toBe('none');

    const gateRes = await runVlmConsistencyGate({
      questionId,
      draft,
      providers: { vlm: { model: 'gemini-2.5-flash', verifyDiagramConsistency: vlmSpy } },
    });

    expect(gateRes.skipped).toBe(true);
    expect(gateRes.passed).toBe(true);
    expect(gateRes.vlmVerified).toBe(false);
    expect(gateRes.gateLog).toBeNull();
    expect(vlmSpy).not.toHaveBeenCalled();
  });

  it('runs VLM consistency gate, persists passing/failing validation_gate_logs, and detects overlaps/mismatches', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft({
      sub_branch: 'organic_chem',
      subject: 'Chemistry',
      verification_route: 'rdkit',
      statement: 'Determine the R/S configuration of (R)-2-butanol shown in the diagram.',
      diagram_source: '<svg viewBox="0 0 400 260"><text x="40" y="40">(R)</text></svg>',
    });

    const gateWriter = createInMemoryGateLogWriter();
    const tracker = new QuestionCostTracker({ questionId });
    const providers = createMockProviders();

    const passRes = await runVlmConsistencyGate({
      questionId,
      draft,
      providers,
      costTracker: tracker,
      expectedLabels: ['(R)'],
      stereocenters: { '2': 'R' },
      gateLogWriter: gateWriter,
    });

    expect(passRes.skipped).toBe(false);
    expect(passRes.passed).toBe(true);
    expect(passRes.vlmVerified).toBe(true);
    expect(passRes.routeToRepair).toBe(false);
    expect(passRes.gateLog?.gate_name).toBe('vlm');
    expect(passRes.gateLog?.passed).toBe(true);
    expect(tracker.getEntries()).toHaveLength(1);
    expect(gateWriter.getLogs()).toHaveLength(1);

    // Even if a faulty VLM sets passed=true while reporting has_visual_overlap=true or stereocenters_match=false,
    // the gate must reject and log passed=false for repair routing.
    const mismatchProviders = createMockProviders({
      verifyDiagramConsistency: () => ({
        passed: true,
        labels_match: true,
        angles_and_geometry_match: true,
        stereocenters_match: false,
        has_visual_overlap: true,
        critique: 'Wedge stereocenter label overlaps methyl bond and reads (S) instead of (R).',
        issues: ['Stereocenter mismatch at C2', 'Label overlap on methyl group'],
      }),
    });

    const failRes = await runVlmConsistencyGate({
      questionId,
      draft,
      providers: mismatchProviders,
      gateLogWriter: gateWriter,
    });

    expect(failRes.passed).toBe(false);
    expect(failRes.vlmVerified).toBe(false);
    expect(failRes.routeToRepair).toBe(true);
    expect(failRes.verdict?.passed).toBe(false);
    expect(failRes.gateLog?.passed).toBe(false);
    expect(failRes.issues).toHaveLength(2);
    expect(gateWriter.getLogs()).toHaveLength(2);
    expect(() => assertVlmGatePassed(failRes)).toThrow(VlmConsistencyGateError);

    // Verify Postgres writer SQL format
    const sqlQueries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const mockDb: SqlQueryable = {
      async query(sql, params) {
        sqlQueries.push({ sql, params });
        return { rows: [] };
      },
    };
    const pgWriter = createPostgresGateLogWriter(mockDb);
    await pgWriter.writeGateLog(passRes.gateLog!);
    expect(sqlQueries).toHaveLength(1);
    expect(sqlQueries[0]!.sql).toContain('INSERT INTO public.validation_gate_logs');
    expect(sqlQueries[0]!.params?.[0]).toBe(questionId);
    expect(sqlQueries[0]!.params?.[1]).toBe('vlm');
    expect(sqlQueries[0]!.params?.[2]).toBe(true);
  });

  it('executes full Stage 3 synthesis + VLM gate end-to-end with real Docker SVG rendering', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft({
      sub_branch: 'physics',
      subject: 'Physics',
      statement: 'A mass m rests on a smooth inclined plane of angle theta with acceleration a.',
      diagram_source: null,
    });
    const gateWriter = createInMemoryGateLogWriter();
    const providers = createMockProviders();
    const tracker = new QuestionCostTracker({ questionId });

    const stage3 = await executeStage3DiagramAndVlm({
      questionId,
      draft,
      providers,
      diagramPrimitives: {
        width: 440,
        height: 280,
        primitives: [
          { type: 'polygon', points: [[40, 230], [320, 230], [320, 90]] },
          { type: 'mass', x: 170, y: 130, width: 42, height: 28, rotate: -26, label: 'm' },
          { type: 'arc', cx: 40, cy: 230, r: 40, start_deg: 0, end_deg: 26, label: 'theta' },
        ],
      },
      expectedLabels: ['m', 'theta'],
      costTracker: tracker,
      gateLogWriter: gateWriter,
      runSympySandbox,
    });

    expect(stage3.synthesis.hasDiagram).toBe(true);
    expect(stage3.synthesis.generatorKind).toBe('sympy_svg');
    expect(stage3.vlmVerified).toBe(true);
    expect(stage3.draft.diagram_source).toContain('<svg');
    expect(stage3.vlmGate.gateLog?.gate_name).toBe('vlm');
    expect(stage3.vlmGate.gateLog?.passed).toBe(true);
    expect(gateWriter.getLogs()).toHaveLength(1);
  });

  it('rejects any organic chemistry diagram that leaks the target product (leaks_answer=true) and blocks stem_only reaction synthesis', async () => {
    const questionId = randomUUID();
    const draft = createMockQuestionDraft({
      sub_branch: 'organic_chem',
      subject: 'Chemistry',
      verification_route: 'rdkit',
      statement: 'When (S)-2-bromobutane reacts with fluoride via SN2, identify major product P.',
      diagram_source: '<svg viewBox="0 0 400 260"><text x="20" y="40">Product P = (R)-2-fluorobutane</text></svg>',
    });

    const gateWriter = createInMemoryGateLogWriter();
    const leakProviders = createMockProviders({
      verifyDiagramConsistency: () => ({
        passed: true, // Even if VLM sets passed=true, leaks_answer=true must force failure
        labels_match: true,
        angles_and_geometry_match: true,
        stereocenters_match: true,
        has_visual_overlap: false,
        leaks_answer: true,
        critique: 'Diagram reveals target product P ((R)-2-fluorobutane) asked for in the stem.',
        issues: ['Target product structure P is rendered in diagram_source'],
      }),
    });

    const leakRes = await runVlmConsistencyGate({
      questionId,
      draft,
      providers: leakProviders,
      gateLogWriter: gateWriter,
    });

    expect(leakRes.passed).toBe(false);
    expect(leakRes.vlmVerified).toBe(false);
    expect(leakRes.routeToRepair).toBe(true);
    expect(leakRes.verdict?.leaks_answer).toBe(true);
    expect(leakRes.gateLog?.passed).toBe(false);
    expect(leakRes.gateLog?.details).toMatchObject({ leaks_answer: true });
    expect(() => assertVlmGatePassed(leakRes)).toThrow(VlmConsistencyGateError);

    // Stage 3 synthesizeDiagram must reject kind='reaction' when stem_only_svg=true
    await expect(
      synthesizeDiagram({
        questionId,
        sub_branch: 'organic_chem',
        rdkitSpec: {
          kind: 'reaction',
          reaction_smarts: '[C:1][Br:2]>>[C:1][F:2]',
          reactants: ['CC[C@H](Br)C'],
          stem_only_svg: true,
        },
        runRdkitSandbox,
      }),
    ).rejects.toBeInstanceOf(DiagramSynthesisError);

    // Empty stem_smiles yields no diagram (diagramSvg: null)
    const emptyStem = await synthesizeDiagram({
      questionId,
      sub_branch: 'organic_chem',
      rdkitSpec: {
        kind: 'molecule',
        stem_smiles: [],
        stem_only_svg: true,
      },
      runRdkitSandbox,
    });
    expect(emptyStem.hasDiagram).toBe(false);
    expect(emptyStem.diagramSvg).toBeNull();
  });

  it('triggers requiresPhysicsDiagram for visual Physics chapters (including conditional Thermodynamics P-V/piston) and synthesizes Stage 3 SVG when Stage 2 omitted primitives', async () => {
    expect(VISUAL_PHYSICS_CHAPTERS).toEqual([
      'Laws of Motion',
      'Work, Power and Energy',
      'Center of Mass and Collisions',
      'Rotational Motion',
      'Gravitation',
      'Simple Harmonic Motion',
      'Fluid Mechanics',
      'Ray Optics',
      'Wave Optics',
      'Electrostatics',
      'Current Electricity',
      'Magnetism',
      'Electromagnetic Induction',
      'Alternating Current',
    ]);

    for (const ch of VISUAL_PHYSICS_CHAPTERS) {
      expect(requiresPhysicsDiagram({ sub_branch: 'physics', chapter: ch })).toBe(true);
    }
    expect(
      requiresPhysicsDiagram({
        sub_branch: 'physics',
        chapter: 'Thermodynamics',
        statement: 'An ideal monatomic gas undergoes a rectangular P-V cyclic process ABCDA.',
      }),
    ).toBe(true);
    expect(
      requiresPhysicsDiagram({
        sub_branch: 'physics',
        chapter: 'Thermodynamics',
        statement: 'Compute the change in internal energy for an isothermal compression.',
      }),
    ).toBe(false);
    expect(
      requiresPhysicsDiagram({
        sub_branch: 'physics',
        chapter: 'Modern Physics',
        statement: 'Calculate the stopping potential for a metallic cathode.',
      }),
    ).toBe(false);
    expect(
      requiresPhysicsDiagram({
        sub_branch: 'math',
        chapter: 'Rotational Motion',
      }),
    ).toBe(false);

    // Stage 3 synthesizes clean SVG from draft when Stage 2 returned empty diagram_primitives / null diagram_source
    const questionId = randomUUID();
    const circuitDraft = createMockQuestionDraft({
      sub_branch: 'physics',
      subject: 'Physics',
      chapter: 'Current Electricity',
      statement: 'Find the steady-state current in the loop shown with R = 4 Ω and V = 12 V.',
      diagram_source: null,
    });
    const synthCalls: string[] = [];
    const synthResult = await synthesizeDiagram({
      questionId,
      sub_branch: 'physics',
      requiresDiagram: true,
      diagramPrimitives: { width: 480, height: 300, primitives: [] },
      existingDiagramSource: null,
      draft: circuitDraft,
      synthesizeDiagramPrimitives: async () => {
        synthCalls.push('called');
        return {
          data: {
            width: 480,
            height: 300,
            primitives: [
              { type: 'resistor', x1: 120, y1: 100, x2: 280, y2: 100, label: 'R = 4\\Omega' },
              { type: 'battery', x1: 120, y1: 220, x2: 280, y2: 220, label: '12 V' },
              { type: 'line', x1: 120, y1: 100, x2: 120, y2: 220 },
              { type: 'line', x1: 280, y1: 100, x2: 280, y2: 220 },
            ],
          },
          meta: {
            model: 'gemini-2.5-pro',
            role: 'generator',
            stage: 'stage3_diagram_synthesis',
            latencyMs: 1,
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            estimatedCostUsd: 0,
          },
        };
      },
      runSympySandbox,
    });

    expect(synthCalls).toEqual(['called']);
    expect(synthResult.hasDiagram).toBe(true);
    expect(synthResult.generatorKind).toBe('sympy_svg');
    expect(synthResult.diagramSvg).toContain('<svg');
    expect(synthResult.diagramSvg).toContain('R = 4Ω');

    // When fallback is disabled and no synthesizer returns primitives, raises DiagramSynthesisError for repair routing
    await expect(
      synthesizeDiagram({
        questionId,
        sub_branch: 'physics',
        requiresDiagram: true,
        diagramPrimitives: null,
        existingDiagramSource: null,
        draft: circuitDraft,
        allowFallbackTemplate: false,
      }),
    ).rejects.toBeInstanceOf(DiagramSynthesisError);
  });

  it('supports selective plot_2d diagrams for Physical Chemistry & Math while excluding Solid State and keeping Inorganic Chemistry diagram-free', async () => {
    expect(GRAPH_PHYSICAL_CHEM_CHAPTERS).toEqual([
      'Chemical Thermodynamics',
      'Gaseous State',
      'Chemical Kinetics',
      'Ionic Equilibrium',
      'Electrochemistry',
      'Solutions',
      'Atomic Structure',
    ]);
    expect(EXCLUDED_PHYSICAL_CHEM_DIAGRAM_CHAPTERS).toEqual(['Solid State']);
    expect(GRAPH_MATH_CHAPTERS).toEqual([
      'Area Under Curves',
      'Conic Sections',
      'Application of Derivatives',
      'Functions',
      'Definite Integration',
    ]);

    expect(isPhysicalChemGraphEligibleChapter('Chemical Thermodynamics')).toBe(true);
    expect(isPhysicalChemGraphEligibleChapter('States of Matter')).toBe(true);
    expect(isPhysicalChemGraphEligibleChapter('Solid State')).toBe(false);

    // Solid State & inorganic_chem are ALWAYS diagram-free even when curve keywords appear
    expect(
      requiresQuestionDiagram({
        questionId: randomUUID(),
        sub_branch: 'physical_chem',
        chapter: 'Solid State',
        statement: 'Sketch the FCC unit cell lattice plot.',
      }),
    ).toBe(false);
    expect(
      requiresQuestionDiagram({
        questionId: randomUUID(),
        sub_branch: 'inorganic_chem',
        chapter: 'Coordination Compounds',
        statement: 'Sketch the crystal field splitting curve.',
      }),
    ).toBe(false);

    // Graph-heavy Physical Chemistry scenarios trigger diagrams, while pure electrolysis/colligative do not
    expect(
      requiresQuestionDiagram({
        sub_branch: 'physical_chem',
        chapter: 'Chemical Kinetics',
        statement: 'From the Arrhenius plot of ln k vs 1/T, find the activation energy.',
      }),
    ).toBe(true);
    expect(
      requiresQuestionDiagram({
        sub_branch: 'physical_chem',
        chapter: 'Ionic Equilibrium',
        statement: 'Identify the half-equivalence point on the weak acid titration curve.',
      }),
    ).toBe(true);
    expect(
      requiresQuestionDiagram({
        sub_branch: 'physical_chem',
        chapter: 'Electrochemistry',
        statement: 'Compute mass deposited during Faraday electrolysis with 2 A for 965 s.',
      }),
    ).toBe(false);
    expect(
      requiresQuestionDiagram({
        sub_branch: 'math',
        chapter: 'Area Under Curves',
        statement: 'Find the area bounded by y = x^2 and y = 2x.',
      }),
    ).toBe(true);

    // Inorganic Chemistry remains strictly diagram-free at Stage 3 synthesizeDiagram
    const inorgSynth = await synthesizeDiagram({
      questionId: randomUUID(),
      sub_branch: 'inorganic_chem',
      diagramPrimitives: {
        width: 400,
        height: 260,
        primitives: [{ type: 'circle', cx: 100, cy: 100, r: 20 }],
      },
      existingDiagramSource: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="10"/></svg>',
    });
    expect(inorgSynth.hasDiagram).toBe(false);
    expect(inorgSynth.diagramSvg).toBeNull();

    // Physical Chemistry plot_2d end-to-end rendering + VLM gate verification via real Docker sandbox
    const pchemId = randomUUID();
    const pchemDraft = createMockQuestionDraft({
      sub_branch: 'physical_chem',
      subject: 'Chemistry',
      chapter: 'Chemical Kinetics',
      statement: 'Evaluate the first-order decay constant from the plot of [A] vs time t.',
      diagram_source: null,
    });
    const gateWriter = createInMemoryGateLogWriter();
    const stage3 = await executeStage3DiagramAndVlm({
      questionId: pchemId,
      draft: pchemDraft,
      providers: createMockProviders(),
      diagramPrimitives: {
        width: 520,
        height: 340,
        primitives: [
          {
            type: 'plot_2d',
            title: 'First-order Decay',
            x_range: [0, 5],
            y_range: [0, 1.2],
            x_label: 't (min)',
            y_label: '[A] (M)',
            curves: [{ expr: 'exp(-0.5*x)', stroke: '#2563eb', label: '[A] = e^-0.5t' }],
            markers: [{ x: 1.386, y: 0.5, label: 't_1/2', dashed_to_axes: true }],
          },
        ],
      },
      gateLogWriter: gateWriter,
      runSympySandbox,
    });

    expect(stage3.synthesis.hasDiagram).toBe(true);
    expect(stage3.synthesis.generatorKind).toBe('sympy_svg');
    expect(stage3.vlmVerified).toBe(true);
    expect(stage3.draft.diagram_source).toContain('<svg');
    expect(stage3.vlmGate.gateLog?.passed).toBe(true);
  });

  it('documents mandatory angle_arc and parabola in Physics contract and uses angle_arc in fallbacks', async () => {
    const {
      PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT,
      buildFallbackPhysicsDiagramPrimitives,
    } = await import('../src/stage3/diagram-synthesizer.js');

    expect(PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT).toContain('angle_arc');
    expect(PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT).toContain('parabola');
    expect(PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT).toContain('NEVER use raw degree `arc`');
    expect(PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT).toContain('NEVER use multi-segment `polyline`');

    const inclineSpec = buildFallbackPhysicsDiagramPrimitives({
      chapter: 'Laws of Motion',
      statement: 'A block slides down an inclined plane of angle θ.',
    });
    expect(inclineSpec.primitives.some((p) => p.type === 'angle_arc')).toBe(true);
    expect(inclineSpec.primitives.some((p) => p.type === 'arc')).toBe(false);

    const opticsSpec = buildFallbackPhysicsDiagramPrimitives({
      chapter: 'Ray Optics',
      statement: 'A light ray refracts through a convex lens.',
    });
    expect(opticsSpec.primitives.some((p) => p.type === 'angle_arc')).toBe(true);
  });
});
