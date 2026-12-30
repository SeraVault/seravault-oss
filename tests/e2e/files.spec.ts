import { expect, test } from '@playwright/test';
import { bucket, connect, createAccount, db, eventually } from '../support';
import { openVault, unlock, uploadFile } from './helpers';

const SECRET = 'The launch code is 4815162342.';

test('an uploaded file opens again, and only ciphertext leaves the browser', async ({ page }) => {
  const owner = await createAccount('Uploader');
  await openVault(page, owner);
  await uploadFile(page, 'launch-notes.txt', SECRET);

  const file = await eventually(async () => (await db.collection('files').where('owner', '==', owner.uid).get()).docs[0], 'the file record');
  expect(JSON.stringify(file.data())).not.toContain('launch-notes');
  const [stored] = await bucket.file(file.data().storagePath).download();
  expect(stored.length).toBeGreaterThan(SECRET.length);
  expect(stored.toString('latin1')).not.toContain('launch code');

  await page.reload();
  await unlock(page);
  await page.getByText('launch-notes.txt').first().click();
  await expect(page.getByText(SECRET)).toBeVisible();
});

test('a shared file opens for the recipient, and stops when unshared', async ({ page, browser }) => {
  const [alice, bob] = await Promise.all([createAccount('Alice'), createAccount('Bob')]);
  await connect(alice, bob);
  await openVault(page, alice);
  await uploadFile(page, 'for-bob.txt', SECRET);

  // The row is redrawn once the upload is confirmed, which closes an open menu
  await expect(async () => {
    await page.getByText('for-bob.txt').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Share' }).click({ timeout: 1000 });
  }).toPass();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(bob.email).click();
  await dialog.getByRole('button', { name: 'Share', exact: true }).click();

  const record = await eventually(async () => {
    const doc = (await db.collection('files').where('owner', '==', alice.uid).get()).docs[0];
    return doc?.data().sharedWith.includes(bob.uid) && doc;
  }, 'the share to be saved');
  expect(record.data().encryptedKeys[bob.uid]).not.toBe(record.data().encryptedKeys[alice.uid]);

  const bobPage = await (await browser.newContext()).newPage();
  await openVault(bobPage, bob);
  await bobPage.getByText('for-bob.txt').first().click();
  await expect(bobPage.getByText(SECRET)).toBeVisible();
  // onFileShared told Bob about it
  await eventually(async () => {
    const found = await db.collectionGroup('notifications').where('recipientId', '==', bob.uid).get();
    return found.docs.some((d: any) => d.data().type === 'file_shared');
  }, 'the share notification');

  // Unsharing removes Bob's key and his access.
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(async () => {
    await page.getByText('for-bob.txt').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Share' }).click({ timeout: 1000 });
  }).toPass();
  await dialog.getByRole('tab', { name: 'Current (1)' }).click();
  await dialog.getByRole('tabpanel').getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Unshare' }).click();
  await expect.poll(async () => {
    const data = (await db.doc(`files/${record.id}`).get()).data();
    return [data.sharedWith.includes(bob.uid), bob.uid in data.encryptedKeys];
  }).toEqual([false, false]);
  await bobPage.reload();
  await unlock(bobPage);
  await expect(bobPage.getByPlaceholder('Search files and forms...')).toBeVisible();
  await expect(bobPage.getByText('for-bob.txt')).toHaveCount(0);
});
