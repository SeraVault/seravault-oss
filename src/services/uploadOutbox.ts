// Pending-upload outbox: persists encrypted file blobs that couldn't be uploaded
// to Storage (because the app was offline or the upload failed) so they can be
// replayed automatically when connectivity returns.
//
// Database document writes queue and sync natively (persistent local cache is
// enabled), so ONLY the Storage blob upload needs this outbox. The file's
// Database doc is created normally and points at the storagePath; the blob is
// filled in on replay.

const DB_NAME = 'seravault-upload-outbox';
const DB_VERSION = 1;
const STORE = 'pending-uploads';

export interface PendingUpload {
  id: string;          // keyPath — the storagePath (unique per upload, known
                       // before the database fileId exists)
  storagePath: string;
  fileId?: string;     // optional: set when known, for UI correlation
  blob: Blob;          // encrypted content
  mimeType: string;
  queuedAt: number;
  attempts: number;
}

class UploadOutbox {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private getDB(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
      req.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('queuedAt', 'queuedAt', { unique: false });
        }
      };
    });
    return this.dbPromise;
  }

  async enqueue(entry: Omit<PendingUpload, 'id' | 'queuedAt' | 'attempts'>): Promise<void> {
    const db = await this.getDB();
    const record: PendingUpload = {
      id: entry.storagePath,
      queuedAt: Date.now(),
      attempts: 0,
      ...entry,
    };
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE], 'readwrite');
      tx.objectStore(STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async getAll(): Promise<PendingUpload[]> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE], 'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => resolve((req.result as PendingUpload[]).sort((a, b) => a.queuedAt - b.queuedAt));
      req.onerror = () => reject(req.error);
    });
  }

  async count(): Promise<number> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE], 'readonly');
      const req = tx.objectStore(STORE).count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async remove(id: string): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE], 'readwrite');
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async recordAttempt(id: string): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE], 'readwrite');
      const store = tx.objectStore(STORE);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const rec = getReq.result as PendingUpload | undefined;
        if (rec) {
          rec.attempts += 1;
          store.put(rec);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async hasStoragePath(storagePath: string): Promise<boolean> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE], 'readonly');
      const req = tx.objectStore(STORE).getKey(storagePath);
      req.onsuccess = () => resolve(req.result !== undefined);
      req.onerror = () => reject(req.error);
    });
  }
}

export const uploadOutbox = new UploadOutbox();
