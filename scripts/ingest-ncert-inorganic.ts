import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type } from '@google/genai';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { z } from 'zod';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from '@jeelab/shared';
import {
  createCliPgPool,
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
import { cosineSimilarity } from '../packages/pipeline/src/stage4/similarity-gate.js';

const THIS_DIR = resolve(fileURLToPath(import.meta.url), '..');
const REPO_ROOT = resolve(THIS_DIR, '..');
const DEFAULT_PDF_DIR = resolve(REPO_ROOT, 'data/ncert-inorganic');

const WINDOW_TARGET_WORDS = 1500;
const WINDOW_OVERLAP_WORDS = 150;
const DRY_RUN_DEFAULT_MAX_WINDOWS = 2;
const FLASH_CONCURRENCY = 3;
const EMBEDDING_CONCURRENCY = 4;
const MAX_RETRY_ATTEMPTS = 6;
const MIN_TEXT_CHARS_FOR_PDF = 500;
const MULTI_MB_BYTES = 1_000_000;
const SEMANTIC_DEDUP_COSINE_THRESHOLD = 0.92;

export interface ChapterMapping {
  readonly prefix: string;
  readonly filename: string;
  readonly chapter: string;
  readonly aliases: readonly string[];
}

export const NCERT_CHAPTER_MAPPINGS: readonly ChapterMapping[] = [
  {
    prefix: '01_',
    filename: '01_Periodicity.pdf',
    chapter: 'Periodic Properties',
    aliases: ['periodicity', 'periodic properties', 'classification of elements'],
  },
  {
    prefix: '02_',
    filename: '02_Chemical_Bonding.pdf',
    chapter: 'Chemical Bonding & Molecular Structure',
    aliases: ['chemical bonding', 'chemical bonding & molecular structure', 'chemical bonding and molecular structure'],
  },
  {
    prefix: '03_',
    filename: '03_Hydrogen.pdf',
    chapter: 'Hydrogen',
    aliases: ['hydrogen'],
  },
  {
    prefix: '04_',
    filename: '04_s_Block_Elements.pdf',
    chapter: 's-Block Elements',
    aliases: ['s-block', 's block', 's-block elements', 's block elements'],
  },
  {
    prefix: '05_',
    filename: '05_p_Block_Group_13_14.pdf',
    chapter: 'p-Block Elements (Groups 13-14)',
    aliases: ['p-block elements (groups 13-14)', 'p-block group 13 14', 'group 13 14', 'group 13-14', 'p-block', 'p block'],
  },
  {
    prefix: '06_',
    filename: '06_Metallurgy.pdf',
    chapter: 'Metallurgy',
    aliases: ['metallurgy', 'general principles and processes of isolation of elements'],
  },
  {
    prefix: '07_',
    filename: '07_p_Block_Group_15_18.pdf',
    chapter: 'p-Block Elements (Groups 15-18)',
    aliases: ['p-block elements (groups 15-18)', 'p-block group 15 18', 'group 15 18', 'group 15-18', 'p-block', 'p block'],
  },
  {
    prefix: '08_',
    filename: '08_d_and_f_Block_Elements.pdf',
    chapter: 'd and f Block Elements',
    aliases: ['d and f block', 'd and f block elements', 'd- and f-block elements'],
  },
  {
    prefix: '09_',
    filename: '09_Coordination_Compounds.pdf',
    chapter: 'Coordination Compounds',
    aliases: ['coordination', 'coordination compounds'],
  },
  {
    prefix: '10_',
    filename: '10_Qualitative_Salt_Analysis.pdf',
    chapter: 'Qualitative Salt Analysis',
    aliases: ['qualitative salt analysis', 'salt analysis', 'qualitative analysis'],
  },
] as const;

export interface IngestCliOptions {
  readonly dryRun: boolean;
  readonly chapterFilter?: string;
  readonly replaceChapter: boolean;
  readonly pdfDir: string;
  readonly help: boolean;
}

export interface ExtractedAtomicFact {
  readonly subtopic: string;
  readonly fact_text: string;
}

export interface WordWindow {
  readonly index: number;
  readonly wordCount: number;
  readonly text: string;
}

const ExtractedFactSchema = z.object({
  subtopic: z.string().trim().min(1),
  fact_text: z.string().trim().min(1),
});

const FlashExtractionResponseSchema = z.object({
  facts: z.array(ExtractedFactSchema),
});

export function parseIngestCliOptions(argv: readonly string[]): IngestCliOptions {
  const flags = parseCliFlags(argv);
  if (flags.get('help') === true) {
    return {
      dryRun: false,
      replaceChapter: false,
      pdfDir: DEFAULT_PDF_DIR,
      help: true,
    };
  }

  const dryRun = flags.get('dry-run') === true;
  const replaceChapter = flags.get('replace-chapter') === true;
  const chapterFilter = getStringFlag(flags, 'chapter');
  const rawPdfDir = getStringFlag(flags, 'pdf-dir');
  const pdfDir = rawPdfDir ? resolve(process.cwd(), rawPdfDir) : DEFAULT_PDF_DIR;

  return {
    dryRun,
    chapterFilter,
    replaceChapter,
    pdfDir,
    help: false,
  };
}

function printUsage(): void {
  console.log(
    [
      'Usage: npx tsx scripts/ingest-ncert-inorganic.ts [options]',
      '',
      'Options:',
      '  --dry-run                  Extract PDF text + Flash facts without embedding or DB writes',
      '                             (processes first 2 windows across matching PDFs unless --chapter is set)',
      '  --chapter <file-or-name>   Only process PDF(s) matching filename, prefix (e.g. 09_), or chapter name',
      '  --replace-chapter          Delete existing NCERT rows for each processed canonical chapter before inserting',
      '  --pdf-dir <path>           Override input directory (default: data/ncert-inorganic)',
      '  --help, -h                 Show this help message',
    ].join('\n'),
  );
}

export function resolveChapterForFilename(filename: string): ChapterMapping | null {
  const base = basename(filename);
  const exactStem = base.replace(/\.pdf$/i, '').toLowerCase();

  const byExact = NCERT_CHAPTER_MAPPINGS.find(
    (m) => m.filename.toLowerCase() === base.toLowerCase() || m.filename.replace(/\.pdf$/i, '').toLowerCase() === exactStem,
  );
  if (byExact) {
    return byExact;
  }

  return (
    NCERT_CHAPTER_MAPPINGS.find((m) => base.toLowerCase().startsWith(m.prefix.toLowerCase())) ?? null
  );
}

export function matchesChapterFilter(
  filename: string,
  mapping: ChapterMapping,
  filter: string | undefined,
): boolean {
  if (!filter) {
    return true;
  }
  const needle = filter.trim().toLowerCase();
  const base = basename(filename).toLowerCase();
  const stem = base.replace(/\.pdf$/i, '');

  if (
    base === needle ||
    stem === needle ||
    mapping.filename.toLowerCase() === needle ||
    mapping.filename.replace(/\.pdf$/i, '').toLowerCase() === needle ||
    mapping.prefix.toLowerCase() === needle ||
    mapping.prefix.replace(/_$/, '').toLowerCase() === needle ||
    mapping.chapter.toLowerCase() === needle
  ) {
    return true;
  }

  return mapping.aliases.some((alias) => alias.toLowerCase() === needle);
}

/**
 * Strips NCERT running headers, footers, bare page numbers, and reprint stamps
 * while preserving chemical formulas, oxidation states, reaction arrows/conditions, and tables.
 */
export function cleanNcertPageLines(lines: readonly string[]): string[] {
  const cleaned: string[] = [];

  for (const rawLine of lines) {
    let line = rawLine
      .replace(/\u23AF+\s*→/g, ' -> ')
      .replace(/→/g, ' -> ')
      .replace(/\u2212/g, '-')
      .replace(/\u2013/g, '-')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();

    if (!line) {
      continue;
    }

    // Strip inline trailing reprint/rationalised stamps if fused with body/table text
    line = line
      .replace(/\s*(?:Reprint|Rationalised)\s+\d{4}(?:-\d{2,4})?\b/gi, '')
      .replace(/\s*©\s*NCERT(?:\s+not\s+to\s+be\s+republished)?\b/gi, '')
      .trim();

    if (!line) {
      continue;
    }

    // Drop bare page numbers and standalone academic-year stamps
    if (/^\d{1,3}$/.test(line) || /^20\d{2}-\d{2,4}$/.test(line)) {
      continue;
    }

    // Drop NCERT running page headers and spaced small-caps header lines
    if (
      line.length <= 120 &&
      (/^\d{1,3}\s+Chemistry$/i.test(line) ||
        /^Chemistry\s+\d{1,3}$/i.test(line) ||
        /^(?:\d{1,3}\s+)?L\s*ABORATORY\s+M\s*ANUAL\s+C\s*HEMISTRY$/i.test(line) ||
        /^(?:\d{1,3}\s+)?C\s*LASSIFI\s*C\s*ATION\s+OF\s+EL\s*E\s*M\s*E\s*NTS.*$/i.test(line) ||
        /^(?:\d{1,3}\s+)?(?:Coordination Compounds|Chemical Bonding and Molecular Structure|Hydrogen|The [sdpf]-Block Elements|The d- and f-Block Elements|General Principles and Processes of Isolation of Elements|Qualitative Analysis)(?:\s+\d{1,3})?$/i.test(
          line,
        ))
    ) {
      continue;
    }

    cleaned.push(line);
  }

  return cleaned;
}

interface TextLineBucket {
  y: number;
  items: Array<{ x: number; str: string }>;
}

/**
 * Extracts normalized page text from a PDF byte buffer via `pdfjs-dist`,
 * reconstructing horizontal lines by Y-coordinate so formulas and table rows stay intact.
 */
export async function extractCleanTextFromPdfBuffer(pdfBuffer: Buffer): Promise<{
  pageCount: number;
  rawCharCount: number;
  cleanedText: string;
}> {
  const bytesCopy = Uint8Array.from(pdfBuffer);
  const loadingTask = pdfjs.getDocument({
    data: bytesCopy,
    verbosity: 0,
  });
  const doc = await loadingTask.promise;

  let rawCharCount = 0;
  const pageTexts: string[] = [];

  try {
    for (let pageNum = 1; pageNum <= doc.numPages; pageNum += 1) {
      const page = await doc.getPage(pageNum);
      const tc = await page.getTextContent();

      const buckets: TextLineBucket[] = [];
      for (const item of tc.items) {
        if (!('str' in item)) {
          continue;
        }
        const str = item.str;
        rawCharCount += str.trim().length;
        if (!str.trim()) {
          continue;
        }

        const transform = Array.isArray(item.transform) ? item.transform : [];
        const x = typeof transform[4] === 'number' ? transform[4] : 0;
        const y = typeof transform[5] === 'number' ? transform[5] : 0;

        let bucket = buckets.find((b) => Math.abs(b.y - y) <= 4.5);
        if (!bucket) {
          bucket = { y, items: [] };
          buckets.push(bucket);
        }
        bucket.items.push({ x, str });
      }

      buckets.sort((a, b) => b.y - a.y);
      const rawLines = buckets.map((bucket) =>
        bucket.items
          .sort((a, b) => a.x - b.x)
          .map((it) => it.str)
          .join(' '),
      );

      const cleanedLines = cleanNcertPageLines(rawLines);
      if (cleanedLines.length > 0) {
        pageTexts.push(cleanedLines.join('\n'));
      }
    }
    return {
      pageCount: doc.numPages,
      rawCharCount,
      cleanedText: pageTexts.join('\n\n'),
    };
  } finally {
    await doc.cleanup().catch(() => undefined);
    await loadingTask.destroy().catch(() => undefined);
  }
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) {
    return 0;
  }
  return trimmed.split(/\s+/).length;
}

/**
 * Splits cleaned chapter text into ~1,500-word windows with ~150-word overlap,
 * grouping along line boundaries so chemical equations and table rows are preserved cleanly.
 */
export function splitIntoWordWindows(
  text: string,
  targetWords = WINDOW_TARGET_WORDS,
  overlapWords = WINDOW_OVERLAP_WORDS,
): WordWindow[] {
  const rawLines = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (rawLines.length === 0) {
    return [];
  }

  // Split any unusually huge single line (> targetWords) into smaller chunks so progress is guaranteed
  const units: Array<{ text: string; words: number }> = [];
  for (const line of rawLines) {
    const words = line.split(/\s+/);
    if (words.length <= targetWords) {
      units.push({ text: line, words: words.length });
    } else {
      const step = Math.max(1, targetWords - overlapWords);
      for (let i = 0; i < words.length; i += step) {
        const slice = words.slice(i, i + targetWords).join(' ');
        units.push({ text: slice, words: countWords(slice) });
      }
    }
  }

  const windows: WordWindow[] = [];
  let startIdx = 0;

  while (startIdx < units.length) {
    let endIdx = startIdx;
    let totalWords = 0;

    while (endIdx < units.length) {
      const unit = units[endIdx]!;
      if (endIdx > startIdx && totalWords + unit.words > targetWords) {
        break;
      }
      totalWords += unit.words;
      endIdx += 1;
    }

    const windowText = units
      .slice(startIdx, endIdx)
      .map((u) => u.text)
      .join('\n');

    windows.push({
      index: windows.length,
      wordCount: totalWords,
      text: windowText,
    });

    if (endIdx >= units.length) {
      break;
    }

    // Walk backward from endIdx to preserve ~overlapWords while always advancing >= 1 unit
    let nextStart = endIdx;
    let carriedWords = 0;
    while (nextStart > startIdx + 1) {
      const prevUnit = units[nextStart - 1]!;
      if (carriedWords + prevUnit.words > overlapWords && carriedWords > 0) {
        break;
      }
      carriedWords += prevUnit.words;
      nextStart -= 1;
    }
    startIdx = Math.max(startIdx + 1, nextStart);
  }

  return windows;
}

export function normalizeFactText(factText: string): string {
  return factText.replace(/\s+/g, ' ').trim();
}

export function normalizeFactFingerprint(factText: string): string {
  return normalizeFactText(factText)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function tokenizeForOverlap(factText: string): Set<string> {
  return new Set(
    normalizeFactText(factText)
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2),
  );
}

function tokenOverlapMetrics(
  a: Set<string>,
  b: Set<string>,
): { jaccard: number; overlapCoeff: number } {
  if (a.size === 0 || b.size === 0) {
    return { jaccard: 0, overlapCoeff: 0 };
  }
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  const minSize = Math.min(a.size, b.size);
  return {
    jaccard: union === 0 ? 0 : intersection / union,
    overlapCoeff: minSize === 0 ? 0 : intersection / minSize,
  };
}

/**
 * Deduplicates extracted atomic facts across overlapping windows using normalized
 * alphanumeric fingerprints plus token-overlap matching on longer seam facts,
 * keeping the more detailed formulation when an overlap duplicate occurs.
 */
export function deduplicateChapterFacts(
  facts: readonly ExtractedAtomicFact[],
): ExtractedAtomicFact[] {
  const seenFingerprints = new Set<string>();
  const accepted: Array<ExtractedAtomicFact & { tokens: Set<string>; fingerprint: string }> = [];

  for (const raw of facts) {
    const cleanText = normalizeFactText(raw.fact_text);
    const cleanSubtopic = raw.subtopic.replace(/\s+/g, ' ').trim();
    if (cleanText.length < 25 || cleanSubtopic.length === 0) {
      continue;
    }

    const fp = normalizeFactFingerprint(cleanText);
    if (!fp || seenFingerprints.has(fp)) {
      continue;
    }

    const tokens = tokenizeForOverlap(cleanText);
    const seamMatchIdx =
      tokens.size >= 12
        ? accepted.findIndex((existing) => {
            if (existing.tokens.size < 12) {
              return false;
            }
            const { jaccard, overlapCoeff } = tokenOverlapMetrics(existing.tokens, tokens);
            return jaccard >= 0.72 || overlapCoeff >= 0.85;
          })
        : -1;

    if (seamMatchIdx !== -1) {
      const existing = accepted[seamMatchIdx]!;
      if (cleanText.length > existing.fact_text.length) {
        seenFingerprints.delete(existing.fingerprint);
        seenFingerprints.add(fp);
        accepted[seamMatchIdx] = {
          subtopic: cleanSubtopic,
          fact_text: cleanText,
          tokens,
          fingerprint: fp,
        };
      }
      continue;
    }

    seenFingerprints.add(fp);
    accepted.push({
      subtopic: cleanSubtopic,
      fact_text: cleanText,
      tokens,
      fingerprint: fp,
    });
  }

  return accepted.map(({ subtopic, fact_text }) => ({ subtopic, fact_text }));
}

/**
 * Intra-chapter semantic deduplication pass using 1536-dim cosine similarity.
 * Evaluates longest `fact_text` formulations first so whenever two facts in the
 * same chapter reach `cosineSimilarity >= threshold` (default 0.92), the longer
 * and more detailed fact is retained while the shorter near-duplicate is dropped.
 */
export function deduplicateFactsSemantically<
  T extends { readonly fact_text: string; readonly embedding: readonly number[] },
>(
  items: readonly T[],
  threshold = SEMANTIC_DEDUP_COSINE_THRESHOLD,
): { kept: T[]; droppedCount: number } {
  if (items.length <= 1) {
    return { kept: [...items], droppedCount: 0 };
  }

  const ranked = items.map((item, originalIndex) => ({ item, originalIndex }));
  ranked.sort(
    (a, b) =>
      b.item.fact_text.length - a.item.fact_text.length ||
      a.originalIndex - b.originalIndex,
  );

  const accepted: Array<{ item: T; originalIndex: number }> = [];
  for (const candidate of ranked) {
    const hasNearDuplicate = accepted.some(
      (keptEntry) =>
        cosineSimilarity(keptEntry.item.embedding, candidate.item.embedding) >= threshold,
    );
    if (!hasNearDuplicate) {
      accepted.push(candidate);
    }
  }

  accepted.sort((a, b) => a.originalIndex - b.originalIndex);
  return {
    kept: accepted.map((entry) => entry.item),
    droppedCount: items.length - accepted.length,
  };
}

/**
 * Builds a deterministic RFC 4122 UUID v5-shaped ID from `(chapter, fact_text)`
 * so repeated runs upsert idempotently against `public.inorganic_knowledge_base(id)`.
 */
export function buildDeterministicFactUuid(
  chapter: string,
  factText: string,
): string {
  const canonical = `${chapter}\0${normalizeFactText(factText)}`;
  const hash = createHash('sha256').update(`NCERT\0${canonical}`).digest();
  const bytes = Uint8Array.from(hash.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function parseExtractedFactsPayload(rawText: string | undefined): ExtractedAtomicFact[] {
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

  return FlashExtractionResponseSchema.parse(parsed).facts;
}

function createGenAiClient(env: PipelineEnv): GoogleGenAI {
  if (env.GOOGLE_GENAI_USE_VERTEXAI) {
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

function resolveFlashModel(env: PipelineEnv): string {
  const explicit = process.env.GEMINI_INGEST_FLASH_MODEL?.trim();
  if (explicit) {
    return explicit;
  }
  if (env.GEMINI_VLM_MODEL.toLowerCase().includes('flash')) {
    return env.GEMINI_VLM_MODEL;
  }
  if (env.GEMINI_GENERATOR_MODEL.toLowerCase().includes('flash')) {
    return env.GEMINI_GENERATOR_MODEL;
  }
  if (env.GEMINI_SOLVER_B_MODEL.toLowerCase().includes('flash')) {
    return env.GEMINI_SOLVER_B_MODEL;
  }
  return 'gemini-2.5-flash';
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
  return /\b429\b|resource_exhausted|quota|rate[- ]?limit|too many requests|etimedout|econnreset/i.test(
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
        `[ncert-ingest] Retry ${attempt}/${maxAttempts - 1} for ${label} after ${(delayMs / 1000).toFixed(1)}s: ${(error as Error).message}`,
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

const FLASH_DISTILL_SYSTEM_INSTRUCTION = [
  'You are an expert IIT-JEE Advanced Chemistry curriculum curator distilling NCERT Class 11 & 12 textbook excerpts into atomic, self-contained knowledge chunks.',
  '',
  'Extraction Rules:',
  '1. Extract ONLY JEE Advanced-testable Inorganic Chemistry facts strictly stated in the provided NCERT excerpt:',
  '   - Balanced chemical equations with exact reagents, temperature/pressure conditions, catalysts, and medium (acidic/alkaline/neutral)',
  '   - Characteristic colours, precipitates, gas evolutions, flames, and confirmatory qualitative tests',
  '   - Periodic & chemical bonding anomalies, IUPAC nomenclature rules (e.g. Z > 100), electronic configurations, and reactivity trends',
  '   - Molecular structures, hybridization, bond angles, lone pairs, and crystal/ionic lattice forms',
  '   - Crystal field splitting, spin-only magnetic moments, spectrochemical trends, and coordination isomerism',
  '   - Metallurgical extraction processes, ores, roasting/calcination/smelting/refining reactions, and thermodynamic/electrochemical steps',
  '   - Qualitative salt analysis group reagents, precipitations, Ksp/common-ion rationale, and complex-ion dissolution tests',
  '2. Split dense paragraphs and tables so EACH distinct testable concept is its own standalone `fact_text` (1-3 sentences).',
  '3. Every `fact_text` MUST be 100% self-contained: NEVER use dangling pronouns or back-references ("it", "this compound", "this process", "the above reaction", "the gas evolved"). Always name the exact element, ion, compound, complex, or reagent.',
  '4. Reassemble fragmented chemical formulas, subscripts, charges, and numerical values with exact accuracy against the excerpt (e.g., `K2Cr2O7`, `MnO4-`, `SO3^2-`, `GeO2`, `[Co(NH3)6]3+`, `->`).',
  '5. DROP all historical classification anecdotes, biographical/naming trivia, discovery years, chapter learning objectives ("After studying this unit..."), generic introductions ("The Periodic Table is arguably..."), and unanswered end-of-chapter exercise questions (for example, drop Dobereiner/Newlands/de Chancourtois/Lothar Meyer history, Mendeleev pre-discovery trivia, and element-discovery stories).',
  '6. Strictly NO outside knowledge, NO J.D. Lee exceptions, and NO hallucinated extrapolations beyond what is written in the excerpt.',
  '',
  'Return strict JSON matching { "facts": [ { "subtopic": "<short subtopic label>", "fact_text": "<1-3 self-contained sentences>" } ] }. If an excerpt contains only historical stories, intros, or exercises and zero testable JEE Advanced facts, return { "facts": [] }.',
].join('\n');

async function extractFactsFromWindow(params: {
  ai: GoogleGenAI;
  model: string;
  chapter: string;
  sourceFile: string;
  window: WordWindow;
  totalWindows: number;
}): Promise<ExtractedAtomicFact[]> {
  return withRetryBackoff(
    `${params.sourceFile} window ${params.window.index + 1}/${params.totalWindows}`,
    async () => {
      const response = await params.ai.models.generateContent({
        model: params.model,
        contents: [
          `Canonical Chapter: ${params.chapter}`,
          `Source PDF: ${params.sourceFile} (Window ${params.window.index + 1} of ${params.totalWindows}, ~${params.window.wordCount} words)`,
          '',
          '--- NCERT EXCERPT START ---',
          params.window.text,
          '--- NCERT EXCERPT END ---',
        ].join('\n'),
        config: {
          systemInstruction: FLASH_DISTILL_SYSTEM_INSTRUCTION,
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              facts: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    subtopic: { type: Type.STRING },
                    fact_text: { type: Type.STRING },
                  },
                  required: ['subtopic', 'fact_text'],
                },
              },
            },
            required: ['facts'],
          },
        },
      });

      return parseExtractedFactsPayload(response.text);
    },
  );
}

async function embedFactText(params: {
  ai: GoogleGenAI;
  factText: string;
  label: string;
}): Promise<number[]> {
  return withRetryBackoff(`embed ${params.label}`, async () => {
    const res = await params.ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: params.factText,
      config: {
        outputDimensionality: EMBEDDING_DIMENSIONS,
      },
    });
    const values = res.embeddings?.[0]?.values;
    if (!Array.isArray(values) || values.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Expected ${EMBEDDING_DIMENSIONS}-dim vector from ${EMBEDDING_MODEL} for ${params.label}, got ${Array.isArray(values) ? values.length : 'none'}`,
      );
    }
    return values;
  });
}

interface PreparedPdfChapterSource {
  readonly file: string;
  readonly chapter: string;
  readonly md5: string;
  readonly windows: readonly WordWindow[];
}

export async function runNcertInorganicIngest(
  argv: readonly string[] = process.argv.slice(2),
): Promise<{
  filesProcessed: number;
  filesSkipped: number;
  factsExtracted: number;
  semanticDedupDropped: number;
  factsUpserted: number;
  factsSkippedExisting: number;
}> {
  const opts = parseIngestCliOptions(argv);
  if (opts.help) {
    printUsage();
    return {
      filesProcessed: 0,
      filesSkipped: 0,
      factsExtracted: 0,
      semanticDedupDropped: 0,
      factsUpserted: 0,
      factsSkippedExisting: 0,
    };
  }

  if (!existsSync(opts.pdfDir)) {
    throw new Error(`Input PDF directory does not exist: ${opts.pdfDir}`);
  }

  const allPdfs = readdirSync(opts.pdfDir)
    .filter((file) => file.toLowerCase().endsWith('.pdf'))
    .sort((a, b) => a.localeCompare(b));

  if (allPdfs.length === 0) {
    throw new Error(`No .pdf files found in ${opts.pdfDir}`);
  }

  const env = loadCliEnv();
  const ai = createGenAiClient(env);
  const flashModel = resolveFlashModel(env);

  console.log(
    `[ncert-ingest] Starting (pdfDir=${opts.pdfDir}, flashModel=${flashModel}, embedModel=${EMBEDDING_MODEL}, dryRun=${opts.dryRun}, replaceChapter=${opts.replaceChapter}${opts.chapterFilter ? `, chapter="${opts.chapterFilter}"` : ''})`,
  );

  // 1. Inspect PDFs: resolve canonical chapter, deduplicate by MD5 hash, skip scanned PDFs without text layer
  const seenHashes = new Map<string, string>();
  const matchedEntries: Array<{ file: string; mapping: ChapterMapping }> = [];

  for (const file of allPdfs) {
    const mapping = resolveChapterForFilename(file);
    if (!mapping) {
      console.warn(
        `[ncert-ingest] WARN: Skipping unmapped PDF "${file}" (expected prefix like 01_Periodicity.pdf .. 10_Qualitative_Salt_Analysis.pdf).`,
      );
      continue;
    }
    if (!matchesChapterFilter(file, mapping, opts.chapterFilter)) {
      continue;
    }
    matchedEntries.push({ file, mapping });
  }

  if (matchedEntries.length === 0) {
    const validTargets = NCERT_CHAPTER_MAPPINGS.map((m) => `${m.filename} ("${m.chapter}")`).join(', ');
    throw new Error(
      `No PDF files matched${opts.chapterFilter ? ` --chapter "${opts.chapterFilter}"` : ''}. Available targets: ${validTargets}`,
    );
  }

  const preparedSources: PreparedPdfChapterSource[] = [];
  let filesSkipped = 0;

  for (const { file, mapping } of matchedEntries) {
    const fullPath = join(opts.pdfDir, file);
    const buffer = readFileSync(fullPath);
    const md5 = createHash('md5').update(buffer).digest('hex');

    const firstFile = seenHashes.get(md5);
    if (firstFile) {
      console.warn(
        `[ncert-ingest] WARN: Skipping duplicate PDF "${file}" (MD5 ${md5} matches "${firstFile}").`,
      );
      filesSkipped += 1;
      continue;
    }
    seenHashes.set(md5, file);

    const extracted = await extractCleanTextFromPdfBuffer(buffer);
    const sizeMb = (buffer.length / (1024 * 1024)).toFixed(2);
    if (extracted.rawCharCount < MIN_TEXT_CHARS_FOR_PDF) {
      const scanHint =
        buffer.length >= MULTI_MB_BYTES
          ? `Multi-MB PDF (${sizeMb} MB)`
          : `PDF (${sizeMb} MB)`;
      console.warn(
        `[ncert-ingest] WARN: Skipping "${file}" — ${scanHint} yielded only ${extracted.rawCharCount} text character(s) across ${extracted.pageCount} page(s) (likely a scanned image PDF without an OCR text layer).`,
      );
      filesSkipped += 1;
      continue;
    }

    const windows = splitIntoWordWindows(
      extracted.cleanedText,
      WINDOW_TARGET_WORDS,
      WINDOW_OVERLAP_WORDS,
    );
    console.log(
      `[ncert-ingest] Parsed "${file}" -> chapter="${mapping.chapter}" pages=${extracted.pageCount} size=${sizeMb}MB md5=${md5.slice(0, 8)} chars=${extracted.cleanedText.length} windows=${windows.length}`,
    );

    preparedSources.push({
      file,
      chapter: mapping.chapter,
      md5,
      windows,
    });
  }

  if (preparedSources.length === 0) {
    console.warn('[ncert-ingest] No extractable PDFs remained after duplicate/scanned checks.');
    return {
      filesProcessed: 0,
      filesSkipped,
      factsExtracted: 0,
      semanticDedupDropped: 0,
      factsUpserted: 0,
      factsSkippedExisting: 0,
    };
  }

  // 2. Group prepared PDFs by canonical chapter (each PDF maps 1-to-1 to a canonical chapter)
  const chapterGroups = new Map<string, PreparedPdfChapterSource[]>();
  for (const src of preparedSources) {
    const existingGroup = chapterGroups.get(src.chapter) ?? [];
    existingGroup.push(src);
    chapterGroups.set(src.chapter, existingGroup);
  }

  const dbPool = opts.dryRun ? null : await createCliPgPool(env);
  let totalFactsExtracted = 0;
  let totalSemanticDedupDropped = 0;
  let totalFactsUpserted = 0;
  let totalFactsSkippedExisting = 0;
  let remainingDryRunWindowBudget =
    opts.dryRun && !opts.chapterFilter ? DRY_RUN_DEFAULT_MAX_WINDOWS : Number.POSITIVE_INFINITY;

  try {
    for (const [chapter, sources] of chapterGroups.entries()) {
      if (remainingDryRunWindowBudget <= 0) {
        break;
      }

      const rawChapterFacts: ExtractedAtomicFact[] = [];

      for (const src of sources) {
        if (remainingDryRunWindowBudget <= 0) {
          break;
        }
        const selectedWindows =
          Number.isFinite(remainingDryRunWindowBudget)
            ? src.windows.slice(0, remainingDryRunWindowBudget)
            : src.windows;
        if (Number.isFinite(remainingDryRunWindowBudget)) {
          remainingDryRunWindowBudget -= selectedWindows.length;
        }

        const windowResults = await runWithConcurrency(
          selectedWindows,
          FLASH_CONCURRENCY,
          async (win) => {
            const facts = await extractFactsFromWindow({
              ai,
              model: flashModel,
              chapter,
              sourceFile: src.file,
              window: win,
              totalWindows: src.windows.length,
            });
            console.log(
              `[ncert-ingest] Flash distilled ${facts.length} raw fact(s) from "${src.file}" window ${win.index + 1}/${src.windows.length}`,
            );
            return facts;
          },
        );

        for (const list of windowResults) {
          rawChapterFacts.push(...list);
        }
      }

      const dedupedFacts = deduplicateChapterFacts(rawChapterFacts);
      totalFactsExtracted += dedupedFacts.length;

      console.log(
        `[ncert-ingest] Chapter "${chapter}": raw=${rawChapterFacts.length} -> deduplicated=${dedupedFacts.length}`,
      );

      if (opts.dryRun) {
        console.log(`\n=== DRY RUN EXTRACTED FACTS: ${chapter} (${dedupedFacts.length}) ===`);
        dedupedFacts.forEach((fact, idx) => {
          console.log(
            `[${idx + 1}] (${fact.subtopic}) ${fact.fact_text}`,
          );
        });
        console.log(`=== END ${chapter} ===\n`);
        continue;
      }

      if (!dbPool || dedupedFacts.length === 0) {
        continue;
      }

      let factsToEmbed = dedupedFacts;
      if (!opts.replaceChapter) {
        const existingRes = await dbPool.query<{ fact_text: string }>(
          `SELECT fact_text
           FROM public.inorganic_knowledge_base
           WHERE chapter = $1 AND source = 'NCERT'`,
          [chapter],
        );
        const existingFp = new Set(existingRes.rows.map((r) => normalizeFactFingerprint(r.fact_text)));
        factsToEmbed = dedupedFacts.filter((f) => !existingFp.has(normalizeFactFingerprint(f.fact_text)));
        const skippedCount = dedupedFacts.length - factsToEmbed.length;
        totalFactsSkippedExisting += skippedCount;
        if (skippedCount > 0) {
          console.log(
            `[ncert-ingest] Chapter "${chapter}": skipped ${skippedCount} already-present NCERT fact(s); embedding ${factsToEmbed.length} new fact(s)`,
          );
        }
      }

      if (factsToEmbed.length === 0) {
        continue;
      }

      const embeddedFacts = await runWithConcurrency(
        factsToEmbed,
        EMBEDDING_CONCURRENCY,
        async (fact, idx) => {
          const id = buildDeterministicFactUuid(chapter, fact.fact_text);
          const embedding = await embedFactText({
            ai,
            factText: fact.fact_text,
            label: `"${chapter}" #${idx + 1}/${factsToEmbed.length}`,
          });
          return {
            id,
            chapter,
            source: 'NCERT' as const,
            fact_text: fact.fact_text,
            embedding,
            vectorLiteral: `[${embedding.join(',')}]`,
          };
        },
      );

      // Intra-chapter semantic deduplication (cosine similarity >= 0.92; keep longer fact_text)
      const { kept: embeddedRows, droppedCount: semanticDedupDropped } =
        deduplicateFactsSemantically(embeddedFacts, SEMANTIC_DEDUP_COSINE_THRESHOLD);
      totalSemanticDedupDropped += semanticDedupDropped;
      console.log(
        `[ncert-ingest] Chapter "${chapter}": embedded=${embeddedFacts.length} semanticDedupDropped=${semanticDedupDropped} retained=${embeddedRows.length} (cosine >= ${SEMANTIC_DEDUP_COSINE_THRESHOLD})`,
      );

      // Persist chapter atomically so --replace-chapter only clears prior NCERT rows once all new embeddings succeed
      const client = await dbPool.connect();
      try {
        await client.query('BEGIN');
        if (opts.replaceChapter) {
          const delRes = await client.query(
            `DELETE FROM public.inorganic_knowledge_base
             WHERE chapter = $1 AND source = 'NCERT'`,
            [chapter],
          );
          console.log(
            `[ncert-ingest] --replace-chapter cleared ${delRes.rowCount ?? 0} existing NCERT row(s) for "${chapter}"`,
          );
        }

        const chunkSize = 50;
        for (let offset = 0; offset < embeddedRows.length; offset += chunkSize) {
          const batch = embeddedRows.slice(offset, offset + chunkSize);
          const placeholders: string[] = [];
          const params: string[] = [];
          batch.forEach((row, i) => {
            const base = i * 5;
            placeholders.push(
              `($${base + 1}::uuid, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::public.vector(1536))`,
            );
            params.push(row.id, row.chapter, row.source, row.fact_text, row.vectorLiteral);
          });

          await client.query(
            `INSERT INTO public.inorganic_knowledge_base (id, chapter, source, fact_text, embedding)
             VALUES ${placeholders.join(', ')}
             ON CONFLICT (id) DO UPDATE SET
               chapter = EXCLUDED.chapter,
               source = EXCLUDED.source,
               fact_text = EXCLUDED.fact_text,
               embedding = EXCLUDED.embedding`,
            params,
          );
        }

        await client.query('COMMIT');
        totalFactsUpserted += embeddedRows.length;
        console.log(
          `[ncert-ingest] Upserted ${embeddedRows.length} NCERT fact(s) for "${chapter}" into public.inorganic_knowledge_base`,
        );
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }
  } finally {
    if (dbPool) {
      await dbPool.end().catch((err) => {
        console.error('[ncert-ingest] Error closing Postgres pool:', err);
      });
    }
  }

  console.log(
    `[ncert-ingest] DONE: filesProcessed=${preparedSources.length} filesSkipped=${filesSkipped} factsExtracted=${totalFactsExtracted} semanticDedupDropped=${totalSemanticDedupDropped} factsUpserted=${totalFactsUpserted} factsSkippedExisting=${totalFactsSkippedExisting}`,
  );

  return {
    filesProcessed: preparedSources.length,
    filesSkipped,
    factsExtracted: totalFactsExtracted,
    semanticDedupDropped: totalSemanticDedupDropped,
    factsUpserted: totalFactsUpserted,
    factsSkippedExisting: totalFactsSkippedExisting,
  };
}

if (isDirectCliExecution(import.meta.url)) {
  runNcertInorganicIngest()
    .then(() => {
      process.exitCode = 0;
    })
    .catch((err) => {
      console.error('[ncert-ingest] FATAL:', err);
      process.exitCode = 1;
    });
}
