import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { z } from 'zod';
import {
  DOCKER_KILL_TIMEOUT_MS,
  MAX_SANDBOX_STDIO_BYTES,
  SANDBOX_CONTAINER_NAME_PREFIX,
  SANDBOX_IMAGES,
  type SandboxImage,
  type SandboxKind,
  assertValidContainerName,
  buildCleanDockerHostEnv,
  buildDockerRunArgs,
  resolveSandboxImage,
  resolveTimeoutMs,
} from './sandbox-policy.js';
import {
  RdkitSandboxInputSchema,
  RdkitSandboxOutputSchema,
  SandboxExecutionOptionsSchema,
  SympySandboxInputSchema,
  SympySandboxOutputSchema,
  type RdkitSandboxExecutionResult,
  type RdkitSandboxInput,
  type SandboxExecutionMeta,
  type SandboxExecutionOptions,
  type SympySandboxExecutionResult,
  type SympySandboxInput,
} from './schemas.js';

const execFileAsync = promisify(execFile);

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxError';
  }
}

export class SandboxInputError extends SandboxError {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxInputError';
  }
}

export class SandboxAbortedError extends SandboxError {
  readonly containerName: string;

  constructor(message: string, containerName: string) {
    super(message);
    this.name = 'SandboxAbortedError';
    this.containerName = containerName;
  }
}

export class SandboxExecutionError extends SandboxError {
  readonly containerName: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(
    message: string,
    details: {
      containerName: string;
      exitCode: number | null;
      stdout?: string;
      stderr?: string;
    },
  ) {
    super(message);
    this.name = 'SandboxExecutionError';
    this.containerName = details.containerName;
    this.exitCode = details.exitCode;
    this.stdout = details.stdout ?? '';
    this.stderr = details.stderr ?? '';
  }
}

export interface DockerExecutionParams {
  sandboxKind: SandboxKind;
  image?: SandboxImage;
  stdinPayload: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  containerName?: string;
  dockerBinary?: string;
}

export interface RawDockerExecutionResult {
  containerName: string;
  image: SandboxImage;
  args: string[];
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  oomKilled: boolean;
  durationMs: number;
}

function createUniqueContainerId(kind: SandboxKind): string {
  // Reuse policy-validated naming while guaranteeing uniqueness across concurrent jobs.
  return assertValidContainerName(
    `${SANDBOX_CONTAINER_NAME_PREFIX}${kind}-${crypto.randomUUID()}`,
  );
}

async function killDockerContainer(
  dockerBinary: string,
  containerName: string,
): Promise<boolean> {
  try {
    await execFileAsync(dockerBinary, ['kill', containerName], {
      timeout: DOCKER_KILL_TIMEOUT_MS,
      env: buildCleanDockerHostEnv(),
    });
    return true;
  } catch {
    // Container already exited and --rm removed it, or does not exist.
    return false;
  }
}

async function ensureContainerRemoved(
  dockerBinary: string,
  containerName: string,
  maxWaitMs = 1_500,
): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  const env = buildCleanDockerHostEnv();

  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync(
        dockerBinary,
        ['ps', '-a', '--filter', `name=^/${containerName}$`, '--format', '{{.Names}}'],
        { timeout: DOCKER_KILL_TIMEOUT_MS, env },
      );
      if (stdout.trim() === '') {
        return;
      }
      // Best-effort force removal if the container lingered in Exited/Created state.
      await execFileAsync(dockerBinary, ['rm', '-f', containerName], {
        timeout: DOCKER_KILL_TIMEOUT_MS,
        env,
      }).catch(() => undefined);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** List any active or lingering JEELab sandbox containers (`jeelab-sandbox-*`). */
export async function listRunningSandboxContainers(
  dockerBinary = 'docker',
): Promise<string[]> {
  const { stdout } = await execFileAsync(
    dockerBinary,
    ['ps', '--filter', `name=^/${SANDBOX_CONTAINER_NAME_PREFIX}`, '--format', '{{.Names}}'],
    { timeout: DOCKER_KILL_TIMEOUT_MS, env: buildCleanDockerHostEnv() },
  );
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Spawn a single ephemeral, hardened Docker container (`--rm -i --name <unique_id>` +
 * Rule 3 resource/network/filesystem caps), enforce a strict <=10_000ms timeout via
 * `AbortController`, and always execute `docker kill <unique_id>` cleanup in `finally`.
 */
export async function executeDockerContainer(
  params: DockerExecutionParams,
): Promise<RawDockerExecutionResult> {
  const image = resolveSandboxImage(params.image ?? SANDBOX_IMAGES[params.sandboxKind]);
  const timeoutMs = resolveTimeoutMs(params.timeoutMs);
  const containerName = params.containerName
    ? assertValidContainerName(params.containerName)
    : createUniqueContainerId(params.sandboxKind);
  const dockerBinary = params.dockerBinary ?? 'docker';

  if (params.signal?.aborted) {
    throw new SandboxAbortedError(
      'Sandbox execution aborted before container start',
      containerName,
    );
  }

  const args = buildDockerRunArgs({ image, containerName });
  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  let outputLimitExceeded = false;
  let childExited = false;

  const onExternalAbort = () => {
    externallyAborted = true;
    controller.abort(new SandboxAbortedError('Sandbox execution aborted by caller', containerName));
  };
  params.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Sandbox container ${containerName} exceeded ${timeoutMs}ms timeout`));
  }, timeoutMs);

  const startedAt = Date.now();
  let child: ReturnType<typeof spawn> | undefined;

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;

  try {
    child = spawn(dockerBinary, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      signal: controller.signal,
      env: buildCleanDockerHostEnv(),
    });

    const activeChild = child;
    const completionPromise = new Promise<{
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      spawnError?: Error;
    }>((resolve) => {
      let settled = false;
      const finish = (outcome: {
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        spawnError?: Error;
      }) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(outcome);
      };

      activeChild.stdout?.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_SANDBOX_STDIO_BYTES) {
          outputLimitExceeded = true;
          controller.abort(
            new Error(`Sandbox container ${containerName} exceeded stdout byte cap`),
          );
          return;
        }
        stdoutChunks.push(chunk);
      });

      activeChild.stderr?.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_SANDBOX_STDIO_BYTES) {
          outputLimitExceeded = true;
          controller.abort(
            new Error(`Sandbox container ${containerName} exceeded stderr byte cap`),
          );
          return;
        }
        stderrChunks.push(chunk);
      });

      activeChild.stdin?.on('error', (err: NodeJS.ErrnoException) => {
        // Ignore broken pipe errors when container terminates before consuming full stdin.
        if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') {
          finish({ exitCode: null, signalCode: null, spawnError: err });
        }
      });

      activeChild.on('error', (err: Error) => {
        finish({
          exitCode: activeChild.exitCode,
          signalCode: activeChild.signalCode,
          spawnError: err,
        });
      });

      activeChild.on('close', (code, sig) => {
        childExited = true;
        finish({ exitCode: code, signalCode: sig });
      });

      activeChild.stdin?.end(params.stdinPayload, 'utf8');
    });

    const outcome = await completionPromise;
    const durationMs = Date.now() - startedAt;
    const stdout = Buffer.concat(stdoutChunks).toString('utf8');
    const stderr = Buffer.concat(stderrChunks).toString('utf8');

    if (externallyAborted) {
      throw new SandboxAbortedError(
        `Sandbox container ${containerName} aborted by caller signal`,
        containerName,
      );
    }

    if (outputLimitExceeded) {
      throw new SandboxExecutionError(
        `Sandbox container ${containerName} exceeded ${MAX_SANDBOX_STDIO_BYTES} byte stdio limit`,
        { containerName, exitCode: outcome.exitCode, stdout, stderr },
      );
    }

    if (outcome.spawnError && !timedOut) {
      throw new SandboxExecutionError(
        `Failed to execute Docker sandbox ${containerName}: ${outcome.spawnError.message}`,
        { containerName, exitCode: outcome.exitCode, stdout, stderr },
      );
    }

    const oomKilled = !timedOut && outcome.exitCode === 137;

    return {
      containerName,
      image,
      args,
      exitCode: outcome.exitCode,
      signalCode: outcome.signalCode,
      stdout,
      stderr,
      timedOut,
      oomKilled,
      durationMs,
    };
  } finally {
    clearTimeout(timeoutTimer);
    params.signal?.removeEventListener('abort', onExternalAbort);

    const killedRunning = await killDockerContainer(dockerBinary, containerName);

    if (child && !childExited) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Local CLI process already terminated.
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }

    if (killedRunning || timedOut || externallyAborted || outputLimitExceeded) {
      await ensureContainerRemoved(dockerBinary, containerName);
    }
  }
}

function isChildProcessOomCrash(errorType: string, errorMessage: string): boolean {
  return errorType === 'ChildProcessCrash' && /\bexited with code -9\b/i.test(errorMessage);
}

async function runValidatedSandbox<TInput, TOutput extends { ok: boolean }>(params: {
  sandboxKind: SandboxKind;
  input: TInput;
  inputSchema: z.ZodType<TInput>;
  outputSchema: z.ZodType<TOutput>;
  options?: SandboxExecutionOptions;
}): Promise<TOutput & SandboxExecutionMeta> {
  const parsedOptions = SandboxExecutionOptionsSchema.safeParse(params.options ?? {});
  if (!parsedOptions.success) {
    throw new SandboxInputError(
      `Invalid sandbox execution options: ${parsedOptions.error.message}`,
    );
  }

  const parsedInput = params.inputSchema.safeParse(params.input);
  if (!parsedInput.success) {
    throw new SandboxInputError(
      `Invalid ${params.sandboxKind} sandbox input: ${parsedInput.error.message}`,
    );
  }

  const raw = await executeDockerContainer({
    sandboxKind: params.sandboxKind,
    stdinPayload: JSON.stringify(parsedInput.data),
    timeoutMs: parsedOptions.data.timeoutMs,
    signal: parsedOptions.data.signal,
    containerName: parsedOptions.data.containerName,
    dockerBinary: parsedOptions.data.dockerBinary,
  });

  if (raw.timedOut) {
    const timeoutFailure = {
      ok: false as const,
      status: 'timeout' as const,
      error_type: 'SandboxTimeoutError',
      error: `Sandbox container ${raw.containerName} exceeded timeout and was killed`,
      traceback: raw.stderr,
      stdout: raw.stdout,
      stderr: raw.stderr,
      duration_ms: raw.durationMs,
      containerName: raw.containerName,
      image: raw.image,
      exitCode: raw.exitCode,
      timedOut: true,
      oomKilled: false,
      orchestratorDurationMs: raw.durationMs,
    };
    return timeoutFailure as unknown as TOutput & SandboxExecutionMeta;
  }

  // Docker CLI/daemon failure codes (125: docker run failed, 126/127: entrypoint invalid/missing)
  if (raw.exitCode === 125 || raw.exitCode === 126 || raw.exitCode === 127) {
    throw new SandboxExecutionError(
      `Docker failed to run ${raw.image} (exit code ${raw.exitCode}): ${raw.stderr || raw.stdout}`,
      {
        containerName: raw.containerName,
        exitCode: raw.exitCode,
        stdout: raw.stdout,
        stderr: raw.stderr,
      },
    );
  }

  if (raw.oomKilled && !raw.stdout.trim()) {
    const oomFailure = {
      ok: false as const,
      status: 'error' as const,
      error_type: 'SandboxOomError',
      error: `Sandbox container ${raw.containerName} exceeded 256m memory cap (exit code 137 / OOM killed)`,
      traceback: raw.stderr,
      stdout: raw.stdout,
      stderr: raw.stderr,
      duration_ms: raw.durationMs,
      containerName: raw.containerName,
      image: raw.image,
      exitCode: raw.exitCode,
      timedOut: false,
      oomKilled: true,
      orchestratorDurationMs: raw.durationMs,
    };
    return oomFailure as unknown as TOutput & SandboxExecutionMeta;
  }

  const trimmedStdout = raw.stdout.trim();
  if (!trimmedStdout) {
    throw new SandboxExecutionError(
      `Sandbox container ${raw.containerName} exited with code ${String(raw.exitCode)} and produced no JSON output`,
      {
        containerName: raw.containerName,
        exitCode: raw.exitCode,
        stdout: raw.stdout,
        stderr: raw.stderr,
      },
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmedStdout);
  } catch (err) {
    throw new SandboxExecutionError(
      `Sandbox container ${raw.containerName} returned malformed JSON: ${(err as Error).message}`,
      {
        containerName: raw.containerName,
        exitCode: raw.exitCode,
        stdout: raw.stdout,
        stderr: raw.stderr,
      },
    );
  }

  const parsedOutput = params.outputSchema.safeParse(parsedJson);
  if (!parsedOutput.success) {
    throw new SandboxExecutionError(
      `Sandbox container ${raw.containerName} output failed schema validation: ${parsedOutput.error.message}`,
      {
        containerName: raw.containerName,
        exitCode: raw.exitCode,
        stdout: raw.stdout,
        stderr: raw.stderr,
      },
    );
  }

  const output = parsedOutput.data;
  const childOomKilled =
    output.ok === false &&
    'error_type' in output &&
    'error' in output &&
    typeof output.error_type === 'string' &&
    typeof output.error === 'string' &&
    isChildProcessOomCrash(output.error_type, output.error);

  return {
    ...output,
    containerName: raw.containerName,
    image: raw.image,
    exitCode: raw.exitCode,
    timedOut: false,
    oomKilled: raw.oomKilled || childOomKilled,
    orchestratorDurationMs: raw.durationMs,
  };
}

/** Execute a mathematical/physical verification or SVG job inside hardened `jeelab-sympy-sandbox`. */
export async function runSympySandbox(
  input: SympySandboxInput,
  options?: SandboxExecutionOptions,
): Promise<SympySandboxExecutionResult> {
  return runValidatedSandbox({
    sandboxKind: 'sympy',
    input,
    inputSchema: SympySandboxInputSchema,
    outputSchema: SympySandboxOutputSchema,
    options,
  });
}

/** Execute an organic chemistry SMILES/reaction/CIP/SVG job inside hardened `jeelab-rdkit-sandbox`. */
export async function runRdkitSandbox(
  input: RdkitSandboxInput,
  options?: SandboxExecutionOptions,
): Promise<RdkitSandboxExecutionResult> {
  return runValidatedSandbox({
    sandboxKind: 'rdkit',
    input,
    inputSchema: RdkitSandboxInputSchema,
    outputSchema: RdkitSandboxOutputSchema,
    options,
  });
}

/** Enforce Rule 2 hard failure when callers require a passing sandbox verification result. */
export function assertSandboxPassed<T extends { ok: boolean }>(
  result: T,
): asserts result is Extract<T, { ok: true }> {
  if (!result.ok) {
    const errRecord = result as Record<string, unknown>;
    const errType = String(errRecord['error_type'] ?? 'SandboxFailure');
    const errMsg = String(errRecord['error'] ?? 'Sandbox execution failed');
    const containerName = String(errRecord['containerName'] ?? 'unknown');
    const exitCode =
      typeof errRecord['exitCode'] === 'number' ? errRecord['exitCode'] : null;
    throw new SandboxExecutionError(`${errType}: ${errMsg}`, {
      containerName,
      exitCode,
      stdout: String(errRecord['stdout'] ?? ''),
      stderr: String(errRecord['stderr'] ?? ''),
    });
  }
}
