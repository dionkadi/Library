import { v7 as uuidv7 } from 'uuid';
import {
  localDb,
  type LocalAnnotation,
  type LocalShelf,
  type LocalShelfBook,
  type LocalUserBook,
} from './db';

export interface SyncTransport {
  push(payload: Record<string, unknown>): Promise<{ sync_version: number }>;
  pull(since: number): Promise<{
    sync_version: number;
    user_books: LocalUserBook[];
    annotations: LocalAnnotation[];
    shelves: Array<{ id: string; name: string; sort_order: number; updated_at: number; deleted_at: number | null }>;
    shelf_books?: LocalShelfBook[];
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

function safeFinitePercent(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : 0;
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
    const safePercent = safeFinitePercent(input.progress_percent);
    const localPatch: Partial<LocalUserBook> = {
      progress_anchor_json: input.progress_anchor_json,
      progress_percent: safePercent,
      last_device_id: device_id,
      last_read_at: input.last_read_at,
    };
    if (
      input.shelf_status === 'unread' ||
      input.shelf_status === 'reading' ||
      input.shelf_status === 'finished' ||
      input.shelf_status === 'archived'
    ) {
      localPatch.shelf_status = input.shelf_status;
    }
    await localDb.userBooks.update(input.book_id, localPatch);
    // Coalesce pending progress updates for the same book
    await localDb.outbox.put({
      id: `progress:${input.book_id}`,
      kind: 'progress',
      payload: { ...input, progress_percent: safePercent, device_id },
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

  async enqueueShelf(input: {
    id: string;
    name: string;
    sort_order: number;
    updated_at?: number;
    deleted_at?: number | null;
  }): Promise<LocalShelf> {
    const updated_at = input.updated_at ?? Date.now();
    const record: LocalShelf = {
      id: input.id,
      name: input.name,
      sort_order: input.sort_order,
      updated_at,
      deleted_at: input.deleted_at ?? null,
    };
    await localDb.shelves.put(record);
    await localDb.outbox.put({
      id: `shelf:${record.id}`,
      kind: 'shelf',
      payload: {
        id: record.id,
        name: record.name,
        sort_order: record.sort_order,
        updated_at: record.updated_at,
        deleted_at: record.deleted_at,
      },
      createdAt: Date.now(),
    });
    return record;
  }

  async enqueueShelfBook(input: {
    shelf_id: string;
    user_book_id: string;
    added_at?: number;
    deleted_at?: number | null;
  }): Promise<LocalShelfBook> {
    const added_at = input.added_at ?? Date.now();
    const record: LocalShelfBook = {
      shelf_id: input.shelf_id,
      user_book_id: input.user_book_id,
      added_at,
      deleted_at: input.deleted_at ?? null,
    };
    await localDb.shelfBooks.put(record);
    await localDb.outbox.put({
      id: `shelf_book:${record.shelf_id}:${record.user_book_id}`,
      kind: 'shelf_book',
      payload: {
        shelf_id: record.shelf_id,
        user_book_id: record.user_book_id,
        added_at: record.added_at,
        deleted_at: record.deleted_at,
      },
      createdAt: Date.now(),
    });
    return record;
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
    const sanitized = {
      ...session,
      start_percent: safeFinitePercent(session.start_percent),
      end_percent: safeFinitePercent(session.end_percent),
    };
    await localDb.readingSessions.put(sanitized);
    await localDb.outbox.put({
      id: `session:${sanitized.id}`,
      kind: 'reading_session',
      payload: { ...sanitized },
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
        progress: pending
          .filter((p) => p.kind === 'progress')
          .map((p) => ({
            ...p.payload,
            progress_percent: safeFinitePercent(p.payload.progress_percent),
          })),
        annotations: pending.filter((p) => p.kind === 'annotation').map((p) => p.payload),
        shelves: pending.filter((p) => p.kind === 'shelf').map((p) => p.payload),
        shelf_books: pending.filter((p) => p.kind === 'shelf_book').map((p) => p.payload),
        reading_sessions: pending
          .filter((p) => p.kind === 'reading_session')
          .map((p) => ({
            ...p.payload,
            start_percent: safeFinitePercent(p.payload.start_percent),
            end_percent: safeFinitePercent(p.payload.end_percent),
          })),
      };
      await this.transport.push(payload);
      if (epoch !== this.epoch) return { updatedBooks: [] };
      // Only remove entries that are byte-for-byte identical to the snapshot we
      // pushed. A shelf/shelf_book mutation enqueued while the push was in flight
      // overwrites the same stable outbox id; it must survive for the next push.
      await localDb.transaction('rw', localDb.outbox, async () => {
        for (const snapshot of pending) {
          const current = await localDb.outbox.get(snapshot.id);
          if (!current) continue;
          const unchanged =
            current.kind === snapshot.kind &&
            current.createdAt === snapshot.createdAt &&
            JSON.stringify(current.payload) === JSON.stringify(snapshot.payload);
          if (unchanged) {
            await localDb.outbox.delete(snapshot.id);
          }
        }
      });
    }

    const cursorRow = await localDb.syncMeta.get('cursor');
    const since = cursorRow ? Number(cursorRow.value) : 0;
    const delta = await this.transport.pull(since);
    if (epoch !== this.epoch) return { updatedBooks: [] };

    await localDb.transaction(
      'rw',
      [
        localDb.userBooks,
        localDb.annotations,
        localDb.shelves,
        localDb.shelfBooks,
        localDb.readingSessions,
        localDb.syncMeta,
      ],
      async () => {
        if (delta.user_books.length) await localDb.userBooks.bulkPut(delta.user_books);
        if (delta.annotations.length) await localDb.annotations.bulkPut(delta.annotations);
        if (delta.shelves.length) await localDb.shelves.bulkPut(delta.shelves);
        if (delta.shelf_books?.length) await localDb.shelfBooks.bulkPut(delta.shelf_books);
        if (delta.reading_sessions.length) await localDb.readingSessions.bulkPut(delta.reading_sessions);
        await localDb.syncMeta.put({ key: 'cursor', value: String(delta.sync_version) });
      },
    );
    return { updatedBooks: delta.user_books };
  }
}
