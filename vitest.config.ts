import { defineConfig } from 'vitest/config';

// Tests must never reach the shared memory account of whoever runs them.
const offline = { MEKO_URL: '', MEKO_API_KEY: '' };

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          // Some tests provoke warnings on purpose; keep the output readable.
          env: { ...offline, CALLERPROOF_LOG: 'silent' },
          include: ['packages/*/test/unit/**/*.test.ts', 'apps/*/test/unit/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          env: offline,
          include: ['packages/*/test/integration/**/*.test.ts'],
          // Real sandboxes and real npm installs.
          testTimeout: 240_000,
          hookTimeout: 240_000,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: 'security',
          env: offline,
          include: ['packages/*/test/security/**/*.test.ts'],
          testTimeout: 240_000,
          hookTimeout: 240_000,
          fileParallelism: false,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      // runtime/*.cjs runs in sandbox processes that coverage cannot see into.
      include: ['packages/callerproof/src/**/*.ts'],
      reporter: ['text-summary', 'lcov'],
    },
  },
});
