import { localDb } from './db';

const DEFAULT_QUOTA_BYTES = 500 * 1024 * 1024;

export class OpfsBookCache {
  constructor(private readonly maxBytes = DEFAULT_QUOTA_BYTES) {}

  async requestPersistentStorage(): Promise<boolean> {
    if (navigator.storage?.persist) {
      return navigator.storage.persist();
    }
    return false;
  }

  private async booksDir(): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle('books', { create: true });
  }

  async get(bookId: string, format: 'epub' | 'pdf'): Promise<File | null> {
    try {
      const dir = await this.booksDir();
      const handle = await dir.getFileHandle(`${bookId}.${format}`);
      await localDb.cachedFiles.update(bookId, { lastAccessedAt: Date.now() });
      return await handle.getFile();
    } catch {
      return null;
    }
  }

  async put(bookId: string, format: 'epub' | 'pdf', blob: Blob, pinned = false): Promise<void> {
    await this.requestPersistentStorage();
    const dir = await this.booksDir();
    const handle = await dir.getFileHandle(`${bookId}.${format}`, { create: true });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();

    await localDb.cachedFiles.put({
      bookId,
      format,
      sizeBytes: blob.size,
      pinned,
      lastAccessedAt: Date.now(),
    });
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
    for (const item of all) {
      if (total <= this.maxBytes) break;
      if (item.pinned) continue;
      await dir.removeEntry(`${item.bookId}.${item.format}`).catch(() => {});
      await localDb.cachedFiles.delete(item.bookId);
      total -= item.sizeBytes;
    }
  }
}

export const opfsCache = new OpfsBookCache();
