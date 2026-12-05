import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globals: false,
    // Unit tests use fake fetches: no need to pace requests like the real site needs.
    env: { LBV_MIN_REQUEST_INTERVAL_MS: '0' },
  },
});
