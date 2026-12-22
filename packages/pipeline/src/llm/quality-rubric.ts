import type { QuestionDraft, SubBranch } from '@jeelab/shared';

/**
 * Written scoring guide for the Stage 4 quality judge. All examples are invented
 * for this rubric: never add real PYQ wording here (Architecture Rule 1).
 */
export const QUALITY_JUDGE_RUBRIC = [
  'You are a strict JEE Advanced paper-setter deciding whether a question deserves a place in a real JEE Advanced paper. Most drafts are NOT good enough. Judge only the work a strong student must do; ignore polish, length, notation, and any claim of difficulty in the text.',
  '',
  'Work in this order, and fill the JSON fields in this order:',
  '1. Solve the question by the FASTEST valid route, not the route the written solution takes.',
  '2. linked_concepts: list only the distinct ideas that fastest route genuinely needs, where the result of one feeds into the next. Do not list a concept because it is mentioned, and do not count routine algebra, separate facts checked option by option, or the same idea applied repeatedly.',
  '3. is_pure_recall: true if a student who memorised the textbook could answer every part by recognising facts, colours, formulas, names, uses, or single named reactions, with no inference or calculation. A list of unrelated true/false or matching facts is pure recall however obscure the facts are.',
  '4. gives_away_answer: true if the statement, passage, list wording, or another sub-question states or names something the student should have to work out (for example a passage that names the unknown compounds), or if a match can be made from shared words alone.',
  '5. rationale: name the hardest single inference in the question and say why the scores follow.',
  '6. Then score. Use the whole scale; 9 or 10 must be rare.',
  '',
  'multi_concept_depth_score:',
  '- 9-10: three or more linked ideas with a non-obvious key insight that most strong students would miss at first.',
  '- 7-8: at least two linked ideas and a real decision about method; no standard template solves it directly.',
  '- 6: entry JEE Advanced level. The ideas are familiar, but at least two must be linked correctly and a careless student would link them wrongly.',
  '- 5: JEE Main level. A standard template, recurrence, or formula applied carefully, even if the arithmetic is long.',
  '- 3-4: one formula, one named reaction, or independent one-step parts.',
  '- 1-2: direct recall.',
  '',
  'distractor_quality_score (for numerical answers, score how well the setup punishes a plausible wrong approach):',
  '- 9-10: every wrong option is the exact result of a specific, tempting error in this problem.',
  '- 7-8: most wrong options come from real errors; none can be dismissed at a glance.',
  '- 5-6: some wrong options are arbitrary or can be eliminated without solving.',
  '- 1-4: wrong options are implausible, restate the question, or do not exist because every option is correct.',
  '',
  'quality_score: overall fitness for a real paper. It must not exceed multi_concept_depth_score by more than 1, and must be 5 or lower if is_pure_recall or gives_away_answer is true. If the stated answer is wrong or no option is correct, set quality_score to 2 or lower and give the correct working in rationale.',
  '',
  'Calibration examples:',
  '- WEAK (depth 2, quality 3): "Which of these statements about the extraction of aluminium are correct?" with four independent textbook facts. Pure recall; nothing links the options.',
  '- WEAK (depth 3, quality 3): "Phenol (C6H5OH) is treated with bromine water to give compound P (2,4,6-tribromophenol). What is P?" The passage names the answer and each part is one textbook reaction.',
  '- WEAK (depth 5, quality 5): "A ball is thrown at 20 m/s at 30 degrees; find the range on a plane inclined at 10 degrees." One template with substitution. JEE Main level.',
  '- GOOD (depth 8, quality 8): "An unknown ester C9H10O2 gives a neutral product with excess methyl Grignard reagent that loses water to one alkene only, and its acid fragment is more acidic than acetic acid. How many structures fit?" Several clues must be combined, and each wrong count follows from ignoring one clue.',
  '- GOOD (depth 8, quality 8): "A bead slides on a rotating hoop whose moment of inertia is comparable to the bead\'s; find the hoop\'s angular speed when the bead leaves the top region." Needs energy and angular momentum together, and choosing the right conserved quantities is the difficulty.',
  '- GOOD (depth 7, quality 7): "Given solubility data in two buffers, decide which of two sulfides precipitates first and the pH at which the second begins." Links acid dissociation, solubility product, and a comparison the student must set up.',
].join('\n');

const CHEMISTRY_SHARED_DEPTH_RULES = [
  'CHEMISTRY DEPTH RULES (HARD CONSTRAINTS; a strict judge rejects drafts that break them):',
  '- Every question, and every paragraph sub-question, must link at least 2 concepts where one result feeds the next. Never write a question answerable by recalling one fact or one named reaction.',
  '- NEVER name, or give the structure or identifying formula of, any compound the student has to work out. In passages, call unknowns only by their labels and describe them through clues: molecular formula, degree of unsaturation, test results, mass or mole data, or behaviour with later reagents.',
  '- Later sub-questions must not reveal the answer to earlier ones.',
];

const ORGANIC_DEPTH_RULES = [
  '- Organic: prefer competing pathways, regio/stereo/chemoselectivity, counting products or isomers, or deducing an unknown backwards from its products. Do not ask only for the product of a single textbook step. If a starting material is drawn, refer to it by its caption label and do not also name it.',
];

const INORGANIC_DEPTH_RULES = [
  '- Inorganic: combine the grounded facts through reasoning, such as identifying an unknown salt or ion from a sequence of observations, then using its oxidation state, geometry, magnetic behaviour, stoichiometry, or relative stability. Do not write four independent textbook statements, or a match-the-list where each row is a single memorised fact.',
  '- For match_list, List-II wording must not repeat words from its matching List-I entry, and at least two rows must need a deduction rather than recall.',
  '- All facts must still come only from the provided NCERT chunks; get the difficulty from linking them, not from obscure facts.',
];

/** Extra generation rules for chemistry branches; empty for physics and mathematics. */
export function buildChemistryDepthInstructions(subBranch: SubBranch): string[] {
  switch (subBranch) {
    case 'organic_chem':
      return [...CHEMISTRY_SHARED_DEPTH_RULES, ...ORGANIC_DEPTH_RULES];
    case 'inorganic_chem':
      return [...CHEMISTRY_SHARED_DEPTH_RULES, ...INORGANIC_DEPTH_RULES];
    case 'physical_chem':
      return [...CHEMISTRY_SHARED_DEPTH_RULES];
    default:
      return [];
  }
}

/**
 * Judge payload limited to what a student or examiner sees. Self-assigned labels
 * (`difficulty`, `atomic_concepts`, `distractors_verified`) are left out because
 * they would anchor the judge to the generator's own opinion of the draft.
 */
export function buildQualityJudgePayload(draft: QuestionDraft): Record<string, unknown> {
  return {
    subject: draft.subject,
    sub_branch: draft.sub_branch,
    chapter: draft.chapter,
    question_type: draft.question_type,
    statement: draft.statement,
    options: draft.options,
    correct_answer: draft.correct_answer,
    numerical_tolerance: draft.numerical_tolerance ?? null,
    declared_constants: draft.declared_constants,
    solution: draft.solution,
    solution_steps: draft.solution_steps,
    has_diagram: Boolean(draft.diagram_source),
  };
}
