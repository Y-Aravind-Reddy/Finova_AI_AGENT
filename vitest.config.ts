import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Tests must never use real secrets from a local .env file.
    env: {
      NODE_ENV: 'test',
    },
  },
});
