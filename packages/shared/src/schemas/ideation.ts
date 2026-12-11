import { z } from 'zod';
import { CURRENT_SYLLABUS_YEAR } from '../constants/syllabus.js';
import {
  QuestionTypeSchema,
  SubBranchSchema,
  SubjectSchema,
  VerificationRouteSchema,
} from './question.js';

/**
 * Stage 1 Ideation & Grounding Schemas (Section 4B + Section 5 Rule 1).
 * Strictly forbids raw PYQ problem statements from entering generation prompts.
 */

export const CONCEPT_CATEGORIES = [
  'law',
  'theorem',
  'identity',
  'apparatus',
  'system',
  'math_object',
  'scaffold',
  'reagent',
] as const;

export const ConceptCategorySchema = z.enum(CONCEPT_CATEGORIES);
export type ConceptCategory = z.infer<typeof ConceptCategorySchema>;

export const AtomicConceptSchema = z
  .object({
    id: z.uuid(),
    sub_branch: SubBranchSchema,
    chapter: z.string().trim().min(1),
    concept_name: z.string().trim().min(1),
    concept_category: ConceptCategorySchema,
    syllabus_year: z.number().int().positive(),
    is_active: z.boolean().default(true),
  })
  .strict();
export type AtomicConcept = z.infer<typeof AtomicConceptSchema>;

export const PyqBlueprintSchema = z
  .object({
    id: z.uuid(),
    subject: SubjectSchema,
    sub_branch: SubBranchSchema,
    chapter: z.string().trim().min(1),
    abstract_pattern: z.string().trim().min(1),
    usage_count: z.number().int().nonnegative().default(0),
  })
  .strict();
export type PyqBlueprint = z.infer<typeof PyqBlueprintSchema>;

export const InorganicSourceSchema = z.enum(['NCERT', 'JD_Lee']);
export type InorganicSource = z.infer<typeof InorganicSourceSchema>;

export const InorganicKnowledgeChunkSchema = z
  .object({
    id: z.uuid(),
    chapter: z.string().trim().min(1),
    source: InorganicSourceSchema,
    fact_text: z.string().trim().min(1),
    cosine_similarity: z.number().min(-1).max(1).optional(),
  })
  .strict();
export type InorganicKnowledgeChunk = z.infer<typeof InorganicKnowledgeChunkSchema>;

export const IdeationRequestSchema = z
  .object({
    batchId: z.uuid(),
    questionId: z.uuid(),
    sub_branch: SubBranchSchema,
    chapter: z.string().trim().min(1).optional(),
    question_type: QuestionTypeSchema.optional(),
    seed: z.number().int().nonnegative().optional(),
  })
  .strict();
export type IdeationRequest = z.infer<typeof IdeationRequestSchema>;

export const IdeationCompositionSchema = z
  .object({
    batchId: z.uuid(),
    questionId: z.uuid(),
    subject: SubjectSchema,
    sub_branch: SubBranchSchema,
    chapter: z.string().trim().min(1),
    question_type: QuestionTypeSchema,
    verification_route: VerificationRouteSchema,
    syllabus_year: z.literal(CURRENT_SYLLABUS_YEAR),
    selected_concepts: z.array(AtomicConceptSchema).min(2).max(4),
    apparatus_or_object: AtomicConceptSchema.nullable(),
    blueprint: PyqBlueprintSchema,
    inorganic_chunks: z.array(InorganicKnowledgeChunkSchema).default([]),
  })
  .strict()
  .superRefine((comp, ctx) => {
    for (const concept of comp.selected_concepts) {
      if (concept.syllabus_year !== CURRENT_SYLLABUS_YEAR || !concept.is_active) {
        ctx.addIssue({
          code: 'custom',
          path: ['selected_concepts'],
          message: `concept "${concept.concept_name}" must be active and locked to syllabus_year=${CURRENT_SYLLABUS_YEAR}`,
        });
      }
      if (concept.sub_branch !== comp.sub_branch) {
        ctx.addIssue({
          code: 'custom',
          path: ['selected_concepts'],
          message: `concept "${concept.concept_name}" sub_branch "${concept.sub_branch}" mismatches composition "${comp.sub_branch}"`,
        });
      }
    }

    if (comp.sub_branch === 'inorganic_chem') {
      if (comp.inorganic_chunks.length < 2 || comp.inorganic_chunks.length > 3) {
        ctx.addIssue({
          code: 'custom',
          path: ['inorganic_chunks'],
          message: 'inorganic_chem ideation requires 2 to 3 grounded NCERT/JD_Lee chunks',
        });
      }
    } else if (comp.apparatus_or_object === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['apparatus_or_object'],
        message: `${comp.sub_branch} ideation requires a selected apparatus, system, math_object, or scaffold`,
      });
    }
  });

export type IdeationComposition = z.infer<typeof IdeationCompositionSchema>;
