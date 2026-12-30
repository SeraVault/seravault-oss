import { expect, type Page } from '@playwright/test';
import { PASSPHRASE, PASSWORD, type Account } from '../support';

/** Fill a page's fields. It focuses the first one as it appears, which can steal the typing. */
export async function fillAll(page: Page, fields: Record<string, string>): Promise<void> {
  await expect(async () => {
    for (const [selector, value] of Object.entries(fields)) await page.locator(selector).fill(value);
    for (const [selector, value] of Object.entries(fields)) {
      await expect(page.locator(selector)).toHaveValue(value, { timeout: 500 });
    }
  }).toPass();
}

export async function signIn(page: Page, account: Account): Promise<void> {
  await page.goto('/login');
  await fillAll(page, { '#email': account.email, '#password': PASSWORD });
  await page.locator('button[type=submit]').click();
  await expect(unlockDialog(page)).toBeVisible();
}

export const unlockDialog = (page: Page) => page.getByRole('dialog', { name: 'Access your files' });

export async function unlock(page: Page, passphrase = PASSPHRASE): Promise<void> {
  const dialog = unlockDialog(page);
  await dialog.getByRole('textbox').fill(passphrase);
  await dialog.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(dialog).toBeHidden();
}

export async function openVault(page: Page, account: Account): Promise<void> {
  await signIn(page, account);
  await unlock(page);
  await expect(page.getByPlaceholder('Search files and forms...')).toBeVisible();
}

/** Go to the profile from inside the app: a page load would lock the vault. */
export async function openProfile(page: Page, tab = 'Account'): Promise<void> {
  await navigateInApp(page, '/profile');
  await page.getByRole('tab', { name: tab }).click();
}

export async function navigateInApp(page: Page, path: string): Promise<void> {
  await page.evaluate(to => {
    window.history.pushState({}, '', to);
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
  }, path);
}

export async function uploadFile(page: Page, name: string, contents: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload File' }).click();
  await (await chooser).setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(contents) });
  await expect(page.getByText(name).first()).toBeVisible({ timeout: 30_000 });
}
