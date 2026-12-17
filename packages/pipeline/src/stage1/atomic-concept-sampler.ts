import { randomInt } from 'node:crypto';
import {
  AtomicConceptSchema,
  CURRENT_SYLLABUS_YEAR,
  IdeationCompositionSchema,
  IdeationRequestSchema,
  InorganicKnowledgeChunkSchema,
  PyqBlueprintSchema,
  SUB_BRANCH_TO_ROUTE,
  SUB_BRANCH_TO_SUBJECT,
  SubBranchSchema,
  isOutOfSyllabusTopic,
  type AtomicConcept,
  type ConceptCategory,
  type IdeationComposition,
  type IdeationRequest,
  type InorganicKnowledgeChunk,
  type PyqBlueprint,
  type QuestionType,
  type SubBranch,
} from '@jeelab/shared';
import { z } from 'zod';

export class IdeationSamplingError extends Error {
  readonly retryable = false as const;
  readonly subBranch: SubBranch;

  constructor(message: string, subBranch: SubBranch) {
    super(message);
    this.name = 'IdeationSamplingError';
    this.subBranch = subBranch;
  }
}

export interface SqlQueryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

export interface ChapterPyqWeight {
  readonly sub_branch: SubBranch;
  readonly chapter: string;
  readonly pyq_count: number;
}

export const ChapterPyqWeightSchema: z.ZodType<ChapterPyqWeight> = z.object({
  sub_branch: SubBranchSchema,
  chapter: z.string().trim().min(1),
  pyq_count: z.coerce.number().int().min(0),
});

export const RECENT_PUBLISHED_STEMS_LIMIT = 8;
export const RECENT_PUBLISHED_STEM_MAX_CHARS = 200;

export interface IdeationDataSource {
  fetchActiveConcepts(params: {
    sub_branch: SubBranch;
    syllabus_year: typeof CURRENT_SYLLABUS_YEAR;
    chapter?: string;
  }): Promise<readonly AtomicConcept[]>;
  fetchBlueprints(params: {
    sub_branch: SubBranch;
    chapter?: string;
  }): Promise<readonly PyqBlueprint[]>;
  fetchInorganicChunks?(params: {
    chapter?: string;
    limit?: number;
  }): Promise<readonly InorganicKnowledgeChunk[]>;
  fetchChapterPyqWeights?(params: {
    sub_branch: SubBranch;
  }): Promise<readonly ChapterPyqWeight[]>;
  fetchRecentPublishedStems?(params: {
    sub_branch: SubBranch;
    chapter: string;
    limit?: number;
  }): Promise<readonly string[]>;
  incrementBlueprintUsage?(blueprintId: string): Promise<void>;
}

export interface InMemoryIdeationPool {
  concepts: readonly unknown[];
  blueprints: readonly unknown[];
  inorganicChunks?: readonly unknown[];
  chapterPyqWeights?: readonly unknown[];
  publishedQuestions?: readonly unknown[];
}

export interface SubjectCompositionRule {
  readonly primaryCategories: readonly ConceptCategory[];
  readonly fallbackPrimaryCategories?: readonly ConceptCategory[];
  readonly minPrimary: 2;
  readonly maxPrimary: 3;
  readonly objectCategories: readonly ConceptCategory[];
  readonly requiresObject: boolean;
  readonly minInorganicChunks: number;
  readonly maxInorganicChunks: number;
}

export const SUBJECT_COMPOSITION_RULES: Record<SubBranch, SubjectCompositionRule> = {
  physics: {
    primaryCategories: ['law', 'theorem'],
    minPrimary: 2,
    maxPrimary: 3,
    objectCategories: ['apparatus', 'system'],
    requiresObject: true,
    minInorganicChunks: 0,
    maxInorganicChunks: 0,
  },
  physical_chem: {
    primaryCategories: ['law', 'theorem'],
    minPrimary: 2,
    maxPrimary: 3,
    objectCategories: ['apparatus', 'system'],
    requiresObject: true,
    minInorganicChunks: 0,
    maxInorganicChunks: 0,
  },
  math: {
    primaryCategories: ['theorem', 'identity'],
    minPrimary: 2,
    maxPrimary: 3,
    objectCategories: ['math_object'],
    requiresObject: true,
    minInorganicChunks: 0,
    maxInorganicChunks: 0,
  },
  organic_chem: {
    primaryCategories: ['reagent'],
    minPrimary: 2,
    maxPrimary: 3,
    objectCategories: ['scaffold'],
    requiresObject: true,
    minInorganicChunks: 0,
    maxInorganicChunks: 0,
  },
  inorganic_chem: {
    primaryCategories: ['law', 'theorem'],
    fallbackPrimaryCategories: ['system', 'apparatus'],
    minPrimary: 2,
    maxPrimary: 3,
    objectCategories: ['system', 'apparatus'],
    requiresObject: false,
    minInorganicChunks: 2,
    maxInorganicChunks: 3,
  },
};

export interface SampleIdeationOptions {
  strictChapter?: boolean;
  trackBlueprintUsage?: boolean;
  rng?: () => number;
}

const DEFAULT_QUESTION_TYPES_BY_BRANCH: Record<SubBranch, readonly QuestionType[]> = {
  physics: ['single_choice', 'multi_correct', 'numerical', 'match_list', 'paragraph'],
  physical_chem: ['single_choice', 'multi_correct', 'numerical', 'match_list', 'paragraph'],
  math: ['single_choice', 'multi_correct', 'numerical', 'match_list', 'paragraph'],
  organic_chem: ['single_choice', 'multi_correct', 'match_list', 'paragraph'],
  inorganic_chem: ['multi_correct', 'match_list'],
};

function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function rngIntInclusive(rng: () => number, min: number, max: number): number {
  if (max <= min) {
    return min;
  }
  return min + Math.floor(rng() * (max - min + 1));
}

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

function projectSafeAtomicConcept(raw: unknown): AtomicConcept | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const parsed = AtomicConceptSchema.safeParse({
    id: r.id,
    sub_branch: r.sub_branch,
    chapter: r.chapter,
    concept_name: r.concept_name,
    concept_category: r.concept_category,
    syllabus_year: r.syllabus_year,
    is_active: r.is_active,
  });
  return parsed.success ? parsed.data : null;
}

function projectSafeBlueprint(raw: unknown): PyqBlueprint | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const parsed = PyqBlueprintSchema.safeParse({
    id: r.id,
    subject: r.subject,
    sub_branch: r.sub_branch,
    chapter: r.chapter,
    abstract_pattern: r.abstract_pattern,
    usage_count: r.usage_count,
  });
  return parsed.success ? parsed.data : null;
}

function projectSafeInorganicChunk(raw: unknown): InorganicKnowledgeChunk | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const parsed = InorganicKnowledgeChunkSchema.safeParse({
    id: r.id,
    chapter: r.chapter,
    source: r.source,
    fact_text: r.fact_text,
    ...(r.cosine_similarity !== undefined
      ? { cosine_similarity: r.cosine_similarity }
      : {}),
  });
  return parsed.success ? parsed.data : null;
}

function projectSafeChapterWeight(raw: unknown): ChapterPyqWeight | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const parsed = ChapterPyqWeightSchema.safeParse({
    sub_branch: r.sub_branch,
    chapter: r.chapter,
    pyq_count: r.pyq_count,
  });
  return parsed.success ? parsed.data : null;
}

function clampRecentStemsLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return RECENT_PUBLISHED_STEMS_LIMIT;
  }
  return Math.max(1, Math.min(Math.trunc(limit), RECENT_PUBLISHED_STEMS_LIMIT));
}

/**
 * Collapses whitespace, strips inline `<svg>` markup, and truncates a question
 * stem/title to at most `maxChars` characters (default 200).
 */
export function normalizePublishedStem(
  raw: unknown,
  maxChars = RECENT_PUBLISHED_STEM_MAX_CHARS,
): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const safeMax = Math.max(1, Math.trunc(maxChars));
  const cleaned = raw
    .replace(/<\?xml[^?]*\?>\s*/gi, '')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, '[diagram]')
    .replace(/<svg\b[\s\S]*/gi, '[diagram]')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) {
    return null;
  }
  return cleaned.length <= safeMax ? cleaned : cleaned.slice(0, safeMax).trimEnd();
}

function deduplicateRecentStems(
  rawCandidates: readonly unknown[],
  limit: number,
): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const candidate of rawCandidates) {
    const stem = normalizePublishedStem(candidate, RECENT_PUBLISHED_STEM_MAX_CHARS);
    if (!stem) {
      continue;
    }
    const key = stem.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(stem);
    if (unique.length >= limit) {
      break;
    }
  }
  return unique;
}

/**
 * Fetches up to `limit` (default 8, max 8) first-200-char stems of the most
 * recently `published` questions in `(sub_branch, chapter)` from `public.questions`.
 */
export async function fetchRecentPublishedStemsFromDb(
  db: SqlQueryable,
  params: {
    sub_branch: SubBranch;
    chapter: string;
    limit?: number;
  },
): Promise<string[]> {
  const safeLimit = clampRecentStemsLimit(params.limit);
  const result = await db.query(
    `SELECT LEFT(statement, 400) AS statement
     FROM public.questions
     WHERE status = 'published'
       AND sub_branch = $1
       AND chapter = $2
     ORDER BY updated_at DESC, created_at DESC, id DESC
     LIMIT $3`,
    [params.sub_branch, params.chapter, safeLimit],
  );
  return deduplicateRecentStems(
    result.rows.map((row) => {
      if (typeof row === 'string') {
        return row;
      }
      if (!row || typeof row !== 'object') {
        return null;
      }
      const r = row as Record<string, unknown>;
      return r.stem ?? r.statement ?? r.title ?? r.topic ?? null;
    }),
    safeLimit,
  );
}

/**
 * Loads positive PYQ weights for a `sub_branch` from `public.chapter_pyq_weights`.
 */
export async function loadChapterPyqWeightsFromDb(
  db: SqlQueryable,
  subBranch: SubBranch,
): Promise<ChapterPyqWeight[]> {
  const result = await db.query(
    `SELECT sub_branch::text AS sub_branch, chapter, pyq_count
     FROM public.chapter_pyq_weights
     WHERE sub_branch = $1
       AND pyq_count > 0
     ORDER BY pyq_count DESC, chapter ASC`,
    [subBranch],
  );
  return result.rows
    .map(projectSafeChapterWeight)
    .filter((item): item is ChapterPyqWeight => item !== null);
}

/**
 * Selects a chapter with exact probability `weight / sum(weights)` using `rng`.
 */
export function sampleChapterByWeight(
  entries: ReadonlyArray<{ chapter: string; weight: number }>,
  rng: () => number,
): string {
  const positive = entries.filter(
    (entry) => Number.isFinite(entry.weight) && entry.weight > 0,
  );
  if (positive.length === 0) {
    throw new Error('sampleChapterByWeight requires at least one entry with positive weight');
  }

  const totalWeight = positive.reduce((sum, entry) => sum + entry.weight, 0);
  const u = Math.min(Math.max(rng(), 0), 1 - Number.EPSILON);
  let remaining = u * totalWeight;
  for (const entry of positive) {
    remaining -= entry.weight;
    if (remaining < 0) {
      return entry.chapter;
    }
  }
  return positive[positive.length - 1]!.chapter;
}

/**
 * Postgres-backed ideation data source querying ONLY `atomic_concepts`
 * (`syllabus_year = CURRENT_SYLLABUS_YEAR AND is_active = true`),
 * de-skinned `pyq_blueprints`, and `inorganic_knowledge_base`.
 */
export function createPostgresIdeationDataSource(db: SqlQueryable): IdeationDataSource {
  return {
    async fetchActiveConcepts({ sub_branch, syllabus_year }) {
      const result = await db.query(
        `SELECT id, sub_branch, chapter, concept_name, concept_category, syllabus_year, is_active
         FROM public.atomic_concepts
         WHERE sub_branch = $1
           AND syllabus_year = $2
           AND is_active = true
         ORDER BY id ASC`,
        [sub_branch, syllabus_year],
      );
      return result.rows
        .map(projectSafeAtomicConcept)
        .filter((item): item is AtomicConcept => item !== null);
    },

    async fetchBlueprints({ sub_branch }) {
      const result = await db.query(
        `SELECT id, subject, sub_branch, chapter, abstract_pattern, usage_count
         FROM public.pyq_blueprints
         WHERE sub_branch = $1
         ORDER BY usage_count ASC, id ASC`,
        [sub_branch],
      );
      return result.rows
        .map(projectSafeBlueprint)
        .filter((item): item is PyqBlueprint => item !== null);
    },

    async fetchInorganicChunks({ chapter, limit }) {
      const safeLimit = Math.max(1, Math.min(limit ?? 50, 200));
      const result = await db.query(
        `SELECT id, chapter, source, fact_text
         FROM public.inorganic_knowledge_base
         WHERE source = 'NCERT'
         ORDER BY CASE WHEN $1::text IS NOT NULL AND chapter = $1 THEN 0 ELSE 1 END ASC, id ASC
         LIMIT $2`,
        [chapter ?? null, safeLimit],
      );
      return result.rows
        .map(projectSafeInorganicChunk)
        .filter((item): item is InorganicKnowledgeChunk => item !== null);
    },

    async fetchChapterPyqWeights({ sub_branch }) {
      return loadChapterPyqWeightsFromDb(db, sub_branch);
    },

    async fetchRecentPublishedStems({ sub_branch, chapter, limit }) {
      return fetchRecentPublishedStemsFromDb(db, { sub_branch, chapter, limit });
    },

    async incrementBlueprintUsage(blueprintId: string) {
      await db.query(
        `UPDATE public.pyq_blueprints
         SET usage_count = usage_count + 1
         WHERE id = $1`,
        [blueprintId],
      );
    },
  };
}

/**
 * Deterministic in-memory ideation source for offline unit/property tests.
 * Projects strictly allowed schema fields and applies the same SQL filters
 * (`syllabus_year = CURRENT_SYLLABUS_YEAR AND is_active = true`).
 */
export function createInMemoryIdeationDataSource(
  pool: InMemoryIdeationPool,
): IdeationDataSource {
  const concepts = pool.concepts
    .map(projectSafeAtomicConcept)
    .filter((item): item is AtomicConcept => item !== null);
  const blueprints = pool.blueprints
    .map(projectSafeBlueprint)
    .filter((item): item is PyqBlueprint => item !== null);
  const inorganicChunks = (pool.inorganicChunks ?? [])
    .map(projectSafeInorganicChunk)
    .filter((item): item is InorganicKnowledgeChunk => item !== null);
  const chapterPyqWeights = (pool.chapterPyqWeights ?? [])
    .map(projectSafeChapterWeight)
    .filter((item): item is ChapterPyqWeight => item !== null);

  return {
    async fetchActiveConcepts({ sub_branch, syllabus_year }) {
      return concepts.filter(
        (c) =>
          c.sub_branch === sub_branch &&
          c.syllabus_year === syllabus_year &&
          c.is_active === true,
      );
    },

    async fetchBlueprints({ sub_branch }) {
      return blueprints
        .filter((bp) => bp.sub_branch === sub_branch)
        .sort((a, b) => a.usage_count - b.usage_count || a.id.localeCompare(b.id));
    },

    async fetchInorganicChunks({ chapter }) {
      if (!chapter) {
        return [...inorganicChunks];
      }
      const sameChapter = inorganicChunks.filter((c) => c.chapter === chapter);
      const others = inorganicChunks.filter((c) => c.chapter !== chapter);
      return [...sameChapter, ...others];
    },

    async fetchChapterPyqWeights({ sub_branch }) {
      return chapterPyqWeights
        .filter((w) => w.sub_branch === sub_branch && w.pyq_count > 0)
        .sort((a, b) => b.pyq_count - a.pyq_count || a.chapter.localeCompare(b.chapter));
    },

    async fetchRecentPublishedStems({ sub_branch, chapter, limit }) {
      const safeLimit = clampRecentStemsLimit(limit);
      const rawPublished = pool.publishedQuestions ?? [];
      const matching: Array<{ stem: string; sortTime: number; order: number }> = [];

      for (let i = 0; i < rawPublished.length; i += 1) {
        const raw = rawPublished[i];
        if (!raw || typeof raw !== 'object') {
          continue;
        }
        const r = raw as Record<string, unknown>;
        if (r.sub_branch !== sub_branch || r.chapter !== chapter) {
          continue;
        }
        const status = r.status === undefined ? 'published' : String(r.status);
        if (status !== 'published') {
          continue;
        }
        const stem = normalizePublishedStem(
          r.stem ?? r.statement ?? r.title ?? r.topic,
          RECENT_PUBLISHED_STEM_MAX_CHARS,
        );
        if (!stem) {
          continue;
        }
        const tsSource = r.updated_at ?? r.created_at;
        const parsedTs =
          tsSource instanceof Date
            ? tsSource.getTime()
            : typeof tsSource === 'number'
              ? tsSource
              : typeof tsSource === 'string'
                ? Date.parse(tsSource)
                : Number.NaN;
        matching.push({
          stem,
          sortTime: Number.isFinite(parsedTs) ? parsedTs : 0,
          order: i,
        });
      }

      matching.sort((a, b) => b.sortTime - a.sortTime || b.order - a.order);
      return deduplicateRecentStems(
        matching.map((entry) => entry.stem),
        safeLimit,
      );
    },
  };
}

function deduplicateConcepts(concepts: readonly AtomicConcept[]): AtomicConcept[] {
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const unique: AtomicConcept[] = [];

  for (const concept of concepts) {
    const normalizedName = concept.concept_name.trim().toLowerCase();
    if (seenIds.has(concept.id) || seenNames.has(normalizedName)) {
      continue;
    }
    seenIds.add(concept.id);
    seenNames.add(normalizedName);
    unique.push(concept);
  }
  return unique;
}

function prioritizeByChapter<T extends { chapter: string }>(
  items: readonly T[],
  targetChapter: string,
  strictChapter: boolean,
  rng: () => number,
): T[] {
  const matching = shuffleWithRng(
    items.filter((item) => item.chapter === targetChapter),
    rng,
  );
  if (strictChapter) {
    return matching;
  }
  const rest = shuffleWithRng(
    items.filter((item) => item.chapter !== targetChapter),
    rng,
  );
  return [...matching, ...rest];
}

function selectBlueprint(params: {
  blueprints: readonly PyqBlueprint[];
  subBranch: SubBranch;
  requestedChapter?: string;
  strictChapter: boolean;
  rng: () => number;
}): PyqBlueprint {
  const expectedSubject = SUB_BRANCH_TO_SUBJECT[params.subBranch];
  const safeBlueprints = params.blueprints.filter(
    (bp) =>
      bp.sub_branch === params.subBranch &&
      bp.subject === expectedSubject &&
      !isOutOfSyllabusTopic(bp.chapter, params.subBranch) &&
      !isOutOfSyllabusTopic(bp.abstract_pattern, params.subBranch),
  );

  const chapterMatched = params.requestedChapter
    ? safeBlueprints.filter((bp) => bp.chapter === params.requestedChapter)
    : [];

  let candidatePool: PyqBlueprint[];
  if (params.requestedChapter) {
    if (chapterMatched.length > 0) {
      candidatePool = chapterMatched;
    } else if (params.strictChapter) {
      throw new IdeationSamplingError(
        `No eligible de-skinned blueprint found for ${params.subBranch} chapter "${params.requestedChapter}"`,
        params.subBranch,
      );
    } else {
      candidatePool = safeBlueprints;
    }
  } else {
    candidatePool = safeBlueprints;
  }

  if (candidatePool.length === 0) {
    throw new IdeationSamplingError(
      `No eligible de-skinned blueprint found for sub_branch "${params.subBranch}"`,
      params.subBranch,
    );
  }

  const minUsage = Math.min(...candidatePool.map((bp) => bp.usage_count));
  const leastUsedPool = candidatePool.filter((bp) => bp.usage_count === minUsage);
  const picked = leastUsedPool[Math.floor(params.rng() * leastUsedPool.length)];
  if (!picked) {
    throw new IdeationSamplingError(
      `Failed to sample blueprint for sub_branch "${params.subBranch}"`,
      params.subBranch,
    );
  }
  return picked;
}

function selectInorganicChunks(params: {
  rawChunks: readonly InorganicKnowledgeChunk[];
  targetChapter: string;
  strictChapter: boolean;
  rng: () => number;
}): InorganicKnowledgeChunk[] {
  const seenIds = new Set<string>();
  const seenText = new Set<string>();
  const safeChunks: InorganicKnowledgeChunk[] = [];

  for (const raw of params.rawChunks) {
    const parsed = projectSafeInorganicChunk(raw);
    if (!parsed) {
      continue;
    }
    if (
      isOutOfSyllabusTopic(parsed.chapter, 'inorganic_chem') ||
      isOutOfSyllabusTopic(parsed.fact_text, 'inorganic_chem')
    ) {
      continue;
    }
    const normalizedText = parsed.fact_text.trim().toLowerCase();
    if (seenIds.has(parsed.id) || seenText.has(normalizedText)) {
      continue;
    }
    seenIds.add(parsed.id);
    seenText.add(normalizedText);
    safeChunks.push(parsed);
  }

  const sameChapter = shuffleWithRng(
    safeChunks.filter((c) => c.chapter === params.targetChapter),
    params.rng,
  );
  const otherChapters = params.strictChapter
    ? []
    : shuffleWithRng(
        safeChunks.filter((c) => c.chapter !== params.targetChapter),
        params.rng,
      );

  const prioritized = sameChapter.length >= 2 ? sameChapter : [...sameChapter, ...otherChapters];
  if (prioritized.length < 2) {
    throw new IdeationSamplingError(
      `Inorganic chemistry requires 2-3 grounded NCERT/JD_Lee chunks (found ${prioritized.length} for chapter "${params.targetChapter}")`,
      'inorganic_chem',
    );
  }

  const targetCount = prioritized.length === 2 ? 2 : rngIntInclusive(params.rng, 2, 3);
  return prioritized.slice(0, targetCount);
}

/**
 * Samples a syllabus-locked, novelty-first Stage 1 IdeationComposition from
 * `atomic_concepts` (`syllabus_year = CURRENT_SYLLABUS_YEAR AND is_active = true`),
 * 1 de-skinned `pyq_blueprints` entry, and (for inorganic) `inorganic_knowledge_base`.
 * Strictly enforces Section 5 Rule 1 (zero raw PYQ access) and subject composition rules.
 */
export async function sampleIdeationComposition(
  request: IdeationRequest,
  dataSource: IdeationDataSource,
  options: SampleIdeationOptions = {},
): Promise<IdeationComposition> {
  const validatedRequest = IdeationRequestSchema.parse(request);
  const subBranch = validatedRequest.sub_branch;
  const strictChapter = options.strictChapter ?? false;

  if (
    validatedRequest.chapter &&
    isOutOfSyllabusTopic(validatedRequest.chapter, subBranch)
  ) {
    throw new IdeationSamplingError(
      `Requested chapter "${validatedRequest.chapter}" is excluded from the ${CURRENT_SYLLABUS_YEAR} JEE Advanced syllabus`,
      subBranch,
    );
  }

  const seed = validatedRequest.seed ?? randomInt(0, 0x7fff_ffff);
  const rng = options.rng ?? createSeededRng(seed);

  const rawBlueprints = await dataSource.fetchBlueprints({
    sub_branch: subBranch,
    chapter: validatedRequest.chapter,
  });

  const normalizeActiveConcepts = (rawList: readonly AtomicConcept[]) =>
    deduplicateConcepts(
      rawList
        .map(projectSafeAtomicConcept)
        .filter((c): c is AtomicConcept => c !== null)
        .filter(
          (c) =>
            c.sub_branch === subBranch &&
            c.syllabus_year === CURRENT_SYLLABUS_YEAR &&
            c.is_active === true &&
            !isOutOfSyllabusTopic(c.concept_name, subBranch) &&
            !isOutOfSyllabusTopic(c.chapter, subBranch),
        ),
    );

  let targetChapter: string;
  let blueprint: PyqBlueprint;
  let syllabusLockedConcepts: AtomicConcept[];

  if (!validatedRequest.chapter) {
    // Load active concepts first so chapter weights strictly intersect active chapters across all sub-branches
    const rawConcepts = await dataSource.fetchActiveConcepts({
      sub_branch: subBranch,
      syllabus_year: CURRENT_SYLLABUS_YEAR,
    });
    syllabusLockedConcepts = normalizeActiveConcepts(rawConcepts);

    const activeChapters = [
      ...new Set(syllabusLockedConcepts.map((c) => c.chapter)),
    ].sort((a, b) => a.localeCompare(b));

    if (activeChapters.length === 0) {
      throw new IdeationSamplingError(
        `Sub-branch "${subBranch}" requires active ${CURRENT_SYLLABUS_YEAR} concepts`,
        subBranch,
      );
    }

    const activeChapterSet = new Set(activeChapters);
    const rawWeights = dataSource.fetchChapterPyqWeights
      ? await dataSource.fetchChapterPyqWeights({ sub_branch: subBranch })
      : [];

    const weightByChapter = new Map<string, number>();
    for (const rawWeight of rawWeights) {
      const parsedWeight = projectSafeChapterWeight(rawWeight);
      if (
        parsedWeight &&
        parsedWeight.sub_branch === subBranch &&
        parsedWeight.pyq_count > 0 &&
        activeChapterSet.has(parsedWeight.chapter) &&
        !isOutOfSyllabusTopic(parsedWeight.chapter, subBranch)
      ) {
        weightByChapter.set(parsedWeight.chapter, parsedWeight.pyq_count);
      }
    }

    const weightedEntries = activeChapters
      .map((ch) => ({ chapter: ch, weight: weightByChapter.get(ch) ?? 0 }))
      .filter((entry) => entry.weight > 0);

    targetChapter =
      weightedEntries.length > 0
        ? sampleChapterByWeight(weightedEntries, rng)
        : sampleChapterByWeight(
            activeChapters.map((ch) => ({ chapter: ch, weight: 1 })),
            rng,
          );

    blueprint = selectBlueprint({
      blueprints: rawBlueprints,
      subBranch,
      requestedChapter: targetChapter,
      strictChapter: false,
      rng,
    });
  } else {
    blueprint = selectBlueprint({
      blueprints: rawBlueprints,
      subBranch,
      requestedChapter: validatedRequest.chapter,
      strictChapter,
      rng,
    });

    targetChapter = validatedRequest.chapter ?? blueprint.chapter;

    const rawConcepts = await dataSource.fetchActiveConcepts({
      sub_branch: subBranch,
      syllabus_year: CURRENT_SYLLABUS_YEAR,
      chapter: targetChapter,
    });

    // Defense-in-depth filtering even if a custom dataSource fails to apply SQL filters.
    syllabusLockedConcepts = normalizeActiveConcepts(rawConcepts);
  }

  const rule = SUBJECT_COMPOSITION_RULES[subBranch];

  let apparatusOrObject: AtomicConcept | null = null;
  if (rule.requiresObject) {
    const objectCandidates = prioritizeByChapter(
      syllabusLockedConcepts.filter((c) => rule.objectCategories.includes(c.concept_category)),
      targetChapter,
      strictChapter,
      rng,
    );

    if (objectCandidates.length === 0) {
      throw new IdeationSamplingError(
        `No active ${CURRENT_SYLLABUS_YEAR} concept in categories [${rule.objectCategories.join(', ')}] available for "${subBranch}"`,
        subBranch,
      );
    }
    apparatusOrObject = objectCandidates[0]!;
  }

  const excludedId = apparatusOrObject?.id;
  const excludedName = apparatusOrObject?.concept_name.trim().toLowerCase();

  let primaryPool = syllabusLockedConcepts.filter(
    (c) =>
      c.id !== excludedId &&
      c.concept_name.trim().toLowerCase() !== excludedName &&
      rule.primaryCategories.includes(c.concept_category),
  );

  if (primaryPool.length < rule.minPrimary && rule.fallbackPrimaryCategories) {
    const fallbackPool = syllabusLockedConcepts.filter(
      (c) =>
        c.id !== excludedId &&
        c.concept_name.trim().toLowerCase() !== excludedName &&
        rule.fallbackPrimaryCategories!.includes(c.concept_category),
    );
    primaryPool = deduplicateConcepts([...primaryPool, ...fallbackPool]);
  }

  const prioritizedPrimary = prioritizeByChapter(
    primaryPool,
    targetChapter,
    strictChapter,
    rng,
  );

  if (prioritizedPrimary.length < rule.minPrimary) {
    throw new IdeationSamplingError(
      `Sub-branch "${subBranch}" requires at least ${rule.minPrimary} active ${CURRENT_SYLLABUS_YEAR} concepts in [${rule.primaryCategories.join(', ')}], found ${prioritizedPrimary.length}`,
      subBranch,
    );
  }

  const primaryCount =
    prioritizedPrimary.length === rule.minPrimary
      ? rule.minPrimary
      : rngIntInclusive(rng, rule.minPrimary, rule.maxPrimary);
  const selectedConcepts = prioritizedPrimary.slice(0, primaryCount);

  let inorganicChunks: InorganicKnowledgeChunk[] = [];
  if (subBranch === 'inorganic_chem') {
    const rawChunks = dataSource.fetchInorganicChunks
      ? await dataSource.fetchInorganicChunks({ chapter: targetChapter, limit: 50 })
      : [];
    inorganicChunks = selectInorganicChunks({
      rawChunks,
      targetChapter,
      strictChapter,
      rng,
    });
  }

  const defaultQuestionTypes = DEFAULT_QUESTION_TYPES_BY_BRANCH[subBranch];
  const questionType: QuestionType =
    validatedRequest.question_type ??
    defaultQuestionTypes[Math.floor(rng() * defaultQuestionTypes.length)]!;

  if (options.trackBlueprintUsage && dataSource.incrementBlueprintUsage) {
    await dataSource.incrementBlueprintUsage(blueprint.id);
  }

  return IdeationCompositionSchema.parse({
    batchId: validatedRequest.batchId,
    questionId: validatedRequest.questionId,
    subject: SUB_BRANCH_TO_SUBJECT[subBranch],
    sub_branch: subBranch,
    chapter: targetChapter,
    question_type: questionType,
    verification_route: SUB_BRANCH_TO_ROUTE[subBranch],
    syllabus_year: CURRENT_SYLLABUS_YEAR,
    selected_concepts: selectedConcepts,
    apparatus_or_object: apparatusOrObject,
    blueprint,
    inorganic_chunks: inorganicChunks,
  });
}
