/**
 * Official JEE Advanced syllabus locks and banned out-of-syllabus topic guards.
 * Aligned with `supabase/seed/01_atomic_concepts.sql` and AGENTS.md Section 2 & 5.
 */

export const CURRENT_SYLLABUS_YEAR = 2026 as const;

export const SUBJECTS = ['Physics', 'Chemistry', 'Mathematics'] as const;
export type Subject = (typeof SUBJECTS)[number];

export const SUB_BRANCHES = [
  'physics',
  'math',
  'physical_chem',
  'organic_chem',
  'inorganic_chem',
] as const;
export type SubBranch = (typeof SUB_BRANCHES)[number];

export const SUB_BRANCH_TO_SUBJECT: Record<SubBranch, Subject> = {
  physics: 'Physics',
  math: 'Mathematics',
  physical_chem: 'Chemistry',
  organic_chem: 'Chemistry',
  inorganic_chem: 'Chemistry',
};

export const SUBJECT_TO_SUB_BRANCHES: Record<Subject, readonly SubBranch[]> = {
  Physics: ['physics'],
  Mathematics: ['math'],
  Chemistry: ['physical_chem', 'organic_chem', 'inorganic_chem'],
};

export type BannedTopicCategory = 'deleted_from_syllabus' | 'undergraduate_only';

export interface BannedTopicEntry {
  readonly id: string;
  readonly topic: string;
  readonly category: BannedTopicCategory;
  readonly subBranches: readonly SubBranch[];
  readonly aliases: readonly string[];
  readonly reason: string;
}

/**
 * Explicit list of banned out-of-syllabus and undergraduate-only topics that
 * MUST be rejected during Stage 1 ideation and Stage 4 syllabus/quality gating.
 */
export const BANNED_OUT_OF_SYLLABUS_TOPICS: readonly BannedTopicEntry[] = [
  // Mathematics — undergraduate-only & deleted topics
  {
    id: 'math_elliptic_integrals',
    topic: 'Elliptic integrals',
    category: 'undergraduate_only',
    subBranches: ['math', 'physics'],
    aliases: [
      'elliptic integral',
      'elliptic integrals',
      'complete elliptic integral',
      'incomplete elliptic integral',
      'jacobi elliptic',
    ],
    reason: 'Requires non-elementary elliptic functions beyond JEE Advanced calculus.',
  },
  {
    id: 'math_partial_differential_equations',
    topic: 'Partial differential equations (PDEs)',
    category: 'undergraduate_only',
    subBranches: ['math', 'physics'],
    aliases: [
      'partial differential equation',
      'partial differential equations',
      'pde',
      'pdes',
      'laplace equation',
      'heat equation',
      'wave pde',
      'separation of variables pde',
    ],
    reason: 'JEE Advanced differential equations are strictly ordinary first-order/elementary ODEs.',
  },
  {
    id: 'math_multivariable_vector_calculus',
    topic: 'Multivariable vector calculus (Curl, Divergence, Stokes/Green/Gauss theorems)',
    category: 'undergraduate_only',
    subBranches: ['math', 'physics'],
    aliases: [
      'stokes theorem',
      "stokes' theorem",
      'greens theorem',
      "green's theorem",
      'curl of a vector field',
      'divergence theorem',
      'line integral of vector field',
      'jacobian determinant',
    ],
    reason: 'Multivariable vector calculus theorems are undergraduate mathematics.',
  },
  {
    id: 'math_special_functions_transforms',
    topic: 'Gamma/Beta/Bessel functions, Fourier series, and Laplace transforms',
    category: 'undergraduate_only',
    subBranches: ['math'],
    aliases: [
      'bessel function',
      'gamma function',
      'beta function',
      'fourier series',
      'fourier transform',
      'laplace transform',
      'legendre polynomial',
    ],
    reason: 'Special functions and integral transforms are outside JEE Advanced syllabus.',
  },
  {
    id: 'math_abstract_and_advanced_linear_algebra',
    topic: 'Abstract algebra, Jordan canonical form, and SVD',
    category: 'undergraduate_only',
    subBranches: ['math'],
    aliases: [
      'group theory',
      'ring theory',
      'galois theory',
      'jordan canonical form',
      'singular value decomposition',
      'hilbert space',
      'lebesgue integral',
    ],
    reason: 'Abstract algebra, advanced matrix decompositions, and measure theory are undergraduate.',
  },
  {
    id: 'math_deleted_reasoning_lpp',
    topic: 'Mathematical reasoning, linear programming, and heights & distances',
    category: 'deleted_from_syllabus',
    subBranches: ['math'],
    aliases: [
      'mathematical reasoning',
      'linear programming problem',
      'simplex method',
      'heights and distances',
      'solution of triangles',
    ],
    reason: 'Not part of the current JEE Advanced Mathematics syllabus.',
  },

  // Physics — deleted from JEE Advanced & undergraduate-only topics
  {
    id: 'physics_transistors_semiconductors',
    topic: 'Transistors, p-n junction diodes, and digital logic gates',
    category: 'deleted_from_syllabus',
    subBranches: ['physics'],
    aliases: [
      'transistor',
      'transistors',
      'bjt',
      'mosfet',
      'zener diode',
      'p-n junction',
      'logic gate',
      'logic gates',
      'semiconductor electronics',
    ],
    reason: 'Semiconductor devices and transistors are excluded from JEE Advanced Physics.',
  },
  {
    id: 'physics_communication_systems',
    topic: 'Communication systems and modulation',
    category: 'deleted_from_syllabus',
    subBranches: ['physics'],
    aliases: [
      'communication system',
      'communication systems',
      'amplitude modulation',
      'frequency modulation',
      'carrier wave modulation',
    ],
    reason: 'Communication systems were removed from the JEE syllabus.',
  },
  {
    id: 'physics_earth_magnetism_cyclotron',
    topic: "Earth's magnetism (dip/declination) and cyclotron",
    category: 'deleted_from_syllabus',
    subBranches: ['physics'],
    aliases: [
      'magnetic dip',
      'angle of dip',
      'magnetic declination',
      'tangent galvanometer',
      'cyclotron',
      'potentiometer',
    ],
    reason: 'Deleted topics in JEE Advanced Physics.',
  },
  {
    id: 'physics_relativity_lagrangian_quantum',
    topic: 'Special relativity, Lagrangian/Hamiltonian mechanics, and Schrodinger PDE',
    category: 'undergraduate_only',
    subBranches: ['physics', 'physical_chem'],
    aliases: [
      'special relativity',
      'lorentz transformation',
      'time dilation',
      'length contraction',
      'lagrangian mechanics',
      'hamiltonian operator',
      'euler-lagrange equation',
      'schrodinger wave equation',
      'navier-stokes',
    ],
    reason: 'Relativistic mechanics, analytical mechanics, and PDE quantum mechanics are undergraduate.',
  },

  // Chemistry — deleted & undergraduate-only topics
  {
    id: 'chem_everyday_polymers_environmental',
    topic: 'Polymers, Chemistry in Everyday Life, Environmental Chemistry, and Surface Chemistry',
    category: 'deleted_from_syllabus',
    subBranches: ['organic_chem', 'physical_chem', 'inorganic_chem'],
    aliases: [
      'chemistry in everyday life',
      'environmental chemistry',
      'synthetic polymers',
      'ziegler-natta polymerization',
      'colloids and emulsions',
      'freundlich adsorption isotherm',
    ],
    reason: 'Deleted or excluded descriptive chapters in the current JEE Advanced syllabus.',
  },
  {
    id: 'chem_undergrad_organometallic_pericyclic',
    topic: 'Pericyclic Woodward-Hoffmann rules, Suzuki/Heck coupling, and Hartree-Fock',
    category: 'undergraduate_only',
    subBranches: ['organic_chem', 'inorganic_chem', 'physical_chem'],
    aliases: [
      'woodward-hoffmann',
      'electrocyclic ring opening',
      'sigmatropic rearrangement',
      'suzuki coupling',
      'heck reaction',
      'sonogashira',
      'hartree-fock',
      'density functional theory',
    ],
    reason: 'Advanced pericyclic selection rules, Pd cross-coupling, and quantum chemistry are undergraduate.',
  },
] as const;

export const ALLOWED_CHAPTERS_BY_SUB_BRANCH: Record<SubBranch, readonly string[]> = {
  physics: [
    'Units and Dimensions',
    'Kinematics',
    'Laws of Motion',
    'Work, Power and Energy',
    'Center of Mass and Collisions',
    'Rotational Motion',
    'Gravitation',
    'Fluid Mechanics',
    'Properties of Matter',
    'Simple Harmonic Motion',
    'Waves and Sound',
    'Thermal Physics',
    'Thermodynamics',
    'Electrostatics',
    'Capacitors',
    'Current Electricity',
    'Magnetism',
    'Electromagnetic Induction',
    'Alternating Current',
    'Ray Optics',
    'Wave Optics',
    'Modern Physics',
  ],
  physical_chem: [
    'Mole Concept and Stoichiometry',
    'Atomic Structure',
    'Gaseous State',
    'Chemical Thermodynamics',
    'Chemical Equilibrium',
    'Ionic Equilibrium',
    'Solutions',
    'Electrochemistry',
    'Chemical Kinetics',
    'Solid State',
  ],
  math: [
    'Quadratic Equations',
    'Sequences and Series',
    'Permutations and Combinations',
    'Binomial Theorem',
    'Complex Numbers',
    'Matrices and Determinants',
    'Probability',
    'Trigonometry',
    'Coordinate Geometry',
    'Conic Sections',
    'Functions',
    'Limits, Continuity and Differentiability',
    'Application of Derivatives',
    'Indefinite Integration',
    'Definite Integration',
    'Area Under Curves',
    'Differential Equations',
    'Vectors',
    '3D Geometry',
  ],
  organic_chem: [
    'General Organic Chemistry',
    'Isomerism',
    'Hydrocarbons',
    'Haloalkanes and Haloarenes',
    'Alcohols, Phenols and Ethers',
    'Aromatic Compounds',
    'Aldehydes, Ketones and Carboxylic Acids',
    'Carboxylic Acid Derivatives',
    'Amines',
    'Biomolecules',
    'Practical Organic Chemistry',
  ],
  inorganic_chem: [
    'Periodic Properties',
    'Chemical Bonding & Molecular Structure',
    'Hydrogen',
    's-Block Elements',
    'p-Block Elements (Groups 13-14)',
    'Metallurgy',
    'p-Block Elements (Groups 15-18)',
    'd and f Block Elements',
    'Coordination Compounds',
    'Qualitative Salt Analysis',
  ],
};

function normalizeTopicText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Returns any banned out-of-syllabus topic entries whose aliases match the supplied text.
 * Uses token-bounded phrase matching so benign substrings do not false-positive.
 */
export function findBannedTopicMatches(
  text: string,
  subBranch?: SubBranch,
): BannedTopicEntry[] {
  const normalized = ` ${normalizeTopicText(text)} `;
  if (normalized.trim().length === 0) {
    return [];
  }

  return BANNED_OUT_OF_SYLLABUS_TOPICS.filter((entry) => {
    if (subBranch !== undefined && !entry.subBranches.includes(subBranch)) {
      return false;
    }
    return entry.aliases.some((alias) => {
      const normalizedAlias = normalizeTopicText(alias);
      return normalizedAlias.length > 0 && normalized.includes(` ${normalizedAlias} `);
    });
  });
}

export function isOutOfSyllabusTopic(text: string, subBranch?: SubBranch): boolean {
  return findBannedTopicMatches(text, subBranch).length > 0;
}
