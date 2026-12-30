/**
 * The offline-first document store.
 *
 * Reads come from this device's copy. Writes go into a queue on this device,
 * show up at once, and are delivered in order when there is a connection.
 * One sync does both: deliver the queue, then fetch what changed since the
 * last sync. The server says only "something changed" (see watchServer in
 * SupabaseBackend); a lost message therefore costs nothing but time.
 *
 * All tabs share the copy and the queue. A lock lets one tab sync at a time.
 */
import type { QueryConstraint } from '../BackendInterface';
import type { LocalDb, Change } from './localDb';
import { applyOp, runQuery, type Doc, type Op } from './values';

export interface Server {
  apply(ops: Op[], batch: string): Promise<void>;
  pull(since: number): Promise<{ changes: Change[]; cursor: number; more: boolean; reset?: boolean }>;
  get(coll: string, id: string): Promise<Doc | null>;
}

/** The server understood the request and said no. Anything else is worth retrying. */
export class Refused extends Error {
  readonly code: string;
  constructor(code: string, message = code) { super(message); this.code = code; }
}

export class Unavailable extends Error {
  readonly code = 'unavailable';
  constructor() { super('The server cannot be reached: this device appears to be offline.'); }
}

const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
const within = <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<T>((_, no) => { timer = setTimeout(() => no(new Unavailable()), ms); })])
    .finally(() => clearTimeout(timer));
};

type Listener = { coll: string; run: () => void };
type News = { colls?: string[] | 'all'; settled?: { batch: string; error?: { code: string; message: string } }[]; synced?: boolean };

export class VaultStore {
  private readonly uid: string;
  private readonly db: LocalDb;
  private readonly server: Server;
  private readonly views = new Map<string, Promise<Map<string, Doc>>>();
  private readonly listeners = new Set<Listener>();
  private readonly waiting = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  private readonly tabs?: BroadcastChannel;
  private running?: Promise<void>;
  private next?: Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private closed = false;
  private everSynced: Promise<boolean>;

  constructor(uid: string, db: LocalDb, server: Server) {
    this.uid = uid;
    this.db = db;
    this.server = server;
    this.everSynced = db.position().then(p => p.complete);
    if (typeof BroadcastChannel !== 'undefined') {
      this.tabs = new BroadcastChannel(`seravault-docs-${uid}`);
      this.tabs.onmessage = e => this.heard(e.data);
    }
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  /** Documents as this person should see them: the last known copy plus undelivered changes. */
  private view(coll: string): Promise<Map<string, Doc>> {
    let view = this.views.get(coll);
    if (!view) {
      view = this.db.collection(coll).then(({ docs, queue }) => {
        const map = new Map(docs);
        for (const { ops, at } of queue) {
          for (const op of ops) {
            if (op.coll !== coll) continue;
            const doc = applyOp(map.get(op.id), op, at);
            if (doc) map.set(op.id, doc); else map.delete(op.id);
          }
        }
        return map;
      });
      this.views.set(coll, view);
      view.catch(() => this.views.delete(coll));
    }
    return view;
  }

  /** Up to date if the server answers in time; otherwise what this device has. */
  async query(coll: string, constraints: QueryConstraint[], fromServer = false): Promise<[string, Doc][]> {
    try {
      await this.freshen();
    } catch (error) {
      if (fromServer) throw error;
    }
    return runQuery(await this.view(coll), constraints);
  }

  /**
   * One document, or null if it does not exist. Never null merely because the
   * server could not be asked: "no profile" would send people to create new
   * keys, so that throws instead.
   */
  async get(coll: string, id: string): Promise<Doc | null> {
    let reached = true;
    await this.freshen().catch(() => { reached = false; });
    const mine = (await this.view(coll)).get(id);
    if (mine) return mine;
    if (!reached) throw new Unavailable();
    // Deleted here but not yet on the server.
    if ((await this.db.queue()).some(q => q.ops.some(o => o.coll === coll && o.id === id))) return null;
    // Some documents can be opened by id without being ours, such as an invitation.
    return within(this.server.get(coll, id), 10_000);
  }

  /** The server's own copy, after delivering anything still queued. */
  async getFromServer(coll: string, id: string): Promise<Doc | null> {
    await this.flush();
    return within(this.server.get(coll, id), 10_000);
  }

  watch(coll: string, constraints: QueryConstraint[], callback: (rows: [string, Doc][]) => void): () => void {
    return this.listen(coll, async ready => {
      const rows = runQuery(await this.view(coll), constraints);
      // Before the first sync, wait for it rather than flash an empty vault.
      return rows.length || ready || !online() ? rows : undefined;
    }, callback);
  }

  watchDoc(coll: string, id: string, callback: (doc: Doc | null) => void): () => void {
    let foreign: Doc | null = null;
    let asked = false;
    return this.listen(coll, async ready => {
      const doc = (await this.view(coll)).get(id);
      if (doc) return doc;
      if (!ready) return undefined; // unknown is not the same as missing
      if (!asked && online()) {
        asked = true;
        foreign = await within(this.server.get(coll, id), 10_000).catch(() => null);
      }
      return foreign;
    }, callback);
  }

  private listen<T>(coll: string, read: (ready: boolean) => Promise<T | undefined>, callback: (v: T) => void): () => void {
    let last: string | undefined;
    let stopped = false;
    let turn = 0;
    const run = async () => {
      const mine = ++turn;
      try {
        const value = await read(await this.everSynced);
        if (stopped || mine !== turn || value === undefined) return;
        const text = JSON.stringify(value);
        if (text === last) return;
        last = text;
        callback(value);
      } catch (error) {
        if (!this.closed) console.warn(`Could not read ${coll}:`, error);
      }
    };
    const listener = { coll, run };
    this.listeners.add(listener);
    void run();
    return () => { stopped = true; this.listeners.delete(listener); };
  }

  // ── Writing ───────────────────────────────────────────────────────────────

  /**
   * Save changes, all of them or none. Resolves when the server has them, or
   * once they are safely queued if it cannot be reached. Rejects if refused,
   * and then the change disappears from this device too.
   */
  async write(ops: Op[]): Promise<void> {
    if (!ops.length) return;
    if (this.closed) throw new Refused('unauthenticated');
    const batch = crypto.randomUUID();
    const answered = new Promise<void>((resolve, reject) => this.waiting.set(batch, { resolve, reject }));
    answered.catch(() => {}); // may be refused long after the caller stopped waiting
    await this.db.enqueue({ batch, at: new Date().toISOString(), ops });
    this.tell({ colls: [...new Set(ops.map(o => o.coll))] });
    void this.sync().catch(() => {});
    if (!online()) return;
    await Promise.race([answered, new Promise<void>(done => setTimeout(done, 8000))]);
  }

  /** Changes not yet delivered. */
  async pending(): Promise<number> { return (await this.db.queue()).length; }

  /** Deliver everything now, or throw. */
  async flush(): Promise<void> {
    await this.freshen();
    if (await this.pending()) throw new Unavailable();
  }

  // ── Syncing ───────────────────────────────────────────────────────────────

  private freshen(): Promise<void> {
    if (!online()) return Promise.reject(new Unavailable());
    return within(this.sync(), 10_000);
  }

  /**
   * A sync that starts after this call. One already under way may have asked
   * the server too early, so callers share the one after it.
   */
  sync(): Promise<void> {
    if (this.closed) return Promise.reject(new Unavailable());
    if (!this.running) return this.start();
    this.next ??= this.running.catch(() => {}).then(() => { this.next = undefined; return this.start(); });
    return this.next;
  }

  private start(): Promise<void> {
    if (this.closed) return Promise.reject(new Unavailable());
    clearTimeout(this.retry);
    const locked = typeof navigator !== 'undefined' && navigator.locks
      ? navigator.locks.request(`seravault-sync-${this.uid}`, () => this.exchange())
      : this.exchange();
    const run: Promise<void> = Promise.resolve(locked).then(
      () => { this.failures = 0; },
      error => {
        if (!this.closed) {
          // 2 s, 4 s, 8 s ... up to a minute.
          this.retry = setTimeout(() => void this.sync().catch(() => {}), Math.min(60_000, 2000 * 2 ** this.failures++));
        }
        throw error;
      },
    ).finally(() => { this.running = undefined; });
    this.running = run;
    run.catch(() => {});
    return run;
  }

  private async exchange(): Promise<void> {
    const delivered: string[] = [];
    for (const item of await this.db.queue()) {
      if (this.closed) return;
      try {
        await this.server.apply(item.ops, item.batch);
        delivered.push(item.batch);
        this.tell({ settled: [{ batch: item.batch }] });
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        console.warn('The server refused a change:', error.code, item.ops.map(o => `${o.op} ${o.coll}`));
        await this.db.drop(item.batch);
        this.tell({
          colls: [...new Set(item.ops.map(o => o.coll))],
          settled: [{ batch: item.batch, error: { code: error.code, message: error.message } }],
        });
      }
    }
    // Delivered changes stay on top of the old copy until the new one arrives,
    // so nothing flickers back.
    for (let more = true; more && !this.closed;) {
      const { cursor, complete } = await this.db.position();
      const page = await this.server.pull(cursor);
      if (this.closed) return;
      more = page.more;
      await this.db.receive({
        changes: page.changes, cursor: page.cursor, reset: page.reset,
        complete: (complete && !page.reset) || !more, delivered: more ? [] : delivered,
      });
      const colls = page.reset ? 'all' : [...new Set(page.changes.map(c => c.coll))];
      if (colls.length || (!more && !complete)) this.tell({ colls, synced: !more });
    }
  }

  private tell(news: News) { this.tabs?.postMessage(news); this.heard(news); }

  private heard({ colls = [], settled = [], synced }: News) {
    if (this.closed) return;
    for (const { batch, error } of settled) {
      const w = this.waiting.get(batch);
      this.waiting.delete(batch);
      if (error) w?.reject(new Refused(error.code, error.message)); else w?.resolve();
    }
    const first = synced && this.everSynced;
    if (synced) this.everSynced = Promise.resolve(true);
    if (colls === 'all') this.views.clear(); else colls.forEach(c => this.views.delete(c));
    // Listeners that were waiting for the first sync care whatever changed.
    void Promise.resolve(first).then(before => {
      for (const l of [...this.listeners]) {
        if (colls === 'all' || colls.includes(l.coll) || before === false) l.run();
      }
    });
  }

  /** Stop. The copy stays on this device for next time, unless `forget`. */
  async close(forget = false): Promise<void> {
    this.closed = true;
    clearTimeout(this.retry);
    this.listeners.clear();
    this.tabs?.close();
    if (forget) await this.db.destroy(); else this.db.close();
  }
}
