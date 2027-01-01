import { localDb } from './db';

export const DEFAULT_QUOTA_BYTES = 500 * 1024 * 1024;
export const CACHE_API_NAME = 'personal-library-books-v1';
export const OPFS_BOOKS_DIR = 'books';

export function cacheKeyUrl(bookId: string, format: 'epub' | 'pdf'): string {
  return `https://local-book-cache.internal/${encodeURIComponent(bookId)}.${format}`;
}

function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: string }).name === 'NotFoundError'
  );
}

export class OpfsBookCache {
  constructor(private readonly maxBytes = DEFAULT_QUOTA_BYTES) {}

  async requestPersistentStorage(): Promise<boolean> {
    try {
      if (navigator.storage?.persist) {
        return await navigator.storage.persist();
      }
    } catch {
      // iOS Safari private mode / WebViews may reject persist()
    }
    return false;
  }

  private async booksDir(): Promise<FileSystemDirectoryHandle | null> {
    try {
      if (!navigator.storage?.getDirectory) return null;
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle(OPFS_BOOKS_DIR, { create: true });
    } catch {
      return null;
    }
  }

  async get(bookId: string, format: 'epub' | 'pdf'): Promise<File | null> {
    // 1. Try OPFS first
    try {
      const dir = await this.booksDir();
      if (dir) {
        const handle = await dir.getFileHandle(`${bookId}.${format}`);
        await localDb.cachedFiles.update(bookId, { lastAccessedAt: Date.now() }).catch(() => {});
        return await handle.getFile();
      }
    } catch {
      // miss in OPFS; try Cache API fallback below
    }

    // 2. Fallback to Cache API (broadly supported on iOS Safari / mobile WebViews)
    try {
      if (typeof caches !== 'undefined') {
        const cache = await caches.open(CACHE_API_NAME);
        const res = await cache.match(cacheKeyUrl(bookId, format));
        if (res) {
          const blob = await res.blob();
          await localDb.cachedFiles.update(bookId, { lastAccessedAt: Date.now() }).catch(() => {});
          const mime = format === 'pdf' ? 'application/pdf' : 'application/epub+zip';
          return new File([blob], `${bookId}.${format}`, { type: mime });
        }
      }
    } catch {
      // ignore Cache API errors
    }
    return null;
  }

  async put(bookId: string, format: 'epub' | 'pdf', blob: Blob, pinned = false): Promise<void> {
    await this.requestPersistentStorage();
    let stored = false;

    // 1. Prefer OPFS when createWritable is available
    try {
      const dir = await this.booksDir();
      if (dir) {
        const handle = await dir.getFileHandle(`${bookId}.${format}`, { create: true });
        if (typeof handle.createWritable === 'function') {
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          stored = true;
        }
      }
    } catch {
      stored = false;
    }

    // 2. Fallback to Cache API on iOS Safari < 17.2 / WebViews without createWritable
    if (!stored && typeof caches !== 'undefined') {
      try {
        const cache = await caches.open(CACHE_API_NAME);
        const mime = format === 'pdf' ? 'application/pdf' : 'application/epub+zip';
        await cache.put(
          cacheKeyUrl(bookId, format),
          new Response(blob, { headers: { 'Content-Type': mime } }),
        );
        stored = true;
      } catch {
        stored = false;
      }
    }

    if (!stored) return;

    await localDb.cachedFiles
      .put({
        bookId,
        format,
        sizeBytes: blob.size,
        pinned,
        lastAccessedAt: Date.now(),
      })
      .catch(() => {});
    await this.evictIfNeeded();
  }

  async setPinned(bookId: string, pinned: boolean): Promise<void> {
    await localDb.cachedFiles.update(bookId, { pinned });
  }

  /**
   * Remove a single cached book from OPFS and the Cache API fallback, then
   * delete its Dexie metadata only after storage deletion succeeded.
   */
  async remove(bookId: string, format: 'epub' | 'pdf'): Promise<void> {
    let storageError: unknown = null;

    if (navigator.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        try {
          const dir = await root.getDirectoryHandle(OPFS_BOOKS_DIR);
          await dir.removeEntry(`${bookId}.${format}`);
        } catch (err) {
          // Missing directory/file means the OPFS copy is already gone.
          if (!isNotFoundError(err)) storageError = err;
        }
      } catch (err) {
        storageError = storageError ?? err;
      }
    }

    if (typeof caches !== 'undefined') {
      try {
        const cache = await caches.open(CACHE_API_NAME);
        await cache.delete(cacheKeyUrl(bookId, format));
      } catch (err) {
        storageError = storageError ?? err;
      }
    }

    if (storageError) throw storageError;
    await localDb.cachedFiles.delete(bookId);
  }

  /** Wipe every book file from OPFS and the Cache API fallback (best effort). */
  async clearAll(): Promise<void> {
    try {
      if (navigator.storage?.getDirectory) {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(OPFS_BOOKS_DIR, { recursive: true }).catch(() => {});
      }
    } catch {
      // OPFS unavailable; nothing to remove
    }

    try {
      if (typeof caches !== 'undefined') {
        await caches.delete(CACHE_API_NAME).catch(() => {});
      }
    } catch {
      // Cache API unavailable; nothing to remove
    }
  }

  async evictIfNeeded(): Promise<void> {
    const all = await localDb.cachedFiles.orderBy('lastAccessedAt').toArray();
    let total = all.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (total <= this.maxBytes) return;

    const dir = await this.booksDir();
    const cache = typeof caches !== 'undefined' ? await caches.open(CACHE_API_NAME).catch(() => null) : null;
    for (const item of all) {
      if (total <= this.maxBytes) break;
      if (item.pinned) continue;
      if (dir) {
        await dir.removeEntry(`${item.bookId}.${item.format}`).catch(() => {});
      }
      if (cache) {
        await cache.delete(cacheKeyUrl(item.bookId, item.format)).catch(() => {});
      }
      await localDb.cachedFiles.delete(item.bookId);
      total -= item.sizeBytes;
    }
  }
}

export const opfsCache = new OpfsBookCache();

/**
 * Full offline cache wipe used on logout / account switch:
 * clears OPFS books, Cache API entries, and Dexie cachedFiles metadata.
 */
export async function clearOfflineCache(): Promise<void> {
  await opfsCache.clearAll();
  await localDb.cachedFiles.clear();
}
