import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globals: false,
    // Unit and contract tests use fake fetches, so they skip request pacing. Any run
    // that can reach the real site (LBV_LIVE=1, or the integration folder named on
    // the command line, watch mode included) keeps it.
    env:
      process.env.LBV_LIVE === '1' || process.argv.some((a) => a.includes('tests/integration'))
        ? {}
        : { LBV_MIN_REQUEST_INTERVAL_MS: '0' },
  },
});
