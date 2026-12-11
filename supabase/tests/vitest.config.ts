import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'supabase',
    environment: 'node',
    include: ['**/*.test.ts'],
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
