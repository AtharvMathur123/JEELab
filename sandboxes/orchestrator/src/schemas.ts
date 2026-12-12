import { z } from 'zod';
import {
  MAX_SANDBOX_TIMEOUT_MS,
  MIN_SANDBOX_TIMEOUT_MS,
  type SandboxImage,
} from './sandbox-policy.js';

export const QuestionTypeSchema = z.enum([
  'single_choice',
  'multi_correct',
  'numerical',
  'match_list',
  'paragraph',
]);

export type QuestionType = z.infer<typeof QuestionTypeSchema>;

export const NumericalToleranceSchema = z
  .object({
    min: z.number().finite(),
    max: z.number().finite(),
  })
  .refine((val) => val.min < val.max, {
    message: 'numerical_tolerance requires min < max',
  });

export type NumericalTolerance = z.infer<typeof NumericalToleranceSchema>;

export const SerializedSympyExprSchema = z.object({
  expr: z.string(),
  srepr: z.string(),
});

export type SerializedSympyExpr = z.infer<typeof SerializedSympyExprSchema>;

export const SandboxFailureSchema = z.object({
  ok: z.literal(false),
  status: z.enum(['error', 'timeout']),
  error_type: z.string(),
  error: z.string(),
  traceback: z.string().default(''),
  stdout: z.string().default(''),
  stderr: z.string().default(''),
  duration_ms: z.number().int().nonnegative(),
});

export type SandboxFailureOutput = z.infer<typeof SandboxFailureSchema>;

export const SympySandboxInputSchema = z.object({
  script: z.string().trim().min(1, 'script must be a non-empty Python/SymPy source string'),
  question_type: QuestionTypeSchema.nullable().optional(),
  sub_branch: z.string().min(1).nullable().optional(),
  declared_constants: z.record(z.string(), z.unknown()).optional(),
  numerical_tolerance: z
    .object({
      min: z.number().finite(),
      max: z.number().finite(),
    })
    .nullable()
    .optional(),
  options: z.unknown().optional(),
  expected_sanity_checks: z
    .array(z.union([z.string(), z.record(z.string(), z.unknown())]))
    .optional(),
  correct_answer: z.unknown().optional(),
  diagram_primitives: z.record(z.string(), z.unknown()).optional(),
  timeout_seconds: z.number().finite().gt(0).max(9.5).optional(),
});

export type SympySandboxInput = z.input<typeof SympySandboxInputSchema>;

export const SympySandboxSuccessSchema = z.object({
  ok: z.literal(true),
  status: z.literal('passed'),
  question_type: QuestionTypeSchema.nullable(),
  stdout: z.string(),
  stderr: z.string(),
  duration_ms: z.number().int().nonnegative(),
  diagram_svg: z.string().nullable(),
  distractors_verified: z.boolean().optional(),
  constants_verified: z.boolean().optional(),
  tolerance_verified: z.boolean().optional(),
  sanity_verified: z.boolean().optional(),
  declared_constants: z.record(z.string(), z.number().finite()).optional(),
  numerical_tolerance: NumericalToleranceSchema.nullable().optional(),
  correct_keys: z
    .union([z.array(z.string()), z.record(z.string(), z.unknown())])
    .nullable()
    .optional(),
  correct_answer: SerializedSympyExprSchema.extend({
    numeric: z.number().finite().nullable(),
  })
    .nullable()
    .optional(),
  options: z.record(z.string(), SerializedSympyExprSchema).nullable().optional(),
  sanity_checks: z.array(z.record(z.string(), z.unknown())).optional(),
});

export type SympySandboxSuccessOutput = z.infer<typeof SympySandboxSuccessSchema>;

export const SympySandboxOutputSchema = z.discriminatedUnion('ok', [
  SympySandboxSuccessSchema,
  SandboxFailureSchema,
]);

export type SympySandboxOutput = z.infer<typeof SympySandboxOutputSchema>;

export const RdkitMoleculeRoleSchema = z.enum(['reactant', 'product']);
export type RdkitMoleculeRole = z.infer<typeof RdkitMoleculeRoleSchema>;

export const RdkitLabeledMoleculeSchema = z.object({
  smiles: z.string().trim().min(1),
  role: RdkitMoleculeRoleSchema,
  label: z.string().trim().min(1).optional(),
});
export type RdkitLabeledMolecule = z.infer<typeof RdkitLabeledMoleculeSchema>;

export const RdkitMoleculeEntrySchema = z.union([
  z.string().trim().min(1),
  RdkitLabeledMoleculeSchema,
]);
export type RdkitMoleculeEntry = z.infer<typeof RdkitMoleculeEntrySchema>;

export const RdkitMoleculeSummarySchema = z.object({
  input_smiles: z.string(),
  canonical_smiles: z.string(),
  molecular_formula: z.string(),
  num_atoms: z.number().int().nonnegative(),
  num_heavy_atoms: z.number().int().nonnegative(),
  cip_cap_exceeded: z.boolean(),
  max_recursive_iterations: z.number().int().min(1).max(100),
  chiral_centers: z.array(z.record(z.string(), z.unknown())),
  double_bond_stereo: z.array(z.record(z.string(), z.unknown())),
  cip_labels: z.record(z.string(), z.string()),
  bond_cip_labels: z.record(z.string(), z.string()),
  role: RdkitMoleculeRoleSchema.optional(),
  label: z.string().optional(),
});

export type RdkitMoleculeSummary = z.infer<typeof RdkitMoleculeSummarySchema>;

export const RdkitSandboxInputSchema = z
  .object({
    script: z.string().trim().min(1).optional(),
    question_type: QuestionTypeSchema.nullable().optional(),
    smiles: z.string().optional(),
    stem_smiles: z.array(z.string().trim().min(1)).optional(),
    molecules: z
      .union([
        z.array(RdkitMoleculeEntrySchema),
        z.record(z.string(), RdkitMoleculeEntrySchema),
      ])
      .optional(),
    reaction_smarts: z.string().optional(),
    steps: z.array(z.record(z.string(), z.unknown())).optional(),
    reactants: z.array(z.string()).optional(),
    products: z.array(z.string()).optional(),
    agents: z.array(z.string()).optional(),
    explicit_hs: z.boolean().optional(),
    max_products: z.number().int().positive().max(256).optional(),
    max_recursive_iterations: z.number().int().min(1).max(100).optional(),
    strict_cip: z.boolean().optional(),
    render_svg: z.boolean().optional(),
    stem_only_svg: z.boolean().optional(),
    render: z.record(z.string(), z.unknown()).optional(),
    options_smiles: z.record(z.string(), z.string()).optional(),
    correct_answer_smiles: z.union([z.string(), z.array(z.string())]).optional(),
    timeout_seconds: z.number().finite().gt(0).max(9.5).optional(),
  })
  .refine(
    (payload) =>
      payload.script !== undefined ||
      payload.smiles !== undefined ||
      payload.stem_smiles !== undefined ||
      payload.molecules !== undefined ||
      payload.reaction_smarts !== undefined ||
      payload.steps !== undefined ||
      payload.reactants !== undefined ||
      payload.products !== undefined ||
      payload.render !== undefined ||
      payload.options_smiles !== undefined,
    {
      message:
        'RDKit payload must supply "script" or a declarative task (smiles, stem_smiles, molecules, reaction_smarts, steps, reactants, products, render, options_smiles)',
    },
  );

export type RdkitSandboxInput = z.input<typeof RdkitSandboxInputSchema>;

export const RdkitSandboxSuccessSchema = z.object({
  ok: z.literal(true),
  status: z.literal('passed'),
  cip_max_recursive_iterations: z.number().int().min(1).max(100),
  question_type: QuestionTypeSchema.nullable().optional(),
  stdout: z.string(),
  stderr: z.string(),
  duration_ms: z.number().int().nonnegative(),
  molecule: RdkitMoleculeSummarySchema.optional(),
  stem_molecules: z.array(RdkitMoleculeSummarySchema).optional(),
  molecules: z
    .union([
      z.array(RdkitMoleculeSummarySchema),
      z.record(z.string(), RdkitMoleculeSummarySchema),
    ])
    .optional(),
  molecule_svgs: z
    .union([z.array(z.string()), z.record(z.string(), z.string())])
    .optional(),
  reaction: z.record(z.string(), z.unknown()).optional(),
  pipeline: z.record(z.string(), z.unknown()).optional(),
  products: z.array(z.string()).optional(),
  product_details: z.array(RdkitMoleculeSummarySchema).optional(),
  reaction_smarts: z.string().optional(),
  reaction_svg: z.string().optional(),
  diagram_svg: z.string().optional(),
  options_validation: z.record(z.string(), z.unknown()).optional(),
  distractors_verified: z.boolean().optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});

export type RdkitSandboxSuccessOutput = z.infer<typeof RdkitSandboxSuccessSchema>;

export const RdkitSandboxOutputSchema = z.discriminatedUnion('ok', [
  RdkitSandboxSuccessSchema,
  SandboxFailureSchema,
]);

export type RdkitSandboxOutput = z.infer<typeof RdkitSandboxOutputSchema>;

export const SandboxExecutionOptionsSchema = z.object({
  timeoutMs: z
    .number()
    .finite()
    .int()
    .min(MIN_SANDBOX_TIMEOUT_MS)
    .max(MAX_SANDBOX_TIMEOUT_MS)
    .optional(),
  signal: z
    .custom<AbortSignal>(
      (val) =>
        val === undefined ||
        (typeof val === 'object' && val !== null && 'aborted' in val),
      'signal must be an AbortSignal',
    )
    .optional(),
  containerName: z.string().min(1).optional(),
  dockerBinary: z.string().min(1).optional(),
});

export type SandboxExecutionOptions = z.infer<typeof SandboxExecutionOptionsSchema>;

export interface SandboxExecutionMeta {
  containerName: string;
  image: SandboxImage;
  exitCode: number | null;
  timedOut: boolean;
  oomKilled: boolean;
  orchestratorDurationMs: number;
}

export type SympySandboxExecutionResult = SympySandboxOutput & SandboxExecutionMeta;
export type RdkitSandboxExecutionResult = RdkitSandboxOutput & SandboxExecutionMeta;
