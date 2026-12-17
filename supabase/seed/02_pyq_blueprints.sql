-- Phase 1, Task 1.8: De-Skinned PYQ Blueprints Seed
-- Strictly abstract reasoning patterns only (Rule 1: zero raw PYQ text, numbers, or surface stories).

INSERT INTO public.pyq_blueprints (
  id, subject, sub_branch, chapter, abstract_pattern, usage_count
) VALUES
  -- Physics (7)
  ('20000001-0001-4000-8000-000000000001', 'Physics', 'physics', 'Rotational Motion',
   'Couple two non-holonomic rolling/sliding rigid bodies with an unconstrained degree of freedom, enforce instantaneous contact kinematics, and eliminate internal reaction impulses via conserved generalized momentum and mechanical energy.', 0),
  ('20000001-0001-4000-8000-000000000002', 'Physics', 'physics', 'Electrostatics',
   'Construct a continuous symmetry-breaking cavity or boundary by linear superposition of signed uniform distributions, apply Gauss''s law per component, and compute equilibrium displacement or net electrostatic energy.', 0),
  ('20000001-0001-4000-8000-000000000003', 'Physics', 'physics', 'Electromagnetic Induction',
   'Track coupled mechanical-electromagnetic state variables over time where induced current produces a velocity-dependent retarding force, separating steady-state terminal behavior from total dissipated thermal energy.', 0),
  ('20000001-0001-4000-8000-000000000004', 'Physics', 'physics', 'Thermodynamics',
   'Partition an isolated multi-chamber ideal-gas system across movable or diathermal constraints, solve simultaneous mechanical and thermal equilibrium equations, and evaluate reversible work against net entropy generation.', 0),
  ('20000001-0001-4000-8000-000000000005', 'Physics', 'physics', 'Ray Optics',
   'Chain sequential refraction and reflection boundaries with a spatially varying or immersed optical element, enforce paraxial vergence continuity at each interface, and locate extremal image conditions.', 0),
  ('20000001-0001-4000-8000-000000000006', 'Physics', 'physics', 'Current Electricity',
   'Analyze a transient multi-branch reactive network immediately after switch reconfiguration and at asymptotic steady state, reconciling capacitor charge conservation with external work vs Joule heat.', 0),
  ('20000001-0001-4000-8000-000000000007', 'Physics', 'physics', 'Modern Physics',
   'Combine quantized radiative or nuclear transition energy-momentum conservation (accounting for emitter recoil) with threshold kinetic energy cutoff or exponential decay activity ratios.', 0),

  -- Physical Chemistry (5)
  ('20000001-0001-4000-8000-000000000008', 'Chemistry', 'physical_chem', 'Ionic Equilibrium',
   'Solve coupled weak-acid dissociation, water auto-ionization, and solubility equilibria by tracking dominant proton-acceptor species before and after titrant addition without dropping minor equilibrium shifts.', 0),
  ('20000001-0001-4000-8000-000000000009', 'Chemistry', 'physical_chem', 'Electrochemistry',
   'Link an electrochemical cell''s concentration-dependent EMF via the Nernst equation to an auxiliary chemical equilibrium (precipitation, complexation, or buffer pH) and combine half-cell Gibbs free energies additively.', 0),
  ('20000001-0001-4000-8000-000000000010', 'Chemistry', 'physical_chem', 'Chemical Kinetics',
   'Relate an experimentally observable bulk proxy (total gas pressure, optical rotation, or titration volume) across initial, intermediate, and infinite times to rate constants in parallel or consecutive reaction networks.', 0),
  ('20000001-0001-4000-8000-000000000011', 'Chemistry', 'physical_chem', 'Chemical Thermodynamics',
   'Compare reversible and single-step irreversible state transitions connecting identical or branched ideal-gas states, integrating temperature-dependent heat capacity to reconcile enthalpy, work, and universe entropy.', 0),
  ('20000001-0001-4000-8000-000000000012', 'Chemistry', 'physical_chem', 'Solutions',
   'Couple vapor-liquid equilibrium Raoult''s law composition shifts across condensed and vapor phases with colligative molar mass anomalies arising from partial electrolytic dissociation or dimerization.', 0),

  -- Mathematics (7)
  ('20000001-0001-4000-8000-000000000013', 'Mathematics', 'math', 'Definite Integration',
   'Transform an analytically intractable definite integral using reflection or periodic symmetry plus differentiation with respect to an auxiliary parameter, then bound or invert the resulting monotone relation.', 0),
  ('20000001-0001-4000-8000-000000000014', 'Mathematics', 'math', 'Application of Derivatives',
   'Construct an auxiliary differentiable function tailored to a root-existence or inequality constraint, apply Rolle''s or Lagrange''s Mean Value Theorem across subintervals, and classify extremal values.', 0),
  ('20000001-0001-4000-8000-000000000015', 'Mathematics', 'math', 'Matrices and Determinants',
   'Reduce high matrix powers or parametrized linear system solvability using the Cayley-Hamilton characteristic polynomial and adjoint determinant identities rather than brute-force elementwise expansion.', 0),
  ('20000001-0001-4000-8000-000000000016', 'Mathematics', 'math', 'Complex Numbers',
   'Translate modulus-argument algebraic constraints into Euclidean locus intersections (circles, perpendicular bisectors, rays) and optimize geometric distances via rotation or triangle inequality saturation.', 0),
  ('20000001-0001-4000-8000-000000000017', 'Mathematics', 'math', 'Conic Sections',
   'Eliminate chord or normal parameters between two intersecting conic families via Vieta''s root relations and reflection/orthogonality invariants to extract an invariant locus or area extremum.', 0),
  ('20000001-0001-4000-8000-000000000018', 'Mathematics', 'math', 'Probability',
   'Decompose a multi-stage random experiment via total probability conditioning over disjoint latent states, apply Bayes inversion to posterior observations, and solve first-step recurrence expectations.', 0),
  ('20000001-0001-4000-8000-000000000019', 'Mathematics', 'math', 'Vectors',
   'Resolve an unknown 3D vector or geometric distance along a non-coplanar basis and its reciprocal triad using scalar and vector triple product projections onto constraining planes.', 0),

  -- Organic Chemistry (4)
  ('20000001-0001-4000-8000-000000000020', 'Chemistry', 'organic_chem', 'Aldehydes, Ketones and Carboxylic Acids',
   'Sequence chemoselective carbonyl protection/reduction with intramolecular aldol or Cannizzaro carbon-carbon bond formation under kinetic vs thermodynamic control, tracking stereogenic centers across each step.', 0),
  ('20000001-0001-4000-8000-000000000021', 'Chemistry', 'organic_chem', 'Haloalkanes and Haloarenes',
   'Test competing substitution vs elimination pathways where anti-periplanar geometry or neighboring group / carbocation rearrangement alters regio- and stereochemical outcome (inversion, retention, or racemization).', 0),
  ('20000001-0001-4000-8000-000000000022', 'Chemistry', 'organic_chem', 'Hydrocarbons',
   'Infer an unknown polyfunctional unsaturated precursor backward from oxidative cleavage fragments (ozonolysis and periodate oxidation) paired with stereospecific syn/anti addition product diastereomers.', 0),
  ('20000001-0001-4000-8000-000000000023', 'Chemistry', 'organic_chem', 'Aromatic Compounds',
   'Navigate competing substituent directing effects through reversible blocking, diazonium functional-group interconversion, and Lewis-acid acylations where substituent deactivation swaps dominant ring site.', 0),

  -- Inorganic Chemistry (4)
  ('20000001-0001-4000-8000-000000000024', 'Chemistry', 'inorganic_chem', 'Coordination Compounds',
   'Cross-correlate ligand field strength, d-electron spin pairing, stereochemical isomer enumeration (geometrical + optical), and spin-only magnetic moment across neutral and charged complex series.', 0),
  ('20000001-0001-4000-8000-000000000025', 'Chemistry', 'inorganic_chem', 'p-Block Elements (Groups 15-18)',
   'Synthesize structural bond-order, lone-pair geometry, disproportionation, and controlled hydrolysis products across Group 15-18 hydrides, halides, and oxoacid families.', 0),
  ('20000001-0001-4000-8000-000000000028', 'Chemistry', 'inorganic_chem', 'p-Block Elements (Groups 13-14)',
   'Correlate boron/aluminium back-bonding Lewis acidity, three-center two-electron bridging geometry, and inert-pair Group 13-14 oxidation stability across halides, hydrides, and silicates.', 0),
  ('20000001-0001-4000-8000-000000000026', 'Chemistry', 'inorganic_chem', 'd and f Block Elements',
   'Diagnose pH-dependent oxyanion interconversion, aqueous disproportionation feasibility from reduction potentials, and anomalous oxidation state stability driven by d-orbital/lanthanoid contraction.', 0),
  ('20000001-0001-4000-8000-000000000027', 'Chemistry', 'inorganic_chem', 'Qualitative Salt Analysis',
   'Identify unknown mixed cations and anions by tracing sequential group-reagent precipitates, amphoteric hydroxide re-dissolution, and characteristic confirmatory complex colors.', 0)
ON CONFLICT (id) DO NOTHING;
