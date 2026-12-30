import { expect, test } from '@playwright/test';
import { adminAuth, bucket, createAccount, db, smsCode } from '../support';
import { openProfile, openVault, uploadFile } from './helpers';

const randomUkMobile = () => `+4477009${Math.floor(10000 + Math.random() * 89999)}`;

test('add a phone number, then change it to another', async ({ page }) => {
  const account = await createAccount('Caller');
  await openVault(page, account);
  await openProfile(page);

  const enter = async (phone: string) => {
    await page.getByLabel('Phone Number').fill(phone);
    await page.getByRole('button', { name: 'Send Verification Code' }).click();
    await expect(page.getByLabel('Verification Code')).toBeVisible();
    await page.getByLabel('Verification Code').fill(await smsCode(phone));
    await page.getByRole('button', { name: 'Verify Code' }).click();
  };

  const first = randomUkMobile();
  await page.getByRole('button', { name: 'Add', exact: true }).first().click();
  await enter(first);
  await expect(page.getByText('Phone number added')).toBeVisible();
  await expect(page.getByText(first)).toBeVisible();

  const second = randomUkMobile();
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  await enter(second);
  await expect(page.getByText('Phone number updated')).toBeVisible();
  await expect(page.getByText(second)).toBeVisible();
  expect((await adminAuth.getUser(account.uid)).phoneNumber).toBe(second);
});

test('the profile shows the sign-in email, not an outdated copy', async ({ page }) => {
  const account = await createAccount('Mover');
  await db.doc(`users/${account.uid}`).update({ email: 'old-address@example.test' });
  await openVault(page, account);
  await openProfile(page);
  await expect(page.getByText(account.email).first()).toBeVisible();
  await expect(page.getByText('old-address@example.test')).toHaveCount(0);
});

test('deleting an account removes its data here and on the server', async ({ page }) => {
  const account = await createAccount('Leaver');
  await openVault(page, account);
  await uploadFile(page, 'gone-soon.txt', 'delete me');
  await openProfile(page);
  await page.getByRole('button', { name: 'Delete My Account' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(account.email)).toBeVisible();
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('textbox').fill('DELETE');
  await dialog.getByRole('button', { name: 'Delete My Account Forever' }).click();

  await expect(page.getByText('Your account and all its data have been permanently deleted.')).toBeVisible({ timeout: 40_000 });
  await expect(page).toHaveURL(/\/login/);

  await expect(adminAuth.getUser(account.uid)).rejects.toThrow();
  expect((await db.doc(`users/${account.uid}`).get()).exists).toBe(false);
  expect((await db.collection('files').where('owner', '==', account.uid).get()).empty).toBe(true);
  expect((await bucket.getFiles({ prefix: `files/${account.uid}/` }))[0]).toHaveLength(0);
  const cachedFiles = await page.evaluate(async () => {
    const counts: Record<string, number> = {};
    for (const { name } of await indexedDB.databases()) {
      if (!name) continue;
      const db = await new Promise<IDBDatabase>((ok, no) => {
        const req = indexedDB.open(name);
        req.onsuccess = () => ok(req.result);
        req.onerror = () => no(req.error);
      });
      for (const store of [...db.objectStoreNames]) {
        if (!/file/i.test(store)) continue;
        counts[`${name}/${store}`] = await new Promise(ok => {
          const req = db.transaction(store).objectStore(store).count();
          req.onsuccess = () => ok(req.result);
        });
      }
      db.close();
    }
    return counts;
  });
  expect(Object.values(cachedFiles).every(n => n === 0), JSON.stringify(cachedFiles)).toBe(true);
});
