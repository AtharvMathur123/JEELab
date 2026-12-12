import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Client } from 'pg';
import { GoogleGenAI, Type } from '@google/genai';

const ARCHIVE_URL = 'https://jeeadv.ac.in/archive.html';
const PDF_DIR = 'data/pdfs';
const JSONL_PATH = 'data/pyqs.jsonl';
const STATE_PATH = 'data/.pyq-processed.json';

interface SyncState {
  downloaded: string[];
  extracted: string[];
  ingestedLines: number;
}

const ai = new GoogleGenAI({
  vertexai: true,
  project: process.env.GOOGLE_CLOUD_PROJECT!,
  location: process.env.GOOGLE_CLOUD_LOCATION ?? 'global',
});

function loadState(): SyncState {
  if (!fs.existsSync(STATE_PATH)) {
    return { downloaded: [], extracted: [], ingestedLines: 0 };
  }
  const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  return {
    downloaded: parsed.downloaded ?? [],
    extracted: parsed.extracted ?? [],
    ingestedLines: parsed.ingestedLines ?? 0,
  };
}

function saveState(state: SyncState) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function inferYear(str: string): number {
  const withoutPrefix = str.replace(/^2024_P[12]_/i, '');
  const m = withoutPrefix.match(/\b(200[7-9]|201\d|202\d)\b/) ?? str.match(/\b(200[7-9]|201\d|202\d)\b/);
  return m ? Number(m[1]) : 2024;
}

function safeFileName(href: string, label: string): string {
  const baseFromUrl = path.basename(new URL(href).pathname);
  const year = inferYear(`${href} ${label}`);
  const paperMatch = `${href} ${label}`.match(/paper[\s_-]*([12])|_([12])(?:_|(?=\.pdf))/i);
  const paper = paperMatch ? `P${paperMatch[1] ?? paperMatch[2]}` : '';
  const cleanBase = baseFromUrl.toLowerCase().endsWith('.pdf')
    ? baseFromUrl.replace(/[^a-zA-Z0-9._-]/g, '_')
    : `${label.replace(/[^a-zA-Z0-9._-]/g, '_')}.pdf`;
  return [year, paper, cleanBase].filter(Boolean).join('_').replace(/_+/g, '_');
}

async function discoverPdfLinks(archiveUrl: string): Promise<{ url: string; fileName: string; year: number }[]> {
  const res = await fetch(archiveUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; JEELabArchiveSync/1.0)' },
  });
  if (!res.ok) throw new Error(`Failed to fetch ${archiveUrl}: ${res.status}`);
  const html = await res.text();

  const links = new Map<string, { url: string; fileName: string; year: number }>();
  const anchorRegex = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;

  while ((match = anchorRegex.exec(html)) !== null) {
    const rawHref = match[1]?.trim();
    const rawLabel = match[2];
    if (!rawHref || rawLabel === undefined) {
      continue;
    }
    const label = rawLabel.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (rawHref.startsWith('#') || rawHref.startsWith('mailto:') || rawHref.startsWith('javascript:')) {
      continue;
    }

    const resolved = new URL(rawHref, archiveUrl).toString();
    if (!/\.pdf(\?|$)/i.test(resolved)) continue;
    if (/hindi|aat/i.test(`${resolved} ${label}`)) continue;

    const year = inferYear(`${resolved} ${label}`);
    if (year < 2013) continue;

    const fileName = safeFileName(resolved, label);
    links.set(resolved, { url: resolved, fileName, year });
  }

  return [...links.values()];
}

async function downloadSinglePdf(
  item: { url: string; fileName: string; year: number },
  state: SyncState,
): Promise<void> {
  const outPath = path.join(PDF_DIR, item.fileName);
  if (state.downloaded.includes(item.fileName) && fs.existsSync(outPath)) return;

  const res = await fetch(item.url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; JEELabArchiveSync/1.0)' },
  });
  if (!res.ok) {
    console.warn(`[sync] skip ${item.url} (HTTP ${res.status})`);
    return;
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.subarray(0, 5).toString().startsWith('%PDF')) {
    console.warn(`[sync] skip non-PDF ${item.url}`);
    return;
  }

  fs.writeFileSync(outPath, buf);
  state.downloaded.push(item.fileName);
  saveState(state);
  console.log(`[sync] downloaded ${item.fileName} (${(buf.length / 1024).toFixed(0)} KB)`);
  await new Promise((r) => setTimeout(r, 350));
}

async function downloadPdfs(state: SyncState) {
  fs.mkdirSync(PDF_DIR, { recursive: true });
  const items = await discoverPdfLinks(ARCHIVE_URL);
  console.log(`[sync] discovered ${items.length} English JEE Advanced PDF links (2013+)`);

  let index = 0;
  while (index < items.length) {
    const item = items[index];
    index += 1;
    if (item) {
      await downloadSinglePdf(item, state);
    }
  }
}

async function callExtractor(model: string, pdfBase64: string): Promise<{ subject: string; text: string }[]> {
  const res = await ai.models.generateContent({
    model,
    contents: [
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'application/pdf', data: pdfBase64 } },
          {
            text: [
              'Extract every exam question from this JEE Advanced question paper concisely.',
              'Rules:',
              '- Extract ONLY the English text (ignore Hindi translations, cover pages, and instructions).',
              '- Include the question stem and options in compact text/LaTeX without extra commentary.',
              '- For paragraph/comprehension questions, include a brief 1-2 line context summary before the question.',
              '- Classify subject strictly as "Physics", "Chemistry", or "Mathematics".',
            ].join('\n'),
          },
        ],
      },
    ],
    config: {
      maxOutputTokens: 65536,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            subject: { type: Type.STRING, enum: ['Physics', 'Chemistry', 'Mathematics'] },
            text: { type: Type.STRING },
          },
          required: ['subject', 'text'],
        },
      },
    },
  });

  return JSON.parse(res.text ?? '[]') as { subject: string; text: string }[];
}

async function extractSinglePdf(
  file: string,
  state: SyncState,
  out: fs.WriteStream,
  primaryModel: string,
  fallbackModel: string,
): Promise<void> {
  if (state.extracted.includes(file)) return;
  const fullPath = path.join(PDF_DIR, file);
  const sizeMb = fs.statSync(fullPath).size / (1024 * 1024);
  if (sizeMb > 25) {
    console.warn(`[extract] skip ${file} (${sizeMb.toFixed(1)} MB exceeds 25 MB cap)`);
    return;
  }

  const year = inferYear(file);
  console.log(`[extract] ${file} (year=${year})...`);
  const pdfBase64 = fs.readFileSync(fullPath).toString('base64');

  let parsed: { subject: string; text: string }[] = [];
  try {
    parsed = await callExtractor(primaryModel, pdfBase64);
  } catch (err) {
    console.warn(`[extract] ${primaryModel} failed on ${file} (${(err as Error).message}), retrying with ${fallbackModel}...`);
    try {
      parsed = await callExtractor(fallbackModel, pdfBase64);
    } catch (err2) {
      console.warn(`[extract] skip ${file} after fallback failure: ${(err2 as Error).message}`);
      return;
    }
  }

  let count = 0;
  for (const q of parsed) {
    if (q.text?.trim().length >= 20) {
      out.write(JSON.stringify({ subject: q.subject, year, text: q.text.trim() }) + '\n');
      count++;
    }
  }

  state.extracted.push(file);
  saveState(state);
  console.log(`[extract] ${file} -> ${count} questions`);
}

async function extractUnprocessedPdfs(state: SyncState) {
  const files = fs.readdirSync(PDF_DIR).filter((f) => f.endsWith('.pdf')).sort();
  const out = fs.createWriteStream(JSONL_PATH, { flags: 'a' });
  const primaryModel = process.env.GEMINI_JUDGE_MODEL ?? 'gemini-3.5-flash-lite';
  const fallbackModel = process.env.GEMINI_GENERATOR_MODEL ?? 'gemini-3.8-flash';

  let index = 0;
  while (index < files.length) {
    const file = files[index];
    index += 1;
    if (file) {
      await extractSinglePdf(file, state, out, primaryModel, fallbackModel);
    }
  }

  await new Promise<void>((resolve) => out.end(resolve));
}

async function ingestJsonlToSupabase(state: SyncState) {
  if (!fs.existsSync(JSONL_PATH)) return;
  const db = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await db.connect();

  const rl = readline.createInterface({ input: fs.createReadStream(JSONL_PATH) });
  let batch: { subject: string; year: number; text: string }[] = [];
  let lineIndex = 0;
  let newlyInserted = 0;

  const flush = async () => {
    if (batch.length === 0) return;
    const embRes = await ai.models.embedContent({
      model: 'gemini-embedding-001',
      contents: batch.map((b) => b.text),
      config: { outputDimensionality: 1536 },
    });
    const vectors = (embRes.embeddings ?? []).map((e) => e.values ?? []);
    if (vectors.length !== batch.length) {
      throw new Error(`Expected ${batch.length} embeddings, got ${vectors.length}`);
    }

    const placeholders: string[] = [];
    const params: (string | number)[] = [];
    batch.forEach((item, i) => {
      const vec = vectors[i];
      if (!vec || vec.length !== 1536) {
        throw new Error(`Invalid embedding vector at batch index ${i} (length=${vec?.length ?? 0})`);
      }
      const base = i * 3;
      placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}::vector(1536))`);
      params.push(item.subject, item.year, `[${vec.join(',')}]`);
    });

    await db.query(
      `INSERT INTO public.pyq_archive (subject, year, embedding) VALUES ${placeholders.join(', ')}`,
      params,
    );
    newlyInserted += batch.length;
    state.ingestedLines += batch.length;
    saveState(state);
    console.log(`[ingest] newly_inserted=${newlyInserted} (total_archived=${state.ingestedLines})`);
    batch = [];
  };

  for await (const line of rl) {
    if (!line.trim()) continue;
    lineIndex++;
    if (lineIndex <= state.ingestedLines) continue;
    batch.push(JSON.parse(line));
    if (batch.length >= 20) {
      await flush();
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  await flush();
  await db.end();
  console.log(`[ingest] DONE total_archived=${state.ingestedLines}`);
}

async function main() {
  const state = loadState();
  await downloadPdfs(state);
  await extractUnprocessedPdfs(state);
  await ingestJsonlToSupabase(state);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
