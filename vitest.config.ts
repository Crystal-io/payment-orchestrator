import { defineConfig } from 'vitest/config'

// On a remote database every statement is a network round trip.
const remote = process.env.TEST_DB === 'neon'

export default defineConfig({
  test: {
    testTimeout: remote ? 300_000 : 20_000,
    hookTimeout: remote ? 120_000 : 20_000,
  },
})
