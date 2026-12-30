import { expect, test } from '@playwright/test';
import { createAccount, db } from '../support';
import { openVault } from './helpers';

test('send a contact request and have it accepted', async ({ page, browser }) => {
  const [alice, bob] = await Promise.all([createAccount('Alice'), createAccount('Bob')]);
  await openVault(page, alice);
  await page.getByRole('button', { name: 'Contacts' }).click();
  await page.getByRole('button', { name: /add contact|add your first contact/i }).first().click();
  await page.getByRole('dialog').getByLabel(/email address/i).fill(bob.email);
  await page.getByRole('dialog').getByRole('button', { name: /send (request|invitation)/i }).click();

  const bobPage = await (await browser.newContext()).newPage();
  await openVault(bobPage, bob);
  await bobPage.getByRole('button', { name: 'Contacts' }).click();
  await bobPage.getByRole('tab', { name: /requests/i }).click();
  await expect(bobPage.getByText(/Alice/).first()).toBeVisible();
  await bobPage.getByRole('button', { name: /accept request/i }).click();

  const id = [alice.uid, bob.uid].sort().join('_');
  await expect.poll(async () => (await db.doc(`contacts/${id}`).get()).data()?.status).toBe('accepted');
  await page.getByRole('tab', { name: 'Contacts' }).click();
  await expect(page.getByText('Bob').first()).toBeVisible();
});
