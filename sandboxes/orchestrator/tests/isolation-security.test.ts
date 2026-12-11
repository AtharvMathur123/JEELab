import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  SandboxAbortedError,
  createContainerName,
  runRdkitSandbox,
  runSympySandbox,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

async function dockerPsMatching(filterArgs: string[]): Promise<string[]> {
  const { stdout } = await execFileAsync('docker', [
    'ps',
    '-a',
    ...filterArgs,
    '--format',
    '{{.Names}}',
  ]);
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function assertZeroLeakedContainers(
  suiteRunTag: string,
  containerNames: string[],
): Promise<void> {
  for (const name of containerNames) {
    const exact = await dockerPsMatching(['--filter', `name=^/${name}$`]);
    expect(exact).toEqual([]);
  }
  const byRunTag = await dockerPsMatching(['--filter', `name=${suiteRunTag}`]);
  expect(byRunTag).toEqual([]);
}

describe('Task 2.6: Adversarial Sandbox Isolation & Security Tests', () => {
  const suiteRunTag = `sec-${randomUUID().slice(0, 8)}`;

  it('blocks outbound raw TCP sockets, DNS lookups, and HTTP requests via --network=none', async () => {
    const c1 = createContainerName('sympy', `${suiteRunTag}-tcp`);
    const tcpRes = await runSympySandbox(
      {
        script: `
import socket
socket.create_connection(("1.1.1.1", 80), timeout=2)
`,
      },
      { containerName: c1 },
    );
    expect(tcpRes.ok).toBe(false);
    if (!tcpRes.ok) {
      expect(tcpRes.error_type).toBe('OSError');
      expect(tcpRes.error.toLowerCase()).toMatch(/network is unreachable|unreachable|errno 101/);
    }
    expect(tcpRes.orchestratorDurationMs).toBeLessThan(5_000);

    const c2 = createContainerName('sympy', `${suiteRunTag}-http`);
    const httpRes = await runSympySandbox(
      {
        script: `
import urllib.request
urllib.request.urlopen("https://example.com", timeout=2)
`,
      },
      { containerName: c2 },
    );
    expect(httpRes.ok).toBe(false);
    if (!httpRes.ok) {
      expect(httpRes.error_type).toBe('URLError');
      expect(httpRes.error.toLowerCase()).toMatch(/name resolution|temporary failure|unreachable/);
    }

    const c3 = createContainerName('rdkit', `${suiteRunTag}-dns`);
    const rdkitNetRes = await runRdkitSandbox(
      {
        script: `
import socket
socket.getaddrinfo("example.com", 443)
`,
      },
      { containerName: c3 },
    );
    expect(rdkitNetRes.ok).toBe(false);
    if (!rdkitNetRes.ok) {
      expect(rdkitNetRes.error_type).toBe('gaierror');
    }

    await assertZeroLeakedContainers(suiteRunTag, [c1, c2, c3]);
  });

  it('kills infinite loops (while True: pass) within <= 10.5s and leaves zero containers in docker ps', async () => {
    const containerName = createContainerName('sympy', `${suiteRunTag}-loop-default`);
    const startedAt = Date.now();
    const res = await runSympySandbox(
      {
        script: 'while True:\n    pass\n',
      },
      { containerName },
    );
    const elapsedMs = Date.now() - startedAt;

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe('timeout');
    }
    expect(elapsedMs).toBeLessThanOrEqual(10_500);
    await assertZeroLeakedContainers(suiteRunTag, [res.containerName]);
  });

  it('enforces the 10_000ms AbortController + docker kill cleanup even when SIGALRM is ignored', async () => {
    const containerName = createContainerName('sympy', `${suiteRunTag}-loop-sigign`);
    const startedAt = Date.now();
    const res = await runSympySandbox(
      {
        script: `
import signal
signal.signal(signal.SIGALRM, signal.SIG_IGN)
while True:
    pass
`,
        timeout_seconds: 9.5,
      },
      { containerName },
    );
    const elapsedMs = Date.now() - startedAt;

    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    if (!res.ok) {
      expect(res.status).toBe('timeout');
      expect(res.error_type).toBe('SandboxTimeoutError');
    }
    expect(elapsedMs).toBeGreaterThanOrEqual(9_800);
    expect(elapsedMs).toBeLessThanOrEqual(10_500);
    await assertZeroLeakedContainers(suiteRunTag, [res.containerName]);
  });

  it('supports caller AbortController cancellation with explicit docker kill cleanup in RDKit sandbox', async () => {
    const containerName = createContainerName('rdkit', `${suiteRunTag}-abort`);
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 500);
    const startedAt = Date.now();

    try {
      await expect(
        runRdkitSandbox(
          {
            script: 'while True:\n    pass\n',
          },
          { signal: controller.signal, containerName },
        ),
      ).rejects.toThrow(SandboxAbortedError);
    } finally {
      clearTimeout(abortTimer);
    }

    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(4_000);
    await assertZeroLeakedContainers(suiteRunTag, [containerName]);
  });

  it('triggers container OOM kill under the 256m memory cap on 512MB allocation without affecting host', async () => {
    const cCtrl = createContainerName('sympy', `${suiteRunTag}-mem-ok`);
    const withinCap = await runSympySandbox(
      {
        script: 'buf = bytearray(64 * 1024 * 1024)\nprint(len(buf))',
      },
      { containerName: cCtrl },
    );
    expect(withinCap.ok).toBe(true);
    expect(withinCap.oomKilled).toBe(false);

    const cSympyOom = createContainerName('sympy', `${suiteRunTag}-mem-oom`);
    const sympyOom = await runSympySandbox(
      {
        script: 'buf = bytearray(512 * 1024 * 1024)\nprint(len(buf))',
      },
      { containerName: cSympyOom },
    );
    expect(sympyOom.ok).toBe(false);
    expect(sympyOom.oomKilled).toBe(true);
    expect(sympyOom.timedOut).toBe(false);
    expect(sympyOom.orchestratorDurationMs).toBeLessThan(5_000);

    const cRdkitOom = createContainerName('rdkit', `${suiteRunTag}-mem-oom`);
    const rdkitOom = await runRdkitSandbox(
      {
        script: 'buf = bytearray(512 * 1024 * 1024)\nprint(len(buf))',
      },
      { containerName: cRdkitOom },
    );
    expect(rdkitOom.ok).toBe(false);
    expect(rdkitOom.oomKilled).toBe(true);
    expect(rdkitOom.timedOut).toBe(false);
    expect(rdkitOom.orchestratorDurationMs).toBeLessThan(5_000);

    await assertZeroLeakedContainers(suiteRunTag, [cCtrl, cSympyOom, cRdkitOom]);
  });

  it('blocks writes to /app and /etc (--read-only) and enforces no-new-privileges, dropped caps, non-root, and noexec /tmp', async () => {
    const cApp = createContainerName('sympy', `${suiteRunTag}-ro-app`);
    const writeAppRes = await runSympySandbox(
      {
        script: 'open("/app/pwn.txt", "w").write("hacked")',
      },
      { containerName: cApp },
    );
    expect(writeAppRes.ok).toBe(false);
    if (!writeAppRes.ok) {
      expect(writeAppRes.error_type).toBe('OSError');
      expect(writeAppRes.error).toContain('Read-only file system');
    }

    const cEtc = createContainerName('rdkit', `${suiteRunTag}-ro-etc`);
    const writeEtcRes = await runRdkitSandbox(
      {
        script: 'open("/etc/pwn.txt", "w").write("hacked")',
      },
      { containerName: cEtc },
    );
    expect(writeEtcRes.ok).toBe(false);
    if (!writeEtcRes.ok) {
      expect(writeEtcRes.error_type).toBe('OSError');
      expect(writeEtcRes.error).toContain('Read-only file system');
    }

    const cProbe = createContainerName('sympy', `${suiteRunTag}-sec-probe`);
    const securityProbe = await runSympySandbox(
      {
        script: `
import os
import subprocess

assert os.geteuid() != 0, f"Expected non-root uid, got {os.geteuid()}"
assert "GEMINI_API_KEY" not in os.environ

status = open("/proc/self/status").read()
assert "CapEff:\\t0000000000000000" in status, status
assert "NoNewPrivs:\\t1" in status, status

# /tmp is writable tmpfs, but mounted noexec so executing dropped binaries fails.
tmp_script = "/tmp/probe_noexec.sh"
with open(tmp_script, "w") as f:
    f.write("#!/bin/sh\\necho pwned\\n")
os.chmod(tmp_script, 0o755)
try:
    subprocess.run([tmp_script], check=True)
    raise AssertionError("Executing script from /tmp should have failed under noexec")
except PermissionError:
    print("NOEXEC_ENFORCED")
`,
      },
      { containerName: cProbe },
    );

    expect(securityProbe.ok).toBe(true);
    expect(securityProbe.stdout).toContain('NOEXEC_ENFORCED');
    await assertZeroLeakedContainers(suiteRunTag, [cApp, cEtc, cProbe]);
  });
});
