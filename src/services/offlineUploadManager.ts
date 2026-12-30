// Orchestrates resilient file-blob uploads:
//   • uploadOrQueue: try to upload the encrypted blob now; if the app is offline
//     or the upload fails, persist it to the outbox so the file still "exists"
//     locally and can be replayed later. The caller's database doc write then
//     proceeds normally (it syncs natively via persistent local cache).
//   • flush: replay all queued uploads — called on reconnect and on app load.
//
// Only Storage blob uploads need this; database writes queue/sync on their own.

import { uploadOutbox } from './uploadOutbox';

export interface SyncStatus {
  pending: number;      // uploads still queued
  syncing: boolean;     // a flush is in progress
  lastError?: string;
}

type StatusListener = (s: SyncStatus) => void;

class OfflineUploadManager {
  private listeners = new Set<StatusListener>();
  private status: SyncStatus = { pending: 0, syncing: false };
  private flushing = false;
  private started = false;

  getStatus(): SyncStatus {
    return { ...this.status };
  }

  addStatusListener(listener: StatusListener): () => void {
    this.listeners.add(listener);
    // Emit current status immediately so late subscribers are in sync.
    listener(this.getStatus());
    return () => this.listeners.delete(listener);
  }

  private async emit(partial?: Partial<SyncStatus>) {
    if (partial) this.status = { ...this.status, ...partial };
    // Always refresh the pending count from the source of truth.
    try {
      this.status.pending = await uploadOutbox.count();
    } catch { /* keep last known */ }
    const snapshot = this.getStatus();
    this.listeners.forEach((l) => l(snapshot));
  }

  /**
   * Install the reconnect + app-load sync triggers. Idempotent.
   */
  start() {
    if (this.started || typeof window === 'undefined') return;
    this.started = true;
    window.addEventListener('online', () => { void this.flush(); });
    // Attempt an initial flush shortly after load (covers uploads queued in a
    // previous session, and the case where we're already online).
    if (navigator.onLine) {
      void this.flush();
    } else {
      void this.emit();
    }
  }

  /**
   * Upload the encrypted blob now, or queue it for later if offline/failed.
   * Returns true if uploaded immediately, false if queued.
   */
  async uploadOrQueue(
    storagePath: string,
    encryptedContent: Uint8Array | ArrayBuffer | Blob,
    opts: { fileId?: string; mimeType?: string } = {}
  ): Promise<boolean> {
    const mimeType = opts.mimeType || 'application/octet-stream';
    const blob = encryptedContent instanceof Blob
      ? encryptedContent
      : new Blob([encryptedContent], { type: mimeType });

    // Offline → queue straight away without attempting a doomed network call.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await uploadOutbox.enqueue({ storagePath, fileId: opts.fileId, blob, mimeType });
      await this.emit();
      return false;
    }

    try {
      const { uploadFileData } = await import('../storage');
      await uploadFileData(storagePath, await blob.arrayBuffer());
      return true;
    } catch (error) {
      // Network hiccup / transient failure → queue for replay.
      console.warn(`Upload failed for ${storagePath}; queuing for later sync:`, error);
      await uploadOutbox.enqueue({ storagePath, fileId: opts.fileId, blob, mimeType });
      await this.emit({ lastError: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  /**
   * Replay all queued uploads. Safe to call repeatedly; no-ops if already
   * flushing or offline.
   */
  async flush(): Promise<void> {
    if (this.flushing) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await this.emit();
      return;
    }
    this.flushing = true;
    await this.emit({ syncing: true, lastError: undefined });

    try {
      const pending = await uploadOutbox.getAll();
      const { uploadFileData } = await import('../storage');

      for (const item of pending) {
        // Bail out if we went offline mid-flush.
        if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
        try {
          await uploadFileData(item.storagePath, await item.blob.arrayBuffer());
          await uploadOutbox.remove(item.id);
          await this.emit(); // refresh pending count as each one clears
        } catch (error) {
          console.warn(`Replay upload failed for ${item.fileId}; will retry later:`, error);
          await uploadOutbox.recordAttempt(item.id);
          // Stop on the first failure — likely lost connectivity; retry next time.
          await this.emit({ lastError: error instanceof Error ? error.message : String(error) });
          break;
        }
      }
    } finally {
      this.flushing = false;
      await this.emit({ syncing: false });
    }
  }
}

export const offlineUploadManager = new OfflineUploadManager();
