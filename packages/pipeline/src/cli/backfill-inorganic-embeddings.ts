import { EMBEDDING_DIMENSIONS } from '@jeelab/shared';
import { createGeminiProviders } from '../llm/gemini-provider.js';
import {
  createCliPgPool,
  getPositiveIntFlag,
  isDirectCliExecution,
  loadCliEnv,
  parseCliFlags,
} from './cli-utils.js';

export interface BackfillInorganicOptions {
  readonly dryRun: boolean;
  readonly limit?: number;
  readonly help: boolean;
}

export function parseBackfillInorganicOptions(
  argv: readonly string[],
): BackfillInorganicOptions {
  const flags = parseCliFlags(argv);
  if (flags.get('help') === true) {
    return { dryRun: false, help: true };
  }
  const dryRun = flags.get('dry-run') === true;
  const limit = flags.has('limit') ? getPositiveIntFlag(flags, 'limit', 1) : undefined;
  return { dryRun, limit, help: false };
}

function printBackfillUsage(): void {
  console.log(
    [
      'Usage: npm run backfill:inorganic -w @jeelab/pipeline -- [options]',
      '',
      'Options:',
      '  --limit=<n>   Optional max number of inorganic_knowledge_base rows to embed',
      '  --dry-run     Inspect row count without calling Gemini or updating rows',
      '  --help, -h    Show this help message',
    ].join('\n'),
  );
}

export async function backfillInorganicEmbeddings(
  argv: readonly string[] = process.argv.slice(2),
): Promise<{
  totalRows: number;
  rowsUpdated: number;
  totalTokensUsed: number;
  totalCostUsd: number;
}> {
  const opts = parseBackfillInorganicOptions(argv);
  if (opts.help) {
    printBackfillUsage();
    return { totalRows: 0, rowsUpdated: 0, totalTokensUsed: 0, totalCostUsd: 0 };
  }

  const env = loadCliEnv();
  const providers = opts.dryRun ? null : createGeminiProviders({ env });
  const dbPool = await createCliPgPool(env);

  try {
    const querySql =
      opts.limit !== undefined
        ? `SELECT id, chapter, source, fact_text
           FROM public.inorganic_knowledge_base
           ORDER BY created_at ASC, id ASC
           LIMIT $1`
        : `SELECT id, chapter, source, fact_text
           FROM public.inorganic_knowledge_base
           ORDER BY created_at ASC, id ASC`;

    const res = await dbPool.query<{
      id: string;
      chapter: string;
      source: string;
      fact_text: string;
    }>(querySql, opts.limit !== undefined ? [opts.limit] : []);

    const rows = res.rows;
    console.log(
      `[backfill:inorganic] Found ${rows.length} row(s) in public.inorganic_knowledge_base (dryRun=${opts.dryRun})`,
    );

    if (opts.dryRun || !providers) {
      return {
        totalRows: rows.length,
        rowsUpdated: 0,
        totalTokensUsed: 0,
        totalCostUsd: 0,
      };
    }

    let rowsUpdated = 0;
    let totalTokensUsed = 0;
    let totalCostUsd = 0;
    const concurrency = 4;

    const embedAndUpdateRow = async (
      row: (typeof rows)[number],
      index: number,
    ): Promise<void> => {
      const embRes = await providers.embedder.embedText(row.fact_text, {
        questionId: row.id,
        stage: 'backfill_inorganic_embedding',
      });

      if (embRes.embedding.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
          `Expected ${EMBEDDING_DIMENSIONS}-dim embedding for chunk ${row.id}, got ${embRes.embedding.length}`,
        );
      }

      const vectorLiteral = `[${embRes.embedding.join(',')}]`;
      await dbPool.query(
        `UPDATE public.inorganic_knowledge_base
         SET embedding = $1::public.vector(1536)
         WHERE id = $2`,
        [vectorLiteral, row.id],
      );

      rowsUpdated += 1;
      totalTokensUsed += embRes.meta.usage.totalTokens;
      totalCostUsd = Number((totalCostUsd + embRes.meta.estimatedCostUsd).toFixed(6));

      console.log(
        `[backfill:inorganic] (${index + 1}/${rows.length}) updated id=${row.id} chapter="${row.chapter}" source=${row.source} tokens=${embRes.meta.usage.totalTokens} cost=$${embRes.meta.estimatedCostUsd.toFixed(6)}`,
      );
    };

    let offset = 0;
    while (offset < rows.length) {
      const batch = rows.slice(offset, offset + concurrency);
      await Promise.all(
        batch.map((row, batchIdx) => embedAndUpdateRow(row, offset + batchIdx)),
      );
      offset += concurrency;
    }

    console.log(
      `[backfill:inorganic] Complete: rows_updated=${rowsUpdated}/${rows.length} total_tokens=${totalTokensUsed} total_cost_usd=$${totalCostUsd.toFixed(6)}`,
    );

    return {
      totalRows: rows.length,
      rowsUpdated,
      totalTokensUsed,
      totalCostUsd,
    };
  } finally {
    await dbPool.end().catch((err) => {
      console.error('[backfill:inorganic] Error closing Postgres pool:', err);
    });
  }
}

if (isDirectCliExecution(import.meta.url)) {
  backfillInorganicEmbeddings()
    .then(() => {
      process.exitCode = 0;
    })
    .catch((err) => {
      console.error('[backfill:inorganic] Fatal error:', err);
      process.exitCode = 1;
    });
}
