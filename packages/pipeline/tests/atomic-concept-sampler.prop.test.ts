import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  ALLOWED_CHAPTERS_BY_SUB_BRANCH,
  CURRENT_SYLLABUS_YEAR,
  IdeationCompositionSchema,
  SUB_BRANCHES,
  SUB_BRANCH_TO_ROUTE,
  SUB_BRANCH_TO_SUBJECT,
  isOutOfSyllabusTopic,
  type AtomicConcept,
  type ConceptCategory,
  type InorganicKnowledgeChunk,
  type PyqBlueprint,
  type SubBranch,
} from '@jeelab/shared';
import {
  IdeationSamplingError,
  SUBJECT_COMPOSITION_RULES,
  createInMemoryIdeationDataSource,
  createPostgresIdeationDataSource,
  sampleIdeationComposition,
  type SqlQueryable,
} from '../src/stage1/atomic-concept-sampler.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const SAMPLER_SRC_PATH = resolve(THIS_DIR, '../src/stage1/atomic-concept-sampler.ts');

const BANNED_NOISE_NAMES = [
  'BJT Transistor Common-Emitter Amplifier',
  'Complete Elliptic Integral Evaluation',
  'Partial Differential Equations Heat Equation',
  'Woodward-Hoffmann Electrocyclic Ring Opening',
  'Amplitude Modulation Carrier Wave',
] as const;

function makeUuid(prefix: number, index: number): string {
  const p = prefix.toString(16).padStart(8, '0');
  const tail = index.toString(16).padStart(12, '0');
  return `${p}-0001-4000-8000-${tail}`;
}

function buildValidConcept(params: {
  id: string;
  subBranch: SubBranch;
  chapter: string;
  category: ConceptCategory;
  name: string;
  syllabusYear?: number;
  isActive?: boolean;
}): AtomicConcept & Record<string, unknown> {
  return {
    id: params.id,
    sub_branch: params.subBranch,
    chapter: params.chapter,
    concept_name: params.name,
    concept_category: params.category,
    syllabus_year: params.syllabusYear ?? CURRENT_SYLLABUS_YEAR,
    is_active: params.isActive ?? true,
  };
}

function buildRandomizedPoolArb() {
  return fc.record({
    subBranch: fc.constantFrom(...SUB_BRANCHES),
    seed: fc.integer({ min: 1, max: 1_000_000 }),
    primaryCount: fc.integer({ min: 2, max: 7 }),
    objectCount: fc.integer({ min: 1, max: 4 }),
    chunkCount: fc.integer({ min: 2, max: 6 }),
    blueprintCount: fc.integer({ min: 1, max: 4 }),
    noiseCount: fc.integer({ min: 0, max: 8 }),
    chapterIndices: fc.array(fc.integer({ min: 0, max: 15 }), { minLength: 10, maxLength: 10 }),
  });
}

describe('Task 3.4: Stage 1 Syllabus-Locked Atomic Concept Sampler (Property-Based)', () => {
  it('enforces Section 5 Rule 1, syllabus lock, uniqueness, and subject composition across 600 randomized pools', async () => {
    await fc.assert(
      fc.asyncProperty(buildRandomizedPoolArb(), async (cfg) => {
        const subBranch = cfg.subBranch;
        const rule = SUBJECT_COMPOSITION_RULES[subBranch];
        const chapters = ALLOWED_CHAPTERS_BY_SUB_BRANCH[subBranch];
        const pickChapter = (idx: number) => chapters[idx % chapters.length]!;

        const concepts: Array<Record<string, unknown>> = [];
        let uidCounter = 1;

        for (let i = 0; i < cfg.primaryCount; i += 1) {
          const cat = rule.primaryCategories[i % rule.primaryCategories.length]!;
          concepts.push({
            ...buildValidConcept({
              id: makeUuid(100, uidCounter++),
              subBranch,
              chapter: pickChapter(cfg.chapterIndices[i % cfg.chapterIndices.length]!),
              category: cat,
              name: `${subBranch}_${cat}_concept_${i}_${cfg.seed}`,
            }),
            // Attempt raw PYQ injection on concept objects; sampler must strip/ignore.
            raw_pyq_statement: `LEAKED_RAW_PYQ_CONCEPT_${i}`,
          });
        }

        for (let i = 0; i < cfg.objectCount; i += 1) {
          const cat = rule.objectCategories[i % rule.objectCategories.length]!;
          concepts.push(
            buildValidConcept({
              id: makeUuid(200, uidCounter++),
              subBranch,
              chapter: pickChapter(cfg.chapterIndices[(i + 3) % cfg.chapterIndices.length]!),
              category: cat,
              name: `${subBranch}_${cat}_object_${i}_${cfg.seed}`,
            }),
          );
        }

        // Inject contaminated entries: wrong syllabus_year, is_active=false, wrong sub_branch, banned topics
        for (let i = 0; i < cfg.noiseCount; i += 1) {
          const otherBranch = SUB_BRANCHES[(SUB_BRANCHES.indexOf(subBranch) + 1) % SUB_BRANCHES.length]!;
          const bannedName = BANNED_NOISE_NAMES[i % BANNED_NOISE_NAMES.length]!;
          const mode = i % 4;
          concepts.push(
            buildValidConcept({
              id: makeUuid(900, uidCounter++),
              subBranch: mode === 2 ? otherBranch : subBranch,
              chapter: pickChapter(i),
              category: rule.primaryCategories[0]!,
              name: mode === 3 ? bannedName : `Stale_Inactive_${i}_${cfg.seed}`,
              syllabusYear: mode === 0 ? CURRENT_SYLLABUS_YEAR - 2 : CURRENT_SYLLABUS_YEAR,
              isActive: mode === 1 ? false : true,
            }),
          );
        }

        const blueprints: Array<Record<string, unknown>> = [];
        for (let i = 0; i < cfg.blueprintCount; i += 1) {
          blueprints.push({
            id: makeUuid(300, i + 1),
            subject: SUB_BRANCH_TO_SUBJECT[subBranch],
            sub_branch: subBranch,
            chapter: pickChapter(cfg.chapterIndices[i % cfg.chapterIndices.length]!),
            abstract_pattern: `Abstract multi-step reasoning pattern #${i} for ${subBranch}`,
            usage_count: i % 3,
            // Attempt raw PYQ injection on blueprint rows.
            raw_pyq_statement: `LEAKED_RAW_PYQ_BLUEPRINT_${i}`,
            pyq_text: 'Old JEE problem text must never enter composition',
          });
        }
        // Add an out-of-syllabus blueprint that must never be picked
        blueprints.push({
          id: makeUuid(399, 999),
          subject: SUB_BRANCH_TO_SUBJECT[subBranch],
          sub_branch: subBranch,
          chapter: pickChapter(0),
          abstract_pattern: 'Apply complete elliptic integral and BJT transistor bias',
          usage_count: 0,
        });

        const inorganicChunks: Array<Record<string, unknown>> = [];
        for (let i = 0; i < cfg.chunkCount; i += 1) {
          inorganicChunks.push({
            id: makeUuid(400, i + 1),
            chapter: pickChapter(cfg.chapterIndices[i % cfg.chapterIndices.length]!),
            source: i % 2 === 0 ? 'NCERT' : 'JD_Lee',
            fact_text: `Verified inorganic fact #${i} (seed=${cfg.seed}) on ligand splitting and reactivity.`,
          });
        }

        const dataSource = createInMemoryIdeationDataSource({
          concepts,
          blueprints,
          inorganicChunks,
        });

        const composition = await sampleIdeationComposition(
          {
            batchId: makeUuid(500, 1),
            questionId: makeUuid(600, cfg.seed),
            sub_branch: subBranch,
            seed: cfg.seed,
          },
          dataSource,
        );

        // 1. Strict schema validation (rejects any unknown/raw-PYQ fields)
        const parsed = IdeationCompositionSchema.parse(composition);

        // 2. Syllabus year lock and active lock
        expect(parsed.syllabus_year).toBe(CURRENT_SYLLABUS_YEAR);
        expect(parsed.sub_branch).toBe(subBranch);
        expect(parsed.subject).toBe(SUB_BRANCH_TO_SUBJECT[subBranch]);
        expect(parsed.verification_route).toBe(SUB_BRANCH_TO_ROUTE[subBranch]);

        // 3. Cardinality & uniqueness of selected concepts
        expect(parsed.selected_concepts.length).toBeGreaterThanOrEqual(2);
        expect(parsed.selected_concepts.length).toBeLessThanOrEqual(3);

        const selectedIds = parsed.selected_concepts.map((c) => c.id);
        const selectedNames = parsed.selected_concepts.map((c) => c.concept_name.toLowerCase());
        expect(new Set(selectedIds).size).toBe(selectedIds.length);
        expect(new Set(selectedNames).size).toBe(selectedNames.length);

        for (const concept of parsed.selected_concepts) {
          expect(concept.syllabus_year).toBe(CURRENT_SYLLABUS_YEAR);
          expect(concept.is_active).toBe(true);
          expect(concept.sub_branch).toBe(subBranch);
          expect(isOutOfSyllabusTopic(concept.concept_name, subBranch)).toBe(false);
          expect(rule.primaryCategories).toContain(concept.concept_category);
        }

        // 4. Subject composition invariants
        if (subBranch === 'inorganic_chem') {
          expect(parsed.inorganic_chunks.length).toBeGreaterThanOrEqual(2);
          expect(parsed.inorganic_chunks.length).toBeLessThanOrEqual(3);
          const chunkIds = parsed.inorganic_chunks.map((c) => c.id);
          expect(new Set(chunkIds).size).toBe(chunkIds.length);
          for (const chunk of parsed.inorganic_chunks) {
            expect(['NCERT', 'JD_Lee']).toContain(chunk.source);
          }
        } else {
          expect(parsed.apparatus_or_object).not.toBeNull();
          const obj = parsed.apparatus_or_object!;
          expect(obj.syllabus_year).toBe(CURRENT_SYLLABUS_YEAR);
          expect(obj.is_active).toBe(true);
          expect(obj.sub_branch).toBe(subBranch);
          expect(rule.objectCategories).toContain(obj.concept_category);
          expect(selectedIds).not.toContain(obj.id);
          expect(parsed.inorganic_chunks).toEqual([]);
        }

        // 5. Blueprint cleanliness & zero raw PYQ injection
        expect(isOutOfSyllabusTopic(parsed.blueprint.abstract_pattern, subBranch)).toBe(false);
        const serialized = JSON.stringify(parsed);
        expect(serialized).not.toContain('LEAKED_RAW_PYQ_');
        expect(serialized).not.toContain('Old JEE problem text');
        expect('raw_pyq_statement' in parsed.blueprint).toBe(false);
      }),
      { numRuns: 600 },
    );
  });

  it('produces identical compositions for identical seed and pool (deterministic reproducibility)', async () => {
    const dataSource = createInMemoryIdeationDataSource({
      concepts: [
        buildValidConcept({
          id: makeUuid(1, 1),
          subBranch: 'math',
          chapter: 'Matrices and Determinants',
          category: 'theorem',
          name: 'Cayley-Hamilton Characteristic Polynomial',
        }),
        buildValidConcept({
          id: makeUuid(1, 2),
          subBranch: 'math',
          chapter: 'Matrices and Determinants',
          category: 'identity',
          name: 'Adjoint Determinant Identity',
        }),
        buildValidConcept({
          id: makeUuid(1, 3),
          subBranch: 'math',
          chapter: 'Sequences and Series',
          category: 'theorem',
          name: 'Cauchy-Schwarz Inequality',
        }),
        buildValidConcept({
          id: makeUuid(1, 4),
          subBranch: 'math',
          chapter: 'Matrices and Determinants',
          category: 'math_object',
          name: '3x3 Skew-Symmetric Real Matrix',
        }),
      ],
      blueprints: [
        {
          id: makeUuid(2, 1),
          subject: 'Mathematics',
          sub_branch: 'math',
          chapter: 'Matrices and Determinants',
          abstract_pattern: 'Reduce matrix powers via characteristic polynomial.',
          usage_count: 0,
        },
      ],
    });

    const req = {
      batchId: makeUuid(3, 1),
      questionId: makeUuid(4, 1),
      sub_branch: 'math' as const,
      chapter: 'Matrices and Determinants',
      seed: 424242,
    };

    const first = await sampleIdeationComposition(req, dataSource);
    const second = await sampleIdeationComposition(req, dataSource);
    expect(first).toEqual(second);
  });

  it('rejects insufficient, stale-year, inactive, or banned out-of-syllabus pools cleanly', async () => {
    const staleOnlySource = createInMemoryIdeationDataSource({
      concepts: [
        buildValidConcept({
          id: makeUuid(1, 1),
          subBranch: 'physics',
          chapter: 'Kinematics',
          category: 'law',
          name: 'Old syllabus law',
          syllabusYear: 2024,
          isActive: true,
        }),
        buildValidConcept({
          id: makeUuid(1, 2),
          subBranch: 'physics',
          chapter: 'Kinematics',
          category: 'law',
          name: 'Deactivated law',
          syllabusYear: CURRENT_SYLLABUS_YEAR,
          isActive: false,
        }),
        buildValidConcept({
          id: makeUuid(1, 3),
          subBranch: 'physics',
          chapter: 'Kinematics',
          category: 'apparatus',
          name: 'BJT transistor test bench',
          syllabusYear: CURRENT_SYLLABUS_YEAR,
          isActive: true,
        }),
      ],
      blueprints: [
        {
          id: makeUuid(2, 1),
          subject: 'Physics',
          sub_branch: 'physics',
          chapter: 'Kinematics',
          abstract_pattern: 'Couple constraints across frames.',
          usage_count: 0,
        },
      ],
    });

    await expect(
      sampleIdeationComposition(
        {
          batchId: makeUuid(3, 1),
          questionId: makeUuid(4, 1),
          sub_branch: 'physics',
        },
        staleOnlySource,
      ),
    ).rejects.toBeInstanceOf(IdeationSamplingError);

    await expect(
      sampleIdeationComposition(
        {
          batchId: makeUuid(3, 1),
          questionId: makeUuid(4, 2),
          sub_branch: 'math',
          chapter: 'Elliptic integrals',
        },
        staleOnlySource,
      ),
    ).rejects.toBeInstanceOf(IdeationSamplingError);
  });

  it('queries Postgres tables strictly with syllabus_year = CURRENT_SYLLABUS_YEAR AND is_active = true and zero pyq_archive access', async () => {
    const samplerSrc = readFileSync(SAMPLER_SRC_PATH, 'utf8');
    expect(samplerSrc).not.toMatch(/pyq_archive|raw_pyq/i);
    expect(samplerSrc).toContain('syllabus_year = $2');
    expect(samplerSrc).toContain('is_active = true');

    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const mockDb: SqlQueryable = {
      async query(sql, params) {
        queries.push({ sql, params });
        if (sql.includes('FROM public.pyq_blueprints')) {
          return {
            rows: [
              {
                id: makeUuid(2, 1),
                subject: 'Chemistry',
                sub_branch: 'organic_chem',
                chapter: 'Haloalkanes and Haloarenes',
                abstract_pattern: 'Track competing SN2 vs E2 stereochemistry.',
                usage_count: 0,
              } satisfies PyqBlueprint as unknown as Record<string, unknown>,
            ],
          };
        }
        if (sql.includes('FROM public.atomic_concepts')) {
          return {
            rows: [
              buildValidConcept({
                id: makeUuid(1, 1),
                subBranch: 'organic_chem',
                chapter: 'Haloalkanes and Haloarenes',
                category: 'scaffold',
                name: 'Optically Active Secondary Alkyl Halide',
              }),
              buildValidConcept({
                id: makeUuid(1, 2),
                subBranch: 'organic_chem',
                chapter: 'Haloalkanes and Haloarenes',
                category: 'reagent',
                name: 'NaI in Dry Acetone',
              }),
              buildValidConcept({
                id: makeUuid(1, 3),
                subBranch: 'organic_chem',
                chapter: 'Haloalkanes and Haloarenes',
                category: 'reagent',
                name: 'Alcoholic KOH with Heat',
              }),
            ],
          };
        }
        return { rows: [] };
      },
    };

    const pgSource = createPostgresIdeationDataSource(mockDb);
    const comp = await sampleIdeationComposition(
      {
        batchId: randomUUID(),
        questionId: randomUUID(),
        sub_branch: 'organic_chem',
        seed: 7,
      },
      pgSource,
      { trackBlueprintUsage: true },
    );

    expect(comp.apparatus_or_object?.concept_category).toBe('scaffold');
    expect(comp.selected_concepts.every((c) => c.concept_category === 'reagent')).toBe(true);
    expect(queries.some((q) => q.sql.includes('FROM public.atomic_concepts'))).toBe(true);
    const conceptQuery = queries.find((q) => q.sql.includes('FROM public.atomic_concepts'))!;
    expect(conceptQuery.params).toEqual(['organic_chem', CURRENT_SYLLABUS_YEAR]);
    expect(queries.some((q) => q.sql.includes('UPDATE public.pyq_blueprints'))).toBe(true);
    expect(queries.every((q) => !/pyq_archive/i.test(q.sql))).toBe(true);
  });

  it('routes inorganic_chem grounding strictly to NCERT/JD_Lee chunks and enforces >= 2 chunks', async () => {
    const querySpy = vi.fn(async (sql: string) => {
      if (sql.includes('FROM public.pyq_blueprints')) {
        return {
          rows: [
            {
              id: makeUuid(2, 24),
              subject: 'Chemistry',
              sub_branch: 'inorganic_chem',
              chapter: 'Coordination Compounds',
              abstract_pattern: 'Correlate crystal field splitting with magnetic moment.',
              usage_count: 0,
            },
          ],
        };
      }
      if (sql.includes('FROM public.atomic_concepts')) {
        return {
          rows: [
            buildValidConcept({
              id: makeUuid(1, 162),
              subBranch: 'inorganic_chem',
              chapter: 'Coordination Compounds',
              category: 'law',
              name: 'Crystal Field Splitting and Spectrochemical Series',
            }),
            buildValidConcept({
              id: makeUuid(1, 163),
              subBranch: 'inorganic_chem',
              chapter: 'Coordination Compounds',
              category: 'law',
              name: 'Spin-Only Magnetic Moment',
            }),
          ],
        };
      }
      if (sql.includes('FROM public.inorganic_knowledge_base')) {
        return {
          rows: [
            {
              id: makeUuid(3, 1),
              chapter: 'Coordination Compounds',
              source: 'NCERT',
              fact_text: 'CN- and CO are strong-field ligands.',
            },
            {
              id: makeUuid(3, 2),
              chapter: 'Coordination Compounds',
              source: 'JD_Lee',
              fact_text: '[Ni(CN)4]2- is square planar and diamagnetic.',
            },
          ] satisfies InorganicKnowledgeChunk[] as unknown as Record<string, unknown>[],
        };
      }
      return { rows: [] };
    });

    const pgSource = createPostgresIdeationDataSource({ query: querySpy });
    const comp = await sampleIdeationComposition(
      {
        batchId: randomUUID(),
        questionId: randomUUID(),
        sub_branch: 'inorganic_chem',
        seed: 12,
      },
      pgSource,
    );

    expect(comp.verification_route).toBe('rag');
    expect(comp.inorganic_chunks).toHaveLength(2);
    expect(['multi_correct', 'match_list']).toContain(comp.question_type);
  });
});
