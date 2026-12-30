/**
 * The offline store (src/backend/supabase/vaultStore.ts) against a real server:
 * several devices, connections that drop, and changes that are refused.
 */
import 'fake-indexeddb/auto';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openLocalDb, MemoryLocal, type LocalDb } from '../../src/backend/supabase/localDb';
import { makeRpc, makeServer } from '../../src/backend/supabase/server';
import { decode, encode, FieldChange, Timestamp, type Doc, type Op } from '../../src/backend/supabase/values';
import { Unavailable, VaultStore, type Server } from '../../src/backend/supabase/vaultStore';
import { adminAuth, clientAs, db, eventually, sql } from '../support/supabase';

let alice: string, bob: string;
let servers: Record<string, Server>;
const open: VaultStore[] = [];

/** A device whose connection can be cut, or can lose the server's answers. */
function device(uid: string, local: LocalDb = new MemoryLocal()) {
  const net = { up: true, loseReplies: false, applied: 0 };
  const real = servers[uid];
  const through = async <T>(call: () => Promise<T>): Promise<T> => {
    if (!net.up) throw new Unavailable();
    const answer = await call();
    if (net.loseReplies) throw new Unavailable();
    return answer;
  };
  const store = new VaultStore(uid, local, {
    apply: (ops, batch) => { net.applied++; return through(() => real.apply(ops, batch)); },
    pull: since => through(() => real.pull(since)),
    get: (coll, id) => through(() => real.get(coll, id)),
  });
  open.push(store);
  return { store, net, local };
}

const file = (owner: string, more: Doc = {}) => encode({
  owner, name: { ciphertext: 'n', nonce: 'x' }, size: { ciphertext: 's', nonce: 'x' }, storagePath: `files/${owner}/${randomUUID()}`,
  encryptedKeys: { [owner]: 'k' }, sharedWith: [owner], parent: null, createdAt: new FieldChange({ $now: true }), ...more,
});
const op = (op: Op['op'], coll: string, id: string, data: unknown = {}): Op => ({ op, coll, id, data: encode(data) }) as Op;
const onServer = async (path: string) => (await db.doc(path).get()).data();
const queueWhileOffline = (d: ReturnType<typeof device>, ops: Op[]) => {
  // The write itself waits for the server, so do not wait for the write.
  const done = d.store.write(ops);
  done.catch(() => {});
  return eventually(() => d.store.pending(), 'the change to be queued');
};

beforeAll(async () => {
  [alice, bob] = await Promise.all(['alice', 'bob'].map(async name => {
    const { uid } = await adminAuth.createUser({ email: `${name}-${randomUUID().slice(0, 8)}@sync.test` });
    await db.doc(`users/${uid}`).set({ displayName: name, publicKey: 'pk' });
    return uid;
  }));
  const clients = await Promise.all([alice, bob].map(clientAs));
  servers = { [alice]: makeServer(makeRpc(clients[0])), [bob]: makeServer(makeRpc(clients[1])) };
});
afterEach(async () => { await Promise.all(open.splice(0).map(s => s.close())); });

describe('offline', () => {
  it('reads and changes work without a connection and are delivered later, in order', async () => {
    const id = randomUUID();
    const d = device(alice);
    await d.store.write([op('set', 'files', id, file(alice))]);

    d.net.up = false;
    await queueWhileOffline(d, [op('update', 'files', id, { parent: 'a' })]);
    void d.store.write([op('update', 'files', id, { parent: 'b', [`userFavorites.${alice}`]: true })]);
    await eventually(async () => await d.store.pending() === 2, 'two changes');

    expect(await d.store.get('files', id)).toMatchObject({ parent: 'b', userFavorites: { [alice]: true } });
    expect((await d.store.query('files', [{ type: 'where', field: 'parent', operator: '==', value: 'b' }])).map(r => r[0])).toEqual([id]);
    expect((await onServer(`files/${id}`)).parent).toBeNull();

    d.net.up = true;
    await d.store.flush();
    expect(await onServer(`files/${id}`)).toMatchObject({ parent: 'b', userFavorites: { [alice]: true } });
  });

  it('changes survive closing the app', async () => {
    const id = randomUUID();
    const first = device(alice, await openLocalDb(alice));
    await first.store.sync();
    first.net.up = false;
    await queueWhileOffline(first, [op('set', 'files', id, file(alice))]);
    await first.store.close();

    const again = device(alice, await openLocalDb(alice));
    again.net.up = false;
    expect(await again.store.get('files', id)).toMatchObject({ owner: alice });
    again.net.up = true;
    await again.store.flush();
    expect(await onServer(`files/${id}`)).toMatchObject({ owner: alice });
    await again.store.close(true);
  });

  it('a change is applied once even if the answer is lost', async () => {
    const id = randomUUID();
    const d = device(alice);
    await d.store.write([op('set', 'files', id, file(alice, { version: 1 }))]);
    await d.store.sync();
    d.net.loseReplies = true;
    await queueWhileOffline(d, [op('update', 'files', id, { version: new FieldChange({ $inc: 1 }) })]);
    await eventually(async () => (await onServer(`files/${id}`)).version === 2, 'the server to have it');
    expect(await d.store.pending()).toBe(1); // this device cannot know
    d.net.loseReplies = false;
    await d.store.flush();
    expect((await onServer(`files/${id}`)).version).toBe(2);
    expect(await d.store.get('files', id)).toMatchObject({ version: 2 });
  });

  it('never says a document is missing just because the server is unreachable', async () => {
    const d = device(alice);
    d.net.up = false;
    await expect(d.store.get('users', alice)).rejects.toMatchObject({ code: 'unavailable' });
    let told = false;
    d.store.watchDoc('users', alice, () => { told = true; });
    await new Promise(r => setTimeout(r, 300));
    expect(told).toBe(false);
    await expect(d.store.query('files', [], true)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('two devices changing different fields offline both keep their change', async () => {
    const id = randomUUID();
    const [one, two] = [device(alice), device(alice)];
    await one.store.write([op('set', 'files', id, file(alice))]);
    await two.store.sync();
    one.net.up = two.net.up = false;
    await queueWhileOffline(one, [op('update', 'files', id, { parent: 'folder' })]);
    await queueWhileOffline(two, [op('update', 'files', id, { [`userTags.${alice}`]: { ciphertext: 't', nonce: 'x' } })]);
    one.net.up = two.net.up = true;
    await one.store.flush();
    await two.store.flush();
    for (const d of [one, two]) {
      expect(await d.store.get('files', id)).toMatchObject({ parent: 'folder', userTags: { [alice]: { ciphertext: 't' } } });
    }
  });
});

it('tabs share one copy, one queue and each other\'s results', async () => {
  const [id, bad] = [randomUUID(), randomUUID()];
  await db.doc(`files/${bad}`).set(decode(file(alice, { sharedWith: [alice, bob] })));
  const one = device(bob, await openLocalDb(bob));
  const two = device(bob, await openLocalDb(bob));
  await Promise.all([one.store.sync(), two.store.sync()]);
  const seen: string[][] = [];
  two.store.watch('files', [{ type: 'where', field: 'owner', operator: '==', value: bob }], rows => seen.push(rows.map(r => r[0])));

  one.net.up = two.net.up = false;
  await queueWhileOffline(one, [op('set', 'files', id, file(bob))]);
  await eventually(async () => seen.at(-1)?.includes(id), 'the other tab to show it');
  const refused = one.store.write([op('delete', 'files', bad)]);
  refused.catch(() => {});
  await eventually(async () => await two.store.pending() === 2, 'both changes to be queued');

  two.net.up = true; // the second tab delivers what the first one queued, and reports back
  await two.store.sync();
  await expect(refused).rejects.toMatchObject({ code: 'permission-denied' });
  expect(await onServer(`files/${id}`)).toMatchObject({ owner: bob });
  expect(await one.store.pending()).toBe(0);
  await one.store.close();
  await two.store.close(true);
});

describe('refused changes', () => {
  it('are undone here, reported, and do not hold up later ones', async () => {
    const id = randomUUID();
    await db.doc(`files/${id}`).set(decode(file(alice, { sharedWith: [alice, bob], encryptedKeys: { [alice]: 'k', [bob]: 'k' } })));
    const b = device(bob);
    await b.store.sync();
    const mine = randomUUID();
    const refused = b.store.write([op('update', 'files', id, { storagePath: `files/${bob}/swap` })]);
    const fine = b.store.write([op('set', 'files', mine, file(bob))]);
    await expect(refused).rejects.toMatchObject({ code: 'permission-denied' });
    await fine;
    expect((await b.store.get('files', id))!.storagePath).toContain(alice);
    expect(await onServer(`files/${mine}`)).toBeDefined();
  });

  it('a batch is all or nothing', async () => {
    const [mine, foreign] = [randomUUID(), randomUUID()];
    await db.doc(`files/${foreign}`).set(decode(file(alice)));
    const b = device(bob);
    await expect(b.store.write([op('set', 'files', mine, file(bob)), op('delete', 'files', foreign)]))
      .rejects.toMatchObject({ code: 'permission-denied' });
    expect(await onServer(`files/${mine}`)).toBeUndefined();
    expect(await onServer(`files/${foreign}`)).toBeDefined();
    expect(await b.store.get('files', mine)).toBeNull();
  });
});

describe('sharing', () => {
  it('a shared file arrives, and leaves the device when access is withdrawn', async () => {
    const id = randomUUID();
    const [a, b] = [device(alice), device(bob)];
    await a.store.write([op('set', 'files', id, file(alice))]);
    const seen: (Doc | null)[] = [];
    b.store.watchDoc('files', id, d => seen.push(d));
    await b.store.sync();
    expect(await b.store.get('files', id)).toBeNull();

    await a.store.write([op('update', 'files', id, { sharedWith: [alice, bob], [`encryptedKeys.${bob}`]: 'k' })]);
    await b.store.sync();
    await eventually(async () => seen.at(-1)?.owner === alice, 'Bob to see it');

    await a.store.write([op('update', 'files', id, { sharedWith: [alice], [`encryptedKeys.${bob}`]: new FieldChange({ $delete: true }) })]);
    await b.store.sync();
    await eventually(async () => seen.at(-1) === null, 'Bob to lose it');
    expect((await b.local.collection('files')).docs.map(d => d[0])).not.toContain(id);
  });

  it('someone added to a chat gets its messages, and loses them on leaving', async () => {
    const [chat, message] = [randomUUID(), randomUUID()];
    const carol = randomUUID();
    const [a, b] = [device(alice), device(bob)];
    const people = (ids: string[]) => ({ participants: ids, sharedWith: ids, encryptedKeys: Object.fromEntries(ids.map(u => [u, 'k'])) });
    await a.store.write([op('set', 'files', chat, file(alice, { fileType: 'chat', type: 'group', createdBy: alice, storagePath: '', ...people([alice, carol]) }))]);
    await a.store.write([op('set', `files/${chat}/messages`, message, { senderId: alice, type: 'text', encryptedContent: {}, timestamp: new Date() })]);
    await b.store.sync();
    expect(await b.store.query(`files/${chat}/messages`, [])).toHaveLength(0);
    await a.store.write([op('update', 'files', chat, people([alice, carol, bob]))]);
    expect(await b.store.query(`files/${chat}/messages`, [])).toHaveLength(1);
    await b.store.write([op('update', 'files', chat, people([alice, carol]))]);
    expect(await b.store.query(`files/${chat}/messages`, [])).toHaveLength(0);
  });
});

describe('the change feed', () => {
  it('loses nothing when many people write at once', async () => {
    const [a, b] = [device(alice), device(bob)];
    await b.store.sync();
    const ids = Array.from({ length: 60 }, () => randomUUID());
    const shared = { sharedWith: [alice, bob], encryptedKeys: { [alice]: 'k', [bob]: 'k' } };
    await Promise.all([
      ...ids.map(id => servers[alice].apply([op('set', 'files', id, file(alice, shared))], randomUUID())),
      ...Array.from({ length: 15 }, () => b.store.sync()),
    ]);
    const got = new Set((await b.store.query('files', [])).map(r => r[0]));
    expect(ids.filter(id => !got.has(id))).toEqual([]);
    expect((await a.store.query('files', [])).length).toBeGreaterThanOrEqual(60);
  });

  it('starts over when the server was restored from a backup', async () => {
    const b = device(bob);
    await b.store.sync();
    await b.local.receive({ changes: [{ coll: 'files', id: 'ghost', data: { owner: bob } }], cursor: 1e9, complete: true, delivered: [] });
    const ids = (await b.store.query('files', [])).map(r => r[0]);
    expect(ids).not.toContain('ghost');
    expect(ids.length).toBeGreaterThan(0);
  });
});

it('this device and the server compute the same result', async () => {
  const [id, other] = [randomUUID(), randomUUID()];
  const d = device(alice);
  const at = Timestamp.fromIso('2026-01-02T03:04:05.678901Z');
  const change = (json: Doc) => new FieldChange(json);
  const steps: Op[] = [
    op('merge', 'contactSettings', alice, { a: { b: 1, c: [1, 2] }, at, n: 1 }),
    op('merge', 'contactSettings', alice, { a: { c: change({ $union: [2, { x: 1 }] }), d: null }, n: change({ $inc: 2.5 }) }),
    op('merge', 'contactSettings', alice, { a: { b: change({ $delete: true }), e: {} }, fresh: change({ $inc: 1 }) }),
    op('update', 'contactSettings', alice, { 'a.c': change({ $remove: [1, { x: 1 }] }), 'deep.er.path': true, when: new Date(0) }),
    op('update', 'contactSettings', alice, { a: { only: 'this' }, 'deep.er': change({ $delete: true }) }),
    op('merge', 'contactSettings', alice, { at: { now: 'a map' }, a: {} }),
  ];
  d.net.up = false;
  for (const step of steps) {
    d.net.up = false;
    await queueWhileOffline(d, [step]);
    const here = (await d.store.query('contactSettings', []))[0][1];
    d.net.up = true;
    await d.store.flush();
    expect(decode(here)).toEqual(await onServer(`contactSettings/${alice}`));
  }
  await expect(d.store.write([op('update', 'files', other, { a: 1 })])).rejects.toMatchObject({ code: 'not-found' });
  expect(id).not.toBe(other);
  expect(await sql('SELECT 1 FROM sv.touched')).toHaveLength(0);
});
