import { randomUUID } from 'node:crypto';

/**
 * Allowed sandbox Docker images aligned with AGENTS.md Section 5 Rule 3.
 * Only these hardened, pre-built, non-root images may be spawned by the orchestrator.
 */
export const SANDBOX_IMAGES = {
  sympy: 'jeelab-sympy-sandbox',
  rdkit: 'jeelab-rdkit-sandbox',
} as const;

export type SandboxKind = keyof typeof SANDBOX_IMAGES;
export type SandboxImage = (typeof SANDBOX_IMAGES)[SandboxKind];

export const SANDBOX_CONTAINER_NAME_PREFIX = 'jeelab-sandbox-';

export const DEFAULT_SANDBOX_TIMEOUT_MS = 10_000;
export const MIN_SANDBOX_TIMEOUT_MS = 100;
export const MAX_SANDBOX_TIMEOUT_MS = 10_000;
export const DOCKER_KILL_TIMEOUT_MS = 3_000;
export const MAX_SANDBOX_STDIO_BYTES = 2 * 1024 * 1024;

export const SANDBOX_HARDENING_POLICY = {
  network: 'none',
  memory: '256m',
  memorySwap: '256m',
  cpus: '0.5',
  pidsLimit: '64',
  readOnlyRootFs: true,
  tmpfsMount: '/tmp:rw,noexec,nosuid,size=32m',
  capDrop: 'ALL',
  securityOpt: 'no-new-privileges',
} as const;

const ALLOWED_IMAGE_SET = new Set<string>(Object.values(SANDBOX_IMAGES));
const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}$/;

const SAFE_DOCKER_HOST_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'TMPDIR',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'DOCKER_CONTEXT',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'XDG_RUNTIME_DIR',
] as const;

/** Error thrown when a caller violates sandbox hardening or policy invariants. */
export class SandboxPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxPolicyError';
  }
}

/** Resolve and strictly validate a sandbox target to an allowed hardened Docker image. */
export function resolveSandboxImage(target: SandboxKind | SandboxImage | string): SandboxImage {
  if (target in SANDBOX_IMAGES) {
    return SANDBOX_IMAGES[target as SandboxKind];
  }
  if (ALLOWED_IMAGE_SET.has(target)) {
    return target as SandboxImage;
  }
  throw new SandboxPolicyError(
    `Disallowed sandbox image or kind "${target}"; expected one of ${Array.from(ALLOWED_IMAGE_SET).join(', ')}`,
  );
}

/** Validate and clamp execution timeout against the Section 5 Rule 3 10-second hard ceiling. */
export function resolveTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined) {
    return DEFAULT_SANDBOX_TIMEOUT_MS;
  }
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isFinite(timeoutMs) ||
    !Number.isInteger(timeoutMs)
  ) {
    throw new SandboxPolicyError(`timeoutMs must be a finite integer, got ${String(timeoutMs)}`);
  }
  if (timeoutMs < MIN_SANDBOX_TIMEOUT_MS || timeoutMs > MAX_SANDBOX_TIMEOUT_MS) {
    throw new SandboxPolicyError(
      `timeoutMs=${timeoutMs} violates Rule 3 policy bounds [${MIN_SANDBOX_TIMEOUT_MS}, ${MAX_SANDBOX_TIMEOUT_MS}]`,
    );
  }
  return timeoutMs;
}

/** Generate and validate a unique Docker container name for `--name <unique_id>` tracking and cleanup. */
export function createContainerName(kind: SandboxKind, uniqueSuffix?: string): string {
  const suffix = uniqueSuffix ?? randomUUID();
  const candidate = `${SANDBOX_CONTAINER_NAME_PREFIX}${kind}-${suffix}`;
  return assertValidContainerName(candidate);
}

/** Validate a Docker container name to prevent CLI flag injection or invalid characters. */
export function assertValidContainerName(containerName: string): string {
  if (!CONTAINER_NAME_RE.test(containerName)) {
    throw new SandboxPolicyError(
      `Invalid container name "${containerName}"; must match ${CONTAINER_NAME_RE.source}`,
    );
  }
  return containerName;
}

export interface DockerRunArgsOptions {
  image: SandboxImage;
  containerName: string;
}

/**
 * Construct the exact Section 5 Rule 3 hardened `docker run` argument array.
 * Every invocation uses ephemeral `--rm`, stdin `-i`, unique `--name`, zero networking,
 * strict cgroup memory/CPU/PID caps, read-only rootfs with noexec tmpfs, and dropped capabilities.
 */
export function buildDockerRunArgs(options: DockerRunArgsOptions): string[] {
  const image = resolveSandboxImage(options.image);
  const containerName = assertValidContainerName(options.containerName);

  return [
    'run',
    '--rm',
    '-i',
    '--name',
    containerName,
    `--network=${SANDBOX_HARDENING_POLICY.network}`,
    `--memory=${SANDBOX_HARDENING_POLICY.memory}`,
    `--memory-swap=${SANDBOX_HARDENING_POLICY.memorySwap}`,
    `--cpus=${SANDBOX_HARDENING_POLICY.cpus}`,
    `--pids-limit=${SANDBOX_HARDENING_POLICY.pidsLimit}`,
    '--read-only',
    '--tmpfs',
    SANDBOX_HARDENING_POLICY.tmpfsMount,
    `--cap-drop=${SANDBOX_HARDENING_POLICY.capDrop}`,
    `--security-opt=${SANDBOX_HARDENING_POLICY.securityOpt}`,
    image,
  ];
}

/**
 * Build a minimal environment for the host `docker` CLI subprocess so secrets such as
 * GEMINI_API_KEY, DATABASE_URL, or SUPABASE_SERVICE_ROLE_KEY are never exposed to the child process.
 */
export function buildCleanDockerHostEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const key of SAFE_DOCKER_HOST_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      cleanEnv[key] = val;
    }
  }
  return cleanEnv;
}
