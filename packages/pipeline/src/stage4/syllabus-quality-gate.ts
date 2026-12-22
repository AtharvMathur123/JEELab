import {
  MatchListOptionsSchema,
  ParagraphOptionsSchema,
  SyllabusQualityGateResultSchema,
  ValidationGateLogSchema,
  findBannedTopicMatches,
  type QuestionDraft,
  type SyllabusQualityGateResult,
  type ValidationGateLog,
} from '@jeelab/shared';
import type { QuestionCostTracker } from '../llm/cost-tracker.js';
import {
  createGeminiProviders,
  type CreateGeminiProvidersOptions,
} from '../llm/gemini-provider.js';
import type { LlmResponseMetadata, PipelineProviders } from '../llm/provider.js';
import type { ValidationGateLogWriter } from '../stage3/vlm-consistency-gate.js';

export const DEFAULT_MIN_QUALITY_SCORE = 7.0 as const;
/** 6 is "entry JEE Advanced" in the judge's scoring guide; 5 is JEE Main. */
export const MIN_MULTI_CONCEPT_DEPTH_SCORE = 6.0 as const;
export const MIN_DISTRACTOR_QUALITY_SCORE = 6.0 as const;
export const MIN_LINKED_CONCEPTS = 2 as const;

export class SyllabusQualityGateError extends Error {
  readonly retryable = false as const;
  readonly result: SyllabusQualityGateOutput;

  constructor(message: string, result: SyllabusQualityGateOutput) {
    super(message);
    this.name = 'SyllabusQualityGateError';
    this.result = result;
  }
}

export interface SyllabusQualityGateInput {
  questionId: string;
  draft: QuestionDraft;
  providers?: Pick<PipelineProviders, 'judge'>;
  geminiOptions?: CreateGeminiProvidersOptions;
  costTracker?: QuestionCostTracker;
  gateLogWriter?: ValidationGateLogWriter;
  minQualityScore?: number;
}

export interface SyllabusQualityGateOutput extends SyllabusQualityGateResult {
  readonly gateLog: ValidationGateLog;
  readonly qualityGateLog: ValidationGateLog;
  readonly llmMeta: LlmResponseMetadata;
}

/** False for numerical questions (and all-numerical paragraphs), which have no wrong options. */
function hasAnswerOptions(draft: QuestionDraft): boolean {
  if (draft.question_type === 'numerical') {
    return false;
  }
  if (draft.question_type === 'paragraph') {
    const parsed = ParagraphOptionsSchema.safeParse(draft.options);
    return (
      !parsed.success ||
      parsed.data.sub_questions.some((sub) => sub.question_type !== 'numerical')
    );
  }
  return true;
}

/**
 * Applies the numeric and yes/no cutoffs in code, so a judge that sets
 * `passed: true` cannot wave through a draft its own scores mark as weak.
 */
function collectQualityFailures(
  judged: SyllabusQualityGateResult,
  draft: QuestionDraft,
  minQualityScore: number,
): string[] {
  const failures: string[] = [];
  if (judged.quality_score < minQualityScore) {
    failures.push(
      `Quality score ${judged.quality_score} is below minimum threshold ${minQualityScore}`,
    );
  }
  if (judged.multi_concept_depth_score < MIN_MULTI_CONCEPT_DEPTH_SCORE) {
    failures.push(
      `Multi-concept depth score ${judged.multi_concept_depth_score} is below minimum threshold ${MIN_MULTI_CONCEPT_DEPTH_SCORE}`,
    );
  }
  if (
    hasAnswerOptions(draft) &&
    judged.distractor_quality_score < MIN_DISTRACTOR_QUALITY_SCORE
  ) {
    failures.push(
      `Distractor quality score ${judged.distractor_quality_score} is below minimum threshold ${MIN_DISTRACTOR_QUALITY_SCORE}`,
    );
  }
  if (judged.linked_concepts.length < MIN_LINKED_CONCEPTS) {
    failures.push(
      `Only ${judged.linked_concepts.length} linked concept(s) needed; at least ${MIN_LINKED_CONCEPTS} are required`,
    );
  }
  if (judged.is_pure_recall) {
    failures.push('Question is answerable by pure recall');
  }
  if (judged.gives_away_answer) {
    failures.push('Question wording gives away something the student should work out');
  }
  return failures;
}

function collectDraftSyllabusText(draft: QuestionDraft): string {
  const parts: string[] = [
    draft.chapter,
    draft.topic ?? '',
    draft.statement,
    draft.solution,
    ...draft.atomic_concepts,
    ...draft.solution_steps.flatMap((s) => [s.title, s.explanation, s.latex ?? '']),
  ];

  if (Array.isArray(draft.options)) {
    for (const opt of draft.options) {
      parts.push(opt.text);
      if (opt.misconception) {
        parts.push(opt.misconception);
      }
    }
  } else if (draft.options && draft.question_type === 'match_list') {
    const parsed = MatchListOptionsSchema.safeParse(draft.options);
    if (parsed.success) {
      parts.push(...parsed.data.list_i.map((i) => i.text));
      parts.push(...parsed.data.list_ii.map((i) => i.text));
      if (parsed.data.choices) {
        parts.push(...parsed.data.choices.map((c) => c.text));
      }
    }
  } else if (draft.options && draft.question_type === 'paragraph') {
    const parsed = ParagraphOptionsSchema.safeParse(draft.options);
    if (parsed.success) {
      parts.push(parsed.data.stem);
      for (const sub of parsed.data.sub_questions) {
        parts.push(sub.prompt);
        if (sub.options) {
          parts.push(...sub.options.map((o) => o.text));
        }
      }
    }
  }

  return parts.filter((p) => p.trim().length > 0).join(' ');
}

/**
 * Stage 4 JEE Advanced Quality & Syllabus Gate:
 * - Deterministic guard against `BANNED_OUT_OF_SYLLABUS_TOPICS` (deleted chapters
 *   and undergraduate-only theorems such as elliptic integrals or PDEs).
 * - Invokes the Judge LLM for 1–10 JEE Advanced rigor, multi-concept depth,
 *   distractor quality, and syllabus compliance scoring, then applies the
 *   minimum scores and recall/giveaway checks in code.
 */
export async function runSyllabusQualityGate(
  input: SyllabusQualityGateInput,
): Promise<SyllabusQualityGateOutput> {
  const minQualityScore = input.minQualityScore ?? DEFAULT_MIN_QUALITY_SCORE;
  if (!Number.isFinite(minQualityScore) || minQualityScore < 1 || minQualityScore > 10) {
    throw new Error(`minQualityScore (${minQualityScore}) must be within [1, 10]`);
  }

  const judge = input.providers?.judge ?? createGeminiProviders(input.geminiOptions).judge;

  const combinedText = collectDraftSyllabusText(input.draft);
  const branchScopedBanned = findBannedTopicMatches(combinedText, input.draft.sub_branch);
  const crossBranchUndergradBanned = findBannedTopicMatches(combinedText).filter(
    (entry) => entry.category === 'undergraduate_only',
  );

  const deterministicBannedTopics = [
    ...new Set([
      ...branchScopedBanned.map((m) => m.topic),
      ...crossBranchUndergradBanned.map((m) => m.topic),
    ]),
  ];

  const judgeRes = await judge.evaluateQualityAndSyllabus(
    {
      questionId: input.questionId,
      draft: input.draft,
    },
    {
      questionId: input.questionId,
      batchId: input.draft.batch_id ?? undefined,
      stage: 'stage4_syllabus_quality_gate',
      costTracker: input.costTracker,
    },
  );

  const rawJudge = SyllabusQualityGateResultSchema.parse(judgeRes.data);
  const mergedBanned = [
    ...new Set([...deterministicBannedTopics, ...rawJudge.detected_banned_topics]),
  ];

  const syllabusVerified = rawJudge.syllabus_verified && mergedBanned.length === 0;
  const qualityFailures = collectQualityFailures(rawJudge, input.draft, minQualityScore);
  const passed = rawJudge.passed && syllabusVerified && qualityFailures.length === 0;

  const rationaleNotes: string[] = [rawJudge.rationale];
  if (mergedBanned.length > 0 && rawJudge.syllabus_verified) {
    rationaleNotes.push(
      `Deterministic syllabus guard rejected banned out-of-syllabus topics: ${mergedBanned.join(', ')}`,
    );
  }
  rationaleNotes.push(...qualityFailures);

  const result = SyllabusQualityGateResultSchema.parse({
    ...rawJudge,
    syllabus_verified: syllabusVerified,
    detected_banned_topics: mergedBanned,
    passed,
    rationale: rationaleNotes.join(' | '),
  });

  const syllabusGateLog = ValidationGateLogSchema.parse({
    question_id: input.questionId,
    gate_name: 'syllabus_check',
    passed: result.syllabus_verified,
    solver_a_assumptions: null,
    solver_b_assumptions: null,
    details: {
      model: judgeRes.meta.model,
      syllabus_verified: result.syllabus_verified,
      detected_banned_topics: result.detected_banned_topics,
      rationale: result.rationale,
    },
  });

  const qualityGateLog = ValidationGateLogSchema.parse({
    question_id: input.questionId,
    gate_name: 'quality_gate',
    passed: result.passed,
    solver_a_assumptions: null,
    solver_b_assumptions: null,
    details: {
      model: judgeRes.meta.model,
      quality_score: result.quality_score,
      min_quality_score: minQualityScore,
      multi_concept_depth_score: result.multi_concept_depth_score,
      min_multi_concept_depth_score: MIN_MULTI_CONCEPT_DEPTH_SCORE,
      distractor_quality_score: result.distractor_quality_score,
      min_distractor_quality_score: hasAnswerOptions(input.draft)
        ? MIN_DISTRACTOR_QUALITY_SCORE
        : null,
      linked_concepts: result.linked_concepts,
      is_pure_recall: result.is_pure_recall,
      gives_away_answer: result.gives_away_answer,
      quality_failures: qualityFailures,
      passed: result.passed,
      rationale: result.rationale,
    },
  });

  if (input.gateLogWriter) {
    await input.gateLogWriter.writeGateLog(syllabusGateLog);
    await input.gateLogWriter.writeGateLog(qualityGateLog);
  }

  return {
    ...result,
    gateLog: syllabusGateLog,
    qualityGateLog,
    llmMeta: judgeRes.meta,
  };
}

export function assertSyllabusQualityPassed(output: SyllabusQualityGateOutput): void {
  if (!output.passed) {
    throw new SyllabusQualityGateError(
      `Syllabus/Quality gate failed: ${output.rationale}`,
      output,
    );
  }
}
