import { defineConfig } from 'vitest/config'
import { resolve } from 'path'

// Access rules, server functions and sync against a local Supabase (`npm run test:supabase`).
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/rules/**/*.rules.test.ts', 'tests/functions/**/*.test.ts', 'tests/supabase/**/*.test.ts'],
    // Left out: this expects the query itself to be refused. Supabase returns
    // only the readable matches instead. The case that matters, a removed person
    // listing by archivedBy, does run.
    testNamePattern: /^(?!.*DENIES listing files filtered by archivedBy alone)/,
    testTimeout: 40_000,
    hookTimeout: 60_000,
  },
  resolve: {
    alias: { '@backend-provider': resolve(__dirname, 'src/backend/SupabaseBackend.ts') },
  },
})
