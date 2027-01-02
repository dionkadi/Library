import Dexie, { type Table } from 'dexie';

export interface LocalUserBook {
  id: string;
  book_id: string;
  title: string;
  custom_title: string | null;
  authors_json: string;
  format: 'epub' | 'pdf';
  parse_status: 'uploading' | 'pending' | 'ready' | 'failed';
  storage_tier?: 'local' | 'restoring' | 'cold';
  cover_key: string | null;
  page_count: number | null;
  shelf_status: 'unread' | 'reading' | 'finished' | 'archived';
  progress_anchor_json: string | null;
  progress_percent: number;
  total_read_seconds: number;
  last_device_id: string | null;
  last_read_at: number | null;
  sync_version: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface LocalAnnotation {
  id: string;
  book_id: string;
  anchor_type: 'epub-cfi' | 'pdf-rect';
  anchor_json: string;
  quote_text: string;
  context_prefix: string;
  context_suffix: string;
  note_markdown: string;
  color: string;
  tags_json: string;
  updated_at: number;
  deleted_at: number | null;
}

export interface LocalShelf {
  id: string;
  name: string;
  sort_order: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface LocalShelfBook {
  shelf_id: string;
  user_book_id: string;
  added_at: number;
  sync_version?: number;
  deleted_at: number | null;
}

export interface LocalReadingSession {
  id: string;
  book_id: string;
  device_id: string;
  started_at: number;
  ended_at: number;
  duration_seconds: number;
  start_percent: number;
  end_percent: number;
}

export interface OutboxEntry {
  id: string;
  kind: 'progress' | 'annotation' | 'shelf' | 'shelf_book' | 'reading_session';
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface CachedFileMeta {
  bookId: string;
  format: 'epub' | 'pdf';
  sizeBytes: number;
  pinned: boolean;
  lastAccessedAt: number;
}

class LibraryDatabase extends Dexie {
  userBooks!: Table<LocalUserBook, string>;
  annotations!: Table<LocalAnnotation, string>;
  shelves!: Table<LocalShelf, string>;
  shelfBooks!: Table<LocalShelfBook, [string, string]>;
  readingSessions!: Table<LocalReadingSession, string>;
  outbox!: Table<OutboxEntry, string>;
  syncMeta!: Table<{ key: string; value: string }, string>;
  cachedFiles!: Table<CachedFileMeta, string>;

  constructor() {
    super('PersonalLibraryDB');
    this.version(1).stores({
      userBooks: 'book_id, shelf_status, last_read_at, deleted_at',
      annotations: 'id, book_id, updated_at, deleted_at',
      shelves: 'id, sort_order, deleted_at',
      readingSessions: 'id, book_id, started_at',
      outbox: 'id, kind, createdAt',
      syncMeta: 'key',
      cachedFiles: 'bookId, lastAccessedAt, pinned',
    });
    this.version(2).stores({
      userBooks: 'book_id, shelf_status, last_read_at, deleted_at',
      annotations: 'id, book_id, updated_at, deleted_at',
      shelves: 'id, sort_order, deleted_at',
      shelfBooks: '[shelf_id+user_book_id], shelf_id, user_book_id, deleted_at',
      readingSessions: 'id, book_id, started_at',
      outbox: 'id, kind, createdAt',
      syncMeta: 'key',
      cachedFiles: 'bookId, lastAccessedAt, pinned',
    });
  }
}

export const localDb = new LibraryDatabase();

/**
 * Wipe user-scoped local state on logout so switching accounts on a shared
 * device never leaks books, notes, progress or pending outbox mutations.
 * Keeps `syncMeta.device_id` so the device identity stays stable.
 */
export async function clearUserData(): Promise<void> {
  await localDb.transaction(
    'rw',
    [
      localDb.userBooks,
      localDb.annotations,
      localDb.shelves,
      localDb.shelfBooks,
      localDb.readingSessions,
      localDb.outbox,
      localDb.syncMeta,
      localDb.cachedFiles,
    ],
    async () => {
      await localDb.userBooks.clear();
      await localDb.annotations.clear();
      await localDb.shelves.clear();
      await localDb.shelfBooks.clear();
      await localDb.readingSessions.clear();
      await localDb.outbox.clear();
      await localDb.syncMeta.delete('cursor');
      await localDb.cachedFiles.clear();
    },
  );
}
