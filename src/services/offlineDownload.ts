import type { FileData } from '../files';
import { offlineFileCache } from './offlineFileCache';

export interface OfflineDownloadProgress {
  isDownloading: boolean;
  total: number;
  processed: number;
  cached: number;   // newly downloaded + cached this run
  skipped: number;  // already cached / not applicable
  failed: number;
  currentName?: string;
}

type ProgressListener = (p: OfflineDownloadProgress) => void;

/**
 * Downloads all accessible files' encrypted blobs into the offline cache so they
 * can be viewed while offline. Only the ENCRYPTED content is cached — decryption
 * still happens at view time with the user's key, so no plaintext is persisted.
 *
 * Chats and files without a storagePath are skipped (chats have no blob; their
 * messages are handled separately). Already-cached files are skipped so re-runs
 * are cheap and incremental.
 */
class OfflineDownloadService {
  private listeners = new Set<ProgressListener>();
  private cancelRequested = false;
  private inFlight = false;
  private progress: OfflineDownloadProgress = {
    isDownloading: false,
    total: 0,
    processed: 0,
    cached: 0,
    skipped: 0,
    failed: 0,
  };

  getProgress(): OfflineDownloadProgress {
    return { ...this.progress };
  }

  addProgressListener(listener: ProgressListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(update: Partial<OfflineDownloadProgress>) {
    this.progress = { ...this.progress, ...update };
    const snapshot = this.getProgress();
    this.listeners.forEach((l) => l(snapshot));
  }

  cancel() {
    if (this.inFlight) this.cancelRequested = true;
  }

  /**
   * @param files All files the user has access to (raw FileData with storagePath
   *   and encryptedKeys). Names are only used for progress display.
   * @param userId Current user id (to confirm the user has a key for the file).
   */
  async downloadAll(files: FileData[], userId: string): Promise<OfflineDownloadProgress> {
    if (this.inFlight) return this.getProgress();
    this.inFlight = true;
    this.cancelRequested = false;

    // Only real files with a storage blob and a key for this user.
    const targets = files.filter((f) => {
      const isChat = (f as any).fileType === 'chat';
      return !isChat && !!f.id && !!f.storagePath && !!f.encryptedKeys?.[userId];
    });

    this.notify({
      isDownloading: true,
      total: targets.length,
      processed: 0,
      cached: 0,
      skipped: 0,
      failed: 0,
      currentName: undefined,
    });

    // Import the storage getter once.
    const { getFile } = await import('../storage');

    for (const file of targets) {
      if (this.cancelRequested) break;

      const displayName = typeof file.name === 'string' ? file.name : undefined;
      this.notify({ currentName: displayName });

      try {
        // Skip if we already have it cached (incremental re-runs).
        const already = await offlineFileCache.isCached(file.id!);
        if (already) {
          this.notify({
            processed: this.progress.processed + 1,
            skipped: this.progress.skipped + 1,
          });
          continue;
        }

        const encryptedContent = await getFile(file.storagePath!);
        await offlineFileCache.cacheFile(
          file.id!,
          encryptedContent,
          file.storagePath!,
          'application/octet-stream'
        );
        // Mark explicitly available-offline so eviction preserves it.
        try {
          await offlineFileCache.markAvailableOffline(file.id!, true);
        } catch {
          /* non-fatal: mark is best-effort */
        }

        this.notify({
          processed: this.progress.processed + 1,
          cached: this.progress.cached + 1,
        });
      } catch (error) {
        console.warn(`Failed to cache file ${file.id} for offline:`, error);
        this.notify({
          processed: this.progress.processed + 1,
          failed: this.progress.failed + 1,
        });
      }
    }

    this.notify({ isDownloading: false, currentName: undefined });
    this.inFlight = false;
    return this.getProgress();
  }
}

export const offlineDownloadService = new OfflineDownloadService();
