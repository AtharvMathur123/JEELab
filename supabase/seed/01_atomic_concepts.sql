-- Phase 1, Task 1.8: Syllabus-Locked Atomic Concepts Seed (JEE Advanced 2026 Official Syllabus)
-- Strictly excludes deleted/out-of-syllabus topics (e.g., transistors, PDEs, elliptic integrals).

INSERT INTO public.atomic_concepts (
  id, sub_branch, chapter, concept_name, concept_category, syllabus_year, is_active
) VALUES
  -- =========================================================================
  -- PHYSICS: Laws (35)
  -- =========================================================================
  ('10000001-0001-4000-8000-000000000001', 'physics', 'Laws of Motion', 'Newton''s Second Law in Non-Inertial Frames (Pseudo Force)', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000002', 'physics', 'Work, Power and Energy', 'Work-Energy Theorem with Variable Non-Conservative Forces', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000003', 'physics', 'Center of Mass and Collisions', 'Conservation of Linear Momentum and Coefficient of Restitution', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000004', 'physics', 'Rotational Motion', 'Conservation of Angular Momentum About an Instantaneous Axis', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000005', 'physics', 'Rotational Motion', 'Parallel and Perpendicular Axes Theorems for Rigid Bodies', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000006', 'physics', 'Rotational Motion', 'Pure Rolling Without Slipping Kinematic Constraint', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000007', 'physics', 'Gravitation', 'Kepler''s Laws and Effective Potential in Central Force Motion', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000008', 'physics', 'Gravitation', 'Gravitational Self-Energy and Shell Theorem', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000009', 'physics', 'Fluid Mechanics', 'Continuity Equation and Bernoulli''s Theorem Along a Streamline', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000010', 'physics', 'Fluid Mechanics', 'Archimedes Buoyancy and Accelerated Fluid Pressure Gradient', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000011', 'physics', 'Properties of Matter', 'Stokes'' Law and Viscous Terminal Velocity', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000012', 'physics', 'Properties of Matter', 'Young-Laplace Excess Pressure and Capillary Equilibrium', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000013', 'physics', 'Properties of Matter', 'Hooke''s Law, Young''s Modulus, and Elastic Strain Energy Density', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000014', 'physics', 'Simple Harmonic Motion', 'Linear Restoring Torque/Force SHM Angular Frequency', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000015', 'physics', 'Waves and Sound', 'Standing Wave Harmonics and Doppler Frequency Shift', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000016', 'physics', 'Thermal Physics', 'Fourier Heat Conduction and Stefan-Boltzmann Radiation Law', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000017', 'physics', 'Thermodynamics', 'First Law of Thermodynamics and Polytropic Molar Heat Capacity', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000018', 'physics', 'Thermodynamics', 'Carnot Reversible Cycle Efficiency and Entropy Balance', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000019', 'physics', 'Electrostatics', 'Gauss''s Law for Symmetric Charge Distributions', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000020', 'physics', 'Electrostatics', 'Electrostatic Uniqueness and Induced Charge Method of Images', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000021', 'physics', 'Capacitors', 'Dielectric Polarization and Force on Inserted Dielectric Slab', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000022', 'physics', 'Current Electricity', 'Kirchhoff''s Laws and RC Transient Charge-Energy Partition', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000023', 'physics', 'Magnetism', 'Biot-Savart Law for Steady Filamentary Currents', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000024', 'physics', 'Magnetism', 'Ampere''s Circuital Law and Magnetic Dipole Torque', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000025', 'physics', 'Magnetism', 'Lorentz Force Helical/Cycloidal Trajectory Conservation', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000026', 'physics', 'Electromagnetic Induction', 'Faraday''s Law, Lenz''s Law, and Non-Conservative Induced Electric Field', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000027', 'physics', 'Electromagnetic Induction', 'Motional EMF and Electromagnetic Damping Impulse', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000028', 'physics', 'Electromagnetic Induction', 'Mutual Inductance Reciprocity and RL Transient Energy Storage', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000029', 'physics', 'Alternating Current', 'Series LCR Phasor Impedance, Quality Factor, and Power Factor', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000030', 'physics', 'Ray Optics', 'Snell''s Law, Total Internal Reflection, and Fermat Optical Path', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000031', 'physics', 'Ray Optics', 'Refraction at Spherical Surfaces and Lens Maker''s Formula', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000032', 'physics', 'Wave Optics', 'Young''s Double-Slit Interference and Optical Path Difference', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000033', 'physics', 'Wave Optics', 'Single-Slit Fraunhofer Diffraction and Malus''s Polarization Law', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000034', 'physics', 'Modern Physics', 'Einstein Photoelectric Equation and Photon Radiation Pressure', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000035', 'physics', 'Modern Physics', 'Bohr Quantization, X-Ray Moseley Law, and Nuclear Decay Q-Value', 'law', 2026, true),

  -- =========================================================================
  -- PHYSICS: Apparatus & Systems (20)
  -- =========================================================================
  ('10000001-0001-4000-8000-000000000036', 'physics', 'Rotational Motion', 'Solid Cylinder Rolling on a Free-Moving Inclined Wedge', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000037', 'physics', 'Laws of Motion', 'Atwood Machine with Massive Grooved Pulley and Frictionless Belt', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000038', 'physics', 'Simple Harmonic Motion', 'Spring-Mass Oscillator Coupled to Pivoted Uniform Rod', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000039', 'physics', 'Fluid Mechanics', 'Rotating Cylindrical Tank with Small Side Orifice', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000040', 'physics', 'Properties of Matter', 'U-Tube Manometer Containing Two Immiscible Liquids in Vertical Acceleration', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000041', 'physics', 'Properties of Matter', 'Coaxial Vertical Capillary Tube Partially Immersed in Wetting Fluid', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000042', 'physics', 'Waves and Sound', 'Resonance Air Column Tube with Moving Acoustic Source', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000043', 'physics', 'Thermodynamics', 'Insulated Cylinder Divided by Diathermal Frictionless Piston', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000044', 'physics', 'Electrostatics', 'Concentric Conducting Spherical Shells with Grounding Switch', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000045', 'physics', 'Electrostatics', 'Non-Conducting Charged Sphere with Off-Center Spherical Cavity', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000046', 'physics', 'Capacitors', 'Parallel-Plate Capacitor Connected to Spring and Dielectric Slab', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000047', 'physics', 'Current Electricity', 'Multi-Loop RC Circuit with Two-Way Switching Network', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000048', 'physics', 'Current Electricity', 'Post Office / Meter Bridge with Non-Uniform Wire Temperature Gradient', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000049', 'physics', 'Magnetism', 'Region of Crossed Uniform Electric and Magnetic Fields', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000050', 'physics', 'Electromagnetic Induction', 'Conducting Bar Sliding Down Inclined Rails Loaded with Capacitor', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000051', 'physics', 'Electromagnetic Induction', 'Coaxial Long Solenoid Surrounding Variable-Radius Conducting Ring', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000052', 'physics', 'Ray Optics', 'Silvered Plano-Convex Lens Immersed Partially in Liquid Medium', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000053', 'physics', 'Ray Optics', 'Equilateral Glass Prism with Continuously Varying Refractive Index', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000054', 'physics', 'Wave Optics', 'Young''s Double-Slit Apparatus with Tilted Incident Wavefront and Thin Film', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000055', 'physics', 'Modern Physics', 'Vacuum Photoelectric Cell Paired with Monochromatic Recoiling Emitter', 'apparatus', 2026, true),

  -- =========================================================================
  -- PHYSICAL CHEMISTRY: Laws (23)
  -- =========================================================================
  ('10000001-0001-4000-8000-000000000056', 'physical_chem', 'Atomic Structure', 'de Broglie Wavelength, Heisenberg Uncertainty, and Radial Node Counting', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000057', 'physical_chem', 'Gaseous State', 'Maxwell-Boltzmann Speed Distribution and Collision Frequency', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000058', 'physical_chem', 'Gaseous State', 'van der Waals Compressibility Factor and Boyle Temperature', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000059', 'physical_chem', 'Chemical Thermodynamics', 'Hess''s Law and Kirchhoff''s Enthalpy Temperature Dependence', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000060', 'physical_chem', 'Chemical Thermodynamics', 'Reversible vs Irreversible Adiabatic Expansion Work and Entropy Change', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000061', 'physical_chem', 'Chemical Thermodynamics', 'Gibbs-Helmholtz Relation and van ''t Hoff Isochore', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000062', 'physical_chem', 'Chemical Equilibrium', 'Degree of Dissociation via Kp, Kc, and Total Pressure Shift', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000063', 'physical_chem', 'Chemical Equilibrium', 'Le Chatelier Response to Inert Gas Addition at Constant P vs V', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000064', 'physical_chem', 'Ionic Equilibrium', 'Polyprotic Acid Speciation and Charge Balance Exact pH', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000065', 'physical_chem', 'Ionic Equilibrium', 'Henderson-Hasselbalch Buffer Capacity and Equivalence Point Hydrolysis', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000066', 'physical_chem', 'Ionic Equilibrium', 'Simultaneous Solubility Product Equilibria with Complexation or pH Control', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000067', 'physical_chem', 'Solutions', 'Raoult''s Law for Binary Volatile Solutions and Azeotropic Composition', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000068', 'physical_chem', 'Solutions', 'Colligative Properties Coupled with van ''t Hoff Dissociation/Association', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000069', 'physical_chem', 'Electrochemistry', 'Nernst Equation Coupled with Solubility Product or Buffer pH', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000070', 'physical_chem', 'Electrochemistry', 'Gibbs Energy Additivity for Half-Cell Reduction Potentials (Latimer)', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000071', 'physical_chem', 'Electrochemistry', 'Kohlrausch''s Law of Independent Ionic Migration and Molar Conductance', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000072', 'physical_chem', 'Electrochemistry', 'Faraday''s Laws of Electrolysis with Simultaneous Gas Evolution', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000073', 'physical_chem', 'Chemical Kinetics', 'Parallel and Sequential First-Order Integrated Rate Equations', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000074', 'physical_chem', 'Chemical Kinetics', 'Steady-State Approximation for Reversible Pre-Equilibrium Mechanisms', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000075', 'physical_chem', 'Chemical Kinetics', 'Arrhenius Activation Energy and Optical Rotation / Titre Kinetics', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000076', 'physical_chem', 'Solid State', 'Bragg''s Law of X-Ray Diffraction and Unit Cell Density Calculation', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000077', 'physical_chem', 'Solid State', 'Octahedral/Tetrahedral Void Radius Ratio and Schottky/Frenkel Defect Stoichiometry', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000078', 'physical_chem', 'Atomic Structure', 'Hydrogenic Radial/Angular Nodes and Rydberg Electronic Transitions', 'law', 2026, true),

  -- =========================================================================
  -- PHYSICAL CHEMISTRY: Systems & Apparatus (10)
  -- =========================================================================
  ('10000001-0001-4000-8000-000000000079', 'physical_chem', 'Chemical Thermodynamics', 'Rigid Adiabatic Bomb Calorimeter with Gas-Phase Combustion Reaction', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000080', 'physical_chem', 'Chemical Equilibrium', 'Two Connected Rigid Vessels Separated by Stopcock at Different Temperatures', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000081', 'physical_chem', 'Ionic Equilibrium', 'Conductometric and Potentiometric Weak Polyprotic Acid Titration Cell', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000082', 'physical_chem', 'Ionic Equilibrium', 'Saturated Sparingly Soluble Metal Sulfide Suspension Under Controlled H2S Pressure', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000083', 'physical_chem', 'Solutions', 'Binary Liquid-Vapor Equilibrium Manometer with Partial Condensation', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000084', 'physical_chem', 'Solutions', 'U-Tube Osmometer Separating Associating Solute and Pure Solvent', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000085', 'physical_chem', 'Electrochemistry', 'Hydrogen-Silver Chloride Concentration Cell with Buffered Anode Compartment', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000086', 'physical_chem', 'Electrochemistry', 'Aqueous Electrolysis Cell with Inert Platinum Electrodes and Gas Collector', 'apparatus', 2026, true),
  ('10000001-0001-4000-8000-000000000087', 'physical_chem', 'Chemical Kinetics', 'Isothermal Constant-Volume Gas Reactor Monitored by Total Pressure', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000088', 'physical_chem', 'Solid State', 'Non-Stoichiometric Transition Metal Oxide Spinel Crystal Lattice', 'system', 2026, true),

  -- =========================================================================
  -- MATHEMATICS: Theorems & Identities (24)
  -- =========================================================================
  ('10000001-0001-4000-8000-000000000089', 'math', 'Quadratic Equations', 'Vieta''s Symmetric Root Relations and Location of Roots on Intervals', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000090', 'math', 'Sequences and Series', 'Weighted AM-GM-HM and Cauchy-Schwarz Inequalities', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000091', 'math', 'Sequences and Series', 'Telescoping Difference Method and Arithmetico-Geometric Summation', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000092', 'math', 'Permutations and Combinations', 'Principle of Inclusion-Exclusion and Derangement Recurrence', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000093', 'math', 'Binomial Theorem', 'Vandermonde Binomial Convolution and Differential Operator Summation', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000094', 'math', 'Complex Numbers', 'De Moivre''s Theorem, nth Roots of Unity, and Coni Rotation Formula', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000095', 'math', 'Complex Numbers', 'Generalized Triangle Inequality and Apollonius Circle Criterion', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000096', 'math', 'Matrices and Determinants', 'Cayley-Hamilton Characteristic Polynomial Annihilation', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000097', 'math', 'Matrices and Determinants', 'Adjoint Determinant Identity and Non-Trivial Homogeneous System Rank', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000098', 'math', 'Probability', 'Bayes'' Theorem and Total Probability Partitioning', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000099', 'math', 'Trigonometry', 'Telescoping Trigonometric Product/Sum and Inverse Trig Principal Range Identities', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000100', 'math', 'Coordinate Geometry', 'Radical Axis Coaxial Family and Orthogonal Circle Condition', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000101', 'math', 'Conic Sections', 'Optical Reflection Property and Orthogonal Tangent Director Circle', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000102', 'math', 'Conic Sections', 'Parametric Chord of Contact and Conormal Point Cubic Relations', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000103', 'math', 'Functions', 'Functional Equation Substitution and Bijectivity Countability', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000104', 'math', 'Limits, Continuity and Differentiability', 'Squeeze Theorem, Series Expansion Limits, and Non-Differentiable Corner Analysis', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000105', 'math', 'Application of Derivatives', 'Rolle''s Theorem and Lagrange''s Mean Value Theorem Auxiliary Function', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000106', 'math', 'Application of Derivatives', 'Monotonicity, Global Extrema on Closed Intervals, and Convexity (Jensen)', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000107', 'math', 'Definite Integration', 'Newton-Leibniz Differentiation Under Variable Integral Limits', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000108', 'math', 'Definite Integration', 'King''s Reflection Property, Periodicity, and Riemann Sum Limit', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000109', 'math', 'Definite Integration', 'Integral Inequality Bounds via Monotonicity and Cauchy-Schwarz', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000110', 'math', 'Differential Equations', 'First-Order Linear Integrating Factor and Exact Differential Reduction', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000111', 'math', 'Vectors', 'Vector Triple Product Expansion and Reciprocal Vector Basis', 'identity', 2026, true),
  ('10000001-0001-4000-8000-000000000112', 'math', '3D Geometry', 'Shortest Distance Between Skew Lines and Family of Planes', 'theorem', 2026, true),

  -- =========================================================================
  -- MATHEMATICS: Math Objects (10)
  -- =========================================================================
  ('10000001-0001-4000-8000-000000000113', 'math', 'Matrices and Determinants', '3x3 Skew-Symmetric or Orthogonal Real Matrix with Parameterized Trace', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000114', 'math', 'Complex Numbers', 'Argand Plane Locus Bounded by Concentric Modulus Circles and Rays', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000115', 'math', 'Quadratic Equations', 'Monic Real Polynomial with Integer Coefficients and Interval-Constrained Roots', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000116', 'math', 'Conic Sections', 'Confocal Ellipse-Hyperbola Orthogonal Intersection Pair', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000117', 'math', 'Coordinate Geometry', 'Coaxial Circle Pencil Passing Through Two Fixed Lattice Points', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000118', 'math', 'Functions', 'Piecewise Twice-Differentiable Function Satisfying Symmetric Functional Relation', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000119', 'math', 'Differential Equations', 'Integral Curve Family Orthogonal to Given One-Parameter Curve Pencil', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000120', 'math', 'Probability', 'Discrete Sequential Transition Process over Finite Sample Space', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000121', 'math', 'Vectors', 'Non-Coplanar Unit Vector Triad Spanning Tetrahedron in R3', 'math_object', 2026, true),
  ('10000001-0001-4000-8000-000000000122', 'math', '3D Geometry', 'Pair of Non-Intersecting Skew Lines with Variable Normal Plane', 'math_object', 2026, true),

  -- =========================================================================
  -- ORGANIC CHEMISTRY: Scaffolds (12)
  -- =========================================================================
  ('10000001-0001-4000-8000-000000000123', 'organic_chem', 'Haloalkanes and Haloarenes', 'Optically Active Secondary Alkyl Halide Adjacent to Quaternary Center', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000124', 'organic_chem', 'Alcohols, Phenols and Ethers', 'Stereodefined Cyclic Vicinal Diol Bearing Methyl Substituent', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000125', 'organic_chem', 'Hydrocarbons', 'Unsymmetrical Conjugated Diene or Disubstituted Cyclohexene Ring', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000126', 'organic_chem', 'Hydrocarbons', 'Terminal Alkyne Tethered to Primary Alcohol or Ester Moiety', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000127', 'organic_chem', 'Aromatic Compounds', 'Disubstituted Benzene Ring with Competing Ortho/Para and Meta Directors', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000128', 'organic_chem', 'Aldehydes, Ketones and Carboxylic Acids', 'Cyclic Alpha,Beta-Unsaturated Enone with Exocyclic Methyl Group', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000129', 'organic_chem', 'Aldehydes, Ketones and Carboxylic Acids', 'Acyclic Beta-Keto Ester Active Methylene Scaffold', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000130', 'organic_chem', 'Aldehydes, Ketones and Carboxylic Acids', 'Non-Enolizable Aromatic Aldehyde Paired with Aliphatic Ketone', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000131', 'organic_chem', 'Amines', 'Para-Substituted Aniline Protected as Acetanilide Derivative', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000132', 'organic_chem', 'Carboxylic Acid Derivatives', 'Unsymmetrical Cyclic Anhydride or Gamma-Hydroxy Acid Lactone Precursor', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000133', 'organic_chem', 'Biomolecules', 'Aldohexose Reducing Sugar in Pyranose Hemiacetal Form', 'scaffold', 2026, true),
  ('10000001-0001-4000-8000-000000000134', 'organic_chem', 'Biomolecules', 'Dipeptide Bearing Acidic and Basic Amino Acid Side Chains', 'scaffold', 2026, true),

  -- =========================================================================
  -- ORGANIC CHEMISTRY: Reagents & Reaction Steps (20)
  -- =========================================================================
  ('10000001-0001-4000-8000-000000000135', 'organic_chem', 'Haloalkanes and Haloarenes', 'Alcoholic KOH with Heat (Anti-Periplanar E2 Elimination)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000136', 'organic_chem', 'Haloalkanes and Haloarenes', 'NaI in Dry Acetone (Finkelstein SN2 Stereoinversion)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000137', 'organic_chem', 'Haloalkanes and Haloarenes', 'Polar Protic Solvolysis with 1,2-Alkyl/Hydride Shift (SN1)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000138', 'organic_chem', 'Hydrocarbons', 'BH3.THF followed by H2O2 / OH- (Syn Anti-Markovnikov Hydration)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000139', 'organic_chem', 'Hydrocarbons', 'O3 followed by Zn / H2O (Reductive Ozonolysis Cleavage)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000140', 'organic_chem', 'Hydrocarbons', 'Cold Dilute Alkaline KMnO4 or OsO4 / NaHSO3 (Syn Dihydroxylation)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000141', 'organic_chem', 'Alcohols, Phenols and Ethers', 'HIO4 Periodic Acid Oxidative Cleavage of Vicinal Diols', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000142', 'organic_chem', 'Alcohols, Phenols and Ethers', 'SOCl2 in Pyridine (SN2 Inversion Chlorination)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000143', 'organic_chem', 'Alcohols, Phenols and Ethers', 'PCC in Anhydrous CH2Cl2 (Controlled Oxidation to Carbonyl)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000144', 'organic_chem', 'Alcohols, Phenols and Ethers', 'CHCl3 / Aqueous KOH followed by H3O+ (Reimer-Tiemann Ortho Formylation)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000145', 'organic_chem', 'Aromatic Compounds', 'Br2 / FeBr3 (Electrophilic Aromatic Bromination)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000146', 'organic_chem', 'Aromatic Compounds', 'AlCl3 / RCOCl followed by Zn-Hg / Conc. HCl (Friedel-Crafts + Clemmensen)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000147', 'organic_chem', 'Aldehydes, Ketones and Carboxylic Acids', 'Dilute NaOH with Heat (Intramolecular or Crossed Aldol Condensation)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000148', 'organic_chem', 'Aldehydes, Ketones and Carboxylic Acids', 'Concentrated NaOH (Cannizzaro Disproportionation)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000149', 'organic_chem', 'Aldehydes, Ketones and Carboxylic Acids', 'NaBH4 in Ethanol (Chemoselective Aldehyde/Ketone Reduction)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000150', 'organic_chem', 'Aldehydes, Ketones and Carboxylic Acids', 'LiAlH4 in Dry Ether followed by H3O+ (Exhaustive Ester/Amide Reduction)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000151', 'organic_chem', 'Aldehydes, Ketones and Carboxylic Acids', 'RMgX in Dry Ether followed by H3O+ (Grignard Nucleophilic Addition)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000152', 'organic_chem', 'Aldehydes, Ketones and Carboxylic Acids', 'Br2 / Red Phosphorus followed by H2O (Hell-Volhard-Zelinsky Alpha-Bromination)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000153', 'organic_chem', 'Amines', 'NaNO2 / HCl at 0-5 C followed by CuCN or H3PO2 (Sandmeyer / Deamination)', 'reagent', 2026, true),
  ('10000001-0001-4000-8000-000000000154', 'organic_chem', 'Amines', 'Br2 / Aqueous KOH (Hofmann Bromamide Rearrangement with Retention)', 'reagent', 2026, true),

  -- =========================================================================
  -- INORGANIC CHEMISTRY: Laws/Theorems & Systems (18)
  -- =========================================================================
  ('10000001-0001-4000-8000-000000000155', 'inorganic_chem', 'Chemical Bonding & Molecular Structure', 'VSEPR Lone-Pair Bond-Pair Repulsion and Bent''s Rule Electronegativity', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000156', 'inorganic_chem', 'Chemical Bonding & Molecular Structure', 'Molecular Orbital Theory s-p Mixing, Bond Order, and Paramagnetism', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000157', 'inorganic_chem', 'Chemical Bonding & Molecular Structure', 'Fajans'' Polarizing Power Rules and Thermal Stability of Oxyanions', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000158', 'inorganic_chem', 'Chemical Bonding & Molecular Structure', 'Drago''s Rule and Non-Hybridized Pure p-Orbital Bonding', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000159', 'inorganic_chem', 'p-Block Elements', 'Inert Pair Effect Governing Heavy Group 13-15 Oxidation States', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000160', 'inorganic_chem', 'p-Block Elements', 'Three-Center Two-Electron Banana Bonding and Lewis Acid Strength Order', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000161', 'inorganic_chem', 'p-Block Elements', 'Back-Bonding pi-Acceptor Effects in Boron Trihalides and Silicates', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000162', 'inorganic_chem', 'Coordination Compounds', 'Crystal Field Splitting (Delta_o vs Pairing Energy) and Spectrochemical Series', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000163', 'inorganic_chem', 'Coordination Compounds', 'Spin-Only Magnetic Moment and Synergic Metal-Carbonyl pi-Backbonding', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000164', 'inorganic_chem', 'Coordination Compounds', 'Geometrical and Optical Stereoisomer Counting in Octahedral Complexes', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000165', 'inorganic_chem', 'd and f Block Elements', 'Lanthanoid Contraction and Anomalous 3d/4d/5d Ionization Enthalpies', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000166', 'inorganic_chem', 'Qualitative Salt Analysis', 'Selective Sulfide Precipitation via Group Reagent pH Control', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000167', 'inorganic_chem', 'Coordination Compounds', 'Octahedral First-Row Transition Complex with Ambidentate or Bidentate Ligands', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000168', 'inorganic_chem', 'Coordination Compounds', 'Square Planar d8 Coordination Complex Showing Geometrical Isomerism', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000169', 'inorganic_chem', 'p-Block Elements', 'Oxoacid Series of Phosphorus, Sulfur, and Chlorine', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000170', 'inorganic_chem', 'p-Block Elements', 'Xenon Fluorides and Oxyfluorides Undergoing Controlled Hydrolysis', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000171', 'inorganic_chem', 'd and f Block Elements', 'Chromate-Dichromate and Permanganate Redox-pH Equilibrium System', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000172', 'inorganic_chem', 'Qualitative Salt Analysis', 'Mixed Aqueous Cation/Anion Salt Mixture Tested with NH4OH, K4[Fe(CN)6], and H2S', 'system', 2026, true)
ON CONFLICT (id) DO NOTHING;
