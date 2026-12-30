import { expect, test } from '@playwright/test';
import { createAccount } from '../support';
import { openProfile, openVault, signIn, unlock, unlockDialog } from './helpers';

test('a wrong passphrase does not open the vault', async ({ page }) => {
  await signIn(page, await createAccount('Wrong'));
  await unlockDialog(page).getByRole('textbox').fill('Not-The-Passphrase-1!');
  await unlockDialog(page).getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(unlockDialog(page).getByRole('alert').filter({ hasText: /wrong|incorrect|invalid|failed/i })).toBeVisible();
  await expect(unlockDialog(page)).toBeVisible();
});

test('locking the vault requires unlocking again', async ({ page }) => {
  await openVault(page, await createAccount('Locker'));
  await page.getByRole('button', { name: /lock private key now/i }).click();
  await expect(unlockDialog(page)).toBeVisible();
  await expect(page.getByPlaceholder('Search files and forms...')).toBeHidden();
});

test('add a fingerprint-style unlock method and use it instead of the passphrase', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasPrf: true,
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
    },
  });

  await openVault(page, await createAccount('Finger'));
  // The app offers this by itself on a device that can do it; go the long way instead.
  await page.getByRole('dialog', { name: 'Skip the passphrase next time?' }).getByRole('button', { name: 'Not now' }).click();
  await openProfile(page, 'Security');
  await page.getByRole('button', { name: 'Add unlock method' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^This device/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Unlock method added.')).toBeVisible({ timeout: 30_000 });

  await page.reload();
  const locked = page.getByRole('button', { name: /private key is locked/i });
  await expect(locked).toBeVisible();
  await locked.click();
  await unlockDialog(page).getByRole('button', { name: /unlock with (this )?device/i }).click();
  await expect(page.getByRole('button', { name: /lock private key now/i })).toBeVisible({ timeout: 30_000 });
});

test('the unlock dialog starts with the method last used in this browser', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasPrf: true,
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
    },
  });
  const account = await createAccount('Habit');
  await openVault(page, account);
  await page.getByRole('dialog', { name: 'Skip the passphrase next time?' }).getByRole('button', { name: 'Enable' }).click();
  await expect(page.getByRole('dialog', { name: 'Skip the passphrase next time?' })).toBeHidden({ timeout: 30_000 });

  // Someone who dismissed the automatic prompt; otherwise the simulated
  // fingerprint opens the vault again before the dialog can be looked at.
  const lock = {
    click: async () => {
      await page.evaluate((uid) => localStorage.setItem(`sv_auto_unlock_optout_${uid}`, 'true'), account.uid);
      await page.getByRole('button', { name: /lock private key now/i }).click();
    },
  };
  const device = unlockDialog(page).getByRole('button', { name: /unlock with (this )?device|unlock with biometrics/i });
  await lock.click();
  await expect(device).toBeVisible(); // just set up, so offered first
  await unlockDialog(page).getByRole('button', { name: 'Passphrase' }).click();
  await unlock(page);

  await lock.click();
  await expect(unlockDialog(page).getByRole('textbox')).toBeVisible();
  await expect(device).toBeHidden();
  await unlockDialog(page).getByRole('button', { name: 'This device' }).click();
  await device.click();
  await expect(page.getByRole('button', { name: /lock private key now/i })).toBeVisible({ timeout: 30_000 });

  await lock.click();
  await expect(device).toBeVisible();
});
