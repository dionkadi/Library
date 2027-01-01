import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUserData, localDb } from '../db';
import { SyncEngine } from '../engine';

describe('SyncEngine shelves & shelf_books sync', () => {
  beforeEach(async () => {
    await localDb.delete();
    await localDb.open();
  });

  it('enqueues shelf and shelf_book mutations with stable outbox ids and pushes exact backend payload', async () => {
    const push = vi.fn().mockResolvedValue({ sync_version: 2 });
    const pull = vi.fn().mockResolvedValue({
      sync_version: 2,
      user_books: [],
      annotations: [],
      shelves: [],
      shelf_books: [],
      reading_sessions: [],
    });
    const engine = new SyncEngine({ push, pull });

    await engine.enqueueShelf({
      id: 'sma',
      name: '收藏',
      sort_order: 0,
      updated_at: 100,
      deleted_at: null,
    });
    await engine.enqueueShelfBook({
      shelf_id: 'sma',
      user_book_id: 'ub-1',
      added_at: 200,
      deleted_at: null,
    });

    expect(await localDb.shelves.get('sma')).toMatchObject({
      id: 'sma',
      name: '收藏',
      sort_order: 0,
      updated_at: 100,
      deleted_at: null,
    });
    expect(await localDb.shelfBooks.get(['sma', 'ub-1'])).toMatchObject({
      shelf_id: 'sma',
      user_book_id: 'ub-1',
      added_at: 200,
      deleted_at: null,
    });
    const outboxIds = (await localDb.outbox.toArray()).map((o) => o.id).sort();
    expect(outboxIds).toEqual(['shelf:sma', 'shelf_book:sma:ub-1']);

    await engine.syncNow();

    expect(push).toHaveBeenCalledTimes(1);
    const payload = push.mock.calls[0][0];
    expect(payload.shelves).toEqual([
      { id: 'sma', name: '收藏', sort_order: 0, updated_at: 100, deleted_at: null },
    ]);
    expect(payload.shelf_books).toEqual([
      { shelf_id: 'sma', user_book_id: 'ub-1', added_at: 200, deleted_at: null },
    ]);
    expect(await localDb.outbox.count()).toBe(0);
  });

  it('coalesces updates and soft deletes into one outbox entry per shelf / link', async () => {
    const push = vi.fn().mockResolvedValue({ sync_version: 3 });
    const pull = vi.fn().mockResolvedValue({
      sync_version: 3,
      user_books: [],
      annotations: [],
      shelves: [],
      shelf_books: [],
      reading_sessions: [],
    });
    const engine = new SyncEngine({ push, pull });

    await engine.enqueueShelf({ id: 's1', name: '旧名', sort_order: 0, updated_at: 10, deleted_at: null });
    await engine.enqueueShelf({ id: 's1', name: '新名', sort_order: 1, updated_at: 20, deleted_at: null });
    await engine.enqueueShelfBook({ shelf_id: 's1', user_book_id: 'ub-1', added_at: 5, deleted_at: null });
    await engine.enqueueShelfBook({ shelf_id: 's1', user_book_id: 'ub-1', added_at: 5, deleted_at: 30 });

    expect(await localDb.outbox.count()).toBe(2);
    expect((await localDb.shelves.get('s1'))?.name).toBe('新名');
    expect((await localDb.shelfBooks.get(['s1', 'ub-1']))?.deleted_at).toBe(30);

    await engine.syncNow();
    const payload = push.mock.calls[0][0];
    expect(payload.shelves).toEqual([
      { id: 's1', name: '新名', sort_order: 1, updated_at: 20, deleted_at: null },
    ]);
    expect(payload.shelf_books).toEqual([
      { shelf_id: 's1', user_book_id: 'ub-1', added_at: 5, deleted_at: 30 },
    ]);
  });


  it('keeps outbox mutations enqueued while a push is in flight and pushes them on the next sync', async () => {
    let markPushStarted!: () => void;
    const pushStarted = new Promise<void>((resolve) => {
      markPushStarted = resolve;
    });
    let resolveFirstPush!: (value: { sync_version: number }) => void;
    const firstPush = new Promise<{ sync_version: number }>((resolve) => {
      resolveFirstPush = resolve;
    });
    const push = vi
      .fn()
      .mockImplementationOnce(() => {
        markPushStarted();
        return firstPush;
      })
      .mockResolvedValue({ sync_version: 2 });
    const pull = vi.fn().mockResolvedValue({
      sync_version: 2,
      user_books: [],
      annotations: [],
      shelves: [],
      shelf_books: [],
      reading_sessions: [],
    });
    const engine = new SyncEngine({ push, pull });

    await engine.enqueueShelf({
      id: 's1',
      name: '旧名',
      sort_order: 0,
      updated_at: 1,
      deleted_at: null,
    });
    await engine.enqueueShelfBook({
      shelf_id: 's1',
      user_book_id: 'ub-1',
      added_at: 1,
      deleted_at: null,
    });

    const syncPromise = engine.syncNow();
    await pushStarted;
    expect(push).toHaveBeenCalledTimes(1);

    // Mutations arrive while the first push is still in flight (same stable outbox ids).
    await engine.enqueueShelf({
      id: 's1',
      name: '新名',
      sort_order: 0,
      updated_at: 2,
      deleted_at: null,
    });
    await engine.enqueueShelfBook({
      shelf_id: 's1',
      user_book_id: 'ub-1',
      added_at: 1,
      deleted_at: 3,
    });

    resolveFirstPush({ sync_version: 1 });
    await syncPromise;

    const remaining = await localDb.outbox.toArray();
    expect(remaining.map((entry) => entry.id).sort()).toEqual(['shelf:s1', 'shelf_book:s1:ub-1']);
    expect(remaining.find((entry) => entry.id === 'shelf:s1')?.payload).toMatchObject({
      name: '新名',
      updated_at: 2,
    });
    expect(remaining.find((entry) => entry.id === 'shelf_book:s1:ub-1')?.payload).toMatchObject({
      shelf_id: 's1',
      user_book_id: 'ub-1',
      deleted_at: 3,
    });

    // Next sync pushes the newer payload; unchanged entries are removed afterwards.
    await engine.syncNow();
    expect(push).toHaveBeenCalledTimes(2);
    const secondPayload = push.mock.calls[1][0];
    expect(secondPayload.shelves).toEqual([
      { id: 's1', name: '新名', sort_order: 0, updated_at: 2, deleted_at: null },
    ]);
    expect(secondPayload.shelf_books).toEqual([
      { shelf_id: 's1', user_book_id: 'ub-1', added_at: 1, deleted_at: 3 },
    ]);
    expect(await localDb.outbox.count()).toBe(0);
  });

  it('persists pulled shelves and shelf_books including soft-deleted rows', async () => {
    const push = vi.fn().mockResolvedValue({ sync_version: 9 });
    const pull = vi.fn().mockResolvedValue({
      sync_version: 9,
      user_books: [],
      annotations: [],
      shelves: [
        { id: 's1', name: '收藏', sort_order: 0, updated_at: 100, deleted_at: null },
        { id: 's2', name: '已删', sort_order: 1, updated_at: 110, deleted_at: 120 },
      ],
      shelf_books: [
        { shelf_id: 's1', user_book_id: 'ub-1', added_at: 100, sync_version: 9, deleted_at: null },
        { shelf_id: 's1', user_book_id: 'ub-2', added_at: 100, sync_version: 9, deleted_at: 150 },
      ],
      reading_sessions: [],
    });
    const engine = new SyncEngine({ push, pull });

    await engine.syncNow();

    expect(await localDb.shelves.get('s1')).toMatchObject({ name: '收藏', deleted_at: null });
    expect(await localDb.shelves.get('s2')).toMatchObject({ name: '已删', deleted_at: 120 });
    expect(await localDb.shelfBooks.get(['s1', 'ub-1'])).toMatchObject({ deleted_at: null });
    expect(await localDb.shelfBooks.get(['s1', 'ub-2'])).toMatchObject({ deleted_at: 150 });
    expect((await localDb.syncMeta.get('cursor'))?.value).toBe('9');
  });

  it('clearUserData wipes shelfBooks along with other user tables', async () => {
    await localDb.shelfBooks.put({
      shelf_id: 's1',
      user_book_id: 'ub-1',
      added_at: 1,
      deleted_at: null,
    });
    await clearUserData();
    expect(await localDb.shelfBooks.count()).toBe(0);
  });
});
