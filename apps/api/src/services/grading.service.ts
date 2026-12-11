import {
  CorrectAnswerSchema,
  JEE_MARKING_RULES,
  MatchListMappingAnswerSchema,
  MatchListOptionsSchema,
  NumericalToleranceSchema,
  ParagraphAnswerMapSchema,
  ParagraphOptionsSchema,
  QuestionOptionsSchema,
  QuestionTypeSchema,
  SubmitAnswerResponseSchema,
  type CorrectAnswer,
  type MatchListOptions,
  type NumericalTolerance,
  type ParagraphOptions,
  type QuestionOptionItem,
  type QuestionOptions,
  type QuestionType,
  type SubmitAnswerRequest,
  type SubmitAnswerResponse,
} from '@jeelab/shared';
import type { SqlQueryable } from '../db/pool.js';
import type { StatsRefreshJob } from '../jobs/stats-refresh.job.js';
import { BadRequestError, NotFoundError } from '../plugins/error-handler.js';

const NUMERICAL_FALLBACK_EPSILON = 1e-6;

export interface GradeQuestionInput {
  question_type: QuestionType;
  options: QuestionOptions;
  correct_answer: CorrectAnswer;
  numerical_tolerance: NumericalTolerance | null;
  selected_answer: CorrectAnswer | null | undefined;
}

export interface SubQuestionGradeBreakdown {
  sub_question_id: string;
  question_type: 'single_choice' | 'multi_correct' | 'numerical';
  is_correct: boolean;
  marks_awarded: number;
}

export interface GradeQuestionResult {
  is_correct: boolean;
  marks_awarded: number;
  unattempted: boolean;
  correct_selected_count?: number;
  incorrect_selected_count?: number;
  sub_results?: SubQuestionGradeBreakdown[];
}

interface PublishedGradingRow {
  id: string;
  question_type: QuestionType;
  options: unknown;
  correct_answer: unknown;
  numerical_tolerance: unknown;
  solution: string;
  solution_steps: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeTrimmedKey(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeUniqueKeys(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const key = normalizeTrimmedKey(item);
    if (!key) {
      return null;
    }
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(key);
    }
  }
  return unique;
}

function stringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const item of a) {
    if (!b.has(item)) {
      return false;
    }
  }
  return true;
}

function normalizeMappingValues(value: unknown): string[] | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? [trimmed] : null;
  }
  const keys = normalizeUniqueKeys(value);
  return keys && keys.length > 0 ? keys.sort() : null;
}

function isUnattemptedInput(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  if (typeof value === 'string') {
    return value.trim().length === 0;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (isPlainRecord(value)) {
    return Object.keys(value).length === 0;
  }
  return false;
}

function gradeSingleChoice(
  expectedRaw: unknown,
  selectedRaw: unknown,
  marksRule: { fullMarks: number; negativeMarks: number; unattemptedMarks: number },
): GradeQuestionResult {
  if (isUnattemptedInput(selectedRaw)) {
    return {
      is_correct: false,
      marks_awarded: marksRule.unattemptedMarks,
      unattempted: true,
    };
  }

  const expected = normalizeTrimmedKey(expectedRaw);
  const selected = normalizeTrimmedKey(selectedRaw);
  if (!expected || !selected) {
    return {
      is_correct: false,
      marks_awarded: marksRule.negativeMarks,
      unattempted: false,
    };
  }

  const isCorrect = selected === expected;
  return {
    is_correct: isCorrect,
    marks_awarded: isCorrect ? marksRule.fullMarks : marksRule.negativeMarks,
    unattempted: false,
  };
}

function gradeMultiCorrect(
  expectedRaw: unknown,
  selectedRaw: unknown,
): GradeQuestionResult {
  const rule = JEE_MARKING_RULES.multi_correct;
  if (isUnattemptedInput(selectedRaw)) {
    return {
      is_correct: false,
      marks_awarded: rule.unattemptedMarks,
      unattempted: true,
      correct_selected_count: 0,
      incorrect_selected_count: 0,
    };
  }

  const expectedKeys = normalizeUniqueKeys(expectedRaw);
  const selectedKeys = normalizeUniqueKeys(selectedRaw);
  if (!expectedKeys || expectedKeys.length === 0 || !selectedKeys) {
    return {
      is_correct: false,
      marks_awarded: rule.negativeMarks,
      unattempted: false,
      correct_selected_count: 0,
      incorrect_selected_count: 1,
    };
  }

  if (selectedKeys.length === 0) {
    return {
      is_correct: false,
      marks_awarded: rule.unattemptedMarks,
      unattempted: true,
      correct_selected_count: 0,
      incorrect_selected_count: 0,
    };
  }

  const correctSet = new Set(expectedKeys);
  const selectedSet = new Set(selectedKeys);

  let correctSelectedCount = 0;
  let incorrectSelectedCount = 0;
  for (const key of selectedSet) {
    if (correctSet.has(key)) {
      correctSelectedCount += 1;
    } else {
      incorrectSelectedCount += 1;
    }
  }

  if (incorrectSelectedCount > 0) {
    return {
      is_correct: false,
      marks_awarded: rule.negativeMarks,
      unattempted: false,
      correct_selected_count: correctSelectedCount,
      incorrect_selected_count: incorrectSelectedCount,
    };
  }

  if (correctSelectedCount === correctSet.size) {
    return {
      is_correct: true,
      marks_awarded: rule.fullMarks,
      unattempted: false,
      correct_selected_count: correctSelectedCount,
      incorrect_selected_count: 0,
    };
  }

  const partialMarks = Math.min(
    rule.fullMarks,
    correctSelectedCount * rule.partialPerCorrectOption,
  );
  return {
    is_correct: false,
    marks_awarded: partialMarks,
    unattempted: false,
    correct_selected_count: correctSelectedCount,
    incorrect_selected_count: 0,
  };
}

function evaluateNumericalMatch(
  expectedRaw: unknown,
  selectedRaw: unknown,
  tolerance: NumericalTolerance | null,
): boolean {
  if (typeof selectedRaw !== 'number' || !Number.isFinite(selectedRaw)) {
    return false;
  }
  if (tolerance) {
    return selectedRaw >= tolerance.min && selectedRaw <= tolerance.max;
  }
  if (typeof expectedRaw !== 'number' || !Number.isFinite(expectedRaw)) {
    return false;
  }
  return Math.abs(selectedRaw - expectedRaw) <= NUMERICAL_FALLBACK_EPSILON;
}

function gradeNumerical(
  expectedRaw: unknown,
  selectedRaw: unknown,
  tolerance: NumericalTolerance | null,
): GradeQuestionResult {
  const rule = JEE_MARKING_RULES.numerical;
  if (selectedRaw === null || selectedRaw === undefined) {
    return {
      is_correct: false,
      marks_awarded: rule.unattemptedMarks,
      unattempted: true,
    };
  }

  const isCorrect = evaluateNumericalMatch(expectedRaw, selectedRaw, tolerance);
  return {
    is_correct: isCorrect,
    marks_awarded: isCorrect ? rule.fullMarks : rule.negativeMarks,
    unattempted: false,
  };
}

function gradeMatchList(
  options: QuestionOptions,
  expectedRaw: unknown,
  selectedRaw: unknown,
): GradeQuestionResult {
  const rule = JEE_MARKING_RULES.match_list;
  if (isUnattemptedInput(selectedRaw)) {
    return {
      is_correct: false,
      marks_awarded: rule.unattemptedMarks,
      unattempted: true,
    };
  }

  const parsedOptions = MatchListOptionsSchema.safeParse(options);
  if (parsedOptions.success && parsedOptions.data.choices) {
    return gradeSingleChoice(expectedRaw, selectedRaw, rule);
  }

  if (!isPlainRecord(expectedRaw) || !isPlainRecord(selectedRaw)) {
    return {
      is_correct: false,
      marks_awarded: rule.negativeMarks,
      unattempted: false,
    };
  }

  const expectedKeys = Object.keys(expectedRaw).sort();
  const selectedKeys = Object.keys(selectedRaw).sort();
  if (
    expectedKeys.length === 0 ||
    expectedKeys.length !== selectedKeys.length ||
    expectedKeys.some((key, idx) => key !== selectedKeys[idx])
  ) {
    return {
      is_correct: false,
      marks_awarded: rule.negativeMarks,
      unattempted: false,
    };
  }

  for (const key of expectedKeys) {
    const expVals = normalizeMappingValues(expectedRaw[key]);
    const selVals = normalizeMappingValues(selectedRaw[key]);
    if (
      !expVals ||
      !selVals ||
      !stringSetsEqual(new Set(expVals), new Set(selVals))
    ) {
      return {
        is_correct: false,
        marks_awarded: rule.negativeMarks,
        unattempted: false,
      };
    }
  }

  return {
    is_correct: true,
    marks_awarded: rule.fullMarks,
    unattempted: false,
  };
}

function gradeParagraph(
  options: QuestionOptions,
  expectedRaw: unknown,
  selectedRaw: unknown,
): GradeQuestionResult {
  const rule = JEE_MARKING_RULES.paragraph;
  if (isUnattemptedInput(selectedRaw)) {
    return {
      is_correct: false,
      marks_awarded: rule.unattemptedMarks,
      unattempted: true,
      sub_results: [],
    };
  }

  const parsedOptions = ParagraphOptionsSchema.safeParse(options);
  if (
    !parsedOptions.success ||
    !isPlainRecord(expectedRaw) ||
    !isPlainRecord(selectedRaw)
  ) {
    return {
      is_correct: false,
      marks_awarded: rule.negativeMarks,
      unattempted: false,
    };
  }

  const subResults: SubQuestionGradeBreakdown[] = [];
  let allCorrect = true;

  for (const sub of parsedOptions.data.sub_questions) {
    const expectedSub = expectedRaw[sub.id];
    const selectedSub = selectedRaw[sub.id];

    let subResult: GradeQuestionResult;
    if (sub.question_type === 'numerical') {
      subResult = gradeNumerical(
        expectedSub,
        selectedSub,
        sub.numerical_tolerance ?? null,
      );
    } else if (sub.question_type === 'multi_correct') {
      subResult = gradeMultiCorrect(expectedSub, selectedSub);
    } else {
      subResult = gradeSingleChoice(
        expectedSub,
        selectedSub,
        JEE_MARKING_RULES.single_choice,
      );
    }

    if (!subResult.is_correct) {
      allCorrect = false;
    }

    subResults.push({
      sub_question_id: sub.id,
      question_type: sub.question_type,
      is_correct: subResult.is_correct,
      marks_awarded: subResult.marks_awarded,
    });
  }

  return {
    is_correct: allCorrect,
    marks_awarded: allCorrect ? rule.fullMarks : rule.negativeMarks,
    unattempted: false,
    sub_results: subResults,
  };
}

/**
 * Pure deterministic JEE Advanced grading engine covering all 5 question types
 * defined in `@jeelab/shared`: `single_choice`, `multi_correct`, `numerical`,
 * `match_list`, and `paragraph`.
 */
export function gradeQuestionAnswer(input: GradeQuestionInput): GradeQuestionResult {
  switch (input.question_type) {
    case 'single_choice':
      return gradeSingleChoice(
        input.correct_answer,
        input.selected_answer,
        JEE_MARKING_RULES.single_choice,
      );
    case 'multi_correct':
      return gradeMultiCorrect(input.correct_answer, input.selected_answer);
    case 'numerical':
      return gradeNumerical(
        input.correct_answer,
        input.selected_answer,
        input.numerical_tolerance,
      );
    case 'match_list':
      return gradeMatchList(input.options, input.correct_answer, input.selected_answer);
    case 'paragraph':
      return gradeParagraph(input.options, input.correct_answer, input.selected_answer);
  }
}

function assertValidOptionKeys(
  keys: readonly string[],
  options: readonly QuestionOptionItem[],
  contextLabel: string,
): void {
  const validKeys = new Set(options.map((option) => option.key));
  for (const key of keys) {
    if (!validKeys.has(key)) {
      throw new BadRequestError(
        `${contextLabel} contains unknown option key "${key}"`,
        'VALIDATION_ERROR',
      );
    }
  }
}

function validateAndNormalizeMatchListSubmission(
  options: MatchListOptions,
  selectedAnswer: CorrectAnswer,
): CorrectAnswer {
  if (options.choices) {
    if (typeof selectedAnswer !== 'string') {
      throw new BadRequestError(
        'selected_answer must be an option key string for match_list choice questions',
        'VALIDATION_ERROR',
      );
    }
    const key = selectedAnswer.trim();
    assertValidOptionKeys([key], options.choices, 'selected_answer');
    return key;
  }

  const parsedMap = MatchListMappingAnswerSchema.safeParse(selectedAnswer);
  if (!parsedMap.success || Object.keys(parsedMap.data).length === 0) {
    throw new BadRequestError(
      'selected_answer must be a non-empty List I to List II mapping object',
      'VALIDATION_ERROR',
    );
  }

  const leftKeys = new Set(options.list_i.map((item) => item.key));
  const rightKeys = new Set(options.list_ii.map((item) => item.key));
  const normalized: Record<string, string | string[]> = {};

  for (const [leftKey, rawTarget] of Object.entries(parsedMap.data)) {
    if (!leftKeys.has(leftKey)) {
      throw new BadRequestError(
        `selected_answer contains unknown List I key "${leftKey}"`,
        'VALIDATION_ERROR',
      );
    }
    if (typeof rawTarget === 'string') {
      const target = rawTarget.trim();
      if (!rightKeys.has(target)) {
        throw new BadRequestError(
          `selected_answer mapping for "${leftKey}" references unknown List II key "${target}"`,
          'VALIDATION_ERROR',
        );
      }
      normalized[leftKey] = target;
    } else {
      const targets = normalizeUniqueKeys(rawTarget);
      if (!targets || targets.length === 0) {
        throw new BadRequestError(
          `selected_answer mapping for "${leftKey}" must not be empty`,
          'VALIDATION_ERROR',
        );
      }
      for (const target of targets) {
        if (!rightKeys.has(target)) {
          throw new BadRequestError(
            `selected_answer mapping for "${leftKey}" references unknown List II key "${target}"`,
            'VALIDATION_ERROR',
          );
        }
      }
      normalized[leftKey] = targets;
    }
  }

  for (const leftItem of options.list_i) {
    if (!(leftItem.key in normalized)) {
      throw new BadRequestError(
        `selected_answer is missing mapping for List I key "${leftItem.key}"`,
        'VALIDATION_ERROR',
      );
    }
  }

  return normalized;
}

function validateAndNormalizeParagraphSubmission(
  options: ParagraphOptions,
  selectedAnswer: CorrectAnswer,
): CorrectAnswer {
  const parsedMap = ParagraphAnswerMapSchema.safeParse(selectedAnswer);
  if (!parsedMap.success || Object.keys(parsedMap.data).length === 0) {
    throw new BadRequestError(
      'selected_answer must be an answer object keyed by paragraph sub_question id',
      'VALIDATION_ERROR',
    );
  }

  const subById = new Map(options.sub_questions.map((sub) => [sub.id, sub]));
  for (const key of Object.keys(parsedMap.data)) {
    if (!subById.has(key)) {
      throw new BadRequestError(
        `selected_answer contains unknown sub_question id "${key}"`,
        'VALIDATION_ERROR',
      );
    }
  }

  const normalized: Record<string, string | string[] | number> = {};
  for (const sub of options.sub_questions) {
    if (!(sub.id in parsedMap.data)) {
      throw new BadRequestError(
        `selected_answer is missing answer for sub_question "${sub.id}"`,
        'VALIDATION_ERROR',
      );
    }
    const subAnswer = parsedMap.data[sub.id];
    if (sub.question_type === 'numerical') {
      if (typeof subAnswer !== 'number' || !Number.isFinite(subAnswer)) {
        throw new BadRequestError(
          `sub_question "${sub.id}" requires a finite numeric answer`,
          'VALIDATION_ERROR',
        );
      }
      normalized[sub.id] = subAnswer;
    } else if (sub.question_type === 'single_choice') {
      if (typeof subAnswer !== 'string' || subAnswer.trim().length === 0) {
        throw new BadRequestError(
          `sub_question "${sub.id}" requires a single option key string`,
          'VALIDATION_ERROR',
        );
      }
      const key = subAnswer.trim();
      if (sub.options) {
        assertValidOptionKeys([key], sub.options, `sub_question "${sub.id}"`);
      }
      normalized[sub.id] = key;
    } else {
      const keys = normalizeUniqueKeys(subAnswer);
      if (!keys || keys.length === 0) {
        throw new BadRequestError(
          `sub_question "${sub.id}" requires a non-empty array of option keys`,
          'VALIDATION_ERROR',
        );
      }
      if (sub.options) {
        assertValidOptionKeys(keys, sub.options, `sub_question "${sub.id}"`);
      }
      normalized[sub.id] = keys;
    }
  }

  return normalized;
}

export function normalizeSubmissionForQuestion(
  questionType: QuestionType,
  options: QuestionOptions,
  selectedAnswer: CorrectAnswer,
): CorrectAnswer {
  switch (questionType) {
    case 'single_choice': {
      if (typeof selectedAnswer !== 'string' || selectedAnswer.trim().length === 0) {
        throw new BadRequestError(
          'selected_answer must be an option key string for single_choice questions',
          'VALIDATION_ERROR',
        );
      }
      const key = selectedAnswer.trim();
      if (Array.isArray(options)) {
        assertValidOptionKeys([key], options, 'selected_answer');
      }
      return key;
    }

    case 'multi_correct': {
      const keys = normalizeUniqueKeys(selectedAnswer);
      if (!keys || keys.length === 0) {
        throw new BadRequestError(
          'selected_answer must be a non-empty array of option keys for multi_correct questions',
          'VALIDATION_ERROR',
        );
      }
      if (Array.isArray(options)) {
        assertValidOptionKeys(keys, options, 'selected_answer');
      }
      return keys;
    }

    case 'numerical': {
      if (typeof selectedAnswer !== 'number' || !Number.isFinite(selectedAnswer)) {
        throw new BadRequestError(
          'selected_answer must be a finite number for numerical questions',
          'VALIDATION_ERROR',
        );
      }
      return selectedAnswer;
    }

    case 'match_list': {
      const parsedMatchOptions = MatchListOptionsSchema.parse(options);
      return validateAndNormalizeMatchListSubmission(parsedMatchOptions, selectedAnswer);
    }

    case 'paragraph': {
      const parsedParagraphOptions = ParagraphOptionsSchema.parse(options);
      return validateAndNormalizeParagraphSubmission(parsedParagraphOptions, selectedAnswer);
    }
  }
}

export class GradingService {
  private readonly db: SqlQueryable;
  private readonly statsRefreshJob?: StatsRefreshJob;

  constructor(db: SqlQueryable, statsRefreshJob?: StatsRefreshJob) {
    this.db = db;
    this.statsRefreshJob = statsRefreshJob;
  }

  async submitAnswer(
    userId: string,
    questionId: string,
    input: SubmitAnswerRequest,
  ): Promise<SubmitAnswerResponse> {
    const questionRes = await this.db.query<PublishedGradingRow>(
      `SELECT
         id,
         question_type::text AS question_type,
         options,
         correct_answer,
         numerical_tolerance,
         solution,
         solution_steps
       FROM public.questions
       WHERE id = $1 AND status = 'published'
       LIMIT 1`,
      [questionId],
    );

    const row = questionRes.rows[0];
    if (!row) {
      throw new NotFoundError('Published question not found', 'QUESTION_NOT_FOUND');
    }

    const questionType = QuestionTypeSchema.parse(row.question_type);
    const parsedOptions = QuestionOptionsSchema.parse(row.options ?? null);
    const parsedCorrectAnswer = CorrectAnswerSchema.parse(row.correct_answer);
    const parsedTolerance =
      row.numerical_tolerance !== null && row.numerical_tolerance !== undefined
        ? NumericalToleranceSchema.parse(row.numerical_tolerance)
        : null;

    const normalizedSelected = normalizeSubmissionForQuestion(
      questionType,
      parsedOptions,
      input.selected_answer,
    );

    const grade = gradeQuestionAnswer({
      question_type: questionType,
      options: parsedOptions,
      correct_answer: parsedCorrectAnswer,
      numerical_tolerance: parsedTolerance,
      selected_answer: normalizedSelected,
    });

    const insertRes = await this.db.query<{ id: string }>(
      `INSERT INTO public.student_answers (
         user_id,
         question_id,
         selected_answer,
         is_correct,
         marks_awarded,
         time_spent_seconds,
         mode
       ) VALUES (
         $1,
         $2,
         $3::jsonb,
         $4,
         $5,
         $6,
         $7::public.answer_mode
       )
       RETURNING id`,
      [
        userId,
        questionId,
        JSON.stringify(normalizedSelected),
        grade.is_correct,
        grade.marks_awarded,
        input.time_spent_seconds,
        input.mode,
      ],
    );

    const submissionId = insertRes.rows[0]?.id;
    if (!submissionId) {
      throw new Error('Failed to persist student answer submission');
    }

    // Trigger asynchronous debounced materialized-view refresh outside the request path.
    this.statsRefreshJob?.enqueueRefresh();

    return SubmitAnswerResponseSchema.parse({
      submission_id: submissionId,
      question_id: row.id,
      is_correct: grade.is_correct,
      marks_awarded: grade.marks_awarded,
      correct_answer: parsedCorrectAnswer,
      numerical_tolerance: parsedTolerance,
      solution: row.solution,
      solution_steps: Array.isArray(row.solution_steps) ? row.solution_steps : [],
      options: parsedOptions,
    });
  }
}
