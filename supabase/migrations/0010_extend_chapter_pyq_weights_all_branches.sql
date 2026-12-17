INSERT INTO public.chapter_pyq_weights (sub_branch, chapter, pyq_count, updated_at)
VALUES
  -- Physics (20 chapters, sum = 220)
  ('physics', 'Rotational Motion', 18, now()),
  ('physics', 'Modern Physics', 18, now()),
  ('physics', 'Electrostatics', 16, now()),
  ('physics', 'Magnetism', 15, now()),
  ('physics', 'Ray Optics', 15, now()),
  ('physics', 'Current Electricity', 14, now()),
  ('physics', 'Electromagnetic Induction', 14, now()),
  ('physics', 'Thermodynamics', 14, now()),
  ('physics', 'Wave Optics', 10, now()),
  ('physics', 'Center of Mass and Collisions', 9, now()),
  ('physics', 'Fluid Mechanics', 9, now()),
  ('physics', 'Work, Power and Energy', 9, now()),
  ('physics', 'Capacitors', 8, now()),
  ('physics', 'Laws of Motion', 8, now()),
  ('physics', 'Simple Harmonic Motion', 8, now()),
  ('physics', 'Waves and Sound', 8, now()),
  ('physics', 'Gravitation', 7, now()),
  ('physics', 'Properties of Matter', 7, now()),
  ('physics', 'Thermal Physics', 7, now()),
  ('physics', 'Alternating Current', 6, now()),

  -- Mathematics (17 chapters, sum = 220)
  ('math', 'Definite Integration', 20, now()),
  ('math', 'Application of Derivatives', 18, now()),
  ('math', 'Conic Sections', 18, now()),
  ('math', '3D Geometry', 16, now()),
  ('math', 'Matrices and Determinants', 16, now()),
  ('math', 'Probability', 15, now()),
  ('math', 'Complex Numbers', 14, now()),
  ('math', 'Limits, Continuity and Differentiability', 14, now()),
  ('math', 'Coordinate Geometry', 12, now()),
  ('math', 'Differential Equations', 12, now()),
  ('math', 'Vectors', 12, now()),
  ('math', 'Permutations and Combinations', 11, now()),
  ('math', 'Functions', 10, now()),
  ('math', 'Sequences and Series', 10, now()),
  ('math', 'Quadratic Equations', 8, now()),
  ('math', 'Binomial Theorem', 7, now()),
  ('math', 'Trigonometry', 7, now()),

  -- Physical Chemistry (9 chapters, sum = 180)
  ('physical_chem', 'Chemical Thermodynamics', 26, now()),
  ('physical_chem', 'Electrochemistry', 26, now()),
  ('physical_chem', 'Ionic Equilibrium', 24, now()),
  ('physical_chem', 'Chemical Kinetics', 22, now()),
  ('physical_chem', 'Solutions', 22, now()),
  ('physical_chem', 'Atomic Structure', 16, now()),
  ('physical_chem', 'Solid State', 16, now()),
  ('physical_chem', 'Chemical Equilibrium', 14, now()),
  ('physical_chem', 'Gaseous State', 14, now()),

  -- Organic Chemistry (8 chapters, sum = 180)
  ('organic_chem', 'Aldehydes, Ketones and Carboxylic Acids', 34, now()),
  ('organic_chem', 'Aromatic Compounds', 26, now()),
  ('organic_chem', 'Hydrocarbons', 26, now()),
  ('organic_chem', 'Alcohols, Phenols and Ethers', 24, now()),
  ('organic_chem', 'Haloalkanes and Haloarenes', 22, now()),
  ('organic_chem', 'Amines', 20, now()),
  ('organic_chem', 'Biomolecules', 14, now()),
  ('organic_chem', 'Carboxylic Acid Derivatives', 14, now())
ON CONFLICT (sub_branch, chapter)
DO UPDATE SET
  pyq_count = EXCLUDED.pyq_count,
  updated_at = now();
