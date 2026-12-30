/**
 * What the access-rule tests (tests/rules) use to read and write as one
 * person or another.
 *
 * Each test file runs in one database transaction that is always rolled back.
 */
import pg from 'pg';

export const DB_URL = process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:55322/postgres';
if (!/@(127\.0\.0\.1|localhost):/.test(DB_URL)) throw new Error('These tests only run against a local Supabase.');

type Who = { client: pg.Client; uid: string | null; email: string; admin: boolean };
type Ref = { who: Who; coll: string; id: string };
type Filter = { field: string; op: string; value: unknown };
type Query = { who: Who; coll: string; filters: Filter[] };

const encode = (v: any): any =>
  v instanceof Date ? { $ts: v.toISOString() }
  : Array.isArray(v) ? v.map(encode)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, encode(x)]))
  : v;

export const serverTimestamp = () => ({ $now: true });
export const deleteField = () => ({ $delete: true });
export const arrayUnion = (...v: unknown[]) => ({ $union: v });
export const arrayRemove = (...v: unknown[]) => ({ $remove: v });

export function collection(at: any, ...path: string[]): Query {
  return { who: at, coll: path.join('/'), filters: [] };
}
export function doc(at: any, ...path: string[]): Ref {
  if (at.coll) return { who: at.who, coll: at.coll, id: path[0] ?? crypto.randomUUID() };
  const parts = path.join('/').split('/');
  return { who: at, coll: parts.slice(0, -1).join('/'), id: parts.at(-1)! };
}
export const where = (field: string, op: string, value: unknown): Filter => ({ field, op, value });
export const limit = () => null;
export const orderBy = () => null;
export const query = (q: Query, ...parts: (Filter | null)[]): Query =>
  ({ ...q, filters: [...q.filters, ...parts.filter((p): p is Filter => !!p)] });

const denied = () => Object.assign(new Error('permission-denied'), { code: 'permission-denied' });

async function write(ref: Ref, op: string, data?: unknown) {
  const { client, uid, email, admin } = ref.who;
  // One statement at a time on this connection, and a refused one must not end the transaction.
  await client.query('SAVEPOINT w');
  try {
    if (admin) {
      await client.query('SELECT sv.put($1, $2, sv.resolve(\'{}\', $3::jsonb, false))', [ref.coll, ref.id, op === 'delete' ? null : JSON.stringify(encode(data))]);
    } else {
      await client.query('SELECT sv.apply_as($1, $2, $3::jsonb)',
        [uid, email, JSON.stringify([{ op, coll: ref.coll, id: ref.id, data: encode(data) }])]);
    }
    await client.query('RELEASE w');
  } catch (error: any) {
    await client.query('ROLLBACK TO w');
    throw Object.assign(error, { code: error.message });
  }
}
export const setDoc = (ref: Ref, data: unknown, opts?: { merge?: boolean }) => write(ref, opts?.merge ? 'merge' : 'set', data);
export const updateDoc = (ref: Ref, data: unknown) => write(ref, 'update', data);
export const deleteDoc = (ref: Ref) => write(ref, 'delete');

export async function getDoc(ref: Ref) {
  const { rows } = await ref.who.client.query(
    'SELECT data, sv.can_get($3, coll, id, data) AS ok FROM sv.docs WHERE coll = $1 AND id = $2', [ref.coll, ref.id, ref.who.uid]);
  // The app gets NULL here; the rules tests expect an error.
  if (!ref.who.admin && !rows[0]?.ok) throw denied();
  return { exists: () => rows.length > 0, data: () => rows[0]?.data };
}

/**
 * The app only ever receives a person's own documents. Here a query is "refused"
 * if something matches and at least one match is withheld.
 */
export async function getDocs(q: Query) {
  const { rows } = await q.who.client.query(
    'SELECT id, data, coalesce($2 = ANY (sv.readers(coll, id, data)), false) AS ok FROM sv.docs WHERE coll = $1', [q.coll, q.who.uid]);
  const hits = rows.filter(r => q.filters.every(({ field, op, value }) =>
    op === '==' ? r.data[field] === value : Array.isArray(r.data[field]) && r.data[field].includes(value)));
  if (!q.who.admin && hits.some(r => !r.ok)) throw denied();
  return { size: hits.length, docs: hits.map(r => ({ id: r.id, data: () => r.data })) };
}

export async function assertSucceeds<T>(p: Promise<T>): Promise<T> { return p; }
export async function assertFails(p: Promise<unknown>) {
  try { await p; } catch (error: any) {
    if (error.message === 'permission-denied') return error;
    throw new Error(`Expected permission-denied, got: ${error.message}`);
  }
  throw new Error('Expected this to be refused, but it succeeded.');
}

export type RulesTestEnvironment = Awaited<ReturnType<typeof initializeTestEnvironment>>;
export async function initializeTestEnvironment(_config?: unknown) {
  const client = new pg.Client(DB_URL);
  await client.connect();
  await client.query('BEGIN');
  // These tests use made-up uids, which auth.users cannot hold.
  await client.query(`
    CREATE TEMP TABLE people (uid TEXT PRIMARY KEY, email TEXT);
    CREATE OR REPLACE FUNCTION sv.auth_email(uid TEXT) RETURNS TEXT LANGUAGE sql STABLE AS
      $$ SELECT coalesce((SELECT p.email FROM pg_temp.people p WHERE p.uid = $1), '') $$;
    CREATE OR REPLACE FUNCTION sv.uid_by_email(addr TEXT) RETURNS TEXT LANGUAGE sql STABLE AS
      $$ SELECT p.uid FROM pg_temp.people p WHERE p.email = lower(addr) $$;
    SET LOCAL search_path = sv, public, extensions;`);

  const db = (uid: string | null, email = '', admin = false) => ({ database: () => ({ client, uid, email, admin }) as any });
  return {
    authenticatedContext: (uid: string, token?: { email?: string }) => {
      const email = token?.email?.toLowerCase() ?? '';
      if (email) void client.query('INSERT INTO people VALUES ($1, $2) ON CONFLICT (uid) DO UPDATE SET email = $2', [uid, email]);
      return db(uid, email);
    },
    unauthenticatedContext: () => db(null),
    withSecurityRulesDisabled: async (run: (ctx: any) => Promise<unknown>) => { await run(db(null, '', true)); },
    clearDatabase: async () => { await client.query('DELETE FROM sv.docs'); },
    cleanup: async () => { await client.query('ROLLBACK'); await client.end(); },
  };
}
