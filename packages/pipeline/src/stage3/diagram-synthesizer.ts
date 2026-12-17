import { SubBranchSchema, type IdeationComposition, type QuestionDraft, type SubBranch } from '@jeelab/shared';
import {
  runRdkitSandbox,
  runSympySandbox,
  type RdkitMoleculeEntry,
  type RdkitSandboxInput,
  type SandboxExecutionOptions,
} from '@jeelab/sandbox-orchestrator';
import { MAX_RDKIT_CIP_RECURSIVE_ITERATIONS } from '../stage2/rdkit-worker.js';
import type { LlmCallContext, LlmResponse, VerificationModelSpec } from '../llm/provider.js';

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

export const VISUAL_PHYSICS_CHAPTERS = [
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
] as const;

export const CONDITIONAL_VISUAL_PHYSICS_CHAPTERS = ['Thermodynamics'] as const;

const VISUAL_PHYSICS_CHAPTER_SET = new Set<string>(
  VISUAL_PHYSICS_CHAPTERS.map((chapter) => chapter.toLowerCase()),
);

export const GRAPH_PHYSICAL_CHEM_CHAPTERS = [
  'Chemical Thermodynamics',
  'Gaseous State',
  'Chemical Kinetics',
  'Ionic Equilibrium',
  'Electrochemistry',
  'Solutions',
  'Atomic Structure',
] as const;

const PHYSICAL_CHEM_GRAPH_CHAPTER_ALIASES = new Set<string>([
  ...GRAPH_PHYSICAL_CHEM_CHAPTERS.map((c) => c.toLowerCase()),
  'thermodynamics',
  'states of matter',
]);

export const EXCLUDED_PHYSICAL_CHEM_DIAGRAM_CHAPTERS = ['Solid State'] as const;

export const GRAPH_MATH_CHAPTERS = [
  'Area Under Curves',
  'Conic Sections',
  'Application of Derivatives',
  'Functions',
  'Definite Integration',
] as const;

const MATH_GRAPH_CHAPTER_SET = new Set<string>(
  GRAPH_MATH_CHAPTERS.map((c) => c.toLowerCase()),
);

const THERMODYNAMICS_VISUAL_SETUP_RE =
  /\b(?:p\s*[-/]?\s*v|t\s*[-/]?\s*s|cycle|cyclic|carnot|indicator\s+diagram|piston|cylinder|chamber|partition|loop|area\s+enclosed)\b/i;

const PHYSICAL_CHEM_GRAPH_SCENARIO_RE =
  /\b(?:p\s*[-/]?\s*v|p\s*[-/]?\s*t|v\s*[-/]?\s*t|t\s*[-/]?\s*s|cycle|cyclic|carnot|isotherm|adiabat|indicator\s+diagram|arrhenius|ln\s*k|1\s*\/\s*t|first[- ]order|half[- ]life\s+plot|rate\s+vs|titration|ph\s+curve|equivalence\s+point|buffer\s+region|raoult|positive\s+deviation|negative\s+deviation|azeotrope|vapour\s+pressure\s+vs|vapor\s+pressure\s+vs|radial\s+distribution|radial\s+probability|4\s*pi\s*r\^?2|wavefunction|nodal|plot|graph|curve|sketch|slope|intercept)\b/i;

const PURELY_NUMERICAL_PHYSICAL_CHEM_RE =
  /\b(?:stoichiometry|limiting\s+reagent|empirical\s+formula|faraday|electrolysis|mass\s+deposited|coulomb|colligative|boiling\s+point\s+elevation|freezing\s+point\s+depression|osmotic\s+pressure|van\s*'?\s*t\s+hoff\s+factor)\b/i;

const MATH_GRAPH_SCENARIO_RE =
  /\b(?:area\s+bounded|area\s+enclosed|bounded\s+region|shaded\s+region|plot|graph|sketch|number\s+of\s+solutions|points?\s+of\s+intersection|asymptote|inflection|local\s+extrema|concav)\b/i;

function fnv1aHash32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function isPhysicalChemGraphEligibleChapter(chapter: string): boolean {
  const normalized = chapter.trim().toLowerCase();
  if (normalized === 'solid state') {
    return false;
  }
  return PHYSICAL_CHEM_GRAPH_CHAPTER_ALIASES.has(normalized);
}

export function isMathGraphEligibleChapter(chapter: string): boolean {
  return MATH_GRAPH_CHAPTER_SET.has(chapter.trim().toLowerCase());
}

export interface RequiresQuestionDiagramInput {
  questionId?: string | null;
  sub_branch: SubBranch;
  chapter: string;
  composition?: Pick<
    IdeationComposition,
    'questionId' | 'chapter' | 'selected_concepts' | 'apparatus_or_object' | 'blueprint'
  > | null;
  statement?: string | null;
  modelingNotes?: string | null;
  atomicConcepts?: readonly string[] | null;
  apparatusOrObject?: string | null;
}

export type RequiresPhysicsDiagramInput = RequiresQuestionDiagramInput;

function collectDiagramContextText(input: RequiresQuestionDiagramInput): string {
  return [
    input.statement ?? '',
    input.modelingNotes ?? '',
    input.apparatusOrObject ?? '',
    ...(input.atomicConcepts ?? []),
    input.composition?.apparatus_or_object?.concept_name ?? '',
    input.composition?.blueprint.abstract_pattern ?? '',
    ...(input.composition?.selected_concepts.map((c) => c.concept_name) ?? []),
  ]
    .filter((s) => typeof s === 'string' && s.length > 0)
    .join(' ');
}

/**
 * Returns `true` when `sub_branch === 'physics'` and the chapter/setup belongs
 * to the JEE Advanced visual-physics diagram set (~65-75% of Physics questions).
 */
export function requiresPhysicsDiagram(input: RequiresPhysicsDiagramInput): boolean {
  if (input.sub_branch !== 'physics') {
    return false;
  }
  const normalizedChapter = input.chapter.trim().toLowerCase();
  if (VISUAL_PHYSICS_CHAPTER_SET.has(normalizedChapter)) {
    return true;
  }
  if (normalizedChapter === 'thermodynamics') {
    return THERMODYNAMICS_VISUAL_SETUP_RE.test(collectDiagramContextText(input));
  }
  return false;
}

/**
 * Selective diagram requirement for Physical Chemistry (~30% target across
 * graph-eligible chapters, strictly excluding `Solid State` and non-graphical numeric problems).
 */
export function requiresPhysicalChemDiagram(input: RequiresQuestionDiagramInput): boolean {
  if (input.sub_branch !== 'physical_chem') {
    return false;
  }
  if (!isPhysicalChemGraphEligibleChapter(input.chapter)) {
    return false;
  }
  const contextText = collectDiagramContextText(input);
  if (PHYSICAL_CHEM_GRAPH_SCENARIO_RE.test(contextText)) {
    return true;
  }
  if (PURELY_NUMERICAL_PHYSICAL_CHEM_RE.test(contextText)) {
    return false;
  }
  const deterministicKey = input.questionId ?? input.composition?.questionId;
  if (deterministicKey) {
    return fnv1aHash32(deterministicKey) % 100 < 30;
  }
  return false;
}

/**
 * Selective diagram requirement for graph-eligible Mathematics chapters.
 */
export function requiresMathDiagram(input: RequiresQuestionDiagramInput): boolean {
  if (input.sub_branch !== 'math') {
    return false;
  }
  if (!isMathGraphEligibleChapter(input.chapter)) {
    return false;
  }
  return MATH_GRAPH_SCENARIO_RE.test(collectDiagramContextText(input));
}

/**
 * Unified diagram requirement check across subjects (`inorganic_chem` is strictly diagram-free).
 */
export function requiresQuestionDiagram(input: RequiresQuestionDiagramInput): boolean {
  switch (input.sub_branch) {
    case 'physics':
      return requiresPhysicsDiagram(input);
    case 'physical_chem':
      return requiresPhysicalChemDiagram(input);
    case 'math':
      return requiresMathDiagram(input);
    case 'inorganic_chem':
    case 'organic_chem':
    default:
      return false;
  }
}

/**
 * Type guard validating that `diagram_primitives` is an object containing a
 * non-empty `primitives` array ready for `sandboxes/sympy/diagram_svg.py`.
 */
export function isNonEmptyDiagramPrimitives(
  value: unknown,
): value is SympyDiagramPrimitivesSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const primitives = (value as { primitives?: unknown }).primitives;
  return Array.isArray(primitives) && primitives.length > 0;
}

export const PLOT_2D_PRIMITIVES_CONTRACT = [
  'SCIENTIFIC 2D PLOT SPECIFICATION (`plot_2d` inside `diagram_primitives.primitives`):',
  '{ "width": 520, "height": 340, "background": "#ffffff", "primitives": [{ "type": "plot_2d", "x_range": [xmin, xmax], "y_range": [ymin, ymax], "x_label": "<Unicode axis label>", "y_label": "<Unicode axis label>", "title"?: "<title>", "grid"?: true, "show_zero_axes"?: true, "x_ticks"?: [num, ...], "y_ticks"?: [num, ...], "curves": [...], "regions"?: [...], "markers"?: [...] }] }',
  '- Each `curves` item supports EITHER `{ "expr": "<SymPy expr in x>", "domain"?: [a, b], "samples"?: 140 }` (whitelisted tokens ONLY: `x, pi, E, sin, cos, tan, exp, log, ln, sqrt, Abs`) OR `{ "points": [[x, y], ...], "smooth"?: bool }` (`smooth: true` uses Catmull-Rom cubic curves for titration/reaction curves; `false` uses piecewise lines for P-V cycles).',
  '- Curve styling: `stroke`, `dashed`?: bool, `label`?: str, `arrow_direction`?: "forward" | "reverse" (renders directional arrowhead on P-V cycle segments).',
  '- `regions` (optional shaded fills): `{ "points": [[x, y], ...], "fill"?: "#bfdbfe", "opacity"?: 0.4 }` OR `{ "y_top": <expr|num|curve_index>, "y_bottom"?: <expr|num|0>, "domain"?: [a, b], "fill"?: "#bfdbfe", "opacity"?: 0.4 }`.',
  '- `markers` (optional labeled points): `{ "x": num, "y": num, "label"?: "<Unicode text>", "dashed_to_axes"?: bool }`.',
  '- Anti-Leak Rule: NEVER plot solution steps, intermediate calculated compositions/values, or the final numerical answer on the graph—show only the problem\'s given curves, axes, and initial state.',
  '- Use Unicode symbols (`Δ`, `θ`, `ω`, `λ`, `ε₀`, `μ`, `π`, `²`, `⁻¹`) in plot/axis/marker labels (no raw LaTeX `$...$`).',
].join('\n');

export const PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT = [
  'PHYSICS DIAGRAM SPECIFICATION (`diagram_primitives`):',
  'Object shape: { "width": 520, "height": 340, "background": "#ffffff", "title": "<short title>", "primitives": [ ... ] } (primitives MUST be non-empty).',
  'Supported primitive types and exact required keys (`sandboxes/sympy/diagram_svg.py`):',
  '- line: { "type": "line", "x1", "y1", "x2", "y2", "dashed"?: bool, "label"?: str, "stroke"?: str }',
  '- arrow | vector: { "type": "arrow" | "vector", "x1", "y1", "x2", "y2", "label"?: str, "label_dx"?: num, "label_dy"?: num, "dashed"?: bool, "stroke"?: str }',
  '- rect | mass: { "type": "rect" | "mass", "x", "y", "width", "height", "rotate"?: deg, "rx"?: num, "label"?: str, "fill"?: str, "stroke"?: str }',
  '- circle | pulley: { "type": "circle" | "pulley", "cx", "cy", "r", "label"?: str, "fill"?: str, "stroke"?: str }',
  '- ellipse: { "type": "ellipse", "cx", "cy", "rx", "ry", "fill"?: str, "stroke"?: str }',
  '- polygon | polyline | curve: { "type": "polygon" | "polyline" | "curve", "points": [[x, y], ...], "smooth"?: bool, "corner_radius"?: num, "dashed"?: bool, "fill"?: str, "stroke"?: str } (`smooth: true` emits smooth Catmull-Rom curves; `corner_radius > 0` rounds bends like siphon/U-tubes)',
  '- angle_arc (MANDATORY for EVERY wedge, incline, prism, ray, or launch angle—NEVER use raw degree `arc` for angle markers): { "type": "angle_arc", "vertex": [vx, vy], "p1": [x1, y1], "p2": [x2, y2], "radius"?: num, "label"?: str, "reflex"?: bool, "stroke"?: str } (`p1` and `p2` are points on the two rays meeting at `vertex`; the arc stays strictly inside the two rays and places `label` along the interior bisector)',
  '- parabola (MANDATORY for ALL projectile/trajectory paths—NEVER use multi-segment `polyline`): { "type": "parabola", "start": [x0, y0], "apex": [xa, ya], "end"?: [x1, y1], "dashed"?: bool, "arrow"?: bool, "label"?: str, "stroke"?: str } (exact quadratic Bezier curves with horizontal tangent at `apex`)',
  '- arc (non-angle circular arcs only, standard math CCW coordinates 0°=+x right, 90°=up): { "type": "arc", "cx", "cy", "r", "start_deg", "end_deg", "label"?: str, "stroke"?: str }',
  '- text: { "type": "text", "x", "y", "text", "font_size"?: num, "anchor"?: "start"|"middle"|"end", "fill"?: str }',
  '- axes: { "type": "axes", "origin": [ox, oy], "x_range": [min, max], "y_range": [min, max], "scale_x"?: num, "scale_y"?: num, "x_label"?: str, "y_label"?: str }',
  '- plot_2d: { "type": "plot_2d", "x_range": [xmin, xmax], "y_range": [ymin, ymax], "x_label"?: str, "y_label"?: str, "curves": [...], "regions"?: [...], "markers"?: [...] }',
  '- resistor | spring | capacitor | inductor | battery: { "type": "<component>", "x1", "y1", "x2", "y2", "label"?: str, "coils"?: int, "loops"?: int, "amplitude"?: num, "plate_size"?: num, "stroke"?: str }',
  '- lens | mirror: { "type": "lens" | "mirror", "cx", "cy", "height"?: num, "kind"?: "convex"|"concave", "label"?: str, "stroke"?: str }',
  'Mandatory SVG Layout Rules:',
  '1. Unicode Symbols Only: Use Unicode symbols (ω, θ, μ, ρ, α, β, Ω, ε₀, λ, Δ) instead of raw LaTeX (no $, \\theta, \\omega, etc.) inside SVG text/label fields (simple subscripts/superscripts like μ_L, μ_{liq}, F_m, 10^{-5} render as proper SVG <tspan> scripts automatically).',
  '2. Grid-Snapped Circuits: Snap ALL circuit terminals and connecting wire endpoints onto exact shared grid coordinates (multiples of 20px, e.g., 100, 120, 140, 160, ...) so branches meet cleanly with zero disconnected gaps.',
  '3. 14px Label Offset: Place text labels at least 14px outside lines, circles, arcs, blocks, and components so text never overlaps geometry.',
  '4. Mandatory `angle_arc` & `parabola`: Always use `angle_arc` (`vertex`, `p1`, `p2`) for wedges, inclines, prisms, optical rays, and launch angles (never raw `arc`), and always use `parabola` (`start`, `apex`, `end`) for projectile trajectories (never jagged `polyline` approximations).',
].join('\n');

export function buildFallbackPlot2dPrimitives(input: {
  sub_branch: SubBranch;
  chapter: string;
  statement?: string | null;
}): SympyDiagramPrimitivesSpec {
  const ch = input.chapter.trim().toLowerCase();
  const txt = `${input.chapter} ${input.statement ?? ''}`.toLowerCase();

  if (input.sub_branch === 'physical_chem') {
    if (ch.includes('kinetics')) {
      return {
        width: 520,
        height: 340,
        background: '#ffffff',
        primitives: [
          {
            type: 'plot_2d',
            title: 'Concentration vs Time',
            x_range: [0, 5],
            y_range: [0, 1.2],
            x_label: 't (min)',
            y_label: '[A] (mol/L)',
            grid: true,
            curves: [{ expr: 'exp(-0.5*x)', label: '[A] = [A]₀e⁻ᵏᵗ', stroke: '#2563eb' }],
            markers: [{ x: 1.386, y: 0.5, label: 't₁/₂', dashed_to_axes: true }],
          },
        ],
      };
    }
    if (ch.includes('ionic') || /\btitration|ph\b/.test(txt)) {
      return {
        width: 520,
        height: 340,
        background: '#ffffff',
        primitives: [
          {
            type: 'plot_2d',
            title: 'Acid-Base Titration Curve',
            x_range: [0, 40],
            y_range: [0, 14],
            x_label: 'V_base (mL)',
            y_label: 'pH',
            grid: true,
            curves: [
              {
                points: [[0, 2.8], [10, 4.5], [18, 5.8], [20, 8.7], [22, 11.4], [30, 12.3], [40, 12.6]],
                smooth: true,
                stroke: '#7c3aed',
              },
            ],
            markers: [{ x: 20, y: 8.7, label: 'Equivalence', dashed_to_axes: true }],
          },
        ],
      };
    }
    return {
      width: 520,
      height: 340,
      background: '#ffffff',
      primitives: [
        {
          type: 'plot_2d',
          title: `${input.chapter} P-V Process`,
          x_range: [0, 6],
          y_range: [0, 6],
          x_label: 'V (L)',
          y_label: 'P (atm)',
          grid: true,
          regions: [{ points: [[1, 1], [1, 4], [4, 4], [4, 1]], fill: '#bfdbfe', opacity: 0.35 }],
          curves: [
            { points: [[1, 1], [1, 4]], stroke: '#2563eb', arrow_direction: 'forward' },
            { points: [[1, 4], [4, 4]], stroke: '#dc2626', arrow_direction: 'forward' },
            { points: [[4, 4], [4, 1]], stroke: '#2563eb', arrow_direction: 'forward' },
            { points: [[4, 1], [1, 1]], stroke: '#dc2626', arrow_direction: 'forward' },
          ],
          markers: [
            { x: 1, y: 4, label: 'A' },
            { x: 4, y: 4, label: 'B' },
          ],
        },
      ],
    };
  }

  return {
    width: 520,
    height: 340,
    background: '#ffffff',
    primitives: [
      {
        type: 'plot_2d',
        title: `${input.chapter} Plot`,
        x_range: [-2, 4],
        y_range: [-1, 5],
        x_label: 'x',
        y_label: 'y',
        grid: true,
        show_zero_axes: true,
        regions: [{ y_top: '4 - (x - 1)^2', y_bottom: 0, domain: [-1, 3], fill: '#bfdbfe', opacity: 0.35 }],
        curves: [{ expr: '4 - (x - 1)^2', domain: [-1.5, 3.5], stroke: '#2563eb', label: 'y = f(x)' }],
        markers: [{ x: 1, y: 4, label: '(1, 4)', dashed_to_axes: true }],
      },
    ],
  };
}

export function buildFallbackPhysicsDiagramPrimitives(input: {
  chapter: string;
  statement?: string | null;
  apparatus_or_object?: string | null;
}): SympyDiagramPrimitivesSpec {
  const ch = input.chapter.trim().toLowerCase();
  const ctxText = `${input.chapter} ${input.apparatus_or_object ?? ''} ${input.statement ?? ''}`.toLowerCase();

  if (
    ch === 'current electricity' ||
    ch === 'alternating current' ||
    (ch === 'electromagnetic induction' && /\b(?:circuit|resistor|capacitor|inductor|battery|loop|rl|rc|lc)\b/.test(ctxText))
  ) {
    return {
      width: 520,
      height: 320,
      background: '#ffffff',
      title: `${input.chapter} circuit schematic`,
      primitives: [
        { type: 'line', x1: 120, y1: 80, x2: 180, y2: 80, stroke: '#111827' },
        { type: 'resistor', x1: 180, y1: 80, x2: 340, y2: 80, label: 'R', stroke: '#111827' },
        { type: 'line', x1: 340, y1: 80, x2: 400, y2: 80, stroke: '#111827' },
        {
          type: ch === 'alternating current' ? 'inductor' : 'capacitor',
          x1: 400,
          y1: 80,
          x2: 400,
          y2: 240,
          label: ch === 'alternating current' ? 'L' : 'C',
          stroke: '#1d4ed8',
        },
        { type: 'line', x1: 400, y1: 240, x2: 320, y2: 240, stroke: '#111827' },
        { type: 'battery', x1: 320, y1: 240, x2: 200, y2: 240, label: 'V', stroke: '#dc2626' },
        { type: 'line', x1: 200, y1: 240, x2: 120, y2: 240, stroke: '#111827' },
        { type: 'line', x1: 120, y1: 240, x2: 120, y2: 80, stroke: '#111827' },
        { type: 'text', x: 260, y: 46, text: 'I (steady loop)', anchor: 'middle' },
      ],
    };
  }

  if (ch === 'ray optics' || ch === 'wave optics') {
    if (ch === 'wave optics') {
      return {
        width: 520,
        height: 320,
        background: '#ffffff',
        title: `${input.chapter} interference geometry`,
        primitives: [
          { type: 'line', x1: 140, y1: 40, x2: 140, y2: 125, stroke: '#111827' },
          { type: 'line', x1: 140, y1: 145, x2: 140, y2: 175, stroke: '#111827' },
          { type: 'line', x1: 140, y1: 195, x2: 140, y2: 280, stroke: '#111827' },
          { type: 'line', x1: 420, y1: 40, x2: 420, y2: 280, stroke: '#111827' },
          { type: 'arrow', x1: 140, y1: 135, x2: 420, y2: 95, stroke: '#2563eb', dashed: true },
          { type: 'arrow', x1: 140, y1: 185, x2: 420, y2: 95, stroke: '#dc2626', dashed: true },
          { type: 'line', x1: 60, y1: 160, x2: 440, y2: 160, dashed: true, stroke: '#6b7280' },
          { type: 'text', x: 112, y: 138, text: 'S₁' },
          { type: 'text', x: 112, y: 190, text: 'S₂' },
          { type: 'text', x: 280, y: 298, text: 'D (screen distance), λ' },
        ],
      };
    }
    return {
      width: 520,
      height: 320,
      background: '#ffffff',
      title: `${input.chapter} optical setup`,
      primitives: [
        { type: 'line', x1: 40, y1: 160, x2: 480, y2: 160, dashed: true, stroke: '#6b7280' },
        { type: 'lens', cx: 260, cy: 160, height: 140, kind: 'convex', label: 'f' },
        { type: 'arrow', x1: 100, y1: 160, x2: 100, y2: 100, stroke: '#111827', label: 'O' },
        { type: 'arrow', x1: 100, y1: 100, x2: 260, y2: 100, stroke: '#2563eb' },
        { type: 'arrow', x1: 260, y1: 100, x2: 420, y2: 210, stroke: '#2563eb' },
        { type: 'angle_arc', vertex: [260, 160], p1: [480, 160], p2: [420, 210], radius: 36, label: 'θ' },
      ],
    };
  }

  if (ch === 'thermodynamics') {
    return {
      width: 520,
      height: 320,
      background: '#ffffff',
      title: 'Thermodynamic P-V cycle',
      primitives: [
        {
          type: 'axes',
          origin: [100, 260],
          x_range: [0, 8],
          y_range: [0, 6],
          scale_x: 42,
          scale_y: 34,
          x_label: 'V',
          y_label: 'P',
        },
        {
          type: 'polygon',
          points: [[160, 200], [160, 100], [340, 100], [340, 200]],
          fill: '#eff6ff',
          stroke: '#1d4ed8',
        },
        { type: 'arrow', x1: 160, y1: 160, x2: 160, y2: 130, stroke: '#dc2626' },
        { type: 'arrow', x1: 230, y1: 100, x2: 270, y2: 100, stroke: '#dc2626' },
        { type: 'text', x: 140, y: 214, text: 'A' },
        { type: 'text', x: 140, y: 90, text: 'B' },
        { type: 'text', x: 358, y: 90, text: 'C' },
        { type: 'text', x: 358, y: 214, text: 'D' },
      ],
    };
  }

  if (ch === 'simple harmonic motion') {
    return {
      width: 520,
      height: 300,
      background: '#ffffff',
      title: 'Spring-mass oscillator schematic',
      primitives: [
        { type: 'line', x1: 80, y1: 90, x2: 80, y2: 210, stroke: '#111827', stroke_width: 4 },
        { type: 'line', x1: 80, y1: 190, x2: 440, y2: 190, stroke: '#4b5563' },
        { type: 'spring', x1: 80, y1: 160, x2: 240, y2: 160, coils: 7, label: 'k' },
        { type: 'mass', x: 240, y: 134, width: 64, height: 56, label: 'm' },
        { type: 'arrow', x1: 304, y1: 160, x2: 384, y2: 160, label: 'ω, x', label_dy: -16, stroke: '#dc2626' },
      ],
    };
  }

  if (ch === 'fluid mechanics') {
    return {
      width: 520,
      height: 320,
      background: '#ffffff',
      title: 'Fluid container and streamline schematic',
      primitives: [
        { type: 'polyline', points: [[120, 60], [120, 260], [340, 260], [340, 60]], stroke: '#111827', stroke_width: 3 },
        { type: 'line', x1: 120, y1: 110, x2: 340, y2: 110, stroke: '#2563eb', dashed: true, label: 'ρ' },
        { type: 'arrow', x1: 340, y1: 210, x2: 430, y2: 230, stroke: '#dc2626', label: 'v', label_dy: -16 },
        { type: 'text', x: 96, y: 160, text: 'h' },
      ],
    };
  }

  if (ch === 'electrostatics' || ch === 'gravitation' || ch === 'magnetism' || ch === 'electromagnetic induction') {
    return {
      width: 520,
      height: 320,
      background: '#ffffff',
      title: `${input.chapter} field and geometry schematic`,
      primitives: [
        { type: 'circle', cx: 220, cy: 160, r: 78, fill: '#f8fafc', stroke: '#1d4ed8' },
        { type: 'circle', cx: 254, cy: 160, r: 28, fill: '#ffffff', stroke: '#dc2626', dashed: true },
        { type: 'arrow', x1: 220, y1: 160, x2: 158, y2: 114, stroke: '#111827', label: 'R', label_dy: -16 },
        { type: 'arrow', x1: 298, y1: 160, x2: 410, y2: 160, stroke: '#dc2626', label: ch === 'magnetism' || ch === 'electromagnetic induction' ? 'B' : 'r', label_dy: -16 },
        { type: 'text', x: 254, y: 212, text: ch === 'electrostatics' ? 'ρ, ε₀' : ch === 'gravitation' ? 'M, G' : 'ω' },
      ],
    };
  }

  return {
    width: 520,
    height: 320,
    background: '#ffffff',
    title: `${input.chapter} physical setup`,
    primitives: [
      { type: 'polygon', points: [[80, 260], [400, 260], [400, 100]], fill: '#f8fafc', stroke: '#111827' },
      { type: 'mass', x: 200, y: 152, width: 52, height: 34, rotate: -26.5, label: 'm' },
      { type: 'pulley', cx: 400, cy: 86, r: 16, label: 'P' },
      { type: 'line', x1: 248, y1: 152, x2: 388, y2: 80, stroke: '#111827' },
      { type: 'angle_arc', vertex: [80, 260], p1: [400, 260], p2: [400, 100], radius: 44, label: 'θ' },
      { type: 'arrow', x1: 226, y1: 169, x2: 292, y2: 136, stroke: '#dc2626', label: 'a', label_dy: -16 },
    ],
  };
}

export interface SynthesizeDiagramInput {
  questionId: string;
  sub_branch: SubBranch;
  requiresDiagram?: boolean;
  diagramPrimitives?: SympyDiagramPrimitivesSpec | null;
  rdkitSpec?: RdkitDiagramSpec | null;
  existingDiagramSource?: string | null;
  draft?: Pick<
    QuestionDraft,
    | 'statement'
    | 'chapter'
    | 'sub_branch'
    | 'atomic_concepts'
    | 'apparatus_or_object'
    | 'declared_constants'
    | 'solution'
  > | null;
  modelSpec?: VerificationModelSpec | null;
  synthesizeDiagramPrimitives?: (
    input: { draft: QuestionDraft; modelSpec?: VerificationModelSpec | null },
    ctx?: LlmCallContext,
  ) => Promise<LlmResponse<SympyDiagramPrimitivesSpec>>;
  allowFallbackTemplate?: boolean;
  runSympySandbox?: typeof runSympySandbox;
  runRdkitSandbox?: typeof runRdkitSandbox;
  sandboxOptions?: SandboxExecutionOptions;
}

export interface SynthesizeDiagramResult {
  readonly hasDiagram: boolean;
  readonly generatorKind: DiagramGeneratorKind;
  readonly diagramSvg: string | null;
  readonly diagramPrimitives?: SympyDiagramPrimitivesSpec | null;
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

  if (subBranch === 'inorganic_chem') {
    return {
      hasDiagram: false,
      generatorKind: 'none',
      diagramSvg: null,
      diagramPrimitives: null,
      sanitized: true,
      sandboxContainerName: null,
    };
  }

  if (input.diagramPrimitives && isNonEmptyDiagramPrimitives(input.diagramPrimitives)) {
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
      diagramPrimitives: input.diagramPrimitives,
      sanitized: true,
      sandboxContainerName: sandboxRes.containerName,
    };
  }

  if (
    input.diagramPrimitives &&
    !Array.isArray((input.diagramPrimitives as { primitives?: unknown }).primitives)
  ) {
    throw new DiagramSynthesisError(
      'diagramPrimitives.primitives must be an array of declarative SVG primitives',
      'sympy_svg',
    );
  }

  const trimmedExisting = input.existingDiagramSource?.trim();
  if (trimmedExisting && trimmedExisting.length > 0) {
    const cleanSvg = assertCleanStandaloneSvg(trimmedExisting);
    return {
      hasDiagram: true,
      generatorKind: 'existing_svg',
      diagramSvg: cleanSvg,
      diagramPrimitives: input.diagramPrimitives ?? null,
      sanitized: true,
      sandboxContainerName: null,
    };
  }

  const isDiagramRequired =
    input.requiresDiagram ??
    (input.draft
      ? requiresQuestionDiagram({
          sub_branch: subBranch,
          chapter: input.draft.chapter,
          statement: input.draft.statement,
          modelingNotes: input.modelSpec?.modeling_notes ?? null,
          atomicConcepts: input.draft.atomic_concepts,
          apparatusOrObject: input.draft.apparatus_or_object,
        })
      : false);

  if (
    (subBranch === 'physics' || subBranch === 'physical_chem' || subBranch === 'math') &&
    isDiagramRequired
  ) {
    let synthesizedPrimitives: SympyDiagramPrimitivesSpec | null = null;
    if (input.synthesizeDiagramPrimitives && input.draft) {
      try {
        const res = await input.synthesizeDiagramPrimitives({
          draft: input.draft as QuestionDraft,
          modelSpec: input.modelSpec ?? null,
        });
        if (isNonEmptyDiagramPrimitives(res.data)) {
          synthesizedPrimitives = res.data;
        }
      } catch (err) {
        if (input.allowFallbackTemplate === false) {
          throw new DiagramSynthesisError(
            `Stage 3 diagram_primitives synthesis failed: ${err instanceof Error ? err.message : String(err)}`,
            'sympy_svg',
            null,
            err,
          );
        }
      }
    }

    if (!synthesizedPrimitives && input.allowFallbackTemplate !== false && input.draft) {
      synthesizedPrimitives =
        subBranch === 'physics'
          ? buildFallbackPhysicsDiagramPrimitives({
              chapter: input.draft.chapter,
              statement: input.draft.statement,
              apparatus_or_object: input.draft.apparatus_or_object ?? null,
            })
          : buildFallbackPlot2dPrimitives({
              sub_branch: subBranch,
              chapter: input.draft.chapter,
              statement: input.draft.statement,
            });
    }

    if (!isNonEmptyDiagramPrimitives(synthesizedPrimitives)) {
      throw new DiagramSynthesisError(
        `${subBranch} question requires non-empty diagram_primitives or SVG diagram before Stage 3 VLM gate`,
        'sympy_svg',
      );
    }

    const executeSympy = input.runSympySandbox ?? runSympySandbox;
    const sandboxRes = await executeSympy(
      {
        script: `# stage3 synthesized ${subBranch} SVG emission\npass`,
        sub_branch: subBranch,
        diagram_primitives: synthesizedPrimitives as unknown as Record<string, unknown>,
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
      diagramPrimitives: synthesizedPrimitives,
      sanitized: true,
      sandboxContainerName: sandboxRes.containerName,
    };
  }

  return {
    hasDiagram: false,
    generatorKind: 'none',
    diagramSvg: null,
    diagramPrimitives: null,
    sanitized: true,
    sandboxContainerName: null,
  };
}
