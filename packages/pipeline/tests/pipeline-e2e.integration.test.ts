import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  EMBEDDING_DIMENSIONS,
  QuestionDraftSchema,
} from '@jeelab/shared';
import { runRdkitSandbox, runSympySandbox } from '@jeelab/sandbox-orchestrator';
import {
  closePipelineQueues,
  createMockProviders,
  createPipelineJobHandlers,
  createPipelineQueues,
  createPipelineWorkers,
  createPostgresBatchRepository,
  createPostgresIdeationDataSource,
  createPostgresInventoryDataSource,
  createPostgresPipelineQuestionStore,
  createPostgresSimilarityDataSource,
  enqueueBatchStageJobs,
  enqueueStageJob,
  loadPipelineEnv,
  runInventoryCronTick,
  type PipelineQueueMap,
  type PipelineWorkerPool,
  type VerificationModelSpec,
} from '../src/index.js';
import { createMockSolverPayload } from './helpers/mock-factories.js';

const DEFAULT_LOCAL_DATABASE_URL =
  'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

function createE2EPool(): Pool {
  return new Pool({
    connectionString: process.env.DATABASE_URL ?? DEFAULT_LOCAL_DATABASE_URL,
  });
}

function waitForCount(
  targetCount: number,
  timeoutMs = 60_000,
): {
  promise: Promise<void>;
  increment: () => void;
  fail: (err: Error) => void;
} {
  let count = 0;
  let settled = false;
  let resolveFn!: () => void;
  let rejectFn!: (err: Error) => void;
  let timer: NodeJS.Timeout;

  const promise = new Promise<void>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
    timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(
          new Error(
            `Timed out waiting for ${targetCount} completions (got ${count}) after ${timeoutMs}ms`,
          ),
        );
      }
    }, timeoutMs);
  });

  return {
    promise,
    increment() {
      count += 1;
      if (!settled && count >= targetCount) {
        settled = true;
        clearTimeout(timer);
        resolveFn();
      }
    },
    fail(err: Error) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectFn(err);
      }
    },
  };
}

describe('Task 3.10 (E2E): Full 5-Stage BullMQ Pipeline with Mocked Gemini + Real Postgres + Real Docker Sandboxes', () => {
  const env = loadPipelineEnv();
  let dbPool: Pool;
  const createdBatchIds: string[] = [];
  const activeQueues: PipelineQueueMap[] = [];
  const activePools: PipelineWorkerPool[] = [];

  beforeAll(async () => {
    dbPool = createE2EPool();
    await dbPool.query('SELECT 1');
  });

  afterEach(async () => {
    await Promise.all(activePools.map((pool) => pool.close()));
    activePools.length = 0;

    for (const qMap of activeQueues) {
      await Promise.all(
        Object.values(qMap).map((q) =>
          q
            .resume()
            .catch(() => undefined)
            .then(() => q.obliterate({ force: true }).catch(() => undefined)),
        ),
      );
      await closePipelineQueues(qMap);
    }
    activeQueues.length = 0;
  });

  afterAll(async () => {
    if (createdBatchIds.length > 0) {
      await dbPool.query(
        `DELETE FROM public.questions WHERE batch_id = ANY($1::uuid[])`,
        [createdBatchIds],
      );
      await dbPool.query(
        `DELETE FROM public.generation_batches WHERE id = ANY($1::uuid[])`,
        [createdBatchIds],
      );
    }
    await dbPool.end();
  });

  it(
    'runs full BullMQ hops across all 5 stages for Physics (SymPy + SVG), Organic (RDKit + SVG), and Inorganic (RAG) into real Postgres',
    async () => {
      const prefix = `jeelab_e2e_ok_${randomUUID().slice(0, 8)}`;
      const queues = createPipelineQueues({ redisUrl: env.REDIS_URL, prefix });
      activeQueues.push(queues);

      const batchRepo = createPostgresBatchRepository(dbPool);
      const ideationDataSource = createPostgresIdeationDataSource(dbPool);
      const similarityDataSource = createPostgresSimilarityDataSource(dbPool);
      const questionStore = createPostgresPipelineQuestionStore(dbPool);
      const inventoryDataSource = createPostgresInventoryDataSource(dbPool);

      const batchId = randomUUID();
      createdBatchIds.push(batchId);

      // Build deterministic providers wired for real SymPy & RDKit Docker sandboxes
      const providers = createMockProviders({
        generateVerificationModel: ({ composition }): VerificationModelSpec => {
          if (composition.verification_route === 'rdkit') {
            return {
              verification_route: 'rdkit',
              question_type: 'single_choice',
              sub_branch: 'organic_chem',
              chapter: composition.chapter,
              verification_script: 'rdkit:CC(Cl)CC -> SN2_inversion',
              declared_constants: {},
              numerical_tolerance: null,
              expected_sanity_checks: ['SanitizeMol', 'AssignCIPLabels<=100'],
              correct_answer_preview: 'A',
              rdkit_payload: {
                smiles: 'C[C@H](Cl)CC',
                stem_smiles: ['C[C@H](Cl)CC'],
                molecules: [
                  { smiles: 'C[C@H](Cl)CC', role: 'reactant', label: 'Substrate' },
                  { smiles: 'C[C@@H](I)CC', role: 'product', label: 'Product' },
                ],
                reaction_smarts: '[C:1][Cl:2]>>[C:1][I:2]',
                options_smiles: {
                  A: 'C[C@@H](I)CC',
                  B: 'C[C@H](I)CC',
                  C: 'CC=CC',
                  D: 'CCC(I)C',
                },
                correct_answer_smiles: 'C[C@@H](I)CC',
                render_svg: true,
              },
              modeling_notes: 'E2E RDKit SN2 inversion model.',
            };
          }

          return {
            verification_route: 'sympy',
            question_type: 'numerical',
            sub_branch: composition.sub_branch,
            chapter: composition.chapter,
            verification_script: [
              'import sympy as sp',
              'g = sp.Integer(10)',
              'ans = sp.Rational(4, 1)',
              'RESULT = {',
              '    "correct_answer": 4,',
              '    "correct_answer_expr": ans,',
              '    "numerical_tolerance": {"min": 3.99, "max": 4.01},',
              '    "constants_used": {"g": 10},',
              '    "sanity_checks": [{"name": "positive_result", "expr": ans, "condition": "> 0"}],',
              '}',
            ].join('\n'),
            declared_constants: { g: 10 },
            numerical_tolerance: { min: 3.99, max: 4.01 },
            expected_sanity_checks: ['positive_result'],
            correct_answer_preview: 4,
            diagram_primitives: {
              width: 420,
              height: 240,
              title: 'Incline dynamics diagram',
              primitives: [
                { type: 'polygon', points: [[40, 200], [320, 200], [320, 80]], fill: '#f8fafc' },
                { type: 'circle', cx: 190, cy: 118, r: 18, label: 'M' },
                { type: 'arrow', x1: 190, y1: 118, x2: 140, y2: 140, label: 'a', stroke: '#dc2626' },
              ],
            },
            modeling_notes: 'E2E SymPy numerical + SVG model.',
          };
        },

        wrapVerifiedProblemProse: ({ composition, modelSpec, sandboxOutput, diagramSvg }) => {
          const uniqueTag = composition.questionId.slice(0, 8);
          const concepts = composition.selected_concepts.map((c) => c.concept_name);

          if (composition.verification_route === 'rdkit') {
            return QuestionDraftSchema.parse({
              batch_id: composition.batchId,
              statement: `[E2E-${uniqueTag}] Treatment of (S)-2-chlorobutane with NaI in acetone proceeds via SN2 inversion (${concepts.join(', ')}). Identify the major stereoisomer.`,
              options: [
                { key: 'A', text: '(R)-2-iodobutane' },
                { key: 'B', text: '(S)-2-iodobutane', misconception: 'Assumed retention of configuration' },
                { key: 'C', text: 'But-2-ene', misconception: 'Assumed E2 elimination' },
                { key: 'D', text: '1-iodobutane', misconception: 'Wrong regioselectivity' },
              ],
              correct_answer: 'A',
              question_type: 'single_choice',
              solution: 'SN2 backside attack with I- inverts configuration at C2 to give (R)-2-iodobutane (Option A).',
              solution_steps: [
                {
                  step_number: 1,
                  title: 'Identify nucleophile and solvent',
                  explanation: 'Acetone favors SN2 displacement by I-.',
                },
                {
                  step_number: 2,
                  title: 'Apply Walden inversion',
                  explanation: 'Configuration inverts cleanly to (R)-2-iodobutane.',
                },
              ],
              declared_constants: {},
              diagram_source: diagramSvg ?? null,
              verification_route: 'rdkit',
              atomic_concepts: concepts,
              apparatus_or_object: composition.apparatus_or_object?.concept_name ?? null,
              blueprint_id: composition.blueprint.id,
              verification_script: modelSpec.verification_script,
              verification_output: sandboxOutput,
              distractors_verified: true,
              subject: composition.subject,
              sub_branch: composition.sub_branch,
              chapter: composition.chapter,
              difficulty: 'hard',
              estimated_solve_time: 180,
            });
          }

          return QuestionDraftSchema.parse({
            batch_id: composition.batchId,
            statement: `[E2E-${uniqueTag}] In ${composition.chapter}, combine ${concepts.join(' and ')} with $g = 10\\text{ m/s}^2$ to find the integer ratio.`,
            options: null,
            correct_answer: 4,
            numerical_tolerance: { min: 3.99, max: 4.01 },
            question_type: 'numerical',
            solution: 'Solving the equations yields 4.',
            solution_steps: [
              {
                step_number: 1,
                title: 'Formulate governing equation',
                explanation: 'Combine conservation principles for the apparatus.',
              },
              {
                step_number: 2,
                title: 'Evaluate numerical value',
                explanation: 'Substituting $g = 10$ gives $4$.',
              },
            ],
            declared_constants: { g: 10 },
            diagram_source: diagramSvg ?? null,
            verification_route: 'sympy',
            atomic_concepts: concepts,
            apparatus_or_object: composition.apparatus_or_object?.concept_name ?? null,
            blueprint_id: composition.blueprint.id,
            verification_script: modelSpec.verification_script,
            verification_output: sandboxOutput,
            distractors_verified: true,
            subject: composition.subject,
            sub_branch: composition.sub_branch,
            chapter: composition.chapter,
            difficulty: 'hard',
            estimated_solve_time: 180,
          });
        },

        generateRagQuestion: ({ composition }) => {
          const uniqueTag = composition.questionId.slice(0, 8);
          const chunkIds = composition.inorganic_chunks.map((c) => c.id);
          return QuestionDraftSchema.parse({
            batch_id: composition.batchId,
            statement: `[E2E-${uniqueTag}] Based on ${composition.chapter} NCERT/JD Lee concepts, choose the correct statements regarding ligand field splitting.`,
            options: [
              { key: 'A', text: 'CN- and CO are stronger field ligands than Cl-' },
              { key: 'B', text: '[Ni(CN)4]2- is square planar and diamagnetic' },
              { key: 'C', text: 'Tetrahedral Delta_t exceeds Delta_o', misconception: 'Inverted crystal field ratio' },
              { key: 'D', text: '[NiCl4]2- is diamagnetic', misconception: 'Assumed pairing in weak field' },
            ],
            correct_answer: ['A', 'B'],
            question_type: 'multi_correct',
            solution: 'Both A and B follow directly from spectrochemical series and crystal field splitting.',
            solution_steps: [
              {
                step_number: 1,
                title: 'Evaluate ligand field strength',
                explanation: 'CO and CN- sit at the strong-field end of the spectrochemical series.',
              },
              {
                step_number: 2,
                title: 'Check Ni(II) geometry',
                explanation: '[Ni(CN)4]2- is dsp2 square planar and diamagnetic.',
              },
            ],
            declared_constants: {},
            diagram_source: null,
            verification_route: 'rag',
            atomic_concepts: composition.selected_concepts.map((c) => c.concept_name),
            apparatus_or_object: null,
            blueprint_id: composition.blueprint.id,
            verification_script: `rag:${chunkIds.join(',')}`,
            verification_output: { grounded_chunks: chunkIds },
            distractors_verified: true,
            subject: 'Chemistry',
            sub_branch: 'inorganic_chem',
            chapter: composition.chapter,
            difficulty: 'hard',
            estimated_solve_time: 150,
          });
        },

        solveBlindA: (input) =>
          createMockSolverPayload({
            solver_id: 'solver_a',
            model: 'gemini-2.5-pro',
            python_script:
              input.question_type === 'numerical'
                ? 'import sympy as sp\ng = sp.Integer(10)\nRESULT = {"correct_answer": 4}'
                : 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
            final_answer:
              input.question_type === 'numerical'
                ? 4
                : input.question_type === 'multi_correct'
                  ? ['A', 'B']
                  : 'A',
          }),

        solveBlindB: (input) =>
          createMockSolverPayload({
            solver_id: 'solver_b',
            model: 'gemini-2.5-flash',
            python_script:
              input.question_type === 'numerical'
                ? 'import sympy as sp\ng = sp.Integer(10)\nRESULT = {"correct_answer": 4}'
                : 'import sympy as sp\nRESULT = {"correct_answer": "A"}',
            final_answer:
              input.question_type === 'numerical'
                ? 4
                : input.question_type === 'multi_correct'
                  ? ['A', 'B']
                  : 'A',
          }),
      });

      const publishedIds: string[] = [];
      const trackerLatch = waitForCount(3, 60_000);

      const handlers = createPipelineJobHandlers({
        queues,
        providers,
        ideationDataSource,
        similarityDataSource,
        batchRepository: batchRepo,
        questionStore,
        sandboxExecutors: {
          runSympySandbox,
          runRdkitSandbox,
        },
        onQuestionPublished: (res) => {
          publishedIds.push(res.questionId);
          trackerLatch.increment();
        },
        onQuestionFailed: (info) => {
          trackerLatch.fail(
            new Error(`Unexpected failure for ${info.questionId} at ${info.stage}: ${info.error}`),
          );
        },
      });

      const pool = createPipelineWorkers({
        redisUrl: env.REDIS_URL,
        prefix,
        handlers,
      });
      activePools.push(pool);
      await pool.ready();

      // Verify inventory cron data source works against real Postgres, then enqueue 3 diverse jobs
      const currentInventory = await inventoryDataSource.getPublishedCounts();
      expect(currentInventory).toBeInstanceOf(Map);

      await batchRepo.createBatch({
        id: batchId,
        enqueued: 3,
        maxCostUsd: 5.0,
        maxFailureRate: 0.5,
      });

      const qPhysicsId = randomUUID();
      const qOrganicId = randomUUID();
      const qInorganicId = randomUUID();

      await enqueueBatchStageJobs(queues.ideation, [
        {
          batchId,
          questionId: qPhysicsId,
          stage: 'ideation',
          sub_branch: 'physics',
          question_type: 'numerical',
          chapter: 'Rotational Motion',
          repairAttempt: 0,
          data: { seed: 101 },
        },
        {
          batchId,
          questionId: qOrganicId,
          stage: 'ideation',
          sub_branch: 'organic_chem',
          question_type: 'single_choice',
          chapter: 'Haloalkanes and Haloarenes',
          repairAttempt: 0,
          data: { seed: 202 },
        },
        {
          batchId,
          questionId: qInorganicId,
          stage: 'ideation',
          sub_branch: 'inorganic_chem',
          question_type: 'multi_correct',
          chapter: 'Coordination Compounds',
          repairAttempt: 0,
          data: { seed: 303 },
        },
      ]);

      await trackerLatch.promise;
      // Allow post-publish batch completion update to settle
      await new Promise((r) => setTimeout(r, 100));

      expect(new Set(publishedIds)).toEqual(
        new Set([qPhysicsId, qOrganicId, qInorganicId]),
      );

      // Assert real Postgres questions rows
      const qRows = await dbPool.query<{
        id: string;
        status: string;
        verification_route: string;
        vlm_verified: boolean;
        diagram_source: string | null;
        syllabus_verified: boolean;
        pyq_similarity_score: string;
        total_tokens_used: number;
        estimated_cost_usd: string;
        embedding_dims: number;
      }>(
        `SELECT id, status::text, verification_route::text, vlm_verified, diagram_source,
                syllabus_verified, pyq_similarity_score::text, total_tokens_used,
                estimated_cost_usd::text, public.vector_dims(embedding) AS embedding_dims
         FROM public.questions
         WHERE batch_id = $1`,
        [batchId],
      );

      expect(qRows.rows).toHaveLength(3);
      for (const row of qRows.rows) {
        expect(row.status).toBe('published');
        expect(row.syllabus_verified).toBe(true);
        expect(Number(row.pyq_similarity_score)).toBeLessThanOrEqual(0.85);
        expect(row.total_tokens_used).toBeGreaterThan(0);
        expect(Number(row.estimated_cost_usd)).toBeGreaterThan(0);
        expect(row.embedding_dims).toBe(EMBEDDING_DIMENSIONS);

        if (row.verification_route === 'rag') {
          expect(row.diagram_source).toBeNull();
          expect(row.vlm_verified).toBe(false);
        } else {
          expect(row.diagram_source).toContain('<svg');
          expect(row.vlm_verified).toBe(true);
        }
      }

      // Assert status transition audit trail in Postgres
      for (const qId of [qPhysicsId, qOrganicId, qInorganicId]) {
        const trans = await dbPool.query<{
          from_status: string | null;
          to_status: string;
        }>(
          `SELECT from_status::text, to_status::text
           FROM public.question_status_transitions
           WHERE question_id = $1
           ORDER BY created_at ASC, id ASC`,
          [qId],
        );
        expect(trans.rows).toEqual([
          { from_status: null, to_status: 'draft' },
          { from_status: 'draft', to_status: 'auto_validated' },
          { from_status: 'auto_validated', to_status: 'published' },
        ]);

        const gateLogs = await dbPool.query<{
          gate_name: string;
          passed: boolean;
        }>(
          `SELECT gate_name, passed
           FROM public.validation_gate_logs
           WHERE question_id = $1 AND passed IS TRUE`,
          [qId],
        );
        const passedNames = new Set(gateLogs.rows.map((r) => r.gate_name));
        expect(passedNames.has('subject_verifier')).toBe(true);
        expect(passedNames.has('dual_solver')).toBe(true);
        expect(passedNames.has('pyq_similarity')).toBe(true);
        expect(passedNames.has('syllabus_check')).toBe(true);
        expect(passedNames.has('solution_consistency')).toBe(true);
        if (qId !== qInorganicId) {
          expect(passedNames.has('vlm')).toBe(true);
        }
      }

      const finalBatch = await batchRepo.getBatch(batchId);
      expect(finalBatch).not.toBeNull();
      expect(finalBatch!.status).toBe('completed');
      expect(finalBatch!.enqueued).toBe(3);
      expect(finalBatch!.generated).toBe(3);
      expect(finalBatch!.published).toBe(3);
      expect(finalBatch!.failed).toBe(0);
      expect(finalBatch!.circuit_breaker_tripped).toBe(false);
      expect(finalBatch!.total_cost_usd).toBeGreaterThan(0);

      // Verify cron scheduler also works against real Postgres inventory
      const cronTick = await runInventoryCronTick({
        targets: [
          { sub_branch: 'physics', chapter: 'Rotational Motion', targetCount: 100 },
        ],
        inventoryDataSource,
        batchRepository: batchRepo,
        queues,
        maxJobsPerTick: 2,
      });
      if (cronTick.batch) {
        createdBatchIds.push(cronTick.batch.id);
      }
      expect(cronTick.enqueuedCount).toBe(2);
    },
    60_000,
  );

  it(
    'routes a dual-solver discrepancy through BullMQ repair queue (draft -> repairing -> auto_validated -> published) in real Postgres',
    async () => {
      const prefix = `jeelab_e2e_repair_${randomUUID().slice(0, 8)}`;
      const queues = createPipelineQueues({ redisUrl: env.REDIS_URL, prefix });
      activeQueues.push(queues);

      const batchRepo = createPostgresBatchRepository(dbPool);
      const ideationDataSource = createPostgresIdeationDataSource(dbPool);
      const similarityDataSource = createPostgresSimilarityDataSource(dbPool);
      const questionStore = createPostgresPipelineQuestionStore(dbPool);

      const batchId = randomUUID();
      const questionId = randomUUID();
      createdBatchIds.push(batchId);

      await batchRepo.createBatch({
        id: batchId,
        enqueued: 1,
        maxCostUsd: 5.0,
        maxFailureRate: 0.5,
      });

      const providers = createMockProviders({
        generateVerificationModel: ({ composition }) => ({
          verification_route: 'sympy',
          question_type: 'numerical',
          sub_branch: composition.sub_branch,
          chapter: composition.chapter,
          verification_script: [
            'import sympy as sp',
            'g = sp.Integer(10)',
            'ans = sp.Integer(4)',
            'RESULT = {',
            '    "correct_answer": -4,',
            '    "numerical_tolerance": {"min": -4.01, "max": -3.99},',
            '    "constants_used": {"g": 10},',
            '    "sanity_checks": [],',
            '}',
          ].join('\n'),
          declared_constants: { g: 10 },
          numerical_tolerance: { min: -4.01, max: -3.99 },
          expected_sanity_checks: [],
          correct_answer_preview: -4,
          modeling_notes: 'Intentional initial sign error for repair test.',
        }),
        wrapVerifiedProblemProse: ({ composition, modelSpec, sandboxOutput }) =>
          QuestionDraftSchema.parse({
            batch_id: composition.batchId,
            statement: `[E2E-REPAIR-${composition.questionId.slice(0, 8)}] Compute the positive magnitude with $g = 10\\text{ m/s}^2$.`,
            options: null,
            correct_answer: -4,
            numerical_tolerance: { min: -4.01, max: -3.99 },
            question_type: 'numerical',
            solution: 'Calculated result is 4.',
            solution_steps: [
              {
                step_number: 1,
                title: 'Solve magnitude',
                explanation: 'Magnitude is positive.',
              },
            ],
            declared_constants: { g: 10 },
            diagram_source: null,
            verification_route: 'sympy',
            atomic_concepts: composition.selected_concepts.map((c) => c.concept_name),
            apparatus_or_object: composition.apparatus_or_object?.concept_name ?? null,
            blueprint_id: composition.blueprint.id,
            verification_script: modelSpec.verification_script,
            verification_output: sandboxOutput,
            distractors_verified: true,
            subject: composition.subject,
            sub_branch: composition.sub_branch,
            chapter: composition.chapter,
          }),
        repairDraft: (input) => ({
          draft: QuestionDraftSchema.parse({
            ...input.previousDraft,
            correct_answer: 4,
            numerical_tolerance: { min: 3.99, max: 4.01 },
            verification_script: [
              'import sympy as sp',
              'g = sp.Integer(10)',
              'ans = sp.Integer(4)',
              'RESULT = {"correct_answer": 4, "numerical_tolerance": {"min": 3.99, "max": 4.01}, "constants_used": {"g": 10}}',
            ].join('\n'),
            verification_output: {
              status: 'passed',
              correct_answer: { numeric: 4 },
            },
          }),
          repairSummary: 'Fixed sign inversion from -4 to +4.',
        }),
        solveBlindA: () =>
          createMockSolverPayload({
            solver_id: 'solver_a',
            model: 'gemini-2.5-pro',
            python_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
            final_answer: 4,
          }),
        solveBlindB: () =>
          createMockSolverPayload({
            solver_id: 'solver_b',
            model: 'gemini-2.5-flash',
            python_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
            final_answer: 4,
          }),
      });

      const latch = waitForCount(1, 60_000);
      const handlers = createPipelineJobHandlers({
        queues,
        providers,
        ideationDataSource,
        similarityDataSource,
        batchRepository: batchRepo,
        questionStore,
        sandboxExecutors: { runSympySandbox, runRdkitSandbox },
        onQuestionPublished: () => latch.increment(),
        onQuestionFailed: (info) =>
          latch.fail(new Error(`Unexpected failure at ${info.stage}: ${info.error}`)),
      });

      const pool = createPipelineWorkers({
        redisUrl: env.REDIS_URL,
        prefix,
        handlers,
      });
      activePools.push(pool);
      await pool.ready();

      await enqueueStageJob(queues.ideation, {
        batchId,
        questionId,
        stage: 'ideation',
        sub_branch: 'physics',
        question_type: 'numerical',
        chapter: 'Rotational Motion',
        repairAttempt: 0,
        data: { seed: 777 },
      });

      await latch.promise;
      await new Promise((r) => setTimeout(r, 100));

      const trans = await dbPool.query<{
        from_status: string | null;
        to_status: string;
      }>(
        `SELECT from_status::text, to_status::text
         FROM public.question_status_transitions
         WHERE question_id = $1
         ORDER BY created_at ASC, id ASC`,
        [questionId],
      );
      expect(trans.rows).toEqual([
        { from_status: null, to_status: 'draft' },
        { from_status: 'draft', to_status: 'repairing' },
        { from_status: 'repairing', to_status: 'auto_validated' },
        { from_status: 'auto_validated', to_status: 'published' },
      ]);

      const batch = await batchRepo.getBatch(batchId);
      expect(batch!.repaired).toBe(1);
      expect(batch!.published).toBe(1);
      expect(batch!.status).toBe('completed');
    },
    60_000,
  );

  it(
    'routes exhausted 3-cycle repair failures to validation_disagreements and trips Postgres batch circuit breaker pausing remaining BullMQ jobs',
    async () => {
      const prefix = `jeelab_e2e_trip_${randomUUID().slice(0, 8)}`;
      const queues = createPipelineQueues({ redisUrl: env.REDIS_URL, prefix });
      activeQueues.push(queues);

      const batchRepo = createPostgresBatchRepository(dbPool);
      const ideationDataSource = createPostgresIdeationDataSource(dbPool);
      const similarityDataSource = createPostgresSimilarityDataSource(dbPool);
      const questionStore = createPostgresPipelineQuestionStore(dbPool);

      const batchId = randomUUID();
      createdBatchIds.push(batchId);

      // 4 enqueued jobs, max_failure_rate = 0.5 -> 3rd failure (3/4 = 75% > 50%) trips circuit breaker
      await batchRepo.createBatch({
        id: batchId,
        enqueued: 4,
        maxCostUsd: 10.0,
        maxFailureRate: 0.5,
      });

      const providers = createMockProviders({
        generateVerificationModel: ({ composition }) => ({
          verification_route: 'sympy',
          question_type: 'numerical',
          sub_branch: composition.sub_branch,
          chapter: composition.chapter,
          verification_script: [
            'import sympy as sp',
            'g = sp.Integer(10)',
            'RESULT = {"correct_answer": -99, "numerical_tolerance": {"min": -99.1, "max": -98.9}, "constants_used": {"g": 10}}',
          ].join('\n'),
          declared_constants: { g: 10 },
          numerical_tolerance: { min: -99.1, max: -98.9 },
          expected_sanity_checks: [],
          correct_answer_preview: -99,
          modeling_notes: 'Persistent mismatch fixture.',
        }),
        wrapVerifiedProblemProse: ({ composition, modelSpec, sandboxOutput }) =>
          QuestionDraftSchema.parse({
            batch_id: composition.batchId,
            statement: `[E2E-FAIL-${composition.questionId.slice(0, 8)}] Unrepairable discrepancy with $g = 10\\text{ m/s}^2$.`,
            options: null,
            correct_answer: -99,
            numerical_tolerance: { min: -99.1, max: -98.9 },
            question_type: 'numerical',
            solution: 'Derived -99.',
            solution_steps: [
              {
                step_number: 1,
                title: 'Step',
                explanation: 'Mismatch.',
              },
            ],
            declared_constants: { g: 10 },
            diagram_source: null,
            verification_route: 'sympy',
            atomic_concepts: composition.selected_concepts.map((c) => c.concept_name),
            apparatus_or_object: composition.apparatus_or_object?.concept_name ?? null,
            blueprint_id: composition.blueprint.id,
            verification_script: modelSpec.verification_script,
            verification_output: sandboxOutput,
            distractors_verified: true,
            subject: composition.subject,
            sub_branch: composition.sub_branch,
            chapter: composition.chapter,
          }),
        // repairDraft never fixes -99 while solvers return +4, exhausting 3 cycles
        solveBlindA: () =>
          createMockSolverPayload({
            solver_id: 'solver_a',
            model: 'gemini-2.5-pro',
            python_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
            final_answer: 4,
          }),
        solveBlindB: () =>
          createMockSolverPayload({
            solver_id: 'solver_b',
            model: 'gemini-2.5-flash',
            python_script: 'import sympy as sp\nRESULT = {"correct_answer": 4}',
            final_answer: 4,
          }),
      });

      const failedLatch = waitForCount(3, 60_000);
      const executedQuestionIds: string[] = [];

      const handlers = createPipelineJobHandlers({
        queues,
        providers,
        ideationDataSource,
        similarityDataSource,
        batchRepository: batchRepo,
        questionStore,
        sandboxExecutors: { runSympySandbox, runRdkitSandbox },
        onQuestionFailed: (info) => {
          executedQuestionIds.push(info.questionId);
          failedLatch.increment();
        },
      });

      const pool = createPipelineWorkers({
        redisUrl: env.REDIS_URL,
        prefix,
        handlers,
        concurrencyByQueue: {
          ideation: 3,
          generation: 3,
          verification: 3,
          diagram: 3,
          validation: 3,
          repair: 3,
          publish: 3,
        },
      });
      activePools.push(pool);
      await pool.ready();

      const qIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await enqueueBatchStageJobs(
        queues.ideation,
        qIds.slice(0, 3).map((qId, idx) => ({
          batchId,
          questionId: qId,
          stage: 'ideation' as const,
          sub_branch: 'physics' as const,
          question_type: 'numerical' as const,
          chapter: 'Rotational Motion',
          repairAttempt: 0,
          data: { seed: 900 + idx },
        })),
      );
      // 4th batch job delayed well past parallel repair execution so it stays queued when 3rd failure trips circuit breaker
      await enqueueStageJob(
        queues.ideation,
        {
          batchId,
          questionId: qIds[3]!,
          stage: 'ideation',
          sub_branch: 'physics',
          question_type: 'numerical',
          chapter: 'Rotational Motion',
          repairAttempt: 0,
          data: { seed: 904 },
        },
        { delay: 120_000 },
      );

      await failedLatch.promise;
      await new Promise((r) => setTimeout(r, 150));

      expect(executedQuestionIds).toHaveLength(3);
      expect(executedQuestionIds).not.toContain(qIds[3]!);

      // Verify validation_disagreements rows and retired statuses in real Postgres
      const disRows = await dbPool.query<{
        question_id: string;
        repair_attempts: number;
        failure_stage: string;
        traceback: string | null;
      }>(
        `SELECT question_id, repair_attempts, failure_stage, traceback
         FROM public.validation_disagreements
         WHERE batch_id = $1`,
        [batchId],
      );
      expect(disRows.rows).toHaveLength(3);
      for (const row of disRows.rows) {
        expect(row.repair_attempts).toBe(3);
        expect(row.failure_stage).toBe('stage4_dual_solver');
        expect(row.traceback).toContain('Solver A answered 4 != Stage 2 -99');
      }

      const retiredRows = await dbPool.query<{ status: string }>(
        `SELECT status::text FROM public.questions WHERE batch_id = $1`,
        [batchId],
      );
      expect(retiredRows.rows).toHaveLength(3);
      for (const row of retiredRows.rows) {
        expect(row.status).toBe('retired');
      }

      const trippedBatch = await batchRepo.getBatch(batchId);
      expect(trippedBatch!.circuit_breaker_tripped).toBe(true);
      expect(trippedBatch!.status).toBe('tripped');
      expect(trippedBatch!.failed).toBe(3);
      expect(await queues.ideation.isPaused()).toBe(true);
      expect(await queues.generation.isPaused()).toBe(true);
    },
    60_000,
  );
});
