import 'fake-indexeddb/auto';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ReadingSessionTracker } from '../timer';
import { localDb } from '../db';
import { SyncEngine } from '../engine';

describe('ReadingSessionTracker & SyncEngine', () => {
  beforeEach(async () => {
    await localDb.delete();
    await localDb.open();
  });

  it('pauses after 60s of inactivity and emits active reading session >= 10s', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const emitted: Array<{ durationSeconds: number }> = [];
    const tracker = new ReadingSessionTracker('book-1', 'dev-1', 0.1, (s) => emitted.push(s));

    tracker.recordActivity(0.12);
    vi.advanceTimersByTime(30_000);
    tracker.recordActivity(0.15);
    // Advance 90s without activity -> only 60s idle grace window counts, not 90s
    vi.advanceTimersByTime(90_000);
    tracker.flush(0.15);

    expect(emitted.length).toBe(1);
    expect(emitted[0].durationSeconds).toBe(90); // 30s active + 60s before idle cutoff
    vi.useRealTimers();
  });

  it('coalesces outbox items and updates local cursor on push + pull', async () => {
    const pushMock = vi.fn().mockResolvedValue({ sync_version: 5 });
    const pullMock = vi.fn().mockResolvedValue({
      sync_version: 5,
      user_books: [],
      annotations: [],
      shelves: [],
      shelf_books: [],
      reading_sessions: [],
    });

    const engine = new SyncEngine({ push: pushMock, pull: pullMock });
    await engine.enqueueProgress({
      book_id: 'b1',
      progress_anchor_json: '{"type":"epub-cfi","cfi":"epubcfi(/6/2!/4/2:0)","percentage":0.5}',
      progress_percent: 0.5,
      last_read_at: Date.now(),
    });
    await engine.syncNow();

    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(pullMock).toHaveBeenCalledWith(0);
    expect(await localDb.outbox.count()).toBe(0);
    const meta = await localDb.syncMeta.get('cursor');
    expect(meta?.value).toBe('5');
  });

  it('enqueueProgress updates local Dexie shelf_status immediately for unread -> reading', async () => {
    await localDb.userBooks.put({
      id: 'ub-1',
      book_id: 'b-unread',
      title: 'Unread Book',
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
      updated_at: 1000,
      deleted_at: null,
    });

    const engine = new SyncEngine({
      push: vi.fn().mockResolvedValue({ sync_version: 2 }),
      pull: vi.fn().mockResolvedValue({
        sync_version: 2,
        user_books: [],
        annotations: [],
        shelves: [],
        shelf_books: [],
        reading_sessions: [],
      }),
    });

    await engine.enqueueProgress({
      book_id: 'b-unread',
      shelf_status: 'reading',
      progress_anchor_json: '{"type":"epub-cfi","cfi":"epubcfi(/6/2!/4/2:0)","percentage":0.25}',
      progress_percent: 0.25,
      last_read_at: 2000,
    });

    const updated = await localDb.userBooks.get('b-unread');
    expect(updated?.shelf_status).toBe('reading');
    expect(updated?.progress_percent).toBe(0.25);
  });

  it('sanitizes NaN/Infinity percents in ReadingSessionTracker so JSON never emits null', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const emitted: Array<{ startPercent: number; endPercent: number }> = [];
    const tracker = new ReadingSessionTracker('book-nan', 'dev-1', Number.NaN, (s) => emitted.push(s));

    tracker.recordActivity(Number.NaN);
    vi.advanceTimersByTime(15_000);
    tracker.flush(Number.POSITIVE_INFINITY);

    expect(emitted).toHaveLength(1);
    expect(emitted[0].startPercent).toBe(0);
    expect(emitted[0].endPercent).toBe(0);
    expect(JSON.parse(JSON.stringify(emitted[0]))).toEqual({
      startPercent: 0,
      endPercent: 0,
      id: expect.any(String),
      bookId: 'book-nan',
      deviceId: 'dev-1',
      startedAt: 0,
      endedAt: 15_000,
      durationSeconds: 15,
    });
    vi.useRealTimers();
  });

  it('sanitizes corrupted NaN/null outbox percentages before push so sync/pull is never bricked', async () => {
    // Simulate a legacy poisoned outbox entry with null/NaN percents
    await localDb.outbox.put({
      id: 'session:s-bad',
      kind: 'reading_session',
      payload: {
        id: 's-bad',
        book_id: 'b1',
        device_id: 'dev-1',
        started_at: 1000,
        ended_at: 15000,
        duration_seconds: 14,
        start_percent: null,
        end_percent: Number.NaN,
      },
      createdAt: 15000,
    });

    const pushMock = vi.fn().mockResolvedValue({ sync_version: 9 });
    const pullMock = vi.fn().mockResolvedValue({
      sync_version: 9,
      user_books: [],
      annotations: [],
      shelves: [],
      shelf_books: [],
      reading_sessions: [],
    });

    const engine = new SyncEngine({ push: pushMock, pull: pullMock });
    await engine.syncNow();

    expect(pushMock).toHaveBeenCalledWith(
      expect.objectContaining({
        reading_sessions: [
          expect.objectContaining({
            id: 's-bad',
            start_percent: 0,
            end_percent: 0,
          }),
        ],
      }),
    );
    expect(pullMock).toHaveBeenCalledWith(0);
    expect(await localDb.outbox.count()).toBe(0);
  });
});
