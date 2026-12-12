import { SubBranchSchema, type SubBranch } from '@jeelab/shared';
import {
  runRdkitSandbox,
  runSympySandbox,
  type RdkitMoleculeEntry,
  type RdkitSandboxInput,
  type SandboxExecutionOptions,
} from '@jeelab/sandbox-orchestrator';
import { MAX_RDKIT_CIP_RECURSIVE_ITERATIONS } from '../stage2/rdkit-worker.js';

export type DiagramGeneratorKind = 'sympy_svg' | 'rdkit_svg' | 'existing_svg' | 'none';

export class DiagramSynthesisError extends Error {
  readonly retryable = false as const;
  readonly generatorKind: DiagramGeneratorKind;
  readonly traceback: string | null;

  constructor(
    message: string,
    generatorKind: DiagramGeneratorKind = 'none',
    traceback: string | null = null,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'DiagramSynthesisError';
    this.generatorKind = generatorKind;
    this.traceback = traceback;
  }
}

export interface SympyDiagramPrimitivesSpec {
  width?: number;
  height?: number;
  viewBox?: string | [number, number, number, number];
  title?: string;
  background?: string;
  primitives: Array<Record<string, unknown>>;
}

export interface RdkitDiagramSpec {
  kind: 'molecule' | 'reaction';
  smiles?: string;
  stem_smiles?: string[];
  stem_only_svg?: boolean;
  molecules?: RdkitMoleculeEntry[] | Record<string, RdkitMoleculeEntry>;
  reaction_smarts?: string;
  reactants?: string[];
  products?: string[];
  agents?: string[];
  steps?: Array<Record<string, unknown>>;
  width?: number;
  height?: number;
  legend?: string;
  include_cip_labels?: boolean;
  highlight_atoms?: number[];
  highlight_by_reactant?: boolean;
  max_recursive_iterations?: number;
}

export interface SynthesizeDiagramInput {
  questionId: string;
  sub_branch: SubBranch;
  diagramPrimitives?: SympyDiagramPrimitivesSpec | null;
  rdkitSpec?: RdkitDiagramSpec | null;
  existingDiagramSource?: string | null;
  runSympySandbox?: typeof runSympySandbox;
  runRdkitSandbox?: typeof runRdkitSandbox;
  sandboxOptions?: SandboxExecutionOptions;
}

export interface SynthesizeDiagramResult {
  readonly hasDiagram: boolean;
  readonly generatorKind: DiagramGeneratorKind;
  readonly diagramSvg: string | null;
  readonly sanitized: boolean;
  readonly sandboxContainerName: string | null;
  readonly cipMaxRecursiveIterations?: number;
}

const DISALLOWED_SVG_TAG_RE =
  /<\s*(script|foreignobject|iframe|object|embed|image|a|audio|video|canvas|meta|link|base)\b/i;
const EVENT_HANDLER_ATTR_RE = /\s+on[a-z]+\s*=/i;
const SAFE_XMLNS_DECL_RE =
  /\s+xmlns(?::[a-z0-9_-]+)?\s*=\s*["']http:\/\/(?:www\.w3\.org\/2000\/svg|www\.w3\.org\/1999\/xlink|www\.rdkit\.org\/xml)["']/gi;
const EXTERNAL_URI_RE =
  /(?:https?:\/\/|ftp:\/\/|javascript:|vbscript:|data:|file:)/i;
const EXTERNAL_HREF_ATTR_RE =
  /\s+(?:xlink:)?(?:href|src)\s*=\s*["'](?!#)/i;
const CSS_NONLOCAL_URL_RE = /url\s*\(\s*(?!['"]?#)/i;
const VIEWBOX_ATTR_RE = /\bviewBox\s*=\s*["']([^"']+)["']/i;

/**
 * Validates that SVG markup is a standalone `<svg>` document with an explicit
 * positive `viewBox` and zero `<script>`, event handlers, or external URLs.
 */
export function assertCleanStandaloneSvg(svgMarkup: string): string {
  if (typeof svgMarkup !== 'string' || svgMarkup.trim().length === 0) {
    throw new DiagramSynthesisError('SVG markup must be a non-empty string', 'existing_svg');
  }

  const trimmed = svgMarkup.trim();
  const lower = trimmed.toLowerCase();

  if (lower.includes('<!doctype') || lower.includes('<!entity')) {
    throw new DiagramSynthesisError(
      'DOCTYPE and ENTITY declarations are forbidden in standalone SVG',
      'existing_svg',
    );
  }

  const strippedXmlHeader = trimmed.replace(/^<\?xml[^?]*\?>\s*/i, '');
  if (!/^<svg\b/i.test(strippedXmlHeader) || !/<\/svg>\s*$/i.test(strippedXmlHeader)) {
    throw new DiagramSynthesisError(
      'Diagram source must be a standalone <svg>...</svg> document',
      'existing_svg',
    );
  }

  const vbMatch = VIEWBOX_ATTR_RE.exec(strippedXmlHeader);
  if (!vbMatch || !vbMatch[1]) {
    throw new DiagramSynthesisError(
      'Standalone SVG must include an explicit viewBox attribute',
      'existing_svg',
    );
  }

  const vbParts = vbMatch[1].trim().split(/\s+/).map(Number);
  if (
    vbParts.length !== 4 ||
    vbParts.some((n) => !Number.isFinite(n)) ||
    vbParts[2]! <= 0 ||
    vbParts[3]! <= 0
  ) {
    throw new DiagramSynthesisError(
      `Invalid SVG viewBox "${vbMatch[1]}" (width and height must be positive finite numbers)`,
      'existing_svg',
    );
  }

  if (DISALLOWED_SVG_TAG_RE.test(strippedXmlHeader)) {
    throw new DiagramSynthesisError(
      'Disallowed executable or external tag detected in SVG markup',
      'existing_svg',
    );
  }

  if (EVENT_HANDLER_ATTR_RE.test(strippedXmlHeader)) {
    throw new DiagramSynthesisError(
      'Disallowed inline event handler attribute detected in SVG markup',
      'existing_svg',
    );
  }

  const withoutSafeXmlns = strippedXmlHeader.replace(SAFE_XMLNS_DECL_RE, '');
  if (
    EXTERNAL_URI_RE.test(withoutSafeXmlns) ||
    EXTERNAL_HREF_ATTR_RE.test(withoutSafeXmlns) ||
    CSS_NONLOCAL_URL_RE.test(withoutSafeXmlns)
  ) {
    throw new DiagramSynthesisError(
      'Disallowed external URI or CSS url() reference detected in SVG markup',
      'existing_svg',
    );
  }

  return trimmed;
}

function extractFirstMoleculeSvg(
  moleculeSvgs: string[] | Record<string, string> | undefined,
): string | null {
  if (!moleculeSvgs) {
    return null;
  }
  if (Array.isArray(moleculeSvgs)) {
    return moleculeSvgs[0] ?? null;
  }
  const values = Object.values(moleculeSvgs);
  return values[0] ?? null;
}

function buildRdkitDiagramInput(spec: RdkitDiagramSpec): RdkitSandboxInput {
  const cap = spec.max_recursive_iterations ?? MAX_RDKIT_CIP_RECURSIVE_ITERATIONS;
  if (
    !Number.isInteger(cap) ||
    cap < 1 ||
    cap > MAX_RDKIT_CIP_RECURSIVE_ITERATIONS
  ) {
    throw new DiagramSynthesisError(
      `RDKit diagram max_recursive_iterations=${cap} violates Section 5 Rule 3 cap [1, ${MAX_RDKIT_CIP_RECURSIVE_ITERATIONS}]`,
      'rdkit_svg',
    );
  }

  if (spec.stem_only_svg && spec.kind === 'reaction') {
    throw new DiagramSynthesisError(
      'Reaction scheme rendering is forbidden when stem_only_svg=true (must only render stem/reactant structures)',
      'rdkit_svg',
    );
  }

  if (spec.stem_smiles !== undefined && spec.kind === 'molecule') {
    return {
      stem_smiles: spec.stem_smiles,
      molecules: spec.molecules,
      render_svg: spec.stem_smiles.length > 0,
      stem_only_svg: true,
      max_recursive_iterations: cap,
      strict_cip: true,
    };
  }

  if (spec.molecules !== undefined && spec.smiles === undefined && spec.kind === 'molecule') {
    return {
      molecules: spec.molecules,
      render_svg: true,
      stem_only_svg: spec.stem_only_svg,
      max_recursive_iterations: cap,
      strict_cip: true,
    };
  }

  const renderSpec: Record<string, unknown> = {
    kind: spec.kind,
    ...(spec.width !== undefined ? { width: spec.width } : {}),
    ...(spec.height !== undefined ? { height: spec.height } : {}),
    ...(spec.legend !== undefined ? { legend: spec.legend } : {}),
    ...(spec.include_cip_labels !== undefined
      ? { include_cip_labels: spec.include_cip_labels }
      : {}),
    ...(spec.highlight_atoms !== undefined ? { highlight_atoms: spec.highlight_atoms } : {}),
    ...(spec.highlight_by_reactant !== undefined
      ? { highlight_by_reactant: spec.highlight_by_reactant }
      : {}),
    ...(spec.kind === 'molecule' && spec.smiles ? { smiles: spec.smiles } : {}),
    ...(spec.kind === 'reaction' && spec.reaction_smarts
      ? { reaction_smarts: spec.reaction_smarts }
      : {}),
    ...(spec.kind === 'reaction' && spec.reactants ? { reactants: spec.reactants } : {}),
    ...(spec.kind === 'reaction' && spec.products ? { products: spec.products } : {}),
    ...(spec.kind === 'reaction' && spec.agents ? { agents: spec.agents } : {}),
  };

  return {
    smiles: spec.smiles,
    stem_smiles: spec.stem_smiles,
    molecules: spec.molecules,
    reaction_smarts: spec.reaction_smarts,
    reactants: spec.reactants,
    products: spec.products,
    agents: spec.agents,
    steps: spec.steps,
    render_svg: true,
    stem_only_svg: spec.stem_only_svg,
    render: renderSpec,
    max_recursive_iterations: cap,
    strict_cip: true,
  };
}

/**
 * Stage 3 Programmatic Diagram Synthesizer.
 * - Chemistry (`organic_chem`, or `inorganic_chem` molecular SMILES): invokes
 *   `sandboxes/rdkit` (`MolDraw2DSVG`) via `runRdkitSandbox`.
 * - Physics, Math, Physical Chem, and VSEPR/Coordination Geometry primitives:
 *   invokes `sandboxes/sympy` (`diagram_svg.py`) via `runSympySandbox`.
 * - Pre-rendered SVG from Stage 2: validates SVG structure and security invariants.
 */
export async function synthesizeDiagram(
  input: SynthesizeDiagramInput,
): Promise<SynthesizeDiagramResult> {
  const subBranch = SubBranchSchema.parse(input.sub_branch);

  if (input.rdkitSpec) {
    if (subBranch !== 'organic_chem' && subBranch !== 'inorganic_chem') {
      throw new DiagramSynthesisError(
        `RDKit MolDraw2DSVG synthesis is reserved for chemistry sub_branches, got "${subBranch}"`,
        'rdkit_svg',
      );
    }

    if (
      input.rdkitSpec.stem_smiles !== undefined &&
      input.rdkitSpec.stem_smiles.length === 0 &&
      input.rdkitSpec.kind === 'molecule'
    ) {
      return {
        hasDiagram: false,
        generatorKind: 'none',
        diagramSvg: null,
        sanitized: true,
        sandboxContainerName: null,
      };
    }

    const rdkitInput = buildRdkitDiagramInput(input.rdkitSpec);
    const executeRdkit = input.runRdkitSandbox ?? runRdkitSandbox;
    const sandboxRes = await executeRdkit(rdkitInput, input.sandboxOptions);

    if (!sandboxRes.ok) {
      throw new DiagramSynthesisError(
        `RDKit diagram rendering failed (${sandboxRes.error_type}): ${sandboxRes.error}`,
        'rdkit_svg',
        sandboxRes.traceback || sandboxRes.stderr,
      );
    }

    const rawSvg = input.rdkitSpec.stem_only_svg
      ? sandboxRes.diagram_svg ?? null
      : sandboxRes.diagram_svg ??
        sandboxRes.reaction_svg ??
        extractFirstMoleculeSvg(sandboxRes.molecule_svgs);

    if (!rawSvg) {
      if (input.rdkitSpec.stem_only_svg) {
        return {
          hasDiagram: false,
          generatorKind: 'none',
          diagramSvg: null,
          sanitized: true,
          sandboxContainerName: sandboxRes.containerName,
          cipMaxRecursiveIterations: sandboxRes.cip_max_recursive_iterations,
        };
      }
      throw new DiagramSynthesisError(
        'RDKit sandbox succeeded but emitted no SVG diagram',
        'rdkit_svg',
      );
    }

    const cleanSvg = assertCleanStandaloneSvg(rawSvg);
    return {
      hasDiagram: true,
      generatorKind: 'rdkit_svg',
      diagramSvg: cleanSvg,
      sanitized: true,
      sandboxContainerName: sandboxRes.containerName,
      cipMaxRecursiveIterations: sandboxRes.cip_max_recursive_iterations,
    };
  }

  if (input.diagramPrimitives) {
    if (!Array.isArray(input.diagramPrimitives.primitives)) {
      throw new DiagramSynthesisError(
        'diagramPrimitives.primitives must be an array of declarative SVG primitives',
        'sympy_svg',
      );
    }

    const executeSympy = input.runSympySandbox ?? runSympySandbox;
    const sandboxRes = await executeSympy(
      {
        script: '# stage3 programmatic SVG emission\npass',
        sub_branch: subBranch,
        diagram_primitives: input.diagramPrimitives as unknown as Record<string, unknown>,
      },
      input.sandboxOptions,
    );

    if (!sandboxRes.ok) {
      throw new DiagramSynthesisError(
        `SymPy SVG diagram emission failed (${sandboxRes.error_type}): ${sandboxRes.error}`,
        'sympy_svg',
        sandboxRes.traceback || sandboxRes.stderr,
      );
    }

    if (!sandboxRes.diagram_svg) {
      throw new DiagramSynthesisError(
        'SymPy SVG emitter succeeded but returned null diagram_svg',
        'sympy_svg',
      );
    }

    const cleanSvg = assertCleanStandaloneSvg(sandboxRes.diagram_svg);
    return {
      hasDiagram: true,
      generatorKind: 'sympy_svg',
      diagramSvg: cleanSvg,
      sanitized: true,
      sandboxContainerName: sandboxRes.containerName,
    };
  }

  const trimmedExisting = input.existingDiagramSource?.trim();
  if (trimmedExisting && trimmedExisting.length > 0) {
    const cleanSvg = assertCleanStandaloneSvg(trimmedExisting);
    return {
      hasDiagram: true,
      generatorKind: 'existing_svg',
      diagramSvg: cleanSvg,
      sanitized: true,
      sandboxContainerName: null,
    };
  }

  return {
    hasDiagram: false,
    generatorKind: 'none',
    diagramSvg: null,
    sanitized: true,
    sandboxContainerName: null,
  };
}
