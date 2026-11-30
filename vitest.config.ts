import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Loads .env and the Neon IPv4 DNS workaround in every test worker.
    setupFiles: ['./tests/setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
})
