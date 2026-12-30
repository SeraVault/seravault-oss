import { expect, test, type Page } from '@playwright/test';
import { PASSWORD, adminAuth, createAccount, db, eventually, mailbox } from '../../support';
import { fillAll, openVault, unlock, unlockDialog, uploadFile } from '../helpers';

const BACKEND = /127\.0\.0\.1:55321/;

/** Cut the backend off, as when a phone loses its signal. The app itself still loads, as from its cache. */
async function goOffline(page: Page) {
  await page.context().route(BACKEND, route => route.abort('internetdisconnected'));
  await page.context().routeWebSocket(BACKEND, ws => ws.close());
  await page.context().addInitScript(() => {
    if (!sessionStorage.getItem('backOnline')) Object.defineProperty(navigator, 'onLine', { get: () => false, configurable: true });
  });
}
async function goOnline(page: Page) {
  await page.context().unrouteAll();
  await page.evaluate(() => sessionStorage.setItem('backOnline', '1'));
}
const folders = async (uid: string) => (await db.collection('folders').where('owner', '==', uid).get()).docs;

test('the vault opens offline, and changes made there arrive later', async ({ page }) => {
  const account = await createAccount('Traveller');
  await openVault(page, account);
  await uploadFile(page, 'itinerary.txt', 'Platform 9');

  await goOffline(page);
  await page.reload();
  await unlock(page);
  await expect(page.getByText('itinerary.txt').first()).toBeVisible();

  await page.getByRole('button', { name: 'Create new item' }).click();
  await page.getByRole('menuitem', { name: 'New Folder' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').first().fill('Made on the train');
  await dialog.getByRole('button', { name: /create/i }).click();
  await expect(page.getByText('Made on the train').first()).toBeVisible();
  // Still there after closing and opening the app without a connection.
  await page.reload();
  await unlock(page);
  await expect(page.getByText('Made on the train').first()).toBeVisible();
  expect(await folders(account.uid)).toHaveLength(0);

  await goOnline(page);
  await page.reload();
  const [folder] = await eventually(async () => { const f = await folders(account.uid); return f.length > 0 && f; }, 'the folder to arrive');
  expect(JSON.stringify(folder.data())).not.toContain('train');
  expect(await folders(account.uid)).toHaveLength(1);
});

test('nothing readable is kept on the device, and signing out clears it', async ({ page }) => {
  const account = await createAccount('Careful');
  await openVault(page, account);
  await uploadFile(page, 'medical-results.txt', 'secret diagnosis');
  const read = () => page.evaluate(async () => {
    const found: Record<string, string> = {};
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith('seravault-docs-')) continue;
      const db = await new Promise<IDBDatabase>((ok, no) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      for (const store of [...db.objectStoreNames]) {
        found[`${name}/${store}`] = JSON.stringify(await new Promise(ok => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => ok(r.result); }));
      }
      db.close();
    }
    return found;
  });
  await expect.poll(async () => JSON.stringify(await read())).toContain(`files/${account.uid}/`);
  const kept = JSON.stringify(await read());
  expect(kept).not.toMatch(/medical-results|secret diagnosis/);

  await page.getByRole('button', { name: 'C', exact: true }).click(); // their initial
  await page.getByRole('menuitem', { name: /sign out|log ?out/i }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.locator('#email').waitFor();
  expect(await read()).toEqual({});
});

test('a changed file reaches another open device by itself', async ({ page, browser }) => {
  const account = await createAccount('Twice');
  await openVault(page, account);
  const other = await (await browser.newContext()).newPage();
  await openVault(other, account);
  await uploadFile(page, 'appears-elsewhere.txt', 'hello');
  await expect(other.getByText('appears-elsewhere.txt').first()).toBeVisible();
});

test('a forgotten password is replaced through the mailed link', async ({ page }) => {
  const account = await createAccount('Forgetful');
  await page.goto('/login');
  await page.getByText('Forgot Password?').click();
  await page.getByRole('dialog').getByRole('textbox').fill(account.email);
  await page.getByRole('dialog').getByRole('button', { name: 'Send Reset Link' }).click();
  const [mail] = await eventually(async () => { const m = await mailbox(account.email); return m.length > 0 && m; }, 'the mail');
  const link = /href="([^"]*reset-password[^"]*)"/.exec(mail.html)![1].replace(/&amp;/g, '&');

  const next = `${PASSWORD}New2`;
  await page.goto(link);
  await fillAll(page, { 'input[type=password] >> nth=0': next, 'input[type=password] >> nth=1': next });
  await page.getByRole('button', { name: 'Save new password' }).click();
  await expect(unlockDialog(page)).toBeVisible();
  expect((await adminAuth.getUser(account.uid)).email).toBe(account.email);

  await page.goto(link);
  await fillAll(page, { 'input[type=password] >> nth=0': next, 'input[type=password] >> nth=1': next });
  await page.getByRole('button', { name: 'Save new password' }).click();
  await expect(page.getByText(/expired or was already used/)).toBeVisible();
});
