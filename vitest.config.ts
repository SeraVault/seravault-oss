import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    css: true,
    // Tests that need a running Supabase (vitest.supabase.config.ts) or a
    // browser (playwright.config.ts) are not part of this mocked, jsdom run.
    exclude: [
      'tests/rules/**',
      'tests/functions/**',
      'tests/e2e/**',
      'tests/supabase/**',
      '**/node_modules/**',
      '**/dist/**',
    ],
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
      // Mirrors the alias in vite.config.ts. BackendService.ts imports
      // '@backend-provider', so without this every test that reaches the
      // backend layer fails to resolve the import and the whole file errors out
      // before a single test runs. Kept in sync with vite.config.ts.
      '@backend-provider': resolve(__dirname, 'src/backend/SupabaseBackend.ts'),
    },
  },
})