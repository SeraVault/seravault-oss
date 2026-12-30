/**
 * What a device keeps: the documents its person can see, as last received, and
 * the changes it has not yet delivered. File names, contents and keys in here
 * are encrypted, as they are on the server.
 */
import Dexie, { type Table } from 'dexie';
import type { Doc, Op } from './values';

export interface Queued { seq?: number; batch: string; at: string; ops: Op[] }
export interface Change { coll: string; id: string; data: Doc | null }
export interface Received { changes: Change[]; cursor: number; complete: boolean; delivered: string[]; reset?: boolean }

export interface LocalDb {
  collection(coll: string): Promise<{ docs: [string, Doc][]; queue: Queued[] }>;
  queue(): Promise<Queued[]>;
  enqueue(item: Queued): Promise<void>;
  drop(batch: string): Promise<void>;
  position(): Promise<{ cursor: number; complete: boolean }>;
  /** All or nothing: a crash can never leave the cursor ahead of the documents. */
  receive(r: Received): Promise<void>;
  close(): void;
  destroy(): Promise<void>;
}

const START = { cursor: 0, complete: false };

class IndexedDbLocal extends Dexie implements LocalDb {
  private docs!: Table<{ coll: string; id: string; data: Doc }, [string, string]>;
  private outbox!: Table<Queued, number>;
  private meta!: Table<{ key: string; cursor: number; complete: boolean }, string>;

  constructor(uid: string) {
    super(`seravault-docs-${uid}`);
    this.version(1).stores({ docs: '[coll+id], coll', outbox: '++seq, batch', meta: 'key' });
  }
  collection(coll: string) {
    return this.transaction('r', this.docs, this.outbox, async () => ({
      docs: (await this.docs.where('coll').equals(coll).toArray()).map(d => [d.id, d.data] as [string, Doc]),
      queue: await this.outbox.orderBy('seq').toArray(),
    }));
  }
  queue() { return this.outbox.orderBy('seq').toArray(); }
  async enqueue(item: Queued) { await this.outbox.add(item); }
  async drop(batch: string) { await this.outbox.where('batch').equals(batch).delete(); }
  async position() { return (await this.meta.get('sync')) ?? START; }
  receive({ changes, cursor, complete, delivered, reset }: Received) {
    return this.transaction('rw', this.docs, this.outbox, this.meta, async () => {
      if (reset) await this.docs.clear();
      await this.docs.bulkPut(changes.filter(c => c.data) as { coll: string; id: string; data: Doc }[]);
      await this.docs.bulkDelete(changes.filter(c => !c.data).map(c => [c.coll, c.id] as [string, string]));
      await this.meta.put({ key: 'sync', cursor, complete });
      if (delivered.length) await this.outbox.where('batch').anyOf(delivered).delete();
    });
  }
  async destroy() { this.close(); await Dexie.delete(this.name); }
}

/** Used when the browser has no usable IndexedDB (some private windows). */
export class MemoryLocal implements LocalDb {
  private docs = new Map<string, Map<string, Doc>>();
  private outbox: Queued[] = [];
  private sync = { ...START };
  async collection(coll: string) { return { docs: [...(this.docs.get(coll) ?? [])], queue: [...this.outbox] }; }
  async queue() { return [...this.outbox]; }
  async enqueue(item: Queued) { this.outbox.push(item); }
  async drop(batch: string) { this.outbox = this.outbox.filter(q => q.batch !== batch); }
  async position() { return this.sync; }
  async receive({ changes, cursor, complete, delivered, reset }: Received) {
    if (reset) this.docs.clear();
    for (const { coll, id, data } of changes) {
      if (!this.docs.has(coll)) this.docs.set(coll, new Map());
      if (data) this.docs.get(coll)!.set(id, data); else this.docs.get(coll)!.delete(id);
    }
    this.sync = { cursor, complete };
    this.outbox = this.outbox.filter(q => !delivered.includes(q.batch));
  }
  close() {}
  async destroy() { this.docs.clear(); this.outbox = []; this.sync = { ...START }; }
}

export async function openLocalDb(uid: string): Promise<LocalDb> {
  const db = new IndexedDbLocal(uid);
  try {
    // Some WebViews never answer an IndexedDB open request.
    await Promise.race([db.open(), new Promise((_, no) => setTimeout(() => no(new Error('IndexedDB did not open')), 5000))]);
    return db;
  } catch (error) {
    console.warn('Offline storage is unavailable; keeping data in memory only.', error);
    return new MemoryLocal();
  }
}
