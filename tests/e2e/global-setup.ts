import { chromium, type FullConfig } from '@playwright/test';

/** Load the app once so the dev server compiles it before the timed tests start. */
export default async function globalSetup(config: FullConfig) {
  await fetch('http://127.0.0.1:55321/auth/v1/health').catch(() => {
    throw new Error('The local Supabase is not running. Use `npm run test:e2e`, which starts it.');
  });
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(`${config.projects[0].use.baseURL}/login`);
  await page.locator('#email').waitFor({ timeout: 60_000 });
  await browser.close();
}
