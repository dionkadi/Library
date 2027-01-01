import { v7 as uuidv7 } from 'uuid';
import { localDb, type LocalAnnotation, type LocalUserBook } from './db';

export interface SyncTransport {
  push(payload: Record<string, unknown>): Promise<{ sync_version: number }>;
  pull(since: number): Promise<{
    sync_version: number;
    user_books: LocalUserBook[];
    annotations: LocalAnnotation[];
    shelves: Array<{ id: string; name: string; sort_order: number; updated_at: number; deleted_at: number | null }>;
    reading_sessions: Array<{
      id: string;
      book_id: string;
      device_id: string;
      started_at: number;
      ended_at: number;
      duration_seconds: number;
      start_percent: number;
      end_percent: number;
    }>;
  }>;
}

export class SyncEngine {
  private inFlight: Promise<{ updatedBooks: LocalUserBook[] }> | null = null;
  private epoch = 0;
  private deviceIdPromise: Promise<string> | null = null;

  constructor(private readonly transport: SyncTransport) {}

  /**
   * Invalidate any in-flight sync round-trip (called on logout) so its pull
   * result is discarded instead of repopulating cleared local tables, and so
   * the next user starts with a fresh round-trip.
   */
  invalidate(): void {
    this.epoch += 1;
    this.inFlight = null;
  }

  async getOrCreateDeviceId(): Promise<string> {
    const existing = await localDb.syncMeta.get('device_id');
    if (existing) return existing.value;

    if (!this.deviceIdPromise) {
      this.deviceIdPromise = (async () => {
        const again = await localDb.syncMeta.get('device_id');
        if (again) return again.value;
        const id = uuidv7();
        await localDb.syncMeta.put({ key: 'device_id', value: id });
        return id;
      })().finally(() => {
        this.deviceIdPromise = null;
      });
    }
    return this.deviceIdPromise;
  }

  async enqueueProgress(input: {
    book_id: string;
    shelf_status?: string;
    progress_anchor_json: string;
    progress_percent: number;
    last_read_at: number;
  }) {
    const device_id = await this.getOrCreateDeviceId();
    await localDb.userBooks.update(input.book_id, {
      progress_anchor_json: input.progress_anchor_json,
      progress_percent: input.progress_percent,
      last_device_id: device_id,
      last_read_at: input.last_read_at,
    });
    // Coalesce pending progress updates for the same book
    await localDb.outbox.put({
      id: `progress:${input.book_id}`,
      kind: 'progress',
      payload: { ...input, device_id },
      createdAt: Date.now(),
    });
  }

  async enqueueAnnotation(anno: LocalAnnotation) {
    await localDb.annotations.put(anno);
    await localDb.outbox.put({
      id: `annotation:${anno.id}`,
      kind: 'annotation',
      payload: { ...anno },
      createdAt: Date.now(),
    });
  }

  async enqueueReadingSession(session: {
    id: string;
    book_id: string;
    device_id: string;
    started_at: number;
    ended_at: number;
    duration_seconds: number;
    start_percent: number;
    end_percent: number;
  }) {
    await localDb.readingSessions.put(session);
    await localDb.outbox.put({
      id: `session:${session.id}`,
      kind: 'reading_session',
      payload: { ...session },
      createdAt: Date.now(),
    });
  }

  /** Coalesce concurrent sync requests onto a single in-flight round-trip. */
  async syncNow(): Promise<{ updatedBooks: LocalUserBook[] }> {
    if (this.inFlight) return this.inFlight;
    const run: Promise<{ updatedBooks: LocalUserBook[] }> = this.doSync().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async doSync(): Promise<{ updatedBooks: LocalUserBook[] }> {
    const epoch = this.epoch;
    const pending = await localDb.outbox.toArray();
    if (pending.length > 0) {
      const payload = {
        progress: pending.filter((p) => p.kind === 'progress').map((p) => p.payload),
        annotations: pending.filter((p) => p.kind === 'annotation').map((p) => p.payload),
        shelves: pending.filter((p) => p.kind === 'shelf').map((p) => p.payload),
        reading_sessions: pending.filter((p) => p.kind === 'reading_session').map((p) => p.payload),
      };
      await this.transport.push(payload);
      if (epoch !== this.epoch) return { updatedBooks: [] };
      await localDb.outbox.bulkDelete(pending.map((p) => p.id));
    }

    const cursorRow = await localDb.syncMeta.get('cursor');
    const since = cursorRow ? Number(cursorRow.value) : 0;
    const delta = await this.transport.pull(since);
    if (epoch !== this.epoch) return { updatedBooks: [] };

    await localDb.transaction(
      'rw',
      [localDb.userBooks, localDb.annotations, localDb.shelves, localDb.readingSessions, localDb.syncMeta],
      async () => {
        if (delta.user_books.length) await localDb.userBooks.bulkPut(delta.user_books);
        if (delta.annotations.length) await localDb.annotations.bulkPut(delta.annotations);
        if (delta.shelves.length) await localDb.shelves.bulkPut(delta.shelves);
        if (delta.reading_sessions.length) await localDb.readingSessions.bulkPut(delta.reading_sessions);
        await localDb.syncMeta.put({ key: 'cursor', value: String(delta.sync_version) });
      },
    );
    return { updatedBooks: delta.user_books };
  }
}
