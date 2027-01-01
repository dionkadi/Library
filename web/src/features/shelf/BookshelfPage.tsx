import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  Search,
  Upload,
  RefreshCw,
  Pin,
  Clock,
  BookOpen,
  X,
  RotateCcw,
  Trash2,
  Check,
  MoreHorizontal,
} from 'lucide-react';
import { localDb, type LocalUserBook } from '../../sync/db';
import { apiClient, apiFetchBlob } from '../../api/client';
import { opfsCache } from '../../sync/opfs';
import { UploadModal } from '../upload/UploadModal';
import { loadCoverUrl, peekCoverUrl } from './coverCache';
import { downloadBookBlobWithFallback } from '../reader/bookLoader';
import { toast } from '../../components/Toast';
import { BookDetailModal } from './BookDetailModal';

const STATUS_LABELS: Record<string, string> = {
  all: '全部',
  reading: '在读',
  unread: '未读',
  finished: '已读',
  archived: '归档',
};

const CLOTH_PALETTES = [
  { bg: '#2C3E50', text: '#F4EFE6', accent: '#D4A373' },
  { bg: '#5C3A2E', text: '#FAF3EB', accent: '#E6B89C' },
  { bg: '#2F483E', text: '#F2F5F1', accent: '#A3C4BC' },
  { bg: '#4A3F55', text: '#F6F2F8', accent: '#D1B3C4' },
  { bg: '#6B4F2B', text: '#FBF7F0', accent: '#E6CCA8' },
  { bg: '#374151', text: '#F9FAFB', accent: '#CBD5E1' },
];

function hashPalette(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) | 0;
  }
  return CLOTH_PALETTES[Math.abs(h) % CLOTH_PALETTES.length];
}

function formatDuration(seconds: number): string {
  if (seconds <= 0) return '0m';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function formatAuthors(authorsJson: string): string {
  try {
    return (JSON.parse(authorsJson) as string[]).join(', ');
  } catch {
    return '';
  }
}

function BookCoverImpl({ book }: { book: LocalUserBook }) {
  const coverKey = book.parse_status === 'ready' && book.cover_key ? book.cover_key : null;
  const [coverUrl, setCoverUrl] = useState<string | null>(() => peekCoverUrl(book.book_id, coverKey));
  const title = book.custom_title || book.title;

  useEffect(() => {
    if (!coverKey) {
      setCoverUrl(null);
      return;
    }
    const cached = peekCoverUrl(book.book_id, coverKey);
    if (cached) {
      setCoverUrl(cached);
      return;
    }
    let cancelled = false;
    loadCoverUrl(book.book_id, coverKey, apiFetchBlob)
      .then((url) => {
        if (!cancelled) setCoverUrl(url);
      })
      .catch(() => {
        // no cover available or cache cleared: keep cloth-bound placeholder
      });
    return () => {
      cancelled = true;
    };
  }, [book.book_id, coverKey]);

  const progressPct = Math.round(Math.max(0, Math.min(1, book.progress_percent)) * 100);
  const palette = hashPalette(title);

  return (
    <div className="book-cover-frame aspect-[2/3] w-full overflow-hidden rounded-lg bg-[#EAE3D5]">
      {coverUrl ? (
        <img
          src={coverUrl}
          alt={title}
          loading="lazy"
          className="h-full w-full object-cover"
        />
      ) : (
        <div
          className="flex h-full w-full flex-col justify-between p-3.5 pl-4"
          style={{ backgroundColor: palette.bg, color: palette.text }}
        >
          <span
            className="text-[10px] font-semibold uppercase tracking-[0.14em] opacity-75"
            style={{ color: palette.accent }}
          >
            {book.format}
          </span>
          <p className="font-editorial line-clamp-4 break-words [overflow-wrap:anywhere] text-sm font-medium leading-snug">
            {title}
          </p>
          <span
            className="h-0.5 w-6 rounded-full opacity-70"
            style={{ backgroundColor: palette.accent }}
          />
        </div>
      )}

      {/* Format badge when cover image is present */}
      {coverUrl && (
        <span className="absolute right-2 top-2 rounded bg-black/55 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-white/95 backdrop-blur-xs">
          {book.format}
        </span>
      )}

      {/* Subtle reading progress bar at foot of cover */}
      {progressPct > 0 && book.parse_status === 'ready' && (
        <div className="absolute inset-x-0 bottom-0 h-1 bg-black/25">
          <div
            className="h-full origin-left bg-[#D96B43]"
            style={{
              transform: `scaleX(${progressPct / 100})`,
              transition: 'transform 240ms var(--ease-out)',
            }}
          />
        </div>
      )}
    </div>
  );
}

function bookCoverPropsEqual(prev: { book: LocalUserBook }, next: { book: LocalUserBook }) {
  const a = prev.book;
  const b = next.book;
  return (
    a.book_id === b.book_id &&
    a.cover_key === b.cover_key &&
    a.parse_status === b.parse_status &&
    a.format === b.format &&
    a.progress_percent === b.progress_percent &&
    a.custom_title === b.custom_title &&
    a.title === b.title
  );
}

export const BookCover = memo(BookCoverImpl, bookCoverPropsEqual);

export function BookshelfPage({ onSync, isAdmin }: { onSync?: () => void; isAdmin?: boolean }) {
  const liveBooks = useLiveQuery(
    () => localDb.userBooks.toArray(),
    [],
    undefined as LocalUserBook[] | undefined,
  );
  const liveCached = useLiveQuery(() => localDb.cachedFiles.toArray(), [], []);
  const [serverIds, setServerIds] = useState<Set<string> | null>(null);
  const searchSeqRef = useRef(0);
  const searchTimerRef = useRef<number | null>(null);
  const [filter, setFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [showUpload, setShowUpload] = useState(false);
  const [detailBookId, setDetailBookId] = useState<string | null>(null);

  const pinnedSet = useMemo(
    () => new Set((liveCached ?? []).filter((c) => c.pinned).map((c) => c.bookId)),
    [liveCached],
  );
  const books = useMemo(
    () =>
      (liveBooks ?? [])
        .filter((b) => !b.deleted_at)
        .sort((a, b) => (b.last_read_at ?? b.updated_at) - (a.last_read_at ?? a.updated_at)),
    [liveBooks],
  );
  const totalReadSeconds = useMemo(
    () => books.reduce((sum, b) => sum + (b.total_read_seconds || 0), 0),
    [books],
  );
  const detailBook = useMemo(
    () => (detailBookId ? books.find((b) => b.book_id === detailBookId) ?? null : null),
    [books, detailBookId],
  );

  async function runServerSearch(q: string, seq: number) {
    if (!q) return;
    try {
      const res = await apiClient.request<{ books: Array<{ book_id: string }> }>(
        `/api/search?q=${encodeURIComponent(q)}&scope=books`,
      );
      if (searchSeqRef.current === seq) {
        setServerIds(new Set(res.books.map((b) => b.book_id)));
      }
    } catch {
      // Offline or network failure: local title/author/custom_title filtering still applies.
      if (searchSeqRef.current === seq) setServerIds(null);
    }
  }

  // Debounced server full-text search (title, description, notes) merged with
  // instant local filtering. Local matches render immediately at 0ms latency.
  useEffect(() => {
    const q = query.trim();
    const seq = ++searchSeqRef.current;
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setServerIds(null);
    if (!q) return;
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      void runServerSearch(q, seq);
    }, 220);
    return () => {
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current);
        searchTimerRef.current = null;
      }
    };
  }, [query]);

  function handleSearch() {
    const q = query.trim();
    const seq = ++searchSeqRef.current;
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    if (!q) {
      setServerIds(null);
      return;
    }
    void runServerSearch(q, seq);
  }

  async function handleTogglePin(book: LocalUserBook) {
    const nextPinned = !pinnedSet.has(book.book_id);
    const cached = await localDb.cachedFiles.get(book.book_id);
    if (cached) {
      await opfsCache.setPinned(book.book_id, nextPinned);
      toast(nextPinned ? '已固定离线缓存' : '已取消离线固定', 'success');
    } else if (nextPinned) {
      try {
        toast('正在缓存电子书到离线空间…');
        const blob = await downloadBookBlobWithFallback(book.book_id);
        await opfsCache.put(book.book_id, book.format, blob, true);
        toast('已缓存并固定至离线书架', 'success');
      } catch {
        toast('离线缓存失败，请检查网络连接', 'error');
      }
    }
  }

  async function handleDeleteBook(book: LocalUserBook) {
    if (!window.confirm(`确定从书架移除《${book.custom_title || book.title}》吗？`)) return;
    try {
      await apiClient.request(`/api/books/${book.book_id}`, { method: 'DELETE' });
      await localDb.userBooks.update(book.book_id, { deleted_at: Date.now() });
      toast('已从书架移除', 'success');
      onSync?.();
    } catch {
      toast('移除失败，请稍后重试', 'error');
    }
  }

  const trimmedQuery = query.trim().toLowerCase();
  const visible = useMemo(() => {
    return books
      .filter((b) => (filter === 'all' ? true : b.shelf_status === filter))
      .filter((b) => {
        if (!trimmedQuery) return true;
        const localMatch =
          (b.custom_title ?? '').toLowerCase().includes(trimmedQuery) ||
          (b.title ?? '').toLowerCase().includes(trimmedQuery) ||
          (b.authors_json ?? '').toLowerCase().includes(trimmedQuery);
        return localMatch || (serverIds?.has(b.book_id) ?? false);
      });
  }, [books, filter, trimmedQuery, serverIds]);

  const visibleItems = useMemo(
    () => visible.map((book) => ({ book, authors: formatAuthors(book.authors_json) })),
    [visible],
  );

  return (
    <div data-testid="bookshelf-root" className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
      {/* Editorial Header */}
      <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-editorial text-2xl font-semibold text-[#1C1917] sm:text-3xl">
            我的书架
          </h1>
          <p className="mt-1 flex items-center gap-3 text-xs text-stone-500 tabular-nums">
            <span>共 {books.length} 本藏书</span>
            {totalReadSeconds > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="h-3 w-3" />
                  累计阅读 {formatDuration(totalReadSeconds)}
                </span>
              </>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {onSync && (
            <button
              type="button"
              onClick={() => {
                onSync();
                toast('正在同步书架与进度…');
              }}
              className="pressable inline-flex items-center gap-1.5 rounded-xl border border-stone-900/12 bg-white px-3.5 py-2 text-xs font-medium text-stone-700 shadow-2xs hover:border-stone-900/20 hover:text-[#1C1917]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>立即同步</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowUpload(true)}
            data-testid="upload-button"
            className="pressable inline-flex items-center gap-1.5 rounded-xl bg-[#A64B2A] px-4 py-2 text-xs font-medium text-white shadow-sm shadow-[#A64B2A]/20 hover:bg-[#8F3E21]"
          >
            <Upload className="h-3.5 w-3.5" />
            <span>上传书籍</span>
          </button>
        </div>
      </header>

      {/* Search + Status Filter Toolbar */}
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          {Object.entries(STATUS_LABELS).map(([key, label]) => {
            const active = filter === key;
            const count =
              key === 'all' ? books.length : books.filter((b) => b.shelf_status === key).length;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`pressable inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${
                  active
                    ? 'bg-[#1C1917] text-[#FAF8F4]'
                    : 'bg-white text-stone-600 ring-1 ring-stone-900/[0.08] hover:text-[#1C1917]'
                }`}
              >
                <span>{label}</span>
                <span className={`tabular-nums text-[10px] ${active ? 'text-stone-300' : 'text-stone-400'}`}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="relative flex w-full items-center sm:w-72">
          <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-stone-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
            placeholder="搜索书名、作者…"
            className="w-full rounded-xl border border-stone-900/12 bg-white py-2 pl-8 pr-16 text-xs text-[#1C1917] outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:ring-2 focus:ring-[#A64B2A]/15"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setServerIds(null);
              }}
              aria-label="清除搜索"
              className="pressable absolute right-11 rounded p-1 text-stone-400 hover:text-stone-700"
            >
              <X className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={handleSearch}
            className="pressable absolute right-1.5 rounded-lg bg-[#F2EDE4] px-2.5 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-300/60"
          >
            搜索
          </button>
        </div>
      </div>

      {/* Books Grid */}
      {visible.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-stone-900/15 bg-white/60 px-6 py-16 text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#F2EDE4] text-[#A64B2A]">
            <BookOpen className="h-6 w-6" />
          </div>
          <h2 className="font-editorial text-lg font-medium text-[#1C1917]">
            {query.trim() ? '没有找到匹配的书籍' : '书架还是空的'}
          </h2>
          <p className="mt-1 max-w-xs text-xs text-stone-500">
            {query.trim()
              ? '试试更换关键词，或清空筛选查看全部藏书。'
              : '支持上传 EPUB 与 PDF，直传云端并自动跨设备同步进度与划线笔记。'}
          </p>
          {!query.trim() && (
            <button
              type="button"
              onClick={() => setShowUpload(true)}
              className="pressable mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[#1C1917] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#2E2925]"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>上传第一本书</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 items-stretch gap-x-4 gap-y-6 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {visibleItems.map(({ book, authors }, idx) => {
            const isPinned = pinnedSet.has(book.book_id);
            const staggerDelay = Math.min(idx * 35, 240);

            return (
              <article
                key={book.book_id}
                className="book-card card-enter group flex h-full flex-col"
                style={{ animationDelay: `${staggerDelay}ms` }}
              >
                <Link
                  to={`/read/${book.book_id}`}
                  className="flex flex-1 flex-col focus:outline-none"
                >
                  <BookCover book={book} />
                  <h3 className="mt-2.5 line-clamp-2 text-[13px] font-semibold leading-snug text-[#1C1917] group-hover:text-[#A64B2A]">
                    {book.custom_title || book.title}
                  </h3>
                  {authors && (
                    <p className="mt-0.5 line-clamp-1 text-[11px] text-stone-500">{authors}</p>
                  )}
                </Link>

                <div className="mt-auto flex items-center justify-between pt-2 text-[11px] text-stone-500 tabular-nums">
                  {book.parse_status === 'pending' || book.parse_status === 'uploading' ? (
                    <span className="inline-flex items-center gap-1 text-amber-700">
                      <RefreshCw className="h-3 w-3 animate-spin" />
                      解析中
                    </span>
                  ) : book.parse_status === 'failed' ? (
                    <span className="font-medium text-rose-600">解析失败</span>
                  ) : (
                    <span className="font-medium text-stone-600">
                      {Math.round(book.progress_percent * 100)}%
                    </span>
                  )}
                  <span>{formatDuration(book.total_read_seconds)}</span>
                </div>

                {book.parse_status === 'failed' && (
                  <button
                    type="button"
                    onClick={async () => {
                      await apiClient.request(`/api/books/${book.book_id}/retry-parse`, { method: 'POST' });
                      toast('已重新加入解析队列');
                      onSync?.();
                    }}
                    className="pressable mt-2 inline-flex w-full items-center justify-center gap-1 rounded-lg bg-rose-50 px-2 py-1.5 text-[11px] font-medium text-rose-700 ring-1 ring-rose-200 hover:bg-rose-100"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>重试解析</span>
                  </button>
                )}

                <div className="mt-2 flex items-center justify-between border-t border-stone-900/[0.06] pt-1.5">
                  <button
                    type="button"
                    onClick={() => void handleTogglePin(book)}
                    className={`pressable inline-flex min-h-[36px] items-center gap-1 rounded-lg px-1.5 py-1.5 text-[11px] sm:min-h-0 sm:px-0 sm:py-0.5 ${
                      isPinned
                        ? 'font-medium text-[#A64B2A]'
                        : 'text-stone-400 hover:text-stone-700'
                    }`}
                  >
                    {isPinned ? <Check className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
                    <span>{isPinned ? '已固定离线' : '固定离线'}</span>
                  </button>

                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      data-testid={`book-detail-${book.book_id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setDetailBookId(book.book_id);
                      }}
                      aria-label="书籍详情"
                      title="书籍详情"
                      className="pressable inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg p-1.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700 sm:min-h-0 sm:min-w-0 sm:p-1"
                    >
                      <MoreHorizontal className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteBook(book)}
                      aria-label="移出书架"
                      title="移出书架"
                      className="pressable inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg p-1.5 text-stone-400 hover:bg-rose-50 hover:text-rose-600 sm:min-h-0 sm:min-w-0 sm:p-1"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {showUpload && (
        <UploadModal
          onClose={() => setShowUpload(false)}
          onUploaded={() => {
            onSync?.();
          }}
        />
      )}

      {detailBook && (
        <BookDetailModal
          book={detailBook}
          isAdmin={isAdmin}
          onClose={() => setDetailBookId(null)}
          onSync={onSync}
        />
      )}
    </div>
  );
}
