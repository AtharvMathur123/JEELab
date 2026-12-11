import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SANDBOX_TIMEOUT_MS,
  SANDBOX_IMAGES,
  SandboxExecutionError,
  SandboxInputError,
  SandboxPolicyError,
  assertSandboxPassed,
  buildCleanDockerHostEnv,
  buildDockerRunArgs,
  createContainerName,
  listRunningSandboxContainers,
  resolveSandboxImage,
  resolveTimeoutMs,
  runSympySandbox,
} from '../src/index.js';

describe('Task 2.5: SymPy Sandbox Policy & Docker Integration', () => {
  it('constructs exact Section 5 Rule 3 hardening flags and strips host secrets', () => {
    const containerName = createContainerName('sympy', 'policy-check-1');
    const args = buildDockerRunArgs({
      image: SANDBOX_IMAGES.sympy,
      containerName,
    });

    expect(args).toEqual([
      'run',
      '--rm',
      '-i',
      '--name',
      'jeelab-sandbox-sympy-policy-check-1',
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
      'jeelab-sympy-sandbox',
    ]);

    expect(resolveTimeoutMs()).toBe(DEFAULT_SANDBOX_TIMEOUT_MS);
    expect(resolveTimeoutMs(10_000)).toBe(10_000);
    expect(() => resolveTimeoutMs(10_001)).toThrow(SandboxPolicyError);
    expect(() => resolveTimeoutMs(50)).toThrow(SandboxPolicyError);
    expect(() => resolveTimeoutMs(Number.NaN)).toThrow(SandboxPolicyError);
    expect(() => resolveSandboxImage('alpine:latest')).toThrow(SandboxPolicyError);

    const cleanEnv = buildCleanDockerHostEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/runner',
      GEMINI_API_KEY: 'secret-key',
      DATABASE_URL: 'postgres://secret',
      SUPABASE_SERVICE_ROLE_KEY: 'service-secret',
      SESSION_SECRET: 'cookie-secret',
    });
    expect(cleanEnv['PATH']).toBe('/usr/bin:/bin');
    expect(cleanEnv['HOME']).toBe('/home/runner');
    expect(cleanEnv['GEMINI_API_KEY']).toBeUndefined();
    expect(cleanEnv['DATABASE_URL']).toBeUndefined();
    expect(cleanEnv['SUPABASE_SERVICE_ROLE_KEY']).toBeUndefined();
    expect(cleanEnv['SESSION_SECRET']).toBeUndefined();
  });

  it('verifies a single_choice physics model, distractors, sanity checks, and SVG diagram inside Docker', async () => {
    const script = `
import sympy as sp

m, g, h = sp.symbols("m g h", positive=True)
v = sp.sqrt(2 * g * h)

RESULT = {
    "correct_answer": "A",
    "correct_answer_expr": v,
    "options": {
        "A": sp.sqrt(2 * g * h),
        "B": sp.sqrt(g * h),
        "C": 2 * sp.sqrt(g * h),
        "D": sp.sqrt(g * h) / 2,
    },
    "sanity_checks": [
        {"name": "speed_positive", "expr": v, "condition": "> 0"},
    ],
    "diagram_primitives": {
        "width": 420,
        "height": 280,
        "primitives": [
            {"type": "polygon", "points": [[40, 220], [320, 220], [320, 60]]},
            {"type": "mass", "x": 160, "y": 135, "width": 44, "height": 28, "rotate": -30, "label": "m"},
            {"type": "arrow", "x1": 182, "y1": 149, "x2": 225, "y2": 124, "label": "v"},
        ],
    },
}
print("verified_speed=", v)
`;

    const res = await runSympySandbox({
      script,
      question_type: 'single_choice',
      sub_branch: 'physics',
      declared_constants: {},
      expected_sanity_checks: ['speed_positive'],
    });

    assertSandboxPassed(res);
    expect(res.ok).toBe(true);
    expect(res.status).toBe('passed');
    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.oomKilled).toBe(false);
    expect(res.image).toBe(SANDBOX_IMAGES.sympy);
    expect(res.distractors_verified).toBe(true);
    expect(res.constants_verified).toBe(true);
    expect(res.sanity_verified).toBe(true);
    expect(res.correct_keys).toEqual(['A']);
    expect(res.stdout).toContain('verified_speed=');
    expect(res.diagram_svg).toContain('<svg');
    expect(res.diagram_svg).toContain('viewBox="0 0 420 280"');
    expect(res.diagram_svg?.toLowerCase()).not.toContain('<script');

    expect(await listRunningSandboxContainers()).not.toContain(res.containerName);
  });

  it('verifies numerical problems with declared physical constants and numerical_tolerance bounds', async () => {
    const script = `
import sympy as sp

g = sp.Rational(98, 10)
h = 10
v = sp.sqrt(2 * g * h)
RESULT = {
    "correct_answer": v,
    "constants_used": {"g": 9.8},
    "numerical_tolerance": {"min": 13.95, "max": 14.05},
}
`;

    const res = await runSympySandbox({
      script,
      question_type: 'numerical',
      sub_branch: 'physics',
      declared_constants: { g: 9.8 },
    });

    assertSandboxPassed(res);
    expect(res.tolerance_verified).toBe(true);
    expect(res.constants_verified).toBe(true);
    expect(res.declared_constants).toEqual({ g: 9.8 });
    expect(res.numerical_tolerance).toEqual({ min: 13.95, max: 14.05 });
    expect(res.correct_answer?.numeric).toBeCloseTo(14.0, 6);
  });

  it('rejects equivalent distractors, undeclared constants, and Python syntax/runtime errors hard', async () => {
    const equivRes = await runSympySandbox({
      script: `
import sympy as sp
RESULT = {
    "correct_answer": "A",
    "options": {
        "A": 1 / sp.sqrt(2),
        "B": sp.sqrt(2) / 2,
        "C": sp.Rational(1, 2),
        "D": sp.Integer(1),
    },
}
`,
      question_type: 'single_choice',
      sub_branch: 'math',
    });

    expect(equivRes.ok).toBe(false);
    if (!equivRes.ok) {
      expect(equivRes.status).toBe('error');
      expect(equivRes.error_type).toBe('DistractorEquivalenceError');
    }
    expect(() => assertSandboxPassed(equivRes)).toThrow(SandboxExecutionError);

    const constRes = await runSympySandbox({
      script: `
import sympy as sp
g = 9.8
RESULT = {
    "correct_answer": sp.Integer(2) * sp.Rational(98, 10),
    "numerical_tolerance": {"min": 19.5, "max": 19.7},
}
`,
      question_type: 'numerical',
      sub_branch: 'physics',
      declared_constants: {},
    });

    expect(constRes.ok).toBe(false);
    if (!constRes.ok) {
      expect(constRes.error_type).toBe('PhysicalConstantError');
    }

    const syntaxRes = await runSympySandbox({
      script: 'x = (1 + 2\n',
      question_type: 'numerical',
    });
    expect(syntaxRes.ok).toBe(false);
    if (!syntaxRes.ok) {
      expect(syntaxRes.error_type).toBe('SyntaxError');
      expect(syntaxRes.traceback).toContain('SyntaxError');
    }

    await expect(runSympySandbox({ script: '   ' })).rejects.toThrow(SandboxInputError);
    const running = await listRunningSandboxContainers();
    expect(running).not.toContain(equivRes.containerName);
    expect(running).not.toContain(constRes.containerName);
    expect(running).not.toContain(syntaxRes.containerName);
  });
});
