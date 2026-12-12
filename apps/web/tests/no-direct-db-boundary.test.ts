import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(THIS_DIR, '..');
const WEB_SRC_ROOT = join(WEB_ROOT, 'src');

function collectSourceFiles(dir: string, acc: string[] = []): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') {
      continue;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, acc);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))
    ) {
      acc.push(fullPath);
    }
  }
  return acc;
}

describe('Section 5 Rules 7, 9 & 10 Frontend Boundary Audit', () => {
  it('enforces zero direct DB/Supabase dependencies or keys in apps/web', () => {
    expect(existsSync(join(WEB_SRC_ROOT, 'tests'))).toBe(false);

    const pkgJson = JSON.parse(readFileSync(join(WEB_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = {
      ...(pkgJson.dependencies ?? {}),
      ...(pkgJson.devDependencies ?? {}),
    };

    expect(allDeps['@jeelab/shared']).toBeDefined();
    expect(allDeps['@tanstack/react-query']).toBeDefined();

    for (const forbidden of [
      '@supabase/supabase-js',
      '@supabase/postgrest-js',
      'pg',
      '@jeelab/api',
      '@jeelab/pipeline',
      '@google/genai',
    ]) {
      expect(allDeps[forbidden]).toBeUndefined();
    }

    const srcFiles = collectSourceFiles(WEB_SRC_ROOT);
    expect(srcFiles.length).toBeGreaterThan(5);

    const forbiddenPatterns = [
      /@supabase\/supabase-js/,
      /from\s+['"]pg['"]/,
      /postgrest/i,
      /SUPABASE_ANON_KEY/,
      /SUPABASE_SERVICE_ROLE_KEY/,
      /DATABASE_URL/,
      /GEMINI_API_KEY/,
    ];

    for (const filePath of srcFiles) {
      const content = readFileSync(filePath, 'utf8');
      const rel = relative(WEB_ROOT, filePath);

      for (const pattern of forbiddenPatterns) {
        expect(content, `${rel} must not match ${pattern}`).not.toMatch(pattern);
      }

      // Rule 9: never fetch inside raw useEffect hooks
      expect(content, `${rel} must not combine useEffect with fetch`).not.toMatch(
        /useEffect\s*\([\s\S]{0,400}\bfetch\s*\(/,
      );
    }
  });

  it('wires src/lib/api.ts strictly to existing apps/api endpoints without inventing admin routes', () => {
    const apiClient = readFileSync(join(WEB_SRC_ROOT, 'lib/api.ts'), 'utf8');
    expect(apiClient).toContain("credentials: 'include'");
    expect(apiClient).toContain('/api/v1/auth/login');
    expect(apiClient).toContain('/api/v1/auth/signup');
    expect(apiClient).toContain('/api/v1/auth/logout');
    expect(apiClient).toContain('/api/v1/auth/me');
    expect(apiClient).toContain('/api/v1/questions');
    expect(apiClient).toContain('/api/v1/stats/me');
    expect(apiClient).toContain('/api/v1/leaderboard');
    expect(apiClient).not.toMatch(/\/admin|\/quarantine|\/disagreements|human_approved/);
  });
});
