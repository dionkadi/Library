import { localDb } from './db';

const DEFAULT_QUOTA_BYTES = 500 * 1024 * 1024;
const CACHE_API_NAME = 'personal-library-books-v1';

function cacheKeyUrl(bookId: string, format: 'epub' | 'pdf'): string {
  return `https://local-book-cache.internal/${encodeURIComponent(bookId)}.${format}`;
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
      return await root.getDirectoryHandle('books', { create: true });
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
