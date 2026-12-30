import { defineConfig } from '@playwright/test';
import { localKey } from './tests/support/shared';

// Run with `npm run test:e2e`, which starts a local Supabase first.
export default defineConfig({
  testDir: 'tests/e2e',
  globalSetup: './tests/e2e/global-setup.ts',
  fullyParallel: true,
  workers: 4, // each test unlocks a vault (64 MB, several cores)
  timeout: 90_000,
  expect: { timeout: 15_000 },
  forbidOnly: !!process.env.CI,
  reporter: [['list']],
  outputDir: 'test-results',
  use: {
    baseURL: 'http://localhost:5174',
    locale: 'en-US',
    viewport: { width: 1280, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'vite --mode test --port 5174 --strictPort',
    // These win over every .env file, so no live service can be reached.
    env: {
      VITE_SUPABASE_URL: 'http://127.0.0.1:55321', VITE_SUPABASE_ANON_KEY: localKey('anon'),
      VITE_APP_URL: 'http://localhost:5174', VITE_OAUTH_PROVIDERS: 'google', VITE_VAPID_PUBLIC_KEY: '',
    },
    url: 'http://localhost:5174',
  },
});
