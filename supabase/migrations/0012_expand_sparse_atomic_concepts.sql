-- Migration 0012: Expand 48 sparse (< 5 concepts) JEE Advanced chapters to 5 active concepts each.
-- Preserves the 16 chapters already at >= 5 concepts, matches valid concept_category values
-- and syllabus_year = 2026, excludes deleted/undergraduate topics, and uses deterministic UUIDs
-- with ON CONFLICT (id) DO NOTHING matching atomic_concepts_pkey.

INSERT INTO public.atomic_concepts (
  id, sub_branch, chapter, concept_name, concept_category, syllabus_year, is_active
) VALUES
  -- =========================================================================
  -- PHYSICS (18 chapters, +45 -> all reach 5 active concepts)
  -- =========================================================================
  -- Alternating Current (1 -> 5; existing: 1 law)
  ('10000001-0001-4000-8000-000000000216', 'physics', 'Alternating Current', 'Mutual Coupling and Reflected Impedance in Loaded Iron-Core Transformer', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000217', 'physics', 'Alternating Current', 'Wattless Current, Average Choke-Coil Power, and Parallel LCR Anti-Resonance', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000218', 'physics', 'Alternating Current', 'Series-Parallel Mixed RLC Network Driven Across Tunable Variable-Frequency AC Source', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000219', 'physics', 'Alternating Current', 'Step-Up Transformer Supplying Coupled Resistive and Inductive Load Bank', 'system', 2026, true),

  -- Center of Mass and Collisions (1 -> 5; existing: 1 law)
  ('10000001-0001-4000-8000-000000000220', 'physics', 'Center of Mass and Collisions', 'Center-of-Mass Frame Reduced-Mass Kinetic Energy Partition in Elastic Collisions', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000221', 'physics', 'Center of Mass and Collisions', 'Variable-Mass Momentum Flux (Rocket Propulsion Exhaust and Falling Chain Thrust)', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000222', 'physics', 'Center of Mass and Collisions', 'Two-Dimensional Oblique Elastic Impact Between Smooth Spheres on Frictionless Wedge', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000223', 'physics', 'Center of Mass and Collisions', 'Two-Block Spring System Sliding Over Curved Smooth Track Attached to Free Cart', 'system', 2026, true),

  -- Thermal Physics (1 -> 5; existing: 1 law)
  ('10000001-0001-4000-8000-000000000224', 'physics', 'Thermal Physics', 'Newton''s Law of Cooling, Wien''s Displacement Peak, and Radiative Equilibrium Balance', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000225', 'physics', 'Thermal Physics', 'Calorimetric Latent Heat Phase-Change Mixing and Anomalous Thermal Stress Expansion', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000226', 'physics', 'Thermal Physics', 'Composite Cylindrical Shell Concentric Heat Exchanger Bridging Two Phase-Changing Baths', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000227', 'physics', 'Thermal Physics', 'Bimetallic Strip Cantilever and Radiating Blackbody Spherical Cavity Cooldown Chamber', 'system', 2026, true),

  -- Work, Power and Energy (1 -> 5; existing: 1 law)
  ('10000001-0001-4000-8000-000000000228', 'physics', 'Work, Power and Energy', 'Potential Energy Well Equilibrium Stability and Turning-Point Speed Bounds', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000229', 'physics', 'Work, Power and Energy', 'Vertical Circular Motion String-Slack / Normal-Loss Criterion and Instantaneous Power Balance', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000230', 'physics', 'Work, Power and Energy', 'Heavy Uniform Flexible Chain Sliding Off Smooth Curved Hemisphere Edge', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000231', 'physics', 'Work, Power and Energy', 'Bead Sliding Along Smooth Vertical Circular Wire Hoop Attached to Nonlinear Spring', 'system', 2026, true),

  -- Capacitors (2 -> 5; existing: 1 law, 1 apparatus)
  ('10000001-0001-4000-8000-000000000232', 'physics', 'Capacitors', 'Electrostatic Charge Redistribution, Battery Work Done, and Heat Loss Across Switched Capacitors', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000233', 'physics', 'Capacitors', 'Electrostatic Attraction Pressure Between Plates and Multi-Dielectric Series-Parallel Equivalence', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000234', 'physics', 'Capacitors', 'Symmetric Bridge and Infinite Ladder Capacitor Network With Variable EMF Switches', 'system', 2026, true),

  -- Gravitation (2 -> 5; existing: 1 law, 1 theorem)
  ('10000001-0001-4000-8000-000000000235', 'physics', 'Gravitation', 'Orbital Escape Speed, Elliptical Transfer Turning Points, and Conservation of Areal Velocity', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000236', 'physics', 'Gravitation', 'Binary Star System Orbiting Common Barycenter With Radial Chord Tunnel', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000237', 'physics', 'Gravitation', 'Massive Uniform Sphere Containing Off-Center Spherical Vacuum Cavity', 'system', 2026, true),

  -- Laws of Motion (2 -> 5; existing: 1 law, 1 apparatus)
  ('10000001-0001-4000-8000-000000000238', 'physics', 'Laws of Motion', 'Static vs Kinetic Limiting Friction Cone Angle and Self-Locking Wedge Condition', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000239', 'physics', 'Laws of Motion', 'Virtual-Work Pulley String Constraint and Instantaneous Spring-Cut Acceleration Jump', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000240', 'physics', 'Laws of Motion', 'Stacked Rough Blocks Driven on Accelerated Wedge Connected Over Movable Pulleys', 'system', 2026, true),

  -- Simple Harmonic Motion (2 -> 5; existing: 1 law, 1 system)
  ('10000001-0001-4000-8000-000000000241', 'physics', 'Simple Harmonic Motion', 'Superposition of Collinear and Perpendicular Harmonic Oscillations and Phase Envelope', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000242', 'physics', 'Simple Harmonic Motion', 'Small-Amplitude Physical Pendulum Reduced Length and Weak Linear Damping Decay', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000243', 'physics', 'Simple Harmonic Motion', 'Compound Torsional Rod Pendulum Immersed in Buoyant Restoring Fluid Column', 'apparatus', 2026, true),

  -- Waves and Sound (2 -> 5; existing: 1 law, 1 apparatus)
  ('10000001-0001-4000-8000-000000000244', 'physics', 'Waves and Sound', 'Newton-Laplace Adiabatic Sound Speed and Spherical Acoustic Intensity-Decibel Drop', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000245', 'physics', 'Waves and Sound', 'Temporal Beat Superposition and End-Corrected Closed/Open Organ Pipe Harmonics', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000246', 'physics', 'Waves and Sound', 'Composite Junction of Two Taut Wires Supporting Transmitted and Reflected Pulses', 'system', 2026, true),

  -- Current Electricity (3 -> 5; existing: 1 law, 2 apparatus)
  ('10000001-0001-4000-8000-000000000247', 'physics', 'Current Electricity', 'Drude Free-Electron Drift Mobility, Steady Current Continuity, and Resistivity Thermal Slope', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000248', 'physics', 'Current Electricity', 'Maximum Power Transfer Theorem, Wheatstone Bridge Balance, and Ammeter/Voltmeter Shunt Conversion', 'law', 2026, true),

  -- Fluid Mechanics (3 -> 5; existing: 2 law, 1 apparatus)
  ('10000001-0001-4000-8000-000000000249', 'physics', 'Fluid Mechanics', 'Torricelli Efflux Reaction Thrust, Venturi Pressure Drop, and Pascal Hydraulic Force Balance', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000250', 'physics', 'Fluid Mechanics', 'Interconnected Wide-Reservoir Siphon Tube Draining Layered Density Fluids Under Lift', 'system', 2026, true),

  -- Modern Physics (3 -> 5; existing: 2 law, 1 apparatus)
  ('10000001-0001-4000-8000-000000000251', 'physics', 'Modern Physics', 'de Broglie Matter-Wave Diffraction, Radioactive Secular Equilibrium, and Sequential Branching Decay', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000252', 'physics', 'Modern Physics', 'Target Atom Inelastic Knock-On Recoil Tube Coupled With X-Ray Cutoff Spectrometer', 'system', 2026, true),

  -- Thermodynamics (3 -> 5; existing: 2 law, 1 system)
  ('10000001-0001-4000-8000-000000000253', 'physics', 'Thermodynamics', 'Kinetic Theory Equipartition Degrees of Freedom and Adiabatic Reversible Process Scaling', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000254', 'physics', 'Thermodynamics', 'Spring-Loaded Vertical Piston Vessel Coupled to Thermal Reservoir via Conducting Wall', 'apparatus', 2026, true),

  -- Wave Optics (3 -> 5; existing: 2 law, 1 apparatus)
  ('10000001-0001-4000-8000-000000000255', 'physics', 'Wave Optics', 'Thin-Film Interference Phase Shift, Brewster Polarization Angle, and Rayleigh Resolving Limit', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000256', 'physics', 'Wave Optics', 'Lloyd''s Mirror / Biprism Coherent Interference Bench Immersed in Refractive Slab', 'system', 2026, true),

  -- Electrostatics (4 -> 5; existing: 1 law, 1 theorem, 2 system)
  ('10000001-0001-4000-8000-000000000257', 'physics', 'Electrostatics', 'Electric Dipole Non-Uniform Field Force, Torque, and Minimum Potential Equilibrium', 'law', 2026, true),

  -- Magnetism (4 -> 5; existing: 3 law, 1 system)
  ('10000001-0001-4000-8000-000000000258', 'physics', 'Magnetism', 'Coaxial Circular Coil Pair Surrounding Pivoted Rectangular Current Loop Probe', 'apparatus', 2026, true),

  -- Ray Optics (4 -> 5; existing: 2 law, 2 apparatus)
  ('10000001-0001-4000-8000-000000000259', 'physics', 'Ray Optics', 'Dispersion Without Deviation Prism Pair, Minimum Deviation, and Paraxial Mirror-Lens Combination', 'law', 2026, true),

  -- Rotational Motion (4 -> 5; existing: 2 law, 1 theorem, 1 system)
  ('10000001-0001-4000-8000-000000000260', 'physics', 'Rotational Motion', 'Stepped Cylindrical Spool Wound With Taut Inextensible Cord Over Rough Horizontal Plank', 'apparatus', 2026, true),

  -- =========================================================================
  -- MATHEMATICS (17 chapters, +51 -> all reach 5 active concepts)
  -- =========================================================================
  -- Binomial Theorem (1 -> 5; existing: 1 identity)
  ('10000001-0001-4000-8000-000000000261', 'math', 'Binomial Theorem', 'Multinomial Expansion Coefficient Bounds and Maximum Magnitude Binomial Term Condition', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000262', 'math', 'Binomial Theorem', 'Roots-of-Unity Multisection of Binomial Sums and Alternating Harmonic Binomial Identities', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000263', 'math', 'Binomial Theorem', 'Parameterized Degree-n Polynomial Generating Function Matching Binomial Weights', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000264', 'math', 'Binomial Theorem', 'Integer-Power Radical Conjugate Pair Sequence Under Integral-Part Cancellation', 'math_object', 2026, true),

  -- Limits, Continuity and Differentiability (1 -> 5; existing: 1 theorem)
  ('10000001-0001-4000-8000-000000000265', 'math', 'Limits, Continuity and Differentiability', 'Intermediate Value Zero Crossing and Oscillatory Removable Discontinuity Classification', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000266', 'math', 'Limits, Continuity and Differentiability', 'Asymptotic Taylor Expansion Cancellation and One-To-Infinity Exponential Limit Reduction', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000267', 'math', 'Limits, Continuity and Differentiability', 'Piecewise Composite Function Defined via Max/Min and Greatest-Integer Envelope', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000268', 'math', 'Limits, Continuity and Differentiability', 'Recursively Coupled Sequence of Continuous Real Functions on Compact Interval', 'math_object', 2026, true),

  -- Permutations and Combinations (1 -> 5; existing: 1 theorem)
  ('10000001-0001-4000-8000-000000000269', 'math', 'Permutations and Combinations', 'Stars-and-Bars Bounded Integer Partition and Bijective Lattice-Path Reflection Principle', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000270', 'math', 'Permutations and Combinations', 'Onto-Function Surjection Inclusion Formula and Multinomial Fixed-Size Group Distribution', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000271', 'math', 'Permutations and Combinations', 'Fixed-Cardinality Strictly Increasing Tuples Over Cyclic Lattice Coloring Space', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000272', 'math', 'Permutations and Combinations', 'Constrained Non-Adjacent Subset Partition Across Identical and Distinct Bins', 'math_object', 2026, true),

  -- Trigonometry (1 -> 5; existing: 1 identity)
  ('10000001-0001-4000-8000-000000000273', 'math', 'Trigonometry', 'Cauchy-Schwarz and Jensen Extrema of Trigonometric Sums With Branch Counting', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000274', 'math', 'Trigonometry', 'Tangent Half-Angle Rational Parameterization and Multiple-Angle Cosine Recurrence', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000275', 'math', 'Trigonometry', 'Bounded-Interval Trigonometric-Inverse Composition System With Branch Shifts', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000276', 'math', 'Trigonometry', 'Cyclic Product Family of Acute-Angle Tangents and Cotangents Under Linear Angle Sum', 'math_object', 2026, true),

  -- 3D Geometry (2 -> 5; existing: 1 theorem, 1 math_object)
  ('10000001-0001-4000-8000-000000000277', 'math', '3D Geometry', 'Foot of Perpendicular Reflection Image Across Plane and Angle-Bisector Planes', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000278', 'math', '3D Geometry', 'Coplanar Line-Intersection Determinant Criterion and Tetrahedral Altitude Concurrency', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000279', 'math', '3D Geometry', 'One-Parameter Rotating Plane Pencil Intersecting Skew Triangular Prism in R3', 'math_object', 2026, true),

  -- Application of Derivatives (2 -> 5; existing: 2 theorem)
  ('10000001-0001-4000-8000-000000000280', 'math', 'Application of Derivatives', 'Normal Chord Length Extremum, Subtangent-Subnormal Ratio, and Inflection Sign Flip', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000281', 'math', 'Application of Derivatives', 'Cubic/Quartic Polynomial Family With Variable Critical-Point Threshold Parameter', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000282', 'math', 'Application of Derivatives', 'Smooth Parametric Curve Admitting Variable Secant Slope Matching Interior Tangent', 'math_object', 2026, true),

  -- Coordinate Geometry (2 -> 5; existing: 1 theorem, 1 math_object)
  ('10000001-0001-4000-8000-000000000283', 'math', 'Coordinate Geometry', 'Euler Line Centroid-Orthocenter-Circumcenter Ratio and Homogenized Pair of Lines', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000284', 'math', 'Coordinate Geometry', 'Parametric Line-Distance Form Rotation and Radical Center of Three Circles', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000285', 'math', 'Coordinate Geometry', 'Inscribed Polygon Vertex Locus Bounded by Reflected Lines Inside Angular Wedge', 'math_object', 2026, true),

  -- Differential Equations (2 -> 5; existing: 1 theorem, 1 math_object)
  ('10000001-0001-4000-8000-000000000286', 'math', 'Differential Equations', 'Bernoulli Homogeneous Substitution and Initial-Value Uniqueness Envelope', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000287', 'math', 'Differential Equations', 'Polar Subtangent Differential Relation and Clairaut-Type Tangency Envelope Identity', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000288', 'math', 'Differential Equations', 'Family of Smooth Planar Curves Satisfying Coupled Slope and Intercept Area Ratio', 'math_object', 2026, true),

  -- Functions (2 -> 5; existing: 1 theorem, 1 math_object)
  ('10000001-0001-4000-8000-000000000289', 'math', 'Functions', 'Involutive Reflection Symmetry, Fundamental Period LCM, and Strict Inverse Monotonicity', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000290', 'math', 'Functions', 'Pigeonhole Counting Over Finite Co-Domains and Unique Odd/Even Decomposition Identity', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000291', 'math', 'Functions', 'Piecewise Invertible Mapping Coupling Integer Floors and Fractional Remainders', 'math_object', 2026, true),

  -- Probability (2 -> 5; existing: 1 theorem, 1 math_object)
  ('10000001-0001-4000-8000-000000000292', 'math', 'Probability', 'Binomial Independent Trials Expectation Linearity and Variance Additivity Identity', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000293', 'math', 'Probability', 'Conditional Chain Multiplication Rule and First-Step Stopping Recurrence Identity', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000294', 'math', 'Probability', 'Biased-Coin and Urn Replacement State Graph With Absorbing Boundary Target', 'math_object', 2026, true),

  -- Quadratic Equations (2 -> 5; existing: 1 theorem, 1 math_object)
  ('10000001-0001-4000-8000-000000000295', 'math', 'Quadratic Equations', 'Common-Root Resultant Condition and Wavy-Curve Rational Extremal Range Bound', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000296', 'math', 'Quadratic Equations', 'Newton Power-Sum Recurrence on Symmetric Root Expressions and Discriminant Bounds', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000297', 'math', 'Quadratic Equations', 'Coupled Pair of Real Quadratics Sharing Common Complex or Bounded-Interval Root', 'math_object', 2026, true),

  -- Sequences and Series (2 -> 5; existing: 1 theorem, 1 identity)
  ('10000001-0001-4000-8000-000000000298', 'math', 'Sequences and Series', 'Monotone Bounded Sequence Limit Theorem and Harmonic Partial-Sum Comparison Bound', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000299', 'math', 'Sequences and Series', 'Two-Term Linear Recurrence Sequence Weighted by Alternating Geometric Ratio', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000300', 'math', 'Sequences and Series', 'Triangular Array Partial-Fraction Double Sum and Nested Radical Limit Object', 'math_object', 2026, true),

  -- Vectors (2 -> 5; existing: 1 identity, 1 math_object)
  ('10000001-0001-4000-8000-000000000301', 'math', 'Vectors', 'Linear Independence Basis Expansion and Orthogonal Projection Component Theorem', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000302', 'math', 'Vectors', 'Lagrange Vector Four-Product Identity and Scalar Triple Product Box Determinant', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000303', 'math', 'Vectors', 'Constrained Variable Vector Rotating About Fixed Axis Orthogonal to Tetrahedron Faces', 'math_object', 2026, true),

  -- Complex Numbers (3 -> 5; existing: 2 theorem, 1 math_object)
  ('10000001-0001-4000-8000-000000000304', 'math', 'Complex Numbers', 'Unimodular Conjugate Quotient Identity and Argument Rotation Collinearity Condition', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000305', 'math', 'Complex Numbers', 'Regular n-Gon Vertices Inscribed on Shifted Circle Under Complex Reciprocal Inversion', 'math_object', 2026, true),

  -- Conic Sections (3 -> 5; existing: 1 theorem, 1 identity, 1 math_object)
  ('10000001-0001-4000-8000-000000000306', 'math', 'Conic Sections', 'Focal Chord Harmonic Segment Property and Hyperbola Asymptote Parallelogram Constant Area', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000307', 'math', 'Conic Sections', 'Auxiliary Circle Tangent Pair Subtending Fixed Chord Angle on Parametric Conic', 'math_object', 2026, true),

  -- Definite Integration (3 -> 5; existing: 2 theorem, 1 identity)
  ('10000001-0001-4000-8000-000000000308', 'math', 'Definite Integration', 'Symmetric Odd-Even Periodic Integrand Over Variable Shifted Interval', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000309', 'math', 'Definite Integration', 'Inverse Function Reflection Curve Pair Evaluated via Rectangular Sum Identity', 'math_object', 2026, true),

  -- Matrices and Determinants (3 -> 5; existing: 1 theorem, 1 identity, 1 math_object)
  ('10000001-0001-4000-8000-000000000310', 'math', 'Matrices and Determinants', 'Idempotent, Involutory, and Nilpotent Trace Relations With Cramer Linear System Consistency', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000311', 'math', 'Matrices and Determinants', 'Circulant and Symmetric Parameterized 3x3 Real Matrix Generating Linear System Family', 'math_object', 2026, true),

  -- =========================================================================
  -- PHYSICAL CHEMISTRY (7 chapters, +13 -> all reach 5 active concepts)
  -- =========================================================================
  -- Atomic Structure (2 -> 5; existing: 2 law)
  ('10000001-0001-4000-8000-000000000312', 'physical_chem', 'Atomic Structure', 'Pauli Exclusion, Hund''s Spin Multiplicity, and Effective Nuclear Charge Screening', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000313', 'physical_chem', 'Atomic Structure', 'Gas-Discharge Hydrogenic Emission Tube Paired With Monochromatic Photo-Threshold Detector', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000314', 'physical_chem', 'Atomic Structure', 'Single-Electron He+/Li2+ Ion Undergoing Multi-Step Cascading Line Emissions', 'system', 2026, true),

  -- Gaseous State (2 -> 5; existing: 2 law)
  ('10000001-0001-4000-8000-000000000315', 'physical_chem', 'Gaseous State', 'Graham''s Effusion Rate Ratio and Dalton''s Partial Pressure Non-Reactive Mixture Law', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000316', 'physical_chem', 'Gaseous State', 'Two-Bulb Interconnected Real-Gas Chamber With Movable Piston Over Vapour-Saturated Manometer', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000317', 'physical_chem', 'Gaseous State', 'Pin-Hole Effusion Two-Chamber Vessel Releasing Binary Ideal-Gas Mixture Isothermally', 'system', 2026, true),

  -- Chemical Equilibrium (3 -> 5; existing: 2 law, 1 apparatus)
  ('10000001-0001-4000-8000-000000000318', 'physical_chem', 'Chemical Equilibrium', 'Simultaneous Coupled Heterogeneous Equilibrium Dissociation Pressure and Standard Gibbs Change', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000319', 'physical_chem', 'Chemical Equilibrium', 'Solid Ammonium Carbamate Decomposition Chamber Under Controlled External NH3/CO2 Pressure', 'system', 2026, true),

  -- Solid State (3 -> 5; existing: 2 law, 1 system)
  ('10000001-0001-4000-8000-000000000320', 'physical_chem', 'Solid State', 'HCP/FCC Close-Packing Coordinate Geometry, Magnetic Ordering, and Metal-Excess F-Center Vacancies', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000321', 'physical_chem', 'Solid State', 'Monochromatic X-Ray Powder Diffractometer Measuring Cubic Packing Planes in Doped Ionic Crystal', 'apparatus', 2026, true),

  -- Chemical Kinetics (4 -> 5; existing: 3 law, 1 system)
  ('10000001-0001-4000-8000-000000000322', 'physical_chem', 'Chemical Kinetics', 'Polarimetric and Conductometric Batch Reactor Tracking Pseudo-First-Order Ester Hydrolysis', 'apparatus', 2026, true),

  -- Chemical Thermodynamics (4 -> 5; existing: 3 law, 1 apparatus)
  ('10000001-0001-4000-8000-000000000323', 'physical_chem', 'Chemical Thermodynamics', 'Two-Compartment Diathermal Gas Expansion System Coupled to Constant-Pressure Phase Change', 'system', 2026, true),

  -- Solutions (4 -> 5; existing: 2 law, 2 apparatus)
  ('10000001-0001-4000-8000-000000000324', 'physical_chem', 'Solutions', 'Henry''s Law Gas Solubility Coupled With Cryoscopic Freezing-Point Depression and Osmotic Balance', 'law', 2026, true),

  -- =========================================================================
  -- ORGANIC CHEMISTRY (5 chapters, +12 -> balanced scaffolds + reagents)
  -- =========================================================================
  -- Carboxylic Acid Derivatives (1 -> 5; existing: 1 scaffold)
  ('10000001-0001-4000-8000-000000000325', 'organic_chem', 'Carboxylic Acid Derivatives', 'Acyclic Mixed Acid Chloride-Ester Bifunctional Substrate With Chiral Alpha-Carbon', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000326', 'organic_chem', 'Carboxylic Acid Derivatives', 'NH3 with Heat followed by P2O5 (Amide Formation and Dehydration to Nitrile)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000327', 'organic_chem', 'Carboxylic Acid Derivatives', 'DIBAL-H at -78 C followed by H2O (Selective Ester/Nitrile Partial Reduction to Aldehyde)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000328', 'organic_chem', 'Carboxylic Acid Derivatives', 'EtONa / EtOH followed by H3O+ (Claisen / Dieckmann Beta-Keto Ester Cyclization)', 'reagent', 2026, true),

  -- Biomolecules (2 -> 5; existing: 2 scaffold)
  ('10000001-0001-4000-8000-000000000329', 'organic_chem', 'Biomolecules', 'Br2 / H2O vs Conc. HNO3 (Aldose Oxidation to Aldonic Acid vs Optically Inactive Aldaric Diacid)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000330', 'organic_chem', 'Biomolecules', 'Excess PhNHNH2 (Osazone C-2 Epimer Convergence and Kiliani-Fischer Aldose Homologation)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000331', 'organic_chem', 'Biomolecules', 'Isoelectric pH Zwitterion Titration, Ninhydrin Test, and Complete vs Partial Peptide Hydrolysis', 'reagent', 2026, true),

  -- Amines (3 -> 5; existing: 1 scaffold, 2 reagent)
  ('10000001-0001-4000-8000-000000000332', 'organic_chem', 'Amines', 'Optically Active Primary Alkylamine Paired With Tertiary Aryl-Alkyl Amine Mixture', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000333', 'organic_chem', 'Amines', 'PhSO2Cl / Aqueous KOH (Hinsberg Separation) and Excess MeI / Moist Ag2O Heat (Hofmann Elimination)', 'reagent', 2026, true),

  -- Aromatic Compounds (3 -> 5; existing: 1 scaffold, 2 reagent)
  ('10000001-0001-4000-8000-000000000334', 'organic_chem', 'Aromatic Compounds', 'Aryl Halide Bearing Strong Ortho/Para-NO2 Groups for SNAr Addition-Elimination', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000335', 'organic_chem', 'Aromatic Compounds', 'Conc. HNO3 / H2SO4 Nitration followed by Sn / HCl and CrO2Cl2 Etard Oxidation', 'reagent', 2026, true),

  -- Haloalkanes and Haloarenes (4 -> 5; existing: 1 scaffold, 3 reagent)
  ('10000001-0001-4000-8000-000000000336', 'organic_chem', 'Haloalkanes and Haloarenes', 'Allylic/Benzylic Chiral Halide Undergoing Competitive SN1/SN2/E2 Pathways', 'scaffold', 2026, true),

  -- =========================================================================
  -- INORGANIC CHEMISTRY (1 chapter, +1 -> reaches 5 active concepts)
  -- =========================================================================
  -- Chemical Bonding & Molecular Structure (4 -> 5; existing: 4 law)
  ('10000001-0001-4000-8000-000000000337', 'inorganic_chem', 'Chemical Bonding & Molecular Structure', 'Isoelectronic Diatomics, Interhalogen VSEPR Geometries, and Hydrogen-Bonded Oxyanion Series', 'system', 2026, true)
ON CONFLICT (id) DO NOTHING;
