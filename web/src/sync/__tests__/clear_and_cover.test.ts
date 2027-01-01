import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUserData, localDb } from '../db';
import { SyncEngine } from '../engine';
import {
  CACHE_API_NAME,
  OPFS_BOOKS_DIR,
  clearOfflineCache,
  opfsCache,
} from '../opfs';
import {
  clearCoverUrlCache,
  coverCacheKey,
  coverEndpoint,
  loadCoverUrl,
  peekCoverUrl,
} from '../../features/shelf/coverCache';

describe('logout user-data isolation', () => {
  beforeEach(async () => {
    await localDb.delete();
    await localDb.open();
  });

  it('clearUserData wipes user tables and cursor but keeps device_id', async () => {
    await localDb.userBooks.put({
      id: 'ub1',
      book_id: 'b1',
      title: 'Book 1',
      custom_title: null,
      authors_json: '[]',
      format: 'epub',
      parse_status: 'ready',
      cover_key: null,
      page_count: null,
      shelf_status: 'unread',
      progress_anchor_json: null,
      progress_percent: 0,
      total_read_seconds: 0,
      last_device_id: null,
      last_read_at: null,
      sync_version: 1,
      updated_at: 1,
      deleted_at: null,
    });
    await localDb.annotations.put({
      id: 'a1',
      book_id: 'b1',
      anchor_type: 'epub-cfi',
      anchor_json: '{}',
      quote_text: 'q',
      context_prefix: '',
      context_suffix: '',
      note_markdown: '',
      color: 'yellow',
      tags_json: '[]',
      updated_at: 1,
      deleted_at: null,
    });
    await localDb.shelves.put({ id: 's1', name: 'Shelf', sort_order: 0, updated_at: 1, deleted_at: null });
    await localDb.readingSessions.put({
      id: 'rs1',
      book_id: 'b1',
      device_id: 'dev-1',
      started_at: 1,
      ended_at: 2,
      duration_seconds: 1,
      start_percent: 0,
      end_percent: 0.1,
    });
    await localDb.outbox.put({ id: 'progress:b1', kind: 'progress', payload: {}, createdAt: 1 });
    await localDb.cachedFiles.put({
      bookId: 'b1',
      format: 'epub',
      sizeBytes: 1024,
      pinned: true,
      lastAccessedAt: 1,
    });
    await localDb.syncMeta.put({ key: 'device_id', value: 'dev-1' });
    await localDb.syncMeta.put({ key: 'cursor', value: '42' });

    await clearUserData();

    expect(await localDb.userBooks.count()).toBe(0);
    expect(await localDb.annotations.count()).toBe(0);
    expect(await localDb.shelves.count()).toBe(0);
    expect(await localDb.readingSessions.count()).toBe(0);
    expect(await localDb.outbox.count()).toBe(0);
    expect(await localDb.cachedFiles.count()).toBe(0);
    expect(await localDb.syncMeta.get('cursor')).toBeUndefined();
    expect((await localDb.syncMeta.get('device_id'))?.value).toBe('dev-1');
  });

  it('clearOfflineCache wipes OPFS books, Cache API cache, and cachedFiles rows', async () => {
    await localDb.cachedFiles.put({
      bookId: 'b1',
      format: 'epub',
      sizeBytes: 2048,
      pinned: true,
      lastAccessedAt: 1,
    });
    const removeEntry = vi.fn().mockResolvedValue(undefined);
    const getDirectory = vi.fn().mockResolvedValue({ removeEntry });
    const storageDesc = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory },
    });
    const cachesDelete = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', { delete: cachesDelete });

    try {
      await clearOfflineCache();
    } finally {
      if (storageDesc) {
        Object.defineProperty(navigator, 'storage', storageDesc);
      } else {
        delete (navigator as unknown as { storage?: unknown }).storage;
      }
      vi.unstubAllGlobals();
    }

    expect(getDirectory).toHaveBeenCalledTimes(1);
    expect(removeEntry).toHaveBeenCalledWith(OPFS_BOOKS_DIR, { recursive: true });
    expect(cachesDelete).toHaveBeenCalledWith(CACHE_API_NAME);
    expect(await localDb.cachedFiles.count()).toBe(0);
  });

  it('opfsCache.remove keeps cachedFiles metadata when storage deletion fails', async () => {
    await localDb.cachedFiles.put({
      bookId: 'b-keep',
      format: 'epub',
      sizeBytes: 1024,
      pinned: false,
      lastAccessedAt: 1,
    });
    vi.stubGlobal('caches', {
      open: vi.fn().mockRejectedValue(new Error('storage blocked')),
    });
    try {
      await expect(opfsCache.remove('b-keep', 'epub')).rejects.toThrow('storage blocked');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(await localDb.cachedFiles.get('b-keep')).toBeDefined();
  });

  it('getOrCreateDeviceId is single-flight for concurrent first calls', async () => {
    await localDb.syncMeta.delete('device_id');
    const engine = new SyncEngine({ push: vi.fn(), pull: vi.fn() });
    const [a, b] = await Promise.all([
      engine.getOrCreateDeviceId(),
      engine.getOrCreateDeviceId(),
    ]);
    expect(a).toBe(b);
    expect((await localDb.syncMeta.get('device_id'))?.value).toBe(a);
  });

  it('discards an in-flight sync pull once invalidated on logout', async () => {
    let resolvePull!: (value: any) => void;
    const pullPromise = new Promise((resolve) => {
      resolvePull = resolve;
    });
    const push = vi.fn().mockResolvedValue({ sync_version: 1 });
    const pull = vi.fn().mockReturnValue(pullPromise);
    const engine = new SyncEngine({ push, pull });

    const syncPromise = engine.syncNow();
    // simulate logout while the pull is still in flight
    engine.invalidate();
    await clearUserData();
    resolvePull({
      sync_version: 5,
      user_books: [
        {
          id: 'ub1',
          book_id: 'b1',
          title: 'Previous User Book',
          custom_title: null,
          authors_json: '[]',
          format: 'epub',
          parse_status: 'ready',
          cover_key: null,
          page_count: null,
          shelf_status: 'unread',
          progress_anchor_json: null,
          progress_percent: 0,
          total_read_seconds: 0,
          last_device_id: null,
          last_read_at: null,
          sync_version: 5,
          updated_at: 1,
          deleted_at: null,
        },
      ],
      annotations: [],
      shelves: [],
      reading_sessions: [],
    });

    const result = await syncPromise;
    expect(result.updatedBooks).toEqual([]);
    expect(await localDb.userBooks.count()).toBe(0);
    expect(await localDb.syncMeta.get('cursor')).toBeUndefined();
  });
});

describe('cover cache', () => {
  beforeEach(() => {
    clearCoverUrlCache();
    let seq = 0;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => `blob:mock-${++seq}`),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
  });

  it('includes cover_key version param and deduplicates concurrent loads', async () => {
    expect(coverEndpoint('b1', 'covers/f1/thumb.webp')).toBe(
      '/api/books/b1/cover?v=covers%2Ff1%2Fthumb.webp',
    );
    expect(coverCacheKey('b1', 'k1')).toBe('b1:k1');

    const fetcher = vi.fn(async () => new Blob(['webp'], { type: 'image/webp' }));
    const [u1, u2] = await Promise.all([
      loadCoverUrl('b1', 'k1', fetcher),
      loadCoverUrl('b1', 'k1', fetcher),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith('/api/books/b1/cover?v=k1');
    expect(u1).toBe(u2);
    expect(peekCoverUrl('b1', 'k1')).toBe(u1);
    // Different cover_key -> different cache entry
    const u3 = await loadCoverUrl('b1', 'k2', fetcher);
    expect(u3).not.toBe(u1);
  });

  it('clearCoverUrlCache revokes URLs and forces refetch', async () => {
    const fetcher = vi.fn(async () => new Blob(['webp'], { type: 'image/webp' }));
    const u1 = await loadCoverUrl('b1', 'k1', fetcher);
    clearCoverUrlCache();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(u1);
    expect(peekCoverUrl('b1', 'k1')).toBeNull();
    await loadCoverUrl('b1', 'k1', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
