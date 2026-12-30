/** What the database does beyond access rules, called the way the app calls it. */
import { randomUUID } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { beforeAll, describe, expect, it } from 'vitest';
import { ANON_KEY, API_URL, PASSWORD, adminAuth, clientAs, db, eventually, mailbox, sql } from '../support/supabase';

const run = randomUUID().slice(0, 8);
const mail = (name: string) => `${name}-${run}@server.test`;
const people: Record<string, { uid: string; client: SupabaseClient }> = {};
const anon = createClient(API_URL, ANON_KEY, { auth: { persistSession: false } });

async function person(name: string) {
  const { uid } = await adminAuth.createUser({ email: mail(name), displayName: name });
  await db.doc(`users/${uid}`).set({ displayName: name, publicKey: `pk-${name}`, email: 'typed@by.user' });
  people[name] = { uid, client: await clientAs(uid) };
}
const call = async (name: string, fn: string, args: object = {}) => {
  const { data, error } = await people[name].client.rpc(fn, args);
  return error ? { failed: error.message } : data;
};
const apply = (name: string, ops: object[]) => call(name, 'vault_apply', { p_ops: ops, p_batch: randomUUID() });
const notices = (name: string) => sql(`SELECT data FROM sv.docs WHERE coll = 'notifications' AND data->>'recipientId' = $1`, [people[name].uid])
  .then(rows => rows.map(r => r.data));
const tokenFor = async (address: string) =>
  (await sql('SELECT token FROM sv.email_tokens WHERE email = $1 AND NOT used', [address]))[0]?.token;
const file = (owner: string, path: string, more = {}) => ({
  owner, name: 'n', size: 's', storagePath: path, encryptedKeys: { [owner]: 'k' }, sharedWith: [owner], parent: null, createdAt: { $now: true }, ...more,
});

beforeAll(async () => { await Promise.all(['ann', 'ben', 'cat', 'dot', 'eve'].map(person)); });

describe('direct access', () => {
  it('clients can call only the vault functions', async () => {
    const { client } = people.eve;
    for (const table of ['users', 'users_public', 'files', 'folders', 'contacts', 'contact_requests', 'notifications', 'email_verifications']) {
      for (const c of [client, anon]) expect((await c.from(table).select('*').limit(1)).error, table).toBeTruthy();
    }
    expect((await client.schema('sv' as any).from('docs').select('*')).error).toBeTruthy();
    const { data: cursors } = await client.from('vault_cursors').select('*');
    expect(cursors!.every(c => c.user_id === people.eve.uid)).toBe(true);
    expect((await client.from('vault_cursors').update({ seq: 0 }).eq('user_id', people.eve.uid)).error).toBeTruthy();
    for (const fn of ['vault_worker_take', 'vault_worker_done', 'vault_worker_configure', 'vault_can_read_blob']) {
      expect((await client.rpc(fn, { p_id: 1, p_url: 'x', p_secret: 'x', p_name: 'x' })).error, fn).toBeTruthy();
    }
    for (const fn of ['vault_pull', 'vault_mark_read', 'vault_delete_account', 'vault_has_password', 'vault_storage_used']) {
      expect((await anon.rpc(fn)).error, fn).toBeTruthy();
    }
    const functions = await sql(`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname IN ('sv', 'public') AND p.proname NOT LIKE 'vault%' AND n.nspname = 'sv'
        AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))`);
    expect(functions).toEqual([]);
  });

  it('the worker answers only to its secret', async () => {
    const res = await fetch(`${API_URL}/functions/v1/vault-worker`, { method: 'POST', headers: { authorization: `Bearer ${ANON_KEY}` }, body: '{}' });
    expect(res.status).toBe(403);
  });
});

describe('stored files', () => {
  it('open for people the document is shared with, and nobody else', async () => {
    const { uid } = people.ann;
    const name = `${uid}/${randomUUID()}`;
    const storage = (who: string) => people[who].client.storage.from('files');
    expect((await storage('ann').upload(name, new Blob(['cipher']))).error).toBeNull();
    const id = randomUUID();
    await apply('ann', [{ op: 'set', coll: 'files', id, data: file(uid, `files/${name}`) }]);
    expect((await storage('ben').download(name)).error).toBeTruthy();

    // Naming somebody else's stored file in your own document gives no access to it.
    expect(await apply('ben', [{ op: 'set', coll: 'files', id: randomUUID(), data: file(people.ben.uid, `files/${name}`) }]))
      .toEqual({ failed: 'permission-denied' });

    await apply('ann', [{ op: 'update', coll: 'files', id, data: { sharedWith: [uid, people.ben.uid] } }]);
    expect(await (await storage('ben').download(name)).data!.text()).toBe('cipher');
    expect((await storage('cat').download(name)).error).toBeTruthy();
    expect((await anon.storage.from('files').download(name)).error).toBeTruthy();
    expect((await storage('ben').upload(name, new Blob(['x']), { upsert: true })).error).toBeTruthy();
    await storage('ben').remove([name]);

    await apply('ann', [{ op: 'update', coll: 'files', id, data: { sharedWith: [uid] } }]);
    expect((await storage('ben').download(name)).error).toBeTruthy();
    expect((await storage('ann').download(name)).error).toBeNull();
    expect(await call('ann', 'vault_storage_used')).toBe(6);
  });
});

describe('notifications', () => {
  it('tell people about shares and edits, once, in their language', async () => {
    await db.doc(`users/${people.cat.uid}`).update({ language: 'de' });
    const id = randomUUID();
    const { uid } = people.ann;
    await apply('ann', [{ op: 'set', coll: 'files', id, data: file(uid, `files/${uid}/a`) }]);
    await apply('ann', [{ op: 'update', coll: 'files', id, data: { sharedWith: [uid, people.cat.uid], permissions: { [people.cat.uid]: 'write' } } }]);
    expect((await notices('cat')).map(n => n.type).sort()).toEqual(['file_share_request', 'file_shared']); // not a contact
    expect((await notices('cat')).find(n => n.type === 'file_shared').message).toBe('ann hat eine Datei mit Ihnen geteilt');
    await apply('cat', [{ op: 'update', coll: 'files', id, data: { storagePath: `files/${people.cat.uid}/b`, size: 't' } }]);
    expect((await notices('ann')).filter(n => n.fileId === id).map(n => n.type)).toEqual(['file_modified']);
    expect(await call('cat', 'vault_mark_read')).toMatchObject({ success: true, count: 2 });
    expect((await notices('cat')).every(n => n.isRead && n.readAt.$ts)).toBe(true);
  });

  it('chat messages notify the others, except someone with the chat open', async () => {
    const id = randomUUID();
    const ids = ['ann', 'ben', 'dot'].map(n => people[n].uid);
    const chat = file(ids[0], '', { fileType: 'chat', type: 'group', createdBy: ids[0], participants: ids, sharedWith: ids });
    await apply('ann', [{ op: 'set', coll: 'files', id, data: chat }]);
    await apply('dot', [{ op: 'set', coll: 'activeChatSessions', id: `s-${run}`, data: { userId: ids[2], chatId: id, timestamp: { $now: true } } }]);
    for (let i = 0; i < 2; i++) {
      await apply('ann', [{ op: 'set', coll: `files/${id}/messages`, id: randomUUID(), data: { senderId: ids[0], type: 'text', encryptedContent: {}, timestamp: { $now: true } } }]);
    }
    expect((await notices('ben')).filter(n => n.conversationId === id)).toHaveLength(1);
    expect((await notices('dot')).filter(n => n.conversationId === id)).toHaveLength(0);
  });
});

describe('accounts', () => {
  it('an address is verified by its link, once', async () => {
    expect(await call('dot', 'vault_send_verification', { p_language: 'es' })).toEqual({ success: true });
    const [message] = await eventually(async () => { const m = await mailbox(mail('dot')); return m.length && m; }, 'the mail');
    expect(message.subject).toBe('Verifica tu correo electrónico - SeraVault');
    const token = /verify-email\?token=(\w+)/.exec(message.html)![1];
    expect((await adminAuth.getUser(people.dot.uid)).emailVerified).toBe(false);
    expect((await anon.rpc('vault_verify_email', { p_token: token })).data).toMatchObject({ success: true });
    expect((await adminAuth.getUser(people.dot.uid)).emailVerified).toBe(true);
    expect((await anon.rpc('vault_verify_email', { p_token: token })).error!.message).toBe('already-exists');
    expect((await anon.rpc('vault_verify_email', { p_token: 'nope' })).error!.message).toBe('not-found');
    // What was sent is not kept.
    expect(await sql(`SELECT 1 FROM sv.outgoing WHERE recipient = $1 AND payload <> '{}' AND sent_at IS NOT NULL`, [mail('dot')])).toEqual([]);
  });

  it('the sign-in address changes only through a link sent to the new one', async () => {
    const { uid, client } = people.ben;
    await client.auth.updateUser({ email: mail('stolen') });
    expect((await adminAuth.getUser(uid)).email).toBe(mail('ben'));

    const change = (password: string, email: string) => call('ben', 'vault_change_email', { p_password: password, p_email: email });
    expect(await change('wrong', mail('ben2'))).toEqual({ error: 'auth/wrong-password' });
    expect(await change(PASSWORD, mail('ann'))).toEqual({ error: 'auth/email-already-in-use' });
    expect(await change(PASSWORD, 'a@b.c, d@e.f')).toEqual({ error: 'auth/invalid-email' });
    expect(await change(PASSWORD, mail('ben2'))).toEqual({ success: true });
    expect((await adminAuth.getUser(uid)).email).toBe(mail('ben'));
    expect((await anon.rpc('vault_verify_email', { p_token: await tokenFor(mail('ben2')) })).error).toBeNull();
    expect(await adminAuth.getUser(uid)).toMatchObject({ email: mail('ben2'), emailVerified: true });
    expect((await anon.auth.signInWithPassword({ email: mail('ben2'), password: PASSWORD })).error).toBeNull();

    expect(await change('wrong', mail('x'))).toEqual({ error: 'auth/wrong-password' });
    expect(await change(PASSWORD, mail('x'))).toEqual({ error: 'auth/too-many-requests' }); // guessing is limited
  });

  it('the last way to sign in cannot be removed', async () => {
    expect(await call('cat', 'vault_unlink', { p_method: 'password' })).toEqual({ error: 'app/last-method' });
    await sql(`UPDATE auth.users SET phone = $2 WHERE id = $1`, [people.cat.uid, `1777${Date.now() % 1e7}`]);
    expect(await call('cat', 'vault_unlink', { p_method: 'password' })).toEqual({ error: 'app/last-email' });
    expect(await call('cat', 'vault_unlink', { p_method: 'phone' })).toEqual({ success: true });
    expect((await adminAuth.getUser(people.cat.uid)).phoneNumber).toBeUndefined();
  });

  it('support requests reach support, with a confirmation', async () => {
    expect(await call('cat', 'vault_support_email', { p_subject: `Help ${run}`, p_message: '<b>hi</b>' })).toEqual({ success: true });
    await eventually(async () => (await mailbox(mail('cat'))).some(m => /received your message/.test(m.subject)), 'the confirmation');
    const sent = (await mailbox('support@example.test')).find(m => m.subject.includes(run))!;
    expect(sent.html).toContain('&lt;b&gt;hi');
    expect(sent.html).toContain(mail('cat'));
  });

  it('an invitation sent before the account existed is waiting in it', async () => {
    const id = randomUUID();
    await apply('ann', [{ op: 'set', coll: 'contactRequests', id, data: { fromUserId: people.ann.uid, toEmail: mail('fay'), status: 'pending', createdAt: { $now: true } } }]);
    await person('fay');
    const pulled = await call('fay', 'vault_pull');
    expect(pulled.changes.find((c: any) => c.id === id).data.fromUserEmail).toBe(mail('ann'));
    expect(await call('fay', 'vault_accept_invitation', { p_id: id })).toMatchObject({ inviterName: 'ann' });
  });

  it('deleting an account removes its data and leaves other people\'s', async () => {
    await person('gus');
    const { uid } = people.gus;
    const [mine, annes] = [randomUUID(), randomUUID()];
    await apply('gus', [{ op: 'set', coll: 'files', id: mine, data: file(uid, `files/${uid}/x`) }]);
    await db.doc(`files/${annes}`).set({ owner: people.ann.uid, sharedWith: [people.ann.uid, uid], encryptedKeys: { [people.ann.uid]: 'k', [uid]: 'k' } });
    await people.gus.client.storage.from('files').upload(`${uid}/x`, new Blob(['1']));
    expect(await call('gus', 'vault_delete_account')).toEqual({ failed: 'failed-precondition' }); // stored files first
    await people.gus.client.storage.from('files').remove([`${uid}/x`]);
    expect(await call('gus', 'vault_delete_account')).toEqual({ success: true });

    await expect(adminAuth.getUser(uid)).rejects.toThrow();
    const left = await sql('SELECT coll, id FROM sv.docs WHERE data::text LIKE $1 OR id LIKE $1 OR coll LIKE $1', [`%${uid}%`]);
    expect(left).toEqual([]);
    expect((await db.doc(`files/${annes}`).get()).data()).toMatchObject({ sharedWith: [people.ann.uid] });
    // The token is still valid for a while, but must not bring the account back.
    expect(await apply('gus', [{ op: 'set', coll: 'users', id: uid, data: { displayName: 'back' } }])).toEqual({ failed: 'unauthenticated' });
  });
});
