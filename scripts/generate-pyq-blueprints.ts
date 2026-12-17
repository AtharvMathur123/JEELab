import { GoogleGenAI, Type } from '@google/genai';
import { z } from 'zod';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  SUB_BRANCHES,
  SUB_BRANCH_TO_SUBJECT,
  type SubBranch,
  type Subject,
} from '@jeelab/shared';
import {
  createCliPgPool,
  getPositiveIntFlag,
  getStringFlag,
  isDirectCliExecution,
  loadCliEnv,
  parseCliFlags,
} from '../packages/pipeline/src/cli/cli-utils.js';
import {
  requireGeminiApiKey,
  requireVertexConfig,
  type PipelineEnv,
} from '../packages/pipeline/src/config/env.js';
import { isTransientError } from '../packages/pipeline/src/config/queues.js';
import { repairInvalidJsonEscapes } from '../packages/pipeline/src/llm/gemini-provider.js';

const DEFAULT_FLASH_MODEL = 'gemini-3.8-flash';
const DEFAULT_PER_CHAPTER = 5;
const CANDIDATE_BUFFER_PER_CHAPTER = 3;
const MIN_PYQ_SIMILARITY = 0.52;
const MAX_PYQ_SIMILARITY = 0.9;
const MAX_INTRA_CHAPTER_SIMILARITY = 0.88;
const EMBEDDING_CONCURRENCY = 4;
const MAX_RETRY_ATTEMPTS = 6;

const SUBJECT_ALIAS_MAP: Record<string, readonly SubBranch[]> = {
  physics: ['physics'],
  math: ['math'],
  mathematics: ['math'],
  physical_chem: ['physical_chem'],
  'physical-chem': ['physical_chem'],
  physical: ['physical_chem'],
  organic_chem: ['organic_chem'],
  'organic-chem': ['organic_chem'],
  organic: ['organic_chem'],
  inorganic_chem: ['inorganic_chem'],
  'inorganic-chem': ['inorganic_chem'],
  inorganic: ['inorganic_chem'],
  chemistry: ['physical_chem', 'organic_chem', 'inorganic_chem'],
  chem: ['physical_chem', 'organic_chem', 'inorganic_chem'],
  all: SUB_BRANCHES,
};

export interface GenerateBlueprintsCliOptions {
  readonly dryRun: boolean;
  readonly subBranches: readonly SubBranch[];
  readonly chapterFilter?: string;
  readonly perChapter: number;
  readonly replace: boolean;
  readonly help: boolean;
}

export interface ChapterConceptEntry {
  readonly concept_name: string;
  readonly concept_category: string;
}

export interface ChapterBlueprintTarget {
  readonly subject: Subject;
  readonly sub_branch: SubBranch;
  readonly chapter: string;
  readonly pyq_count: number | null;
  readonly concepts: readonly ChapterConceptEntry[];
}

export interface SynthesizedBlueprintCandidate {
  readonly abstract_pattern: string;
  readonly archetype_tag: string;
}

export interface ValidatedBlueprintCandidate extends SynthesizedBlueprintCandidate {
  readonly embedding: Float64Array;
  readonly maxPyqSim: number;
}

export interface ChapterGenerationStats {
  readonly subject: Subject;
  readonly sub_branch: SubBranch;
  readonly chapter: string;
  readonly generated: number;
  readonly pyqAligned: number;
  readonly dedupDropped: number;
  readonly inserted: number;
  readonly meanPyqSim: number;
}

const BlueprintCandidateSchema = z.object({
  abstract_pattern: z.string().trim().min(20),
  archetype_tag: z.string().trim().min(2),
});

const FlashBlueprintsResponseSchema = z.object({
  blueprints: z.array(BlueprintCandidateSchema),
});

export function resolveBlueprintSubBranches(rawSubject: string): SubBranch[] {
  const parts = rawSubject
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);

  if (parts.length === 0) {
    return [...SUB_BRANCHES];
  }

  const resolved: SubBranch[] = [];
  for (const part of parts) {
    const mapped = SUBJECT_ALIAS_MAP[part];
    if (!mapped) {
      throw new Error(
        `Unsupported --subject "${part}". Expected one of: ${Object.keys(SUBJECT_ALIAS_MAP).join(', ')}`,
      );
    }
    for (const branch of mapped) {
      if (!resolved.includes(branch)) {
        resolved.push(branch);
      }
    }
  }
  return resolved;
}

export function parseGenerateBlueprintsCliOptions(
  argv: readonly string[],
): GenerateBlueprintsCliOptions {
  const flags = parseCliFlags(argv);
  if (flags.get('help') === true) {
    return {
      dryRun: false,
      subBranches: SUB_BRANCHES,
      perChapter: DEFAULT_PER_CHAPTER,
      replace: false,
      help: true,
    };
  }

  const dryRun = flags.get('dry-run') === true;
  const rawSubject = getStringFlag(flags, 'subject') ?? 'all';
  const subBranches = resolveBlueprintSubBranches(rawSubject);
  const chapterFilter = getStringFlag(flags, 'chapter');
  const perChapter = getPositiveIntFlag(flags, 'per-chapter', DEFAULT_PER_CHAPTER);
  const replace = flags.get('replace') === true;

  return {
    dryRun,
    subBranches,
    chapterFilter,
    perChapter,
    replace,
    help: false,
  };
}

function printUsage(): void {
  console.log(
    [
      'Usage: npx tsx scripts/generate-pyq-blueprints.ts [options]',
      '',
      'Options:',
      '  --dry-run                Synthesize, embed, and validate candidates without DB writes',
      '  --subject=<branch|subj>  physics | math | physical_chem | organic_chem | inorganic_chem | chemistry | all (default: all)',
      '  --chapter=<name>         Optional exact chapter filter',
      `  --per-chapter=<n>        Target distinct blueprints per chapter (default: ${DEFAULT_PER_CHAPTER})`,
      '  --replace                Delete existing public.pyq_blueprints rows for each targeted (sub_branch, chapter) before inserting',
      '  --help, -h               Show this help message',
    ].join('\n'),
  );
}

/**
 * Computes L2 norm and returns a unit-normalized Float64Array (or zero vector if norm is 0).
 */
export function l2NormalizeFloat64(values: ArrayLike<number>): Float64Array {
  if (values.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dim vector for L2 normalization, got ${values.length}`,
    );
  }
  const out = new Float64Array(EMBEDDING_DIMENSIONS);
  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const val = values[i]!;
    if (!Number.isFinite(val)) {
      throw new Error(`Non-finite embedding value at index ${i}`);
    }
    out[i] = val;
    normSq += val * val;
  }

  if (normSq === 0) {
    return out;
  }

  const invNorm = 1 / Math.sqrt(normSq);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    out[i] = out[i]! * invNorm;
  }
  return out;
}

/**
 * Parses a PostgreSQL `pgvector` literal string `"[v1,v2,...]"` into an L2-normalized Float64Array.
 */
export function parsePgVectorText(raw: string): Float64Array {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    throw new Error(
      `Invalid pgvector literal format: expected "[...]", got "${trimmed.slice(0, 32)}"`,
    );
  }
  const inner = trimmed.slice(1, -1);
  const parts = inner.length === 0 ? [] : inner.split(',');
  if (parts.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dim pgvector embedding, got ${parts.length}`,
    );
  }
  const parsed = new Float64Array(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const num = Number(parts[i]);
    if (!Number.isFinite(num)) {
      throw new Error(`Non-finite pgvector coordinate at index ${i}`);
    }
    parsed[i] = num;
  }
  return l2NormalizeFloat64(parsed);
}

/**
 * Exact dot product between two unit-normalized Float64Array embeddings (cosine similarity).
 */
export function dotProductFloat64(a: Float64Array, b: Float64Array): number {
  let sum = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}

export function maxSimilarityAgainstPool(
  candidate: Float64Array,
  pool: readonly Float64Array[],
): number {
  if (pool.length === 0) {
    return 0;
  }
  let maxSim = -1;
  for (const refVec of pool) {
    const sim = dotProductFloat64(candidate, refVec);
    if (sim > maxSim) {
      maxSim = sim;
    }
  }
  return maxSim;
}

export function parseSynthesizedBlueprintsPayload(
  rawText: string | undefined,
): SynthesizedBlueprintCandidate[] {
  const trimmed = (rawText ?? '').trim();
  const unwrapped = trimmed.startsWith('```')
    ? trimmed
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '')
        .trim()
    : trimmed;

  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapped);
  } catch {
    parsed = JSON.parse(repairInvalidJsonEscapes(unwrapped));
  }

  return FlashBlueprintsResponseSchema.parse(parsed).blueprints;
}

function createGenAiClient(env: PipelineEnv): GoogleGenAI {
  const useVertex = env.GOOGLE_GENAI_USE_VERTEXAI || Boolean(env.GOOGLE_CLOUD_PROJECT);
  if (useVertex && env.GOOGLE_CLOUD_PROJECT) {
    const vertex = requireVertexConfig({
      GOOGLE_GENAI_USE_VERTEXAI: true,
      GOOGLE_CLOUD_PROJECT: env.GOOGLE_CLOUD_PROJECT,
      GOOGLE_CLOUD_LOCATION: env.GOOGLE_CLOUD_LOCATION,
    });
    return new GoogleGenAI({
      vertexai: true,
      project: vertex.project,
      location: vertex.location,
    });
  }

  return new GoogleGenAI({
    apiKey: requireGeminiApiKey(env.GEMINI_API_KEY),
  });
}

function resolveFlashModel(): string {
  return process.env.GEMINI_BLUEPRINT_MODEL?.trim() || DEFAULT_FLASH_MODEL;
}

function extractRetryDelayMs(error: unknown, attempt: number): number {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const retrySecMatch = msg.match(/retry\s*(?:in|after)\s*(\d+(?:\.\d+)?)\s*s/i);
  if (retrySecMatch) {
    const sec = Number(retrySecMatch[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(60_000, Math.ceil(sec * 1000) + 250);
    }
  }
  const baseMs = 1000 * 2 ** (attempt - 1);
  const jitterMs = Math.floor(Math.random() * 400);
  return Math.min(30_000, baseMs + jitterMs);
}

function isRateLimitOrTransient(error: unknown): boolean {
  if (isTransientError(error)) {
    return true;
  }
  const record =
    error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const status = record.status ?? record.statusCode;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /\b429\b|\b503\b|resource_exhausted|quota|rate[- ]?limit|too many requests|unavailable|etimedout|econnreset/i.test(
    message,
  );
}

async function withRetryBackoff<T>(
  label: string,
  fn: () => Promise<T>,
  maxAttempts = MAX_RETRY_ATTEMPTS,
): Promise<T> {
  let attempt = 1;
  while (true) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxAttempts || !isRateLimitOrTransient(error)) {
        throw error;
      }
      const delayMs = extractRetryDelayMs(error, attempt);
      console.warn(
        `[blueprints] Retry ${attempt}/${maxAttempts - 1} for ${label} after ${(delayMs / 1000).toFixed(1)}s: ${(error as Error).message}`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
      attempt += 1;
    }
  }
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) {
        return;
      }
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  const poolSize = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
  return results;
}

const BLUEPRINT_SYNTHESIS_SYSTEM_INSTRUCTION = [
  'You are an IIT-JEE Advanced curriculum architect designing de-skinned structural reasoning patterns (`abstract_pattern`) for autonomous question generation.',
  '',
  'What a good `abstract_pattern` looks like (1-2 dense, transferable sentences matching `public.pyq_blueprints`):',
  '- Physics example: "Couple two non-holonomic rolling/sliding rigid bodies with an unconstrained degree of freedom, enforce instantaneous contact kinematics, and eliminate internal reaction impulses via conserved generalized momentum and mechanical energy."',
  '- Physical Chem example: "Link an electrochemical cell\'s concentration-dependent EMF via the Nernst equation to an auxiliary chemical equilibrium (precipitation, complexation, or buffer pH) and combine half-cell Gibbs free energies additively."',
  '- Math example: "Eliminate chord or normal parameters between two intersecting conic families via Vieta\'s root relations and reflection/orthogonality invariants to extract an invariant locus or area extremum."',
  '- Organic Chem example: "Test competing substitution vs elimination pathways where anti-periplanar geometry or neighboring group / carbocation rearrangement alters regio- and stereochemical outcome (inversion, retention, or racemization)."',
  '- Inorganic Chem example: "Cross-correlate ligand field strength, d-electron spin pairing, stereochemical isomer enumeration (geometrical + optical), and spin-only magnetic moment across neutral and charged complex series."',
  '',
  'Strict Generation Rules:',
  '1. Every candidate `abstract_pattern` MUST be a 1-2 sentence transferable structural skeleton describing the reasoning architecture — NEVER a surface story or solvable prompt.',
  '2. FORBIDDEN: verbatim PYQ or textbook wording, concrete numerical parameter values (no "5 kg", "298 K", "30 degrees", "0.5 M"), named textbook problems/stories, or question-answering hints.',
  '3. Even if the supplied `atomic_concepts` list for a chapter contains only 1-2 seed entries, span the FULL official JEE Advanced syllabus scope of that chapter across distinct structural archetypes:',
  '   - `multi_concept_coupling`: coupling 2-3 distinct subtopics within the chapter',
  '   - `boundary_extremum_invariant`: coupled boundary/extremum constraints or conservation/invariant laws',
  '   - `multi_step_branching`: multi-step transformation/reagent or mechanistic branching sequences',
  '   - `quantitative_enumeration_matrix`: quantitative species/case counting or property-ordering matrices',
  '4. Ensure each returned candidate in the batch targets a genuinely distinct reasoning archetype and subtopic combination so none duplicate another candidate.',
  '5. For Inorganic Chemistry (`sub_branch = "inorganic_chem"`), keep all archetypes strictly within NCERT Class 11 & 12 textbook scope (never invoke out-of-NCERT J.D. Lee exceptions).',
  '',
  'Return strict JSON: { "blueprints": [ { "abstract_pattern": "<1-2 transferable sentences>", "archetype_tag": "<archetype label>" } ] }.',
].join('\n');

async function synthesizeChapterBlueprints(params: {
  ai: GoogleGenAI;
  model: string;
  target: ChapterBlueprintTarget;
  candidateCount: number;
}): Promise<SynthesizedBlueprintCandidate[]> {
  const conceptLines = params.target.concepts.map(
    (c, idx) => `  ${idx + 1}. ${c.concept_name} [${c.concept_category}]`,
  );

  const priorityNote =
    params.target.pyq_count !== null
      ? `Exam Priority (PYQ Weight): ${params.target.pyq_count} historical PYQs — match authentic JEE Advanced Paper-1/Paper-2 multi-concept rigor.`
      : 'Exam Priority: Standard JEE Advanced Paper-1/Paper-2 multi-concept rigor.';

  const userPrompt = [
    `Subject: ${params.target.subject}`,
    `Sub-branch: ${params.target.sub_branch}`,
    `Canonical Chapter: ${params.target.chapter}`,
    priorityNote,
    `Target Candidate Count: Generate exactly ${params.candidateCount} distinct structural blueprints spanning diverse JEE Advanced syllabus archetypes for this chapter.`,
    '',
    `Seeded active atomic_concepts (${params.target.concepts.length}):`,
    ...conceptLines,
    '',
    'Generate non-overlapping 1-2 sentence structural `abstract_pattern` rows with an explicit `archetype_tag`.',
  ].join('\n');

  return withRetryBackoff(
    `synthesize ${params.target.sub_branch}/${params.target.chapter}`,
    async () => {
      const response = await params.ai.models.generateContent({
        model: params.model,
        contents: userPrompt,
        config: {
          systemInstruction: BLUEPRINT_SYNTHESIS_SYSTEM_INSTRUCTION,
          temperature: 0.4,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              blueprints: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    abstract_pattern: { type: Type.STRING },
                    archetype_tag: { type: Type.STRING },
                  },
                  required: ['abstract_pattern', 'archetype_tag'],
                },
              },
            },
            required: ['blueprints'],
          },
        },
      });

      return parseSynthesizedBlueprintsPayload(response.text);
    },
  );
}

async function embedNormalizedText(params: {
  ai: GoogleGenAI;
  text: string;
  label: string;
}): Promise<Float64Array> {
  return withRetryBackoff(`embed ${params.label}`, async () => {
    const res = await params.ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: params.text,
      config: {
        outputDimensionality: EMBEDDING_DIMENSIONS,
      },
    });
    const values = res.embeddings?.[0]?.values;
    if (!Array.isArray(values) || values.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Expected ${EMBEDDING_DIMENSIONS}-dim embedding from ${EMBEDDING_MODEL} for ${params.label}, got ${Array.isArray(values) ? values.length : 'none'}`,
      );
    }
    return l2NormalizeFloat64(values);
  });
}

async function loadChapterTargets(
  dbPool: Awaited<ReturnType<typeof createCliPgPool>>,
  opts: GenerateBlueprintsCliOptions,
): Promise<ChapterBlueprintTarget[]> {
  const regRes = await dbPool.query<{ has_weights: boolean }>(
    `SELECT to_regclass('public.chapter_pyq_weights') IS NOT NULL AS has_weights`,
  );
  const hasWeightsTable = regRes.rows[0]?.has_weights === true;

  const conceptsRes = await dbPool.query<{
    sub_branch: string;
    chapter: string;
    concept_name: string;
    concept_category: string;
    pyq_count: number | null;
  }>(
    hasWeightsTable
      ? `SELECT
           ac.sub_branch::text AS sub_branch,
           ac.chapter,
           ac.concept_name,
           ac.concept_category,
           w.pyq_count
         FROM public.atomic_concepts ac
         LEFT JOIN public.chapter_pyq_weights w
           ON w.sub_branch = ac.sub_branch
          AND w.chapter = ac.chapter
         WHERE ac.is_active = true
           AND ac.sub_branch::text = ANY($1::text[])
           AND ($2::text IS NULL OR ac.chapter = $2)
         ORDER BY ac.sub_branch, COALESCE(w.pyq_count, 0) DESC, ac.chapter, ac.id ASC`
      : `SELECT
           sub_branch::text AS sub_branch,
           chapter,
           concept_name,
           concept_category,
           NULL::integer AS pyq_count
         FROM public.atomic_concepts
         WHERE is_active = true
           AND sub_branch::text = ANY($1::text[])
           AND ($2::text IS NULL OR chapter = $2)
         ORDER BY sub_branch, chapter, id ASC`,
    [[...opts.subBranches], opts.chapterFilter ?? null],
  );

  const grouped = new Map<string, ChapterBlueprintTarget>();
  for (const row of conceptsRes.rows) {
    const subBranch = row.sub_branch as SubBranch;
    const subject = SUB_BRANCH_TO_SUBJECT[subBranch];
    if (!subject) {
      continue;
    }

    const key = `${subBranch}::${row.chapter}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        subject,
        sub_branch: subBranch,
        chapter: row.chapter,
        pyq_count: row.pyq_count,
        concepts: [
          {
            concept_name: row.concept_name,
            concept_category: row.concept_category,
          },
        ],
      });
    } else {
      grouped.set(key, {
        ...existing,
        concepts: [
          ...existing.concepts,
          {
            concept_name: row.concept_name,
            concept_category: row.concept_category,
          },
        ],
      });
    }
  }

  return [...grouped.values()];
}

async function loadArchiveVectorsBySubject(
  dbPool: Awaited<ReturnType<typeof createCliPgPool>>,
): Promise<Map<Subject, Float64Array[]>> {
  const archiveRes = await dbPool.query<{
    subject: string;
    embedding: string;
  }>(
    `SELECT subject, embedding::text AS embedding
     FROM public.pyq_archive`,
  );

  const bySubject = new Map<Subject, Float64Array[]>([
    ['Physics', []],
    ['Chemistry', []],
    ['Mathematics', []],
  ]);

  for (const row of archiveRes.rows) {
    if (
      row.subject !== 'Physics' &&
      row.subject !== 'Chemistry' &&
      row.subject !== 'Mathematics'
    ) {
      continue;
    }
    const list = bySubject.get(row.subject)!;
    list.push(parsePgVectorText(row.embedding));
  }

  return bySubject;
}

export async function runGeneratePyqBlueprints(
  argv: readonly string[] = process.argv.slice(2),
): Promise<{
  chaptersProcessed: number;
  totalGenerated: number;
  totalPyqAligned: number;
  totalDedupDropped: number;
  totalInserted: number;
  stats: ChapterGenerationStats[];
}> {
  const opts = parseGenerateBlueprintsCliOptions(argv);
  if (opts.help) {
    printUsage();
    return {
      chaptersProcessed: 0,
      totalGenerated: 0,
      totalPyqAligned: 0,
      totalDedupDropped: 0,
      totalInserted: 0,
      stats: [],
    };
  }

  const env = loadCliEnv();
  const ai = createGenAiClient(env);
  const flashModel = resolveFlashModel();
  const dbPool = await createCliPgPool(env);

  try {
    const targets = await loadChapterTargets(dbPool, opts);
    if (targets.length === 0) {
      throw new Error(
        `No active atomic_concepts groups found for subjects=[${opts.subBranches.join(',')}]${opts.chapterFilter ? ` chapter="${opts.chapterFilter}"` : ''}.`,
      );
    }

    const archiveBySubject = await loadArchiveVectorsBySubject(dbPool);
    console.log(
      `[blueprints] Starting (flashModel=${flashModel}, embedModel=${EMBEDDING_MODEL}, chapters=${targets.length}, perChapter=${opts.perChapter}, replace=${opts.replace}, dryRun=${opts.dryRun})`,
    );
    console.log(
      `[blueprints] Loaded pyq_archive vectors: Physics=${archiveBySubject.get('Physics')?.length ?? 0}, Chemistry=${archiveBySubject.get('Chemistry')?.length ?? 0}, Mathematics=${archiveBySubject.get('Mathematics')?.length ?? 0}`,
    );

    const neededSubjects = new Set(targets.map((t) => t.subject));
    for (const subj of neededSubjects) {
      if ((archiveBySubject.get(subj)?.length ?? 0) === 0) {
        console.warn(
          `[blueprints] WARN: public.pyq_archive has 0 rows for subject "${subj}" — all candidates for ${subj} will fail max_pyq_sim >= ${MIN_PYQ_SIMILARITY}. Ensure DATABASE_URL targets a populated pyq_archive.`,
        );
      }
    }

    const statsList: ChapterGenerationStats[] = [];
    let totalGenerated = 0;
    let totalPyqAligned = 0;
    let totalDedupDropped = 0;
    let totalInserted = 0;

    for (const target of targets) {
      const candidateRequestCount = opts.perChapter + CANDIDATE_BUFFER_PER_CHAPTER;
      const synthesized = await synthesizeChapterBlueprints({
        ai,
        model: flashModel,
        target,
        candidateCount: candidateRequestCount,
      });

      const embeddedCandidates = await runWithConcurrency(
        synthesized,
        EMBEDDING_CONCURRENCY,
        async (cand, idx) => ({
          ...cand,
          embedding: await embedNormalizedText({
            ai,
            text: cand.abstract_pattern,
            label: `${target.sub_branch}/${target.chapter} cand #${idx + 1}`,
          }),
        }),
      );

      // Stage 4a: PYQ archive similarity band [0.52, 0.90)
      const archivePool = archiveBySubject.get(target.subject) ?? [];
      const pyqAlignedCandidates: ValidatedBlueprintCandidate[] = [];

      for (const cand of embeddedCandidates) {
        const maxPyqSim = maxSimilarityAgainstPool(cand.embedding, archivePool);
        if (maxPyqSim >= MIN_PYQ_SIMILARITY && maxPyqSim < MAX_PYQ_SIMILARITY) {
          pyqAlignedCandidates.push({
            abstract_pattern: cand.abstract_pattern,
            archetype_tag: cand.archetype_tag,
            embedding: cand.embedding,
            maxPyqSim,
          });
        }
      }

      // Stage 4b: Intra-chapter deduplication (< 0.88) against existing DB rows + accepted candidates
      const existingVectors: Float64Array[] = [];
      const existingPatternSet = new Set<string>();

      if (!opts.replace) {
        const existingRes = await dbPool.query<{ abstract_pattern: string }>(
          `SELECT abstract_pattern
           FROM public.pyq_blueprints
           WHERE sub_branch = $1::public.sub_branch
             AND chapter = $2`,
          [target.sub_branch, target.chapter],
        );
        const embeddedExisting = await runWithConcurrency(
          existingRes.rows,
          EMBEDDING_CONCURRENCY,
          async (row, idx) => {
            existingPatternSet.add(row.abstract_pattern.trim().toLowerCase());
            return embedNormalizedText({
              ai,
              text: row.abstract_pattern,
              label: `existing ${target.sub_branch}/${target.chapter} #${idx + 1}`,
            });
          },
        );
        existingVectors.push(...embeddedExisting);
      }

      const accepted: ValidatedBlueprintCandidate[] = [];
      const acceptedVectors: Float64Array[] = [];
      let dedupDropped = 0;

      for (const cand of pyqAlignedCandidates) {
        if (accepted.length >= opts.perChapter) {
          break;
        }
        const normalizedText = cand.abstract_pattern.trim().toLowerCase();
        if (existingPatternSet.has(normalizedText)) {
          dedupDropped += 1;
          continue;
        }

        const simExisting = maxSimilarityAgainstPool(cand.embedding, existingVectors);
        const simAccepted = maxSimilarityAgainstPool(cand.embedding, acceptedVectors);
        if (Math.max(simExisting, simAccepted) >= MAX_INTRA_CHAPTER_SIMILARITY) {
          dedupDropped += 1;
          continue;
        }

        existingPatternSet.add(normalizedText);
        accepted.push(cand);
        acceptedVectors.push(cand.embedding);
      }

      let inserted = 0;
      if (opts.dryRun) {
        console.log(
          `\n=== DRY RUN BLUEPRINTS: [${target.sub_branch}] ${target.chapter} (${accepted.length}/${opts.perChapter}) ===`,
        );
        accepted.forEach((bp, idx) => {
          console.log(
            `[${idx + 1}] tag=${bp.archetype_tag} maxPyqSim=${bp.maxPyqSim.toFixed(4)} :: ${bp.abstract_pattern}`,
          );
        });
      } else if (accepted.length > 0) {
        const client = await dbPool.connect();
        try {
          await client.query('BEGIN');
          if (opts.replace) {
            const delRes = await client.query(
              `DELETE FROM public.pyq_blueprints
               WHERE sub_branch = $1::public.sub_branch
                 AND chapter = $2`,
              [target.sub_branch, target.chapter],
            );
            console.log(
              `[blueprints] --replace cleared ${delRes.rowCount ?? 0} existing row(s) for (${target.sub_branch}, "${target.chapter}")`,
            );
          }

          const placeholders: string[] = [];
          const params: unknown[] = [];
          accepted.forEach((bp, i) => {
            const base = i * 4;
            placeholders.push(
              `($${base + 1}, $${base + 2}::public.sub_branch, $${base + 3}, $${base + 4}, 0)`,
            );
            params.push(target.subject, target.sub_branch, target.chapter, bp.abstract_pattern);
          });

          await client.query(
            `INSERT INTO public.pyq_blueprints (subject, sub_branch, chapter, abstract_pattern, usage_count)
             VALUES ${placeholders.join(', ')}`,
            params,
          );
          await client.query('COMMIT');
          inserted = accepted.length;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      } else if (opts.replace) {
        console.warn(
          `[blueprints] WARN: Skipped --replace delete for (${target.sub_branch}, "${target.chapter}") because 0 candidates survived validation.`,
        );
      }

      const simSamples = accepted.length > 0 ? accepted : pyqAlignedCandidates;
      const meanPyqSim =
        simSamples.length > 0
          ? simSamples.reduce((sum, item) => sum + item.maxPyqSim, 0) / simSamples.length
          : 0;

      const chapterStats: ChapterGenerationStats = {
        subject: target.subject,
        sub_branch: target.sub_branch,
        chapter: target.chapter,
        generated: synthesized.length,
        pyqAligned: pyqAlignedCandidates.length,
        dedupDropped,
        inserted,
        meanPyqSim,
      };
      statsList.push(chapterStats);

      totalGenerated += chapterStats.generated;
      totalPyqAligned += chapterStats.pyqAligned;
      totalDedupDropped += chapterStats.dedupDropped;
      totalInserted += chapterStats.inserted;

      console.log(
        `[blueprints] [${chapterStats.sub_branch}] "${chapterStats.chapter}": generated=${chapterStats.generated} pyqAligned=${chapterStats.pyqAligned} dedupDropped=${chapterStats.dedupDropped} inserted=${chapterStats.inserted} meanPyqSim=${chapterStats.meanPyqSim.toFixed(4)}`,
      );
    }

    console.log(
      `[blueprints] DONE: chapters=${statsList.length} generated=${totalGenerated} pyqAligned=${totalPyqAligned} dedupDropped=${totalDedupDropped} inserted=${totalInserted}`,
    );

    return {
      chaptersProcessed: statsList.length,
      totalGenerated,
      totalPyqAligned,
      totalDedupDropped,
      totalInserted,
      stats: statsList,
    };
  } finally {
    await dbPool.end().catch((err) => {
      console.error('[blueprints] Error closing Postgres pool:', err);
    });
  }
}

if (isDirectCliExecution(import.meta.url)) {
  runGeneratePyqBlueprints()
    .then(() => {
      process.exitCode = 0;
    })
    .catch((err) => {
      console.error('[blueprints] FATAL:', err);
      process.exitCode = 1;
    });
}
