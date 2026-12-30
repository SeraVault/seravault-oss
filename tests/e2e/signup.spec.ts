import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PASSPHRASE, PASSWORD, adminAuth, db, eventually } from '../support';
import { fillAll, unlock, unlockDialog } from './helpers';

async function signUp(page: import('@playwright/test').Page) {
  const email = `new-${randomUUID().slice(0, 8)}@example.test`;
  await page.goto('/signup');
  await fillAll(page, {
    'input[name=email]': email,
    'input[name=password]': PASSWORD,
    'input[name=confirmPassword]': PASSWORD,
  });
  await page.getByRole('button', { name: 'Create Account' }).click();

  // Take the link's token from the database.
  const token = await eventually(async () => {
    const found = await db.collection('emailVerifications').where('email', '==', email).get();
    return found.docs[0]?.id;
  }, 'the verification email');
  const mailLink = await page.context().newPage();
  await mailLink.goto(`/verify-email?token=${token}`);
  // Opening the link must not be enough: mail scanners do that.
  const confirm = mailLink.getByRole('button', { name: 'Verify my email' });
  await expect(confirm).toBeVisible();
  await mailLink.waitForTimeout(1500);
  expect((await adminAuth.getUserByEmail(email)).emailVerified).toBe(false);
  await confirm.click();
  await expect.poll(async () => (await adminAuth.getUserByEmail(email)).emailVerified).toBe(true);
  await mailLink.close();
  await expect(page.getByRole('dialog').getByRole('checkbox')).toBeVisible({ timeout: 20_000 });
  return email;
}

test('sign up, verify email, create the vault, then unlock it again', async ({ page }) => {
  const email = await signUp(page);
  await page.getByRole('dialog').getByRole('checkbox').check();
  await page.getByRole('dialog').getByRole('button', { name: 'Create Account' }).click();

  await expect(page).toHaveURL(/\/setup/);
  await page.getByLabel('Display Name').fill('Newcomer');
  await page.getByLabel(/^Passphrase/).fill(PASSPHRASE);
  await page.getByLabel(/^Confirm Passphrase/).fill(PASSPHRASE);
  await page.getByLabel(/^Set up convenient unlock/).uncheck();
  await page.getByLabel(/^I understand that if I lose/).check();
  await page.getByRole('button', { name: 'Create My Account' }).click();

  // Every new account is offered a backup of its key, and can get at the vault right away.
  await expect(page.getByRole('dialog', { name: 'Save your backup file' })).toBeVisible({ timeout: 40_000 });
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download backup file' }).click();
  const backup = await readFile(await (await download).path(), 'utf8');
  expect(JSON.parse(backup).encryptedPrivateKey.ciphertext).toBeTruthy();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByPlaceholder('Search files and forms...')).toBeVisible();

  // The private key is stored encrypted, and only where its owner can read it.
  const { uid } = await adminAuth.getUserByEmail(email);
  const profile = (await db.doc(`users/${uid}`).get()).data();
  const keys = (await db.doc(`users/${uid}/private/keys`).get()).data();
  expect(profile.publicKey).toHaveLength(2368);
  expect(profile.encryptedPrivateKey).toBeUndefined();
  expect(keys.encryptedPrivateKey.ciphertext).toBeTruthy();

  await page.reload();
  await expect(unlockDialog(page)).toBeVisible();
  await unlock(page);
  await expect(page.getByPlaceholder('Search files and forms...')).toBeVisible();
});

test('declining the terms signs the new user out', async ({ page }) => {
  await signUp(page);
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText(/must accept the Terms/)).toBeVisible();
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
});
