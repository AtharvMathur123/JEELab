import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineWorkspace } from 'vitest/config';

const rootDir = dirname(fileURLToPath(import.meta.url));

const candidateProjects = [
  'supabase/tests/vitest.config.ts',
  'sandboxes/orchestrator/vitest.config.ts',
  'packages/shared/vitest.config.ts',
  'packages/pipeline/vitest.config.ts',
  'apps/api/vitest.config.ts',
  'apps/web/vitest.config.ts',
];

export default defineWorkspace(
  candidateProjects
    .map((relPath) => resolve(rootDir, relPath))
    .filter((absPath) => existsSync(absPath)),
);
