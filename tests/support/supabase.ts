/** Test helpers for a local Supabase (tests/supabase/stack.sh). */
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';
import { bytesToHex, encryptString, generateKeyPair } from '../../src/crypto/quantumSafeCrypto';
import { decode, encode } from '../../src/backend/supabase/values';
import { PASSPHRASE, PASSWORD, eventually, localKey, type Account } from './shared';

export { PASSPHRASE, PASSWORD, eventually, type Account };
export const API_URL = 'http://127.0.0.1:55321';
const MAIL_URL = 'http://127.0.0.1:55324';

export const pool = new pg.Pool({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:55322/postgres', max: 4, allowExitOnIdle: true });
export const sql = async (text: string, args: unknown[] = []): Promise<any[]> => (await pool.query(text, args)).rows;

export const ANON_KEY = localKey('anon');
const serviceClient = createClient(API_URL, localKey('service_role'), { auth: { persistSession: false } });

/** Supabase ids are UUIDs, so names the tests choose become one. */
export const personId = (name: string): string =>
  createHash('md5').update(name).digest('hex').replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-8$4-$5');

// ── Documents ──────────────────────────────────────────────────────────────

const split = (path: string) => ({ coll: path.split('/').slice(0, -1).join('/'), id: path.split('/').at(-1)! });

async function put(path: string, data: unknown | null, how: 'set' | 'update' = 'set') {
  const { coll, id } = split(path);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL search_path = sv, public, extensions');
    // Requests go through the front door, as their sender: that sends the mail.
    if (coll === 'contactRequests' && how === 'set' && data) {
      const from = (data as any).fromUserId;
      await client.query('SELECT apply_as($1, auth_email($1), $2::jsonb)', [from, JSON.stringify([{ op: 'set', coll, id, data: encode(data) }])]);
    } else {
      await client.query(`SELECT put($1, $2, CASE WHEN $3::jsonb IS NULL THEN NULL
        ELSE CASE WHEN $4 THEN doc($1, $2) || resolve('{}', $3::jsonb, false) ELSE resolve('{}', $3::jsonb, false) END END)`,
        [coll, id, data === null ? null : JSON.stringify(encode(data)), how === 'update']);
    }
    await client.query('SELECT publish()');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const snapshot = (id: string, data: any) => ({ id, exists: !!data, data: () => (data ? decode(data) : undefined) });

function collection(coll: string, filters: [string, unknown][] = []) {
  return {
    where: (field: string, _op: '==', value: unknown) => collection(coll, [...filters, [field, value]]),
    get: async () => {
      // These have a table of their own.
      const rows = coll === 'emailVerifications'
        ? (await sql('SELECT token AS id, to_jsonb(t) AS data FROM sv.email_tokens t ORDER BY expires_at DESC'))
        : await sql('SELECT id, data FROM sv.docs WHERE coll = $1', [coll]);
      const docs = rows.filter(r => filters.every(([f, v]) => r.data[f] === v)).map(r => snapshot(r.id, r.data));
      return { docs, empty: !docs.length };
    },
  };
}

export const db = {
  doc: (path: string) => ({
    get: async () => snapshot(split(path).id, (await sql('SELECT data FROM sv.docs WHERE coll = $1 AND id = $2', [split(path).coll, split(path).id]))[0]?.data),
    set: (data: unknown) => put(path, data),
    update: (data: unknown) => put(path, data, 'update'),
    delete: () => put(path, null),
  }),
  collection,
  collectionGroup: collection,
};

// ── Accounts ────────────────────────────────────────────────────────────────

const asUser = (u: any) => ({
  uid: u.id, email: u.email || undefined, phoneNumber: u.phone ? `+${u.phone}` : undefined,
  emailVerified: !!u.email && u.app_metadata?.verified_email === u.email,
});

export const adminAuth = {
  async createUser(p: { uid?: string; email?: string; password?: string; displayName?: string; emailVerified?: boolean }) {
    const { data, error } = await serviceClient.auth.admin.createUser({
      id: p.uid, email: p.email, password: p.password ?? PASSWORD, email_confirm: true,
      // An account with neither an email nor a phone number cannot exist here.
      ...(p.email ? {} : { phone: `1555${Math.floor(1e6 + Math.random() * 9e6)}`, phone_confirm: true }),
      user_metadata: p.displayName ? { full_name: p.displayName } : {},
      app_metadata: p.emailVerified ? { verified_email: p.email } : {},
    } as any);
    if (error) throw error;
    return asUser(data.user);
  },
  async getUser(uid: string) {
    const { data, error } = await serviceClient.auth.admin.getUserById(uid);
    if (error) throw error;
    return asUser(data.user);
  },
  async getUserByEmail(email: string) {
    const [row] = await sql('SELECT id FROM auth.users WHERE email = $1', [email]);
    if (!row) throw new Error('user not found');
    return this.getUser(row.id);
  },
};

export async function createAccount(name: string, opts: { uid?: string; email?: string } = {}): Promise<Account> {
  const uid = opts.uid ?? randomUUID();
  const email = opts.email ?? `${name.toLowerCase()}-${uid.slice(0, 8)}@example.test`;
  const { publicKey, privateKey } = await generateKeyPair();
  await adminAuth.createUser({ uid, email, password: PASSWORD, displayName: name, emailVerified: true });
  await db.doc(`users/${uid}`).set({
    uid, displayName: name, email, theme: 'dark', language: 'en', publicKey: bytesToHex(publicKey),
    termsAcceptedAt: new Date().toISOString(), emailVerified: true,
  });
  await db.doc(`users/${uid}/private/keys`).set({
    encryptedPrivateKey: encryptString(bytesToHex(privateKey), PASSPHRASE),
  });
  return { uid, email, displayName: name };
}

export async function connect(a: Account, b: Account): Promise<void> {
  const [one, two] = [a, b].sort((x, y) => (x.uid < y.uid ? -1 : 1));
  await db.doc(`contacts/${one.uid}_${two.uid}`).set({
    userId1: one.uid, userId2: two.uid, user1Email: one.email, user2Email: two.email,
    user1DisplayName: one.displayName, user2DisplayName: two.displayName,
    status: 'accepted', initiatorUserId: a.uid, createdAt: new Date(), acceptedAt: new Date(),
  });
}

/** A client signed in as this person, with nothing but the public key. */
export async function clientAs(uid: string) {
  const { email } = await adminAuth.getUser(uid);
  const client = createClient(API_URL, ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await client.auth.signInWithPassword({ email: email!, password: PASSWORD });
  if (error) throw error;
  return client;
}

const RPC: Record<string, (d: any) => [string, object]> = {
  lookupUserPublicProfile: d => ['vault_lookup_user', { p_uid: d.uid }],
  lookupUserByEmail: d => ['vault_lookup_user', { p_email: d.email }],
  acceptInvitation: d => ['vault_accept_invitation', { p_id: d.invitationId }],
};
export async function callAs(uid: string, fn: string, data: unknown): Promise<{ result?: any; error?: any }> {
  const { data: result, error } = await (await clientAs(uid)).rpc(...RPC[fn](data));
  return error ? { error: { ...error, status: error.message.toUpperCase().replace(/-/g, '_') } } : { result };
}

// ── What people receive ─────────────────────────────────────────────────────

export async function smsCode(phone: string): Promise<string> {
  const [row] = await sql('SELECT code FROM sv.test_sms WHERE phone = $1 ORDER BY at DESC LIMIT 1', [phone]);
  if (!row) throw new Error(`No code was sent to ${phone}`);
  return row.code;
}

/** Mail delivered so far, optionally to one address. */
export async function mailbox(address?: string): Promise<{ to: string; subject: string; html: string }[]> {
  const query = address ? `search?limit=200&query=${encodeURIComponent(`to:"${address}"`)}` : 'messages?limit=1000';
  const { messages } = await (await fetch(`${MAIL_URL}/api/v1/${query}`)).json();
  return Promise.all(messages.map(async (m: any) => ({
    to: m.To.map((t: any) => t.Address).join(','), subject: m.Subject,
    html: address ? (await (await fetch(`${MAIL_URL}/api/v1/message/${m.ID}`)).json()).HTML : '',
  })));
}

/** Stored files. */
const stored = serviceClient.storage.from('files');
export const bucket = {
  file: (path: string) => ({
    download: async (): Promise<[Buffer]> => {
      const { data, error } = await stored.download(path.replace(/^files\//, ''));
      if (error) throw error;
      return [Buffer.from(await data.arrayBuffer())];
    },
  }),
  getFiles: async ({ prefix }: { prefix: string }): Promise<[string[]]> => {
    const { data, error } = await stored.list(prefix.replace(/^files\/|\/$/g, ''));
    if (error) throw error;
    return [data.map(f => f.name)];
  },
};
