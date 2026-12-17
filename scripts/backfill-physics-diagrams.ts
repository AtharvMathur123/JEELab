import { GoogleGenAI } from '@google/genai';
import {
  QuestionOptionsSchema,
  ValidationGateLogSchema,
  type QuestionOptions,
  type ValidationGateLog,
} from '@jeelab/shared';
import {
  runSympySandbox,
  type SandboxExecutionOptions,
} from '@jeelab/sandbox-orchestrator';
import { z } from 'zod';
import {
  createCliPgPool,
  getPositiveIntFlag,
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
import {
  QuestionCostTracker,
  calculateTokenCostUsd,
  type TokenUsage,
} from '../packages/pipeline/src/llm/cost-tracker.js';
import {
  FLEX_RETRY_MAX_ATTEMPTS,
  VERTEX_FLEX_PAYGO_HTTP_OPTIONS,
  assertVertexFlexLocation,
  computeFlexRetryDelayMs,
  createGeminiProviders,
  repairInvalidJsonEscapes,
  supportsCustomTemperature,
  type GoogleGenAIClientLike,
} from '../packages/pipeline/src/llm/gemini-provider.js';
import type { PipelineProviders } from '../packages/pipeline/src/llm/provider.js';
import {
  PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT,
  assertCleanStandaloneSvg,
  isNonEmptyDiagramPrimitives,
  synthesizeDiagram,
  type SympyDiagramPrimitivesSpec,
} from '../packages/pipeline/src/stage3/diagram-synthesizer.js';
import {
  createPostgresGateLogWriter,
  runVlmConsistencyGate,
} from '../packages/pipeline/src/stage3/vlm-consistency-gate.js';

export const DEFAULT_FLASH_MODEL = 'gemini-3.8-flash';
export const MAX_COORDINATE_FIX_RETRIES = 2;

export interface BackfillPhysicsDiagramsOptions {
  readonly dryRun: boolean;
  readonly limit?: number;
  readonly help: boolean;
}

export interface PublishedPhysicsQuestionRow {
  readonly id: string;
  readonly batch_id: string | null;
  readonly chapter: string;
  readonly topic: string | null;
  readonly question_type: string;
  readonly statement: string;
  readonly options: unknown;
  readonly solution: string | null;
  readonly atomic_concepts: string[];
  readonly apparatus_or_object: string | null;
  readonly verification_output: Record<string, unknown> | null;
}

export type BackfillQuestionOutcome =
  | 'updated'
  | 'dry_run_ready'
  | 'skipped'
  | 'failed';

export interface BackfillQuestionResult {
  readonly questionId: string;
  readonly chapter: string;
  readonly outcome: BackfillQuestionOutcome;
  readonly fixRetriesUsed: number;
  readonly totalTokensUsed: number;
  readonly costUsd: number;
  readonly note: string;
}

export interface BackfillPhysicsDiagramsSummary {
  readonly totalQueried: number;
  readonly updated: number;
  readonly dryRunReady: number;
  readonly skipped: number;
  readonly failed: number;
  readonly totalTokensUsed: number;
  readonly totalCostUsd: number;
  readonly results: readonly BackfillQuestionResult[];
}

export interface PhysicsDiagramClassificationResult {
  readonly needs_diagram: boolean;
  readonly reason: string;
  readonly diagram_primitives?: SympyDiagramPrimitivesSpec;
}

const SympyDiagramPrimitivesSpecSchema: z.ZodType<SympyDiagramPrimitivesSpec> = z.object({
  width: z.number().finite().positive().optional(),
  height: z.number().finite().positive().optional(),
  viewBox: z
    .union([
      z.string().trim().min(1),
      z.tuple([z.number(), z.number(), z.number(), z.number()]),
    ])
    .optional(),
  title: z.string().trim().optional(),
  background: z.string().trim().optional(),
  primitives: z.array(z.record(z.string(), z.unknown())).min(1),
});

const PhysicsDiagramClassificationSchema: z.ZodType<PhysicsDiagramClassificationResult> =
  z
    .object({
      needs_diagram: z.boolean(),
      reason: z.string().trim().min(1),
      diagram_primitives: z.preprocess(
        (val) => (val === null ? undefined : val),
        SympyDiagramPrimitivesSpecSchema.optional(),
      ),
    })
    .superRefine((val, ctx) => {
      if (val.needs_diagram && !isNonEmptyDiagramPrimitives(val.diagram_primitives)) {
        ctx.addIssue({
          code: 'custom',
          path: ['diagram_primitives'],
          message: 'needs_diagram=true requires non-empty diagram_primitives.primitives',
        });
      }
    });

const CoordinateFixResponseSchema = z.object({
  diagram_primitives: SympyDiagramPrimitivesSpecSchema,
  fix_notes: z.string().trim().min(1),
});

export function parseBackfillPhysicsDiagramsOptions(
  argv: readonly string[],
): BackfillPhysicsDiagramsOptions {
  const flags = parseCliFlags(argv);
  if (flags.get('help') === true) {
    return { dryRun: false, help: true };
  }
  const dryRun = flags.get('dry-run') === true;
  const limit = flags.has('limit') ? getPositiveIntFlag(flags, 'limit', 1) : undefined;
  return { dryRun, limit, help: false };
}

function printUsage(): void {
  console.log(
    [
      'Usage: npx tsx scripts/backfill-physics-diagrams.ts [options]',
      '',
      'Backfills sanitized, VLM-verified SVG diagrams for published Physics questions missing diagram_source.',
      '',
      'Options:',
      '  --dry-run     Classify, synthesize, render, and VLM-check without writing DB updates',
      '  --limit=<n>   Optional max number of published Physics rows to process',
      '  --help, -h    Show this help message',
    ].join('\n'),
  );
}

function createFlashGenAiClient(env: PipelineEnv): GoogleGenAIClientLike {
  if (env.GOOGLE_GENAI_USE_VERTEXAI) {
    const vertex = requireVertexConfig({
      GOOGLE_GENAI_USE_VERTEXAI: true,
      GOOGLE_CLOUD_PROJECT: env.GOOGLE_CLOUD_PROJECT,
      GOOGLE_CLOUD_LOCATION: env.GOOGLE_CLOUD_LOCATION,
    });
    if (env.VERTEX_FLEX_PAYGO) {
      assertVertexFlexLocation(vertex.location);
      return new GoogleGenAI({
        vertexai: true,
        project: vertex.project,
        location: vertex.location,
        httpOptions: {
          headers: { ...VERTEX_FLEX_PAYGO_HTTP_OPTIONS.headers },
          timeout: VERTEX_FLEX_PAYGO_HTTP_OPTIONS.timeout,
        },
      }) as unknown as GoogleGenAIClientLike;
    }
    return new GoogleGenAI({
      vertexai: true,
      project: vertex.project,
      location: vertex.location,
    }) as unknown as GoogleGenAIClientLike;
  }
  const apiKey = requireGeminiApiKey(env.GEMINI_API_KEY);
  return new GoogleGenAI({ apiKey }) as unknown as GoogleGenAIClientLike;
}

function extractFlashUsage(rawMeta?: {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
  trafficType?: string;
}): TokenUsage {
  const inputTokens =
    (rawMeta?.promptTokenCount ?? 0) + (rawMeta?.toolUsePromptTokenCount ?? 0);
  const outputTokens =
    (rawMeta?.candidatesTokenCount ?? 0) + (rawMeta?.thoughtsTokenCount ?? 0);
  const trafficType = (rawMeta as { trafficType?: string } | undefined)?.trafficType;
  return {
    inputTokens,
    outputTokens,
    totalTokens: rawMeta?.totalTokenCount ?? inputTokens + outputTokens,
    cachedInputTokens: rawMeta?.cachedContentTokenCount ?? 0,
    ...(trafficType ? { trafficType } : {}),
  };
}

function parseJsonWithRepair(rawText: string): unknown {
  const trimmed = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    return JSON.parse(repairInvalidJsonEscapes(trimmed));
  }
}

async function callFlashStructured<T>(params: {
  client: GoogleGenAIClientLike;
  model: string;
  stage: string;
  systemInstruction: string;
  contents: string;
  schema: z.ZodType<T>;
  costTracker: QuestionCostTracker;
  flexEnabled?: boolean;
}): Promise<{ data: T; tokensUsed: number; costUsd: number }> {
  const maxAttempts = FLEX_RETRY_MAX_ATTEMPTS;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const config: Record<string, unknown> = {
        systemInstruction: params.systemInstruction,
        responseMimeType: 'application/json',
      };
      if (supportsCustomTemperature(params.model)) {
        config.temperature = 0.2;
      }
      const response = await params.client.models.generateContent({
        model: params.model,
        contents: params.contents,
        config,
      });

      const usage = extractFlashUsage(response.usageMetadata);
      if (
        params.flexEnabled &&
        usage.trafficType !== undefined &&
        usage.trafficType !== 'ON_DEMAND_FLEX'
      ) {
        console.warn(
          `[backfill:physics-diagrams] Vertex Flex response returned unexpected trafficType="${usage.trafficType}" (expected "ON_DEMAND_FLEX") for stage="${params.stage}"`,
        );
      }
      const costUsd = calculateTokenCostUsd(params.model, usage);
      params.costTracker.recordUsage({
        model: params.model,
        role: 'generator',
        stage: params.stage,
        usage,
        costUsd,
      });

      const parsedJson = parseJsonWithRepair(response.text ?? '');
      const validated = params.schema.parse(parsedJson);
      return {
        data: validated,
        tokensUsed: usage.totalTokens,
        costUsd,
      };
    } catch (err) {
      lastError = err;
      const transient = isTransientError(err);
      const retryableParse = err instanceof SyntaxError || err instanceof z.ZodError;
      if ((transient || (retryableParse && attempt < 2)) && attempt < maxAttempts) {
        const delayMs = transient ? computeFlexRetryDelayMs(attempt) : 500 * attempt;
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }

  throw lastError;
}

function parseSafeQuestionOptions(raw: unknown): QuestionOptions {
  const parsed = QuestionOptionsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const CLASSIFY_AND_SYNTHESIZE_SYSTEM = [
  'You are an IIT-JEE Advanced Physics visual diagram classifier and schematic author.',
  'Decide whether the given Physics problem benefits from a geometric/physical/circuit/optics/P-V schematic diagram (`needs_diagram: true`) OR is purely algebraic/numerical where a diagram adds no clarity (e.g., unit conversion, dimensional analysis, pure radioactive/nuclear decay Q-value or half-life calculation, pure photoelectric threshold algebra, or pure algebraic thermodynamics without a P-V/T-S cycle or piston).',
  'If `needs_diagram` is true, generate valid, non-empty `diagram_primitives` accurately depicting the problem setup (without revealing the numerical/symbolic answer!).',
  'If `needs_diagram` is false, omit `diagram_primitives` (or set it to null) and explain concisely in `reason`.',
  '',
  PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT,
  '',
  'Return ONLY raw JSON matching:',
  '{',
  '  "needs_diagram": <boolean>,',
  '  "reason": "<concise 1-sentence justification>",',
  '  "diagram_primitives": <object matching specification above when needs_diagram=true; omit when false>',
  '}',
].join('\n');

const FIX_COORDINATES_SYSTEM = [
  'Repair the Physics `diagram_primitives` coordinates/labels using the exact SVG validation or VLM consistency feedback below.',
  'Fix overlapping text labels (move labels >= 14px away from lines, circles, arcs, blocks), fix disconnected circuit wires/terminals (snap all circuit terminals/wires onto multiples of 20px), fix missing/incorrect angles or labels, and keep pure Unicode symbols (no LaTeX $, \\theta, \\omega, etc.).',
  '',
  PHYSICS_DIAGRAM_PRIMITIVES_CONTRACT,
  '',
  'Return ONLY raw JSON matching:',
  '{',
  '  "diagram_primitives": <complete updated non-empty diagram_primitives object>,',
  '  "fix_notes": "<concise summary of coordinate/label changes made>"',
  '}',
].join('\n');

function truncate(value: string, maxLen: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 3)}...`;
}

function printSummaryTable(summary: BackfillPhysicsDiagramsSummary, dryRun: boolean): void {
  console.log('\n=== Physics Diagram Backfill Summary ===');
  if (summary.results.length > 0) {
    console.table(
      summary.results.map((r) => ({
        question_id: r.questionId,
        chapter: truncate(r.chapter, 28),
        outcome: r.outcome,
        retries: r.fixRetriesUsed,
        tokens: r.totalTokensUsed,
        cost_usd: `$${r.costUsd.toFixed(6)}`,
        note: truncate(r.note, 60),
      })),
    );
  }
  console.log(
    [
      `[backfill:physics-diagrams] mode=${dryRun ? 'DRY-RUN' : 'LIVE'}`,
      `queried=${summary.totalQueried}`,
      dryRun ? `dry_run_ready=${summary.dryRunReady}` : `updated=${summary.updated}`,
      `skipped=${summary.skipped}`,
      `failed=${summary.failed}`,
      `total_tokens=${summary.totalTokensUsed}`,
      `total_cost_usd=$${summary.totalCostUsd.toFixed(6)}`,
    ].join(' | '),
  );
}

export interface BackfillPhysicsDiagramsDeps {
  readonly env?: PipelineEnv;
  readonly flashClient?: GoogleGenAIClientLike;
  readonly providers?: Pick<PipelineProviders, 'vlm'>;
  readonly runSympySandbox?: typeof runSympySandbox;
  readonly sandboxOptions?: SandboxExecutionOptions;
}

/**
 * Idempotently backfills `diagram_source` and `vlm_verified = true` for
 * published Physics questions lacking a diagram.
 */
export async function backfillPhysicsDiagrams(
  argv: readonly string[] = process.argv.slice(2),
  deps: BackfillPhysicsDiagramsDeps = {},
): Promise<BackfillPhysicsDiagramsSummary> {
  const opts = parseBackfillPhysicsDiagramsOptions(argv);
  if (opts.help) {
    printUsage();
    return {
      totalQueried: 0,
      updated: 0,
      dryRunReady: 0,
      skipped: 0,
      failed: 0,
      totalTokensUsed: 0,
      totalCostUsd: 0,
      results: [],
    };
  }

  const env = deps.env ?? loadCliEnv();
  const flashModel = env.GEMINI_VLM_MODEL || DEFAULT_FLASH_MODEL;
  const executeSympy = deps.runSympySandbox ?? runSympySandbox;
  const dbPool = await createCliPgPool(env);

  try {
    const sql =
      opts.limit !== undefined
        ? `SELECT id, batch_id, chapter, topic, question_type::text AS question_type,
                  statement, options, solution, atomic_concepts,
                  apparatus_or_object, verification_output
           FROM public.questions
           WHERE status = 'published'
             AND sub_branch = 'physics'
             AND NULLIF(btrim(COALESCE(diagram_source, '')), '') IS NULL
           ORDER BY created_at ASC, id ASC
           LIMIT $1`
        : `SELECT id, batch_id, chapter, topic, question_type::text AS question_type,
                  statement, options, solution, atomic_concepts,
                  apparatus_or_object, verification_output
           FROM public.questions
           WHERE status = 'published'
             AND sub_branch = 'physics'
             AND NULLIF(btrim(COALESCE(diagram_source, '')), '') IS NULL
           ORDER BY created_at ASC, id ASC`;

    const queryRes = await dbPool.query<PublishedPhysicsQuestionRow>(
      sql,
      opts.limit !== undefined ? [opts.limit] : [],
    );
    const rows = queryRes.rows;
    console.log(
      `[backfill:physics-diagrams] Found ${rows.length} published Physics question(s) without diagram_source (dryRun=${opts.dryRun}, model=${flashModel})`,
    );

    if (rows.length === 0) {
      const emptySummary: BackfillPhysicsDiagramsSummary = {
        totalQueried: 0,
        updated: 0,
        dryRunReady: 0,
        skipped: 0,
        failed: 0,
        totalTokensUsed: 0,
        totalCostUsd: 0,
        results: [],
      };
      printSummaryTable(emptySummary, opts.dryRun);
      return emptySummary;
    }

    const flashClient = deps.flashClient ?? createFlashGenAiClient(env);
    const providers = deps.providers ?? createGeminiProviders({ env });

    const results: BackfillQuestionResult[] = [];
    let updatedCount = 0;
    let dryRunReadyCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let totalTokensUsed = 0;
    let totalCostUsd = 0;

    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx]!;
      const tracker = new QuestionCostTracker({
        questionId: row.id,
        maxTokens: 100_000,
        maxCostUsd: 0.5,
      });

      try {
        const classificationRes = await callFlashStructured({
          client: flashClient,
          model: flashModel,
          stage: 'backfill_physics_classify_and_diagram',
          systemInstruction: CLASSIFY_AND_SYNTHESIZE_SYSTEM,
          contents: JSON.stringify({
            question_id: row.id,
            chapter: row.chapter,
            topic: row.topic,
            question_type: row.question_type,
            statement: row.statement,
            atomic_concepts: row.atomic_concepts ?? [],
            apparatus_or_object: row.apparatus_or_object,
            declared_constants:
              row.verification_output &&
              typeof row.verification_output.declared_constants === 'object'
                ? row.verification_output.declared_constants
                : {},
            solution: row.solution ?? '',
          }),
          schema: PhysicsDiagramClassificationSchema,
          costTracker: tracker,
          flexEnabled: env.GOOGLE_GENAI_USE_VERTEXAI && env.VERTEX_FLEX_PAYGO,
        });

        if (!classificationRes.data.needs_diagram) {
          const snap = tracker.getSnapshot();
          skippedCount += 1;
          totalTokensUsed += snap.totalTokensUsed;
          totalCostUsd = Number((totalCostUsd + snap.estimatedCostUsd).toFixed(6));
          results.push({
            questionId: row.id,
            chapter: row.chapter,
            outcome: 'skipped',
            fixRetriesUsed: 0,
            totalTokensUsed: snap.totalTokensUsed,
            costUsd: snap.estimatedCostUsd,
            note: classificationRes.data.reason,
          });
          console.log(
            `[${idx + 1}/${rows.length}] SKIP id=${row.id} (${row.chapter}): ${classificationRes.data.reason}`,
          );
          continue;
        }

        let currentPrimitives = classificationRes.data.diagram_primitives!;
        let fixRetriesUsed = 0;
        let finalCleanSvg: string | null = null;
        let finalGateLog: ValidationGateLog | null = null;
        let lastFailureReason = 'Unknown diagram verification failure';

        for (let attempt = 0; attempt <= MAX_COORDINATE_FIX_RETRIES; attempt += 1) {
          let candidateSvg: string | null = null;
          let renderErrorText: string | null = null;

          try {
            const synth = await synthesizeDiagram({
              questionId: row.id,
              sub_branch: 'physics',
              requiresDiagram: false,
              diagramPrimitives: currentPrimitives,
              runSympySandbox: executeSympy,
              sandboxOptions: deps.sandboxOptions,
            });
            if (!synth.diagramSvg) {
              throw new Error('SymPy sandbox emitted empty diagram_svg');
            }
            candidateSvg = assertCleanStandaloneSvg(synth.diagramSvg);
          } catch (renderErr) {
            renderErrorText =
              renderErr instanceof Error ? renderErr.message : String(renderErr);
            lastFailureReason = `SVG render/sanitization failed: ${renderErrorText}`;
          }

          if (candidateSvg !== null) {
            const vlmRes = await runVlmConsistencyGate({
              questionId: row.id,
              draft: {
                batch_id: row.batch_id,
                statement: row.statement,
                sub_branch: 'physics',
                options: parseSafeQuestionOptions(row.options),
                diagram_source: candidateSvg,
                diagram_url: null,
              },
              diagramSvg: candidateSvg,
              providers: { vlm: providers.vlm },
              costTracker: tracker,
            });

            if (vlmRes.passed && vlmRes.vlmVerified && vlmRes.gateLog) {
              finalCleanSvg = candidateSvg;
              finalGateLog = vlmRes.gateLog;
              break;
            }

            const issueList =
              vlmRes.issues.length > 0 ? vlmRes.issues.join('; ') : 'VLM visual mismatch';
            renderErrorText = `VLM critique: ${vlmRes.critique ?? 'visual check failed'} | Issues: ${issueList}`;
            lastFailureReason = renderErrorText;
          }

          if (attempt >= MAX_COORDINATE_FIX_RETRIES) {
            break;
          }

          fixRetriesUsed += 1;
          const fixRes = await callFlashStructured({
            client: flashClient,
            model: flashModel,
            stage: `backfill_physics_diagram_fix_${fixRetriesUsed}`,
            systemInstruction: FIX_COORDINATES_SYSTEM,
            contents: JSON.stringify({
              question_id: row.id,
              chapter: row.chapter,
              statement: row.statement,
              previous_diagram_primitives: currentPrimitives,
              failure_feedback: renderErrorText,
              attempt: fixRetriesUsed,
            }),
            schema: CoordinateFixResponseSchema,
            costTracker: tracker,
            flexEnabled: env.GOOGLE_GENAI_USE_VERTEXAI && env.VERTEX_FLEX_PAYGO,
          });
          currentPrimitives = fixRes.data.diagram_primitives;
        }

        const snap = tracker.getSnapshot();
        totalTokensUsed += snap.totalTokensUsed;
        totalCostUsd = Number((totalCostUsd + snap.estimatedCostUsd).toFixed(6));

        if (!finalCleanSvg || !finalGateLog) {
          failedCount += 1;
          results.push({
            questionId: row.id,
            chapter: row.chapter,
            outcome: 'failed',
            fixRetriesUsed,
            totalTokensUsed: snap.totalTokensUsed,
            costUsd: snap.estimatedCostUsd,
            note: lastFailureReason,
          });
          console.warn(
            `[${idx + 1}/${rows.length}] FAIL id=${row.id} (${row.chapter}) after ${fixRetriesUsed} retry(s): ${lastFailureReason}`,
          );
          continue;
        }

        if (opts.dryRun) {
          dryRunReadyCount += 1;
          results.push({
            questionId: row.id,
            chapter: row.chapter,
            outcome: 'dry_run_ready',
            fixRetriesUsed,
            totalTokensUsed: snap.totalTokensUsed,
            costUsd: snap.estimatedCostUsd,
            note: `SVG (${finalCleanSvg.length} chars) passed sanitization + VLM (dry-run, DB unchanged)`,
          });
          console.log(
            `[${idx + 1}/${rows.length}] DRY-RUN READY id=${row.id} (${row.chapter}) retries=${fixRetriesUsed}`,
          );
          continue;
        }

        // Write passing VLM gate log first so Phase 1 trigger enforces vlm_verified + gate log proof cleanly.
        const client = await dbPool.connect();
        try {
          await client.query('BEGIN');
          const gateWriter = createPostgresGateLogWriter(client);
          await gateWriter.writeGateLog(ValidationGateLogSchema.parse(finalGateLog));
          const upd = await client.query(
            `UPDATE public.questions
             SET diagram_source = $1,
                 vlm_verified = true
             WHERE id = $2
               AND status = 'published'
               AND sub_branch = 'physics'
               AND NULLIF(btrim(COALESCE(diagram_source, '')), '') IS NULL`,
            [finalCleanSvg, row.id],
          );
          await client.query('COMMIT');
          if ((upd.rowCount ?? 0) === 0) {
            skippedCount += 1;
            results.push({
              questionId: row.id,
              chapter: row.chapter,
              outcome: 'skipped',
              fixRetriesUsed,
              totalTokensUsed: snap.totalTokensUsed,
              costUsd: snap.estimatedCostUsd,
              note: 'Already updated concurrently before commit (idempotent skip)',
            });
            continue;
          }
        } catch (dbErr) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw dbErr;
        } finally {
          client.release();
        }

        updatedCount += 1;
        results.push({
          questionId: row.id,
          chapter: row.chapter,
          outcome: 'updated',
          fixRetriesUsed,
          totalTokensUsed: snap.totalTokensUsed,
          costUsd: snap.estimatedCostUsd,
          note: `Updated diagram_source (${finalCleanSvg.length} chars) + vlm_verified=true`,
        });
        console.log(
          `[${idx + 1}/${rows.length}] UPDATED id=${row.id} (${row.chapter}) retries=${fixRetriesUsed} cost=$${snap.estimatedCostUsd.toFixed(6)}`,
        );
      } catch (err) {
        const snap = tracker.getSnapshot();
        failedCount += 1;
        totalTokensUsed += snap.totalTokensUsed;
        totalCostUsd = Number((totalCostUsd + snap.estimatedCostUsd).toFixed(6));
        const msg = err instanceof Error ? err.message : String(err);
        results.push({
          questionId: row.id,
          chapter: row.chapter,
          outcome: 'failed',
          fixRetriesUsed: 0,
          totalTokensUsed: snap.totalTokensUsed,
          costUsd: snap.estimatedCostUsd,
          note: msg,
        });
        console.error(`[${idx + 1}/${rows.length}] ERROR id=${row.id}: ${msg}`);
      }
    }

    const summary: BackfillPhysicsDiagramsSummary = {
      totalQueried: rows.length,
      updated: updatedCount,
      dryRunReady: dryRunReadyCount,
      skipped: skippedCount,
      failed: failedCount,
      totalTokensUsed,
      totalCostUsd,
      results,
    };

    printSummaryTable(summary, opts.dryRun);
    return summary;
  } finally {
    await dbPool.end().catch((err) => {
      console.error('[backfill:physics-diagrams] Error closing Postgres pool:', err);
    });
  }
}

if (isDirectCliExecution(import.meta.url)) {
  backfillPhysicsDiagrams()
    .then(() => {
      process.exitCode = 0;
    })
    .catch((err) => {
      console.error('[backfill:physics-diagrams] Fatal error:', err);
      process.exitCode = 1;
    });
}
