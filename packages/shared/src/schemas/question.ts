import { z } from 'zod';
import {
  DIFFICULTY_LEVELS,
  EMBEDDING_DIMENSIONS,
  MAX_REPAIR_ATTEMPTS,
  QUESTION_STATUSES,
  QUESTION_TYPES,
  SOLVER_AGREEMENT_TYPES,
  SUB_BRANCH_TO_ROUTE,
  VERIFICATION_ROUTES,
} from '../constants/state-machine.js';
import {
  SUB_BRANCHES,
  SUB_BRANCH_TO_SUBJECT,
  SUBJECTS,
} from '../constants/syllabus.js';

export const SubjectSchema = z.enum(SUBJECTS);
export const SubBranchSchema = z.enum(SUB_BRANCHES);
export const QuestionStatusSchema = z.enum(QUESTION_STATUSES);
export const QuestionTypeSchema = z.enum(QUESTION_TYPES);
export const VerificationRouteSchema = z.enum(VERIFICATION_ROUTES);
export const SolverAgreementTypeSchema = z.enum(SOLVER_AGREEMENT_TYPES);
export const DifficultyLevelSchema = z.enum(DIFFICULTY_LEVELS);

export const NumericalToleranceSchema = z
  .object({
    min: z.number().finite(),
    max: z.number().finite(),
  })
  .refine((val) => val.min < val.max, {
    message: 'numerical_tolerance requires min < max',
  });
export type NumericalTolerance = z.infer<typeof NumericalToleranceSchema>;

function nullToUndefined(value: unknown): unknown {
  return value === null ? undefined : value;
}

export const QuestionOptionItemSchema = z.object({
  key: z.string().trim().min(1),
  text: z.string().trim().min(1),
  misconception: z.preprocess(
    nullToUndefined,
    z.string().trim().min(1).optional(),
  ),
});
export type QuestionOptionItem = z.infer<typeof QuestionOptionItemSchema>;

export const MatchListItemSchema = z.object({
  key: z.string().trim().min(1),
  text: z.string().trim().min(1),
});
export type MatchListItem = z.infer<typeof MatchListItemSchema>;

export const MatchListOptionsSchema = z.object({
  list_i: z.array(MatchListItemSchema).min(2),
  list_ii: z.array(MatchListItemSchema).min(2),
  choices: z.preprocess(
    nullToUndefined,
    z.array(QuestionOptionItemSchema).min(2).optional(),
  ),
});
export type MatchListOptions = z.infer<typeof MatchListOptionsSchema>;

export const ParagraphSubQuestionSchema = z.object({
  id: z.string().trim().min(1),
  prompt: z.string().trim().min(1),
  question_type: z.enum(['single_choice', 'multi_correct', 'numerical']),
  options: z.preprocess(
    nullToUndefined,
    z.array(QuestionOptionItemSchema).min(2).optional(),
  ),
  numerical_tolerance: z.preprocess(
    nullToUndefined,
    NumericalToleranceSchema.optional(),
  ),
});
export type ParagraphSubQuestion = z.infer<typeof ParagraphSubQuestionSchema>;

export const ParagraphOptionsSchema = z.object({
  stem: z.string().trim().min(1),
  sub_questions: z.array(ParagraphSubQuestionSchema).min(1),
});
export type ParagraphOptions = z.infer<typeof ParagraphOptionsSchema>;

export const QuestionOptionsSchema = z.union([
  z.array(QuestionOptionItemSchema).min(2),
  MatchListOptionsSchema,
  ParagraphOptionsSchema,
  z.null(),
]);
export type QuestionOptions = z.infer<typeof QuestionOptionsSchema>;

export const MatchListMappingAnswerSchema = z.record(
  z.string().trim().min(1),
  z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)]),
);

export const ParagraphAnswerMapSchema = z.record(
  z.string().trim().min(1),
  z.union([
    z.string().trim().min(1),
    z.array(z.string().trim().min(1)).min(1),
    z.number().finite(),
  ]),
);

export const CorrectAnswerSchema = z.union([
  z.string().trim().min(1),
  z.array(z.string().trim().min(1)).min(1),
  z.number().finite(),
  MatchListMappingAnswerSchema,
  ParagraphAnswerMapSchema,
]);
export type CorrectAnswer = z.infer<typeof CorrectAnswerSchema>;

export const SolutionStepSchema = z.object({
  step_number: z.number().int().positive(),
  title: z.string().trim().min(1),
  explanation: z.string().trim().min(1),
  latex: z.preprocess(nullToUndefined, z.string().trim().min(1).optional()),
});
export type SolutionStep = z.infer<typeof SolutionStepSchema>;

export const EmbeddingVectorSchema = z
  .array(z.number().finite())
  .length(EMBEDDING_DIMENSIONS, {
    message: `embedding must have exactly ${EMBEDDING_DIMENSIONS} dimensions`,
  });
export type EmbeddingVector = z.infer<typeof EmbeddingVectorSchema>;

function hasUniqueOptionKeys(items: ReadonlyArray<{ key: string }>): boolean {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.key)) {
      return false;
    }
    seen.add(item.key);
  }
  return true;
}

export const QuestionDraftBaseSchema = z.object({
  batch_id: z.uuid().nullable().optional(),
  statement: z.string().trim().min(1),
  options: QuestionOptionsSchema,
  correct_answer: CorrectAnswerSchema,
  numerical_tolerance: NumericalToleranceSchema.nullable().optional(),
  question_type: QuestionTypeSchema,
  solution: z.string().trim().min(1),
  solution_steps: z.array(SolutionStepSchema).min(1),
  declared_constants: z.record(z.string().trim().min(1), z.number().finite()).default({}),
  diagram_source: z.string().trim().min(1).nullable().optional(),
  diagram_url: z.string().trim().min(1).nullable().optional(),
  verification_route: VerificationRouteSchema,
  atomic_concepts: z.array(z.string().trim().min(1)).min(1),
  apparatus_or_object: z.string().trim().min(1).nullable().optional(),
  blueprint_id: z.uuid().nullable().optional(),
  verification_script: z.string().trim().min(1),
  verification_output: z.record(z.string(), z.unknown()),
  distractors_verified: z.boolean().default(false),
  subject: SubjectSchema,
  sub_branch: SubBranchSchema,
  chapter: z.string().trim().min(1),
  topic: z.string().trim().min(1).nullable().optional(),
  difficulty: DifficultyLevelSchema.default('hard'),
  estimated_solve_time: z.number().int().positive().nullable().optional(),
});

function validateQuestionStructure(
  data: z.infer<typeof QuestionDraftBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  const expectedSubject = SUB_BRANCH_TO_SUBJECT[data.sub_branch];
  if (data.subject !== expectedSubject) {
    ctx.addIssue({
      code: 'custom',
      path: ['subject'],
      message: `sub_branch "${data.sub_branch}" belongs to subject "${expectedSubject}", got "${data.subject}"`,
    });
  }

  const expectedRoute = SUB_BRANCH_TO_ROUTE[data.sub_branch];
  if (data.verification_route !== expectedRoute) {
    ctx.addIssue({
      code: 'custom',
      path: ['verification_route'],
      message: `sub_branch "${data.sub_branch}" must route to "${expectedRoute}", got "${data.verification_route}"`,
    });
  }

  switch (data.question_type) {
    case 'single_choice': {
      if (!Array.isArray(data.options) || data.options.length < 2) {
        ctx.addIssue({
          code: 'custom',
          path: ['options'],
          message: 'single_choice requires an array of at least 2 options',
        });
        return;
      }
      if (!hasUniqueOptionKeys(data.options)) {
        ctx.addIssue({
          code: 'custom',
          path: ['options'],
          message: 'option keys must be unique',
        });
      }
      if (typeof data.correct_answer !== 'string') {
        ctx.addIssue({
          code: 'custom',
          path: ['correct_answer'],
          message: 'single_choice correct_answer must be a single option key string',
        });
        return;
      }
      const optionKeys = new Set(data.options.map((opt) => opt.key));
      if (!optionKeys.has(data.correct_answer)) {
        ctx.addIssue({
          code: 'custom',
          path: ['correct_answer'],
          message: `single_choice correct_answer "${data.correct_answer}" is missing from options`,
        });
      }
      break;
    }

    case 'multi_correct': {
      if (!Array.isArray(data.options) || data.options.length < 2) {
        ctx.addIssue({
          code: 'custom',
          path: ['options'],
          message: 'multi_correct requires an array of at least 2 options',
        });
        return;
      }
      if (!hasUniqueOptionKeys(data.options)) {
        ctx.addIssue({
          code: 'custom',
          path: ['options'],
          message: 'option keys must be unique',
        });
      }
      if (!Array.isArray(data.correct_answer) || data.correct_answer.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['correct_answer'],
          message: 'multi_correct correct_answer must be a non-empty array of option keys',
        });
        return;
      }
      const uniqueAnswers = new Set(data.correct_answer);
      if (uniqueAnswers.size !== data.correct_answer.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['correct_answer'],
          message: 'multi_correct correct_answer must not contain duplicate keys',
        });
      }
      const optionKeys = new Set(data.options.map((opt) => opt.key));
      for (const ansKey of data.correct_answer) {
        if (!optionKeys.has(ansKey)) {
          ctx.addIssue({
            code: 'custom',
            path: ['correct_answer'],
            message: `multi_correct answer key "${ansKey}" is missing from options`,
          });
        }
      }
      break;
    }

    case 'numerical': {
      if (data.options !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['options'],
          message: 'numerical questions must set options to null',
        });
      }
      if (typeof data.correct_answer !== 'number' || !Number.isFinite(data.correct_answer)) {
        ctx.addIssue({
          code: 'custom',
          path: ['correct_answer'],
          message: 'numerical correct_answer must be a finite number',
        });
        return;
      }
      if (!data.numerical_tolerance) {
        ctx.addIssue({
          code: 'custom',
          path: ['numerical_tolerance'],
          message: 'numerical questions require numerical_tolerance { min, max }',
        });
        return;
      }
      if (
        data.correct_answer < data.numerical_tolerance.min ||
        data.correct_answer > data.numerical_tolerance.max
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['correct_answer'],
          message: `numerical correct_answer ${data.correct_answer} must fall within [${data.numerical_tolerance.min}, ${data.numerical_tolerance.max}]`,
        });
      }
      break;
    }

    case 'match_list': {
      const parsed = MatchListOptionsSchema.safeParse(data.options);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['options'],
          message: 'match_list requires options with list_i and list_ii entries',
        });
        return;
      }
      if (parsed.data.choices) {
        if (typeof data.correct_answer !== 'string') {
          ctx.addIssue({
            code: 'custom',
            path: ['correct_answer'],
            message: 'match_list with choice options requires a single option key string',
          });
          return;
        }
        const choiceKeys = new Set(parsed.data.choices.map((choice) => choice.key));
        if (!choiceKeys.has(data.correct_answer)) {
          ctx.addIssue({
            code: 'custom',
            path: ['correct_answer'],
            message: `match_list answer "${data.correct_answer}" is missing from choices`,
          });
        }
      } else {
        const mappingParsed = MatchListMappingAnswerSchema.safeParse(data.correct_answer);
        if (!mappingParsed.success) {
          ctx.addIssue({
            code: 'custom',
            path: ['correct_answer'],
            message: 'match_list without choices requires a key-to-target mapping object',
          });
        }
      }
      break;
    }

    case 'paragraph': {
      const parsed = ParagraphOptionsSchema.safeParse(data.options);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['options'],
          message: 'paragraph requires options with stem and sub_questions',
        });
        return;
      }
      const answersParsed = ParagraphAnswerMapSchema.safeParse(data.correct_answer);
      if (!answersParsed.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['correct_answer'],
          message: 'paragraph requires correct_answer keyed by sub_question id',
        });
        return;
      }
      for (const subQuestion of parsed.data.sub_questions) {
        if (!(subQuestion.id in answersParsed.data)) {
          ctx.addIssue({
            code: 'custom',
            path: ['correct_answer'],
            message: `paragraph missing answer for sub_question "${subQuestion.id}"`,
          });
        }
      }
      break;
    }
  }
}

export const QuestionDraftSchema = QuestionDraftBaseSchema.superRefine(
  validateQuestionStructure,
);
export type QuestionDraft = z.infer<typeof QuestionDraftSchema>;

export const QuestionRecordSchema = QuestionDraftBaseSchema.extend({
  id: z.uuid(),
  status: QuestionStatusSchema.default('draft'),
  vlm_verified: z.boolean().default(false),
  solver_a_model: z.string().trim().min(1).nullable().optional(),
  solver_b_model: z.string().trim().min(1).nullable().optional(),
  solver_agreement_type: SolverAgreementTypeSchema.nullable().optional(),
  repair_attempts: z.number().int().min(0).max(MAX_REPAIR_ATTEMPTS).default(0),
  total_tokens_used: z.number().int().nonnegative().default(0),
  estimated_cost_usd: z.number().nonnegative().default(0),
  quality_score: z.number().min(1).max(10).nullable().optional(),
  syllabus_verified: z.boolean().default(false),
  duplicate_similarity_score: z.number().min(-1).max(1).nullable().optional(),
  pyq_similarity_score: z.number().min(-1).max(1).nullable().optional(),
  embedding: EmbeddingVectorSchema.nullable().optional(),
  created_at: z.string().datetime({ offset: true }).optional(),
  updated_at: z.string().datetime({ offset: true }).optional(),
}).superRefine(validateQuestionStructure);

export type QuestionRecord = z.infer<typeof QuestionRecordSchema>;
