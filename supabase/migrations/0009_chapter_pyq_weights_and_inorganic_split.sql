-- Migration 0009: Chapter PYQ Weights & 10-Chapter Inorganic Split (Class 11 vs Class 12 p-Block)

-- 1. Create PYQ chapter weights table for weighted ideation sampling
CREATE TABLE IF NOT EXISTS public.chapter_pyq_weights (
  sub_branch public.sub_branch NOT NULL,
  chapter text NOT NULL,
  pyq_count integer NOT NULL CHECK (pyq_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_branch, chapter)
);

-- Enforce Rule 7 least-privilege RLS policies on chapter_pyq_weights
ALTER TABLE public.chapter_pyq_weights ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.chapter_pyq_weights
FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.chapter_pyq_weights
TO service_role;

GRANT SELECT ON TABLE public.chapter_pyq_weights
TO jeelab_worker;

DROP POLICY IF EXISTS service_role_all_chapter_pyq_weights ON public.chapter_pyq_weights;
CREATE POLICY service_role_all_chapter_pyq_weights
  ON public.chapter_pyq_weights FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS worker_select_chapter_pyq_weights ON public.chapter_pyq_weights;
CREATE POLICY worker_select_chapter_pyq_weights
  ON public.chapter_pyq_weights FOR SELECT TO jeelab_worker USING (true);

-- 2. Remove merged legacy 'p-Block Elements' rows across weights, concepts, and knowledge base
DELETE FROM public.chapter_pyq_weights
WHERE chapter = 'p-Block Elements';

DELETE FROM public.atomic_concepts
WHERE sub_branch = 'inorganic_chem'
  AND chapter = 'p-Block Elements';

DELETE FROM public.inorganic_knowledge_base
WHERE chapter = 'p-Block Elements';

-- Split legacy p-Block blueprint safely without breaking any existing FK references
UPDATE public.pyq_blueprints
SET chapter = 'p-Block Elements (Groups 15-18)'
WHERE sub_branch = 'inorganic_chem'
  AND chapter = 'p-Block Elements';

INSERT INTO public.pyq_blueprints (
  id, subject, sub_branch, chapter, abstract_pattern, usage_count
) VALUES (
  '20000001-0001-4000-8000-000000000028',
  'Chemistry',
  'inorganic_chem',
  'p-Block Elements (Groups 13-14)',
  'Correlate boron/aluminium back-bonding Lewis acidity, three-center two-electron bridging geometry, and inert-pair Group 13-14 oxidation stability across halides, hydrides, and silicates.',
  0
)
ON CONFLICT (id) DO NOTHING;

-- 3. Seed canonical 10-chapter PYQ weights for inorganic_chem
INSERT INTO public.chapter_pyq_weights (sub_branch, chapter, pyq_count)
VALUES
  ('inorganic_chem', 'Coordination Compounds', 36),
  ('inorganic_chem', 'p-Block Elements (Groups 15-18)', 30),
  ('inorganic_chem', 'Chemical Bonding & Molecular Structure', 26),
  ('inorganic_chem', 'Qualitative Salt Analysis', 24),
  ('inorganic_chem', 'd and f Block Elements', 22),
  ('inorganic_chem', 'Metallurgy', 16),
  ('inorganic_chem', 'p-Block Elements (Groups 13-14)', 12),
  ('inorganic_chem', 's-Block Elements', 10),
  ('inorganic_chem', 'Periodic Properties', 8),
  ('inorganic_chem', 'Hydrogen', 6)
ON CONFLICT (sub_branch, chapter) DO UPDATE SET
  pyq_count = EXCLUDED.pyq_count,
  updated_at = now();

-- 4. Idempotently seed active 2026 NCERT-locked inorganic_chem atomic concepts (5-6 per new/split/expanded chapter)
INSERT INTO public.atomic_concepts (
  id, sub_branch, chapter, concept_name, concept_category, syllabus_year, is_active
) VALUES
  -- Periodic Properties (6)
  ('10000001-0001-4000-8000-000000000173', 'inorganic_chem', 'Periodic Properties', 'Slater Screening Effects and Isoelectronic Ionic Radii Order', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000174', 'inorganic_chem', 'Periodic Properties', 'Half-Filled and Fully-Filled Subshell Ionization Enthalpy Anomalies (N vs O, Be vs B)', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000175', 'inorganic_chem', 'Periodic Properties', 'Successive Ionization Enthalpies and Noble-Gas Core Jump Identification', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000176', 'inorganic_chem', 'Periodic Properties', 'Negative Electron Gain Enthalpy Anomalies in Period 2 vs Period 3 (Cl vs F, S vs O)', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000177', 'inorganic_chem', 'Periodic Properties', 'Pauling Electronegativity, Diagonal Relationships (Li-Mg, Be-Al), and Amphoteric Oxide Trends', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000178', 'inorganic_chem', 'Periodic Properties', 'Period 2-3 Oxide Nature (Acidic, Basic, Neutral, Amphoteric) and Isoelectronic Ion Series', 'system', 2026, true),

  -- Hydrogen (5)
  ('10000001-0001-4000-8000-000000000179', 'inorganic_chem', 'Hydrogen', 'Water-Gas Shift Reaction and Syngas Industrial Dihydrogen Production', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000180', 'inorganic_chem', 'Hydrogen', 'Classification of Hydrides (Ionic, Covalent Electron-Deficient/Precise/Rich, and Interstitial)', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000181', 'inorganic_chem', 'Hydrogen', 'Hydrogen Bonding in Ice Crystal Cage Density and Heavy Water D2O Isotope Effects', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000182', 'inorganic_chem', 'Hydrogen', 'Dual Oxidizing and Reducing Behavior of H2O2 in Acidic vs Alkaline Media and Volume Strength', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000183', 'inorganic_chem', 'Hydrogen', 'Temporary vs Permanent Water Hardness Removal (Clark, Calgon, Ion-Exchange Resin)', 'system', 2026, true),

  -- s-Block Elements (6)
  ('10000001-0001-4000-8000-000000000184', 'inorganic_chem', 's-Block Elements', 'Alkali Metal Hydration Enthalpy vs Electrode Potential Anomaly of Lithium in Aqueous Solution', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000185', 'inorganic_chem', 's-Block Elements', 'Solvated Electrons in Liquid Ammonia Solutions (Blue Paramagnetic Conductance and Bronze Transition)', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000186', 'inorganic_chem', 's-Block Elements', 'Alkali and Alkaline Earth Oxides, Peroxides, and Superoxides Formation and Hydrolysis Reactions', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000187', 'inorganic_chem', 's-Block Elements', 'Thermal Stability and Solubility Trends of Group 1 and Group 2 Carbonates, Nitrates, and Sulphates', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000188', 'inorganic_chem', 's-Block Elements', 'Amphoteric Beryllium Chemistry and Solid-State vs Vapour Phase Chain/Dimer Structures of BeCl2', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000189', 'inorganic_chem', 's-Block Elements', 'Solvay Process for Na2CO3 and Biological Roles of Na+, K+, Mg2+, and Ca2+', 'system', 2026, true),

  -- p-Block Elements (Groups 13-14) (6)
  ('10000001-0001-4000-8000-000000000190', 'inorganic_chem', 'p-Block Elements (Groups 13-14)', 'Group 13 Atomic Radius Anomaly (Ga < Al) and Inert Pair Effect in Tl+ vs Tl3+', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000191', 'inorganic_chem', 'p-Block Elements (Groups 13-14)', 'Boron Trihalide 2p-2p Back-Bonding and Lewis Acid Strength Order (BF3 < BCl3 < BBr3 < BI3)', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000192', 'inorganic_chem', 'p-Block Elements (Groups 13-14)', 'Three-Center Two-Electron Banana Bonding in Diborane and Symmetrical vs Unsymmetrical Cleavage', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000193', 'inorganic_chem', 'p-Block Elements (Groups 13-14)', 'Group 14 Catenation, Pb4+/Pb2+ Oxidizing Stability, and Ge/Sn/Pb Hydrolysis Trends', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000194', 'inorganic_chem', 'p-Block Elements (Groups 13-14)', 'Orthoboric Acid Layer H-Bonding Monobasic Lewis Acidity, Borax Bead Reaction, and Borazine', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000195', 'inorganic_chem', 'p-Block Elements (Groups 13-14)', 'Carbon Allotropes (Diamond, Graphite, Fullerenes C60) and Silicates / Silicones Hydrolysis Chains', 'system', 2026, true),

  -- Metallurgy (6)
  ('10000001-0001-4000-8000-000000000196', 'inorganic_chem', 'Metallurgy', 'Ellingham Diagram DeltaG vs Temperature Slope Changes and Carbon/CO Cross-Over Reduction', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000197', 'inorganic_chem', 'Metallurgy', 'Froth Floatation Sulphide Ore Collectors, Froth Stabilisers, and NaCN Depressant Action', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000198', 'inorganic_chem', 'Metallurgy', 'MacArthur-Forrest Cyanide Leaching of Gold/Silver and Zinc Displacement Recovery', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000199', 'inorganic_chem', 'Metallurgy', 'Vapour Phase Refining via Mond Process (Ni) and van Arkel Method (Zr/Ti) and Zone Refining', 'theorem', 2026, true),
  ('10000001-0001-4000-8000-000000000200', 'inorganic_chem', 'Metallurgy', 'Bayer Process Bauxite Leaching and Hall-Heroult Cryolite Electrolysis for Aluminium', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000201', 'inorganic_chem', 'Metallurgy', 'Blast Furnace Iron Reduction Zones and Copper Matte Silica Slag Auto-Reduction to Blister Copper', 'system', 2026, true),

  -- p-Block Elements (Groups 15-18) (6)
  ('10000001-0001-4000-8000-000000000202', 'inorganic_chem', 'p-Block Elements (Groups 15-18)', 'Inert Pair Effect in Group 15 (Bi3+ vs Bi5+) and Bond Angle Trends in Group 15-16 Hydrides', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000203', 'inorganic_chem', 'p-Block Elements (Groups 15-18)', 'Disproportionation of Chlorine with Cold Dilute vs Hot Concentrated NaOH and P4 with Alkali', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000204', 'inorganic_chem', 'p-Block Elements (Groups 15-18)', 'Basicity and Reducing Strength of Phosphorus Oxoacids (H3PO2, H3PO3, H3PO4) via P-H Bonds', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000205', 'inorganic_chem', 'p-Block Elements (Groups 15-18)', 'Thermal Stability, Oxidizing Power, and Acid Strength of Halogen Oxoacids (HOCl to HClO4)', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000206', 'inorganic_chem', 'p-Block Elements (Groups 15-18)', 'Nitrogen Oxides Resonance Structures, PCl5 Gas vs Solid Ionic Structure, and Contact Process H2SO4', 'system', 2026, true),
  ('10000001-0001-4000-8000-000000000207', 'inorganic_chem', 'p-Block Elements (Groups 15-18)', 'Xenon Fluorides and Oxyfluorides VSEPR Geometries and Complete/Partial Hydrolysis Pathways', 'system', 2026, true),

  -- d and f Block Elements (+4 -> total 6 with existing ...0165 & ...0171)
  ('10000001-0001-4000-8000-000000000208', 'inorganic_chem', 'd and f Block Elements', '3d Series Standard Electrode Potentials E0(M2+/M) and Cu+/Cu2+ Aqueous Disproportionation', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000209', 'inorganic_chem', 'd and f Block Elements', 'Stability Comparison of Cr2+/Cr3+ and Mn2+/Mn3+ Half-Filled t2g^3 and d5 Configurations', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000210', 'inorganic_chem', 'd and f Block Elements', 'Spin-Only Magnetic Moments, Catalytic Activity, and Interstitial Alloy Formation in Transition Metals', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000211', 'inorganic_chem', 'd and f Block Elements', 'Actinoid vs Lanthanoid Contraction, Variable Actinoid Oxidation States, and Cerium(+4)/Europium(+2) Redox', 'system', 2026, true),

  -- Qualitative Salt Analysis (+4 -> total 6 with existing ...0166 & ...0172)
  ('10000001-0001-4000-8000-000000000212', 'inorganic_chem', 'Qualitative Salt Analysis', 'Common-Ion Suppression of OH- with NH4Cl + NH4OH for Group III Hydroxide Precipitation', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000213', 'inorganic_chem', 'Qualitative Salt Analysis', 'Chromyl Chloride Confirmatory Test Distilling Red CrO2Cl2 vs Covalent Chloride Exceptions', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000214', 'inorganic_chem', 'Qualitative Salt Analysis', 'Brown Ring Complex [Fe(H2O)5(NO)]2+ for Nitrate and Sodium Nitroprusside Violet Test for Sulphide', 'law', 2026, true),
  ('10000001-0001-4000-8000-000000000215', 'inorganic_chem', 'Qualitative Salt Analysis', 'Dilute vs Concentrated H2SO4 Anion Gas Evolution (CO3^2-, SO3^2-, S2-, NO2-, Halides, C2O4^2-) and Group I-VI Cation Separation', 'system', 2026, true)
ON CONFLICT (id) DO UPDATE SET
  sub_branch = EXCLUDED.sub_branch,
  chapter = EXCLUDED.chapter,
  concept_name = EXCLUDED.concept_name,
  concept_category = EXCLUDED.concept_category,
  syllabus_year = EXCLUDED.syllabus_year,
  is_active = EXCLUDED.is_active;
