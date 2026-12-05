import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globals: false,
    // Unit and contract tests use fake fetches, so they skip request pacing. Live
    // integration runs keep it (default or whatever the caller exported).
    env: process.argv.some((a) => a.includes('tests/integration'))
      ? {}
      : { LBV_MIN_REQUEST_INTERVAL_MS: '0' },
  },
});
