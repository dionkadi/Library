export interface ReviewableNote {
  id: string;
  deleted_at?: number | null;
}

/** Local calendar date key in `YYYY-MM-DD` form (used for daily review seeding + filenames). */
export function localDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Format a note timestamp for display. Shows the year when the note is not
 * from the current local year, and never throws for 0/NaN/missing timestamps.
 */
export function formatNoteDate(timestamp: number, now: Date = new Date()): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    return '日期未知';
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '日期未知';
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return year === now.getFullYear() ? `${month}月${day}日` : `${year}年${month}月${day}日`;
}

/** Safely parse `authors_json` from a LocalUserBook. */
export function parseAuthors(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

export function resolveBookDisplay(
  book?: { custom_title?: string | null; title?: string | null; authors_json?: string | null } | null,
): { title: string; authors: string[] } {
  return {
    title: book?.custom_title || book?.title || '未知书籍',
    authors: parseAuthors(book?.authors_json),
  };
}

/** Stable FNV-1a 32-bit string hash. */
function hashString(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministically pick up to `count` non-deleted notes for daily review.
 * Ranking is derived from `hash(dateKey + ":" + note.id)`, so the selection is
 * stable across re-renders within a day (independent of input order) and
 * changes when the local date key changes.
 */
export function selectDailyReviewNotes<T extends ReviewableNote>(
  notes: readonly T[],
  dateKey: string,
  count = 3,
): T[] {
  if (count <= 0) return [];
  const active = notes.filter((note) => !note.deleted_at);
  if (active.length === 0) return [];
  return active
    .map((note) => ({ note, rank: hashString(`${dateKey}:${note.id}`) }))
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.note.id < b.note.id ? -1 : a.note.id > b.note.id ? 1 : 0;
    })
    .slice(0, count)
    .map((entry) => entry.note);
}

export const DAILY_REVIEW_DISMISSED_KEY = 'notes:daily-review-dismissed';

function getLocalStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readDismissedDailyReview(): string | null {
  try {
    return getLocalStorage()?.getItem(DAILY_REVIEW_DISMISSED_KEY) ?? null;
  } catch {
    return null;
  }
}

export function isDailyReviewDismissed(dateKey: string): boolean {
  return readDismissedDailyReview() === dateKey;
}

export function dismissDailyReview(dateKey: string): void {
  try {
    getLocalStorage()?.setItem(DAILY_REVIEW_DISMISSED_KEY, dateKey);
  } catch {
    // ignore private-browsing / quota failures
  }
}
