import { describe, expect, it } from 'vitest';
import {
  SANDBOX_IMAGES,
  SandboxExecutionError,
  SandboxInputError,
  assertSandboxPassed,
  buildDockerRunArgs,
  createContainerName,
  listRunningSandboxContainers,
  runRdkitSandbox,
} from '../src/index.js';

const CUBANE_CAGE_CHIRAL_SMILES =
  'C12C3C4C1C5C2C3C45[C@H](C12C3C4C1C5C2C3C45F)C12C3C4C1C5C2C3C45Cl';

describe('Task 2.5: RDKit Sandbox Policy & Docker Integration', () => {
  it('constructs exact Section 5 Rule 3 hardening flags and enforces CIP cap <= 100 in TS schema', () => {
    const containerName = createContainerName('rdkit', 'policy-check-1');
    const args = buildDockerRunArgs({
      image: SANDBOX_IMAGES.rdkit,
      containerName,
    });

    expect(args).toEqual([
      'run',
      '--rm',
      '-i',
      '--name',
      'jeelab-sandbox-rdkit-policy-check-1',
      '--network=none',
      '--memory=256m',
      '--memory-swap=256m',
      '--cpus=0.5',
      '--pids-limit=64',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=32m',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      'jeelab-rdkit-sandbox',
    ]);
  });

  it('sanitizes SMILES, assigns capped CIP R/S stereocenters, and renders 2D SVG inside Docker', async () => {
    const res = await runRdkitSandbox({
      smiles: 'CC[C@@H](C)O',
      render_svg: true,
    });

    assertSandboxPassed(res);
    expect(res.ok).toBe(true);
    expect(res.status).toBe('passed');
    expect(res.exitCode).toBe(0);
    expect(res.image).toBe(SANDBOX_IMAGES.rdkit);
    expect(res.cip_max_recursive_iterations).toBe(100);
    expect(res.molecule?.canonical_smiles).toBe('CC[C@@H](C)O');
    expect(res.molecule?.molecular_formula).toBe('C4H10O');
    expect(res.molecule?.cip_labels).toEqual({ '2': 'R' });
    expect(res.diagram_svg).toContain('<svg');
    expect(res.diagram_svg).toContain('viewBox=');
    expect(res.diagram_svg?.toLowerCase()).not.toContain('<script');

    expect(await listRunningSandboxContainers()).not.toContain(res.containerName);
  });

  it('executes multi-step reaction pipelines, verifies stereoisomer distractors, and renders reaction SVG', async () => {
    const res = await runRdkitSandbox({
      reactants: ['CC(=O)OC'],
      steps: [
        {
          label: 'hydrolysis',
          reaction_smarts: '[C:1](=[O:2])[O:3][C:4]>>[C:1](=[O:2])[OH].[O:3][C:4]',
        },
        {
          label: 'amide_coupling',
          reaction_smarts: '[C:1](=[O:2])[OH].[N:3]>>[C:1](=[O:2])[N:3].O',
          co_reactants: ['CCN'],
          select_product_index: 0,
        },
      ],
      options_smiles: {
        A: 'CCNC(C)=O',
        B: 'CC(=O)OC',
        C: 'CC(=O)O',
        D: 'CCN',
      },
      correct_answer_smiles: 'CCNC(C)=O',
      render_svg: true,
    });

    assertSandboxPassed(res);
    expect(res.products).toEqual(['CCNC(C)=O', 'O']);
    expect(res.distractors_verified).toBe(true);
    expect(res.reaction_svg).toContain('<svg');
    expect(res.reaction_svg).toContain('viewBox=');
  });

  it('rejects invalid valency SMILES, duplicate options, and uncapped CIP recursion hard', async () => {
    const badValency = await runRdkitSandbox({
      smiles: 'C(C)(C)(C)(C)C',
    });
    expect(badValency.ok).toBe(false);
    if (!badValency.ok) {
      expect(badValency.error_type).toBe('InvalidSmilesError');
    }
    expect(() => assertSandboxPassed(badValency)).toThrow(SandboxExecutionError);

    const dupOptions = await runRdkitSandbox({
      smiles: 'CC[C@@H](C)O',
      options_smiles: {
        A: 'CC(O)CC',
        B: 'CCC(C)O',
      },
    });
    expect(dupOptions.ok).toBe(false);
    if (!dupOptions.ok) {
      expect(dupOptions.error_type).toBe('ValidationError');
    }

    const cubaneRes = await runRdkitSandbox({
      smiles: CUBANE_CAGE_CHIRAL_SMILES,
    });
    expect(cubaneRes.ok).toBe(false);
    if (!cubaneRes.ok) {
      expect(cubaneRes.error_type).toBe('CipRecursionCapError');
    }

    const scriptBypassRes = await runRdkitSandbox({
      script: `
from rdkit import Chem
mol = Chem.MolFromSmiles("CC[C@@H](C)O")
Chem.AssignCIPLabels(mol, maxRecursiveIterations=500)
RESULT = {"correct_answer": "A"}
`,
      question_type: 'single_choice',
    });
    expect(scriptBypassRes.ok).toBe(false);
    if (!scriptBypassRes.ok) {
      expect(scriptBypassRes.error_type).toBe('CipRecursionCapError');
    }

    await expect(
      runRdkitSandbox({
        smiles: 'CC[C@@H](C)O',
        max_recursive_iterations: 101,
      }),
    ).rejects.toThrow(SandboxInputError);

    await expect(
      runRdkitSandbox({
        smiles: 'CC[C@@H](C)O',
        max_recursive_iterations: 0,
      }),
    ).rejects.toThrow(SandboxInputError);

    const running = await listRunningSandboxContainers();
    expect(running).not.toContain(badValency.containerName);
    expect(running).not.toContain(dupOptions.containerName);
    expect(running).not.toContain(cubaneRes.containerName);
    expect(running).not.toContain(scriptBypassRes.containerName);
  });
});
