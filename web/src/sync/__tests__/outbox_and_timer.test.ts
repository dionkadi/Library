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
});
