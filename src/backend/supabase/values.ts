/**
 * Values the app stores, and how they travel to Postgres.
 *
 * Documents are JSON. What JSON cannot hold is wrapped in a one-key object, and
 * the server understands the same forms (sv.resolve in
 * supabase/migrations/20261229000000_vault_documents.sql):
 *   {"$ts": iso}  a time            {"$now": true}    the server's time
 *   {"$inc": n}   add to a number   {"$delete": true} remove the field
 *   {"$union": []}, {"$remove": []}  add to / take from a list
 */
import type { QueryConstraint } from '../BackendInterface';

export type Json = any;
export type Doc = Record<string, Json>;
export type Op =
  | { op: 'set' | 'merge' | 'update'; coll: string; id: string; data: Doc }
  | { op: 'delete'; coll: string; id: string };

/** A server time, with the methods the app uses. */
export class Timestamp {
  readonly seconds: number;
  readonly nanoseconds: number;
  constructor(seconds: number, nanoseconds: number) {
    this.seconds = seconds;
    this.nanoseconds = nanoseconds;
  }
  static fromIso(iso: string): Timestamp {
    const fraction = /\.(\d+)/.exec(iso)?.[1] ?? '';
    return new Timestamp(Math.floor(Date.parse(iso) / 1000), Number(fraction.padEnd(9, '0').slice(0, 9)));
  }
  toMillis(): number { return this.seconds * 1000 + Math.floor(this.nanoseconds / 1e6); }
  toDate(): Date { return new Date(this.toMillis()); }
  toIso(): string {
    return `${new Date(this.seconds * 1000).toISOString().slice(0, 19)}.${String(this.nanoseconds).padStart(9, '0')}Z`;
  }
}

/** A change to a field rather than a value for it. */
export class FieldChange {
  readonly json: Doc;
  constructor(json: Doc) { this.json = json; }
}

const isPlain = (v: unknown): v is Doc => !!v && typeof v === 'object' && !Array.isArray(v);

export function encode(v: unknown): Json {
  if (v instanceof FieldChange) {
    return Object.fromEntries(Object.entries(v.json).map(([k, x]) => [k, Array.isArray(x) ? x.map(encode) : x]));
  }
  if (v instanceof Timestamp) return { $ts: v.toIso() };
  if (v instanceof Date) return { $ts: v.toISOString() };
  if (Array.isArray(v)) return v.map(encode);
  if (isPlain(v)) {
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, encode(x)]));
  }
  return v;
}

/** Always builds new objects, so callers can change what they get. */
export function decode(v: Json): Json {
  if (Array.isArray(v)) return v.map(decode);
  if (!isPlain(v)) return v;
  if (typeof v.$ts === 'string') return Timestamp.fromIso(v.$ts);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
}

// ── Applying a change on this device, exactly as the server will ────────────

const same = (a: Json, b: Json): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  }
  if (!isPlain(a) || !isPlain(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => k in b && same(a[k], b[k]));
};

function resolve(old: Json, val: Json, deep: boolean, now: string): Json {
  if (!isPlain(val)) return val;
  const keys = Object.keys(val);
  if (keys.length === 1) {
    const list = Array.isArray(old) ? old : [];
    switch (keys[0]) {
      case '$ts': return val;
      case '$now': return { $ts: now };
      case '$delete': return undefined;
      case '$inc': return (typeof old === 'number' ? old : 0) + val.$inc;
      case '$union': return val.$union.reduce((r: Json[], x: Json) => r.some(y => same(x, y)) ? r : [...r, x], list);
      case '$remove': return list.filter((x: Json) => !val.$remove.some((y: Json) => same(x, y)));
    }
  }
  const base: Doc = deep && keys.length && isPlain(old) && !('$ts' in old) ? { ...old } : {};
  for (const k of keys) {
    const next = resolve(base[k], val[k], deep, now);
    if (next === undefined) delete base[k]; else base[k] = next;
  }
  return base;
}

function setPath(old: Json, [key, ...rest]: string[], val: Json, now: string): Doc {
  const out: Doc = isPlain(old) ? { ...old } : {};
  const next = rest.length ? setPath(out[key], rest, val, now) : resolve(out[key], val, false, now);
  if (next === undefined) delete out[key]; else out[key] = next;
  return out;
}

/** The document after `op`; undefined when there is none. `now` stands in for the server's time. */
export function applyOp(old: Doc | undefined, op: Op, now: string): Doc | undefined {
  switch (op.op) {
    case 'delete': return undefined;
    case 'set': return resolve({}, op.data, false, now);
    case 'merge': return Object.keys(op.data).length ? resolve(old ?? {}, op.data, true, now) : old ?? {};
    case 'update':
      return old && Object.entries(op.data).reduce((d, [path, v]) => setPath(d, path.split('.'), v, now), old);
  }
}

// ── Queries ─────────────────────────────────────────────────────────────────

const field = (d: Doc, path = ''): Json => path.split('.').reduce<Json>((v, k) => (isPlain(v) ? v[k] : undefined), d);

const rank = (v: Json) =>
  v === null ? 0 : typeof v === 'boolean' ? 1 : typeof v === 'number' ? 2 : isPlain(v) && '$ts' in v ? 3 : typeof v === 'string' ? 4 : 5;

function compare(a: Json, b: Json): number {
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (rank(a) === 3) {
    const [x, y] = [Timestamp.fromIso(a.$ts), Timestamp.fromIso(b.$ts)];
    return x.seconds - y.seconds || x.nanoseconds - y.nanoseconds;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function matches(v: Json, op: QueryConstraint['operator'], want: Json): boolean {
  if (v === undefined) return false; // a missing field matches nothing, not even null
  const comparable = rank(v) === rank(want);
  switch (op) {
    case '==': return same(v, want);
    case '!=': return v !== null && !same(v, want);
    case '<': return comparable && compare(v, want) < 0;
    case '<=': return comparable && compare(v, want) <= 0;
    case '>': return comparable && compare(v, want) > 0;
    case '>=': return comparable && compare(v, want) >= 0;
    case 'in': return want.some((x: Json) => same(v, x));
    case 'not-in': return v !== null && !want.some((x: Json) => same(v, x));
    case 'array-contains': return Array.isArray(v) && v.some(x => same(x, want));
    case 'array-contains-any': return Array.isArray(v) && v.some(x => want.some((y: Json) => same(x, y)));
    default: return false;
  }
}

export function runQuery(docs: Iterable<[string, Doc]>, constraints: QueryConstraint[]): [string, Doc][] {
  const wheres = constraints.filter(c => c.type === 'where').map(c => ({ ...c, value: encode(c.value) }));
  const orders = constraints.filter(c => c.type === 'orderBy');
  const after = constraints.find(c => c.type === 'startAfter')?.startAfter?.createdAt;
  const limit = constraints.find(c => c.type === 'limit')?.limitValue;

  let rows = [...docs].filter(([, d]) =>
    wheres.every(w => matches(field(d, w.field), w.operator, w.value)) &&
    orders.every(o => field(d, o.field) !== undefined));
  rows.sort(([aId, a], [bId, b]) => {
    for (const o of orders) {
      const c = compare(field(a, o.field), field(b, o.field));
      if (c) return o.direction === 'desc' ? -c : c;
    }
    return aId < bId ? -1 : 1;
  });
  if (after !== undefined && orders.length) {
    const sign = orders[0].direction === 'desc' ? -1 : 1;
    rows = rows.filter(([, d]) => sign * compare(field(d, orders[0].field), encode(after)) > 0);
  }
  return limit ? rows.slice(0, limit) : rows;
}
