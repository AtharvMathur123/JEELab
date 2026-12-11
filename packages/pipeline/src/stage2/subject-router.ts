import {
  IdeationCompositionSchema,
  SUB_BRANCH_TO_ROUTE,
  SubBranchSchema,
  type IdeationComposition,
  type SubBranch,
  type ValidationGateLog,
  type VerificationRoute,
} from '@jeelab/shared';
import type { runRdkitSandbox, runSympySandbox, SandboxExecutionOptions } from '@jeelab/sandbox-orchestrator';
import type { QuestionCostTracker } from '../llm/cost-tracker.js';
import type { PipelineProviders } from '../llm/provider.js';
import {
  runRagFactWorker,
  type RagFactWorkerInput,
  type RagFactWorkerResult,
} from './rag-fact-worker.js';
import {
  runRdkitWorker,
  type RdkitWorkerInput,
  type RdkitWorkerResult,
} from './rdkit-worker.js';
import {
  runSympyWorker,
  type SympyWorkerInput,
  type SympyWorkerResult,
} from './sympy-worker.js';

export class SubjectRoutingError extends Error {
  readonly retryable = false as const;
  readonly subBranch: SubBranch;

  constructor(message: string, subBranch: SubBranch) {
    super(message);
    this.name = 'SubjectRoutingError';
    this.subBranch = subBranch;
  }
}

export type Stage2WorkerResult =
  | SympyWorkerResult
  | RdkitWorkerResult
  | RagFactWorkerResult;

export interface Stage2GateLogWriter {
  writeGateLog(log: ValidationGateLog): Promise<void>;
}

export interface Stage2RouterInput {
  composition: IdeationComposition;
  providers: Pick<PipelineProviders, 'generator' | 'judge'>;
  costTracker?: QuestionCostTracker;
  sandboxExecutors?: {
    runSympySandbox?: typeof runSympySandbox;
    runRdkitSandbox?: typeof runRdkitSandbox;
  };
  sandboxOptions?: SandboxExecutionOptions;
  maxRdkitCipIterations?: number;
  gateLogWriter?: Stage2GateLogWriter;
  workers?: {
    sympy?: (input: SympyWorkerInput) => Promise<SympyWorkerResult>;
    rdkit?: (input: RdkitWorkerInput) => Promise<RdkitWorkerResult>;
    rag?: (input: RagFactWorkerInput) => Promise<RagFactWorkerResult>;
  };
}

/**
 * Resolves the canonical Stage 2 verification worker route for a JEE Advanced sub-branch:
 * - `physics`, `math`, `physical_chem` -> `sympy` (`sympyWorker`)
 * - `organic_chem` -> `rdkit` (`rdkitWorker`)
 * - `inorganic_chem` -> `rag` (`ragFactWorker`)
 */
export function resolveVerificationRoute(subBranch: SubBranch): VerificationRoute {
  const validated = SubBranchSchema.parse(subBranch);
  return SUB_BRANCH_TO_ROUTE[validated];
}

/**
 * Enforces that an IdeationComposition's declared `verification_route` strictly matches
 * its `sub_branch` routing rule before Stage 2 execution begins.
 */
export function assertCompositionRouteConsistency(
  composition: IdeationComposition,
): VerificationRoute {
  const expectedRoute = resolveVerificationRoute(composition.sub_branch);
  if (composition.verification_route !== expectedRoute) {
    throw new SubjectRoutingError(
      `IdeationComposition route mismatch: sub_branch "${composition.sub_branch}" must route to "${expectedRoute}", got "${composition.verification_route}"`,
      composition.sub_branch,
    );
  }
  return expectedRoute;
}

/**
 * Stage 2 Subject Router: routes each job strictly by `sub_branch` to the
 * isolated `sympyWorker`, `rdkitWorker`, or `ragFactWorker` pool.
 */
export async function routeAndExecuteStage2(
  input: Stage2RouterInput,
): Promise<Stage2WorkerResult> {
  const composition = IdeationCompositionSchema.parse(input.composition);
  const route = assertCompositionRouteConsistency(composition);

  let result: Stage2WorkerResult;
  switch (route) {
    case 'sympy': {
      const executeSympy = input.workers?.sympy ?? runSympyWorker;
      result = await executeSympy({
        composition,
        providers: input.providers,
        costTracker: input.costTracker,
        runSympySandbox: input.sandboxExecutors?.runSympySandbox,
        sandboxOptions: input.sandboxOptions,
      });
      break;
    }
    case 'rdkit': {
      const executeRdkit = input.workers?.rdkit ?? runRdkitWorker;
      result = await executeRdkit({
        composition,
        providers: input.providers,
        costTracker: input.costTracker,
        runRdkitSandbox: input.sandboxExecutors?.runRdkitSandbox,
        maxRecursiveIterations: input.maxRdkitCipIterations,
        sandboxOptions: input.sandboxOptions,
      });
      break;
    }
    case 'rag': {
      const executeRag = input.workers?.rag ?? runRagFactWorker;
      result = await executeRag({
        composition,
        providers: input.providers,
        costTracker: input.costTracker,
      });
      break;
    }
  }

  if (input.gateLogWriter) {
    await input.gateLogWriter.writeGateLog(result.gateLog);
  }

  return result;
}
