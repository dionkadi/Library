import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { localDb, type CachedFileMeta } from '../../../sync/db';
import {
  CACHE_QUOTA_BYTES,
  cacheUsagePercent,
  clearUnpinnedCaches,
  selectUnpinnedCaches,
} from '../SettingsPage';

function makeCached(overrides: Partial<CachedFileMeta> = {}): CachedFileMeta {
  return {
    bookId: 'b1',
    format: 'epub',
    sizeBytes: 1024,
    pinned: false,
    lastAccessedAt: 1000,
    ...overrides,
  };
}

describe('SettingsPage offline cache helpers', () => {
  beforeEach(async () => {
    await localDb.delete();
    await localDb.open();
  });

  it('computes usage percentage against the 500 MB quota and clamps to 100', () => {
    expect(CACHE_QUOTA_BYTES).toBe(500 * 1024 * 1024);
    expect(cacheUsagePercent(0)).toBe(0);
    expect(cacheUsagePercent(CACHE_QUOTA_BYTES / 2)).toBe(50);
    expect(cacheUsagePercent(CACHE_QUOTA_BYTES * 2)).toBe(100);
  });

  it('selects only unpinned cache items', () => {
    const items = [
      makeCached({ bookId: 'pinned', pinned: true }),
      makeCached({ bookId: 'free-a', pinned: false }),
      makeCached({ bookId: 'free-b', pinned: false }),
    ];
    expect(selectUnpinnedCaches(items).map((i) => i.bookId)).toEqual(['free-a', 'free-b']);
  });

  it('clears unpinned cachedFiles metadata while keeping pinned books', async () => {
    const pinned = makeCached({ bookId: 'keep-me', pinned: true });
    const free = makeCached({ bookId: 'drop-me', pinned: false });
    await localDb.cachedFiles.bulkPut([pinned, free]);

    const result = await clearUnpinnedCaches();

    expect(result).toEqual({ removed: 1, failed: 0 });
    expect(await localDb.cachedFiles.get('keep-me')).toBeDefined();
    expect(await localDb.cachedFiles.get('drop-me')).toBeUndefined();
  });

  it('queries fresh rows so an item pinned just before cleanup is preserved', async () => {
    await localDb.cachedFiles.put(makeCached({ bookId: 'just-pinned', pinned: false }));
    // Simulate pin toggle happening after the render snapshot was taken.
    await localDb.cachedFiles.update('just-pinned', { pinned: true });

    const result = await clearUnpinnedCaches();

    expect(result).toEqual({ removed: 0, failed: 0 });
    expect(await localDb.cachedFiles.get('just-pinned')).toBeDefined();
  });
});
