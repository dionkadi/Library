import { memo, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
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
  LayoutGrid,
  List,
  Plus,
  Pencil,
  Cloud,
  ChevronDown,
} from 'lucide-react';
import { v7 as uuidv7 } from 'uuid';
import {
  localDb,
  type LocalShelf,
  type LocalShelfBook,
  type LocalUserBook,
} from '../../sync/db';
import { syncEngine } from '../../sync/instance';
import { apiClient, apiFetchBlob } from '../../api/client';
import { opfsCache } from '../../sync/opfs';
import { UploadModal } from '../upload/UploadModal';
import { loadCoverUrl, peekCoverUrl } from './coverCache';
import { downloadBookBlobWithFallback } from '../reader/bookLoader';
import { toast } from '../../components/Toast';
import { BookDetailModal } from './BookDetailModal';
import { PwaInstallBanner } from './PwaInstallBanner';

const STATUS_LABELS: Record<string, string> = {
  all: '全部',
  reading: '在读',
  unread: '未读',
  finished: '已读',
  archived: '归档',
};

type SortMode = 'recent_read' | 'recent_added' | 'title' | 'progress' | 'duration';
type ViewMode = 'grid' | 'list';

const SORT_OPTIONS: Array<{ value: SortMode; label: string }> = [
  { value: 'recent_read', label: '最近阅读' },
  { value: 'recent_added', label: '最近添加' },
  { value: 'title', label: '书名' },
  { value: 'progress', label: '阅读进度' },
  { value: 'duration', label: '阅读时长' },
];

const VIEW_STORAGE_KEY = 'personal-library:shelf-view-mode';

function readStoredViewMode(): ViewMode {
  try {
    return window.localStorage.getItem(VIEW_STORAGE_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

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

function BookCoverImpl({
  book,
  isCached,
  compact,
}: {
  book: LocalUserBook;
  isCached?: boolean;
  compact?: boolean;
}) {
  const coverKey = book.parse_status === 'ready' && book.cover_key ? book.cover_key : null;
  const [coverUrl, setCoverUrl] = useState<string | null>(() => peekCoverUrl(book.book_id, coverKey));
  const title = book.custom_title || book.title;
  const showColdBadge =
    !compact && book.storage_tier === 'cold' && !isCached && book.parse_status === 'ready';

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
          className={`flex h-full w-full flex-col justify-between ${
            compact ? 'p-1.5 pl-2' : 'p-3.5 pl-4'
          }`}
          style={{ backgroundColor: palette.bg, color: palette.text }}
        >
          <span
            className={`font-semibold uppercase opacity-75 ${
              compact
                ? 'text-[8px] leading-none tracking-wider'
                : `text-[10px] tracking-[0.14em] ${showColdBadge ? 'pl-5' : ''}`
            }`}
            style={{ color: palette.accent }}
          >
            {book.format}
          </span>
          <p
            className={`font-editorial break-words [overflow-wrap:anywhere] font-medium ${
              compact
                ? 'line-clamp-2 text-[10px] leading-tight'
                : 'line-clamp-4 text-sm leading-snug'
            }`}
          >
            {title}
          </p>
          <span
            className={`h-0.5 rounded-full opacity-70 ${compact ? 'w-3' : 'w-6'}`}
            style={{ backgroundColor: palette.accent }}
          />
        </div>
      )}

      {/* Cold-tier archive badge when book is offloaded to Google Drive and not cached locally */}
      {showColdBadge && (
        <span
          data-testid="cold-tier-badge"
          title="已归档至 Google Drive，打开时自动取回"
          aria-label="已归档至 Google Drive"
          className="absolute left-2 top-2 inline-flex h-5 w-5 items-center justify-center rounded bg-black/55 text-white/95 backdrop-blur-xs"
        >
          <Cloud className="h-3 w-3" />
        </span>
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

function bookCoverPropsEqual(
  prev: { book: LocalUserBook; isCached?: boolean; compact?: boolean },
  next: { book: LocalUserBook; isCached?: boolean; compact?: boolean },
) {
  const a = prev.book;
  const b = next.book;
  return (
    a.book_id === b.book_id &&
    a.cover_key === b.cover_key &&
    a.parse_status === b.parse_status &&
    a.storage_tier === b.storage_tier &&
    a.format === b.format &&
    a.progress_percent === b.progress_percent &&
    a.custom_title === b.custom_title &&
    a.title === b.title &&
    Boolean(prev.isCached) === Boolean(next.isCached) &&
    Boolean(prev.compact) === Boolean(next.compact)
  );
}

export const BookCover = memo(BookCoverImpl, bookCoverPropsEqual);

export function BookshelfPage({ onSync, isAdmin }: { onSync?: () => void; isAdmin?: boolean }) {
  const liveBooks = useLiveQuery(
    () => localDb.userBooks.toArray(),
    [],
    undefined as LocalUserBook[] | undefined,
  );
  const liveShelves = useLiveQuery(
    () => localDb.shelves.toArray(),
    [],
    undefined as LocalShelf[] | undefined,
  );
  const liveShelfBooks = useLiveQuery(
    () => localDb.shelfBooks.toArray(),
    [],
    undefined as LocalShelfBook[] | undefined,
  );
  const liveCached = useLiveQuery(() => localDb.cachedFiles.toArray(), [], []);
  const [serverIds, setServerIds] = useState<Set<string> | null>(null);
  const searchSeqRef = useRef(0);
  const searchTimerRef = useRef<number | null>(null);
  const [filter, setFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('recent_read');
  const [viewMode, setViewMode] = useState<ViewMode>(() => readStoredViewMode());
  const [activeShelfId, setActiveShelfId] = useState<string | null>(null);
  const [creatingShelf, setCreatingShelf] = useState(false);
  const [newShelfName, setNewShelfName] = useState('');
  const [shelfBusy, setShelfBusy] = useState(false);
  const [showUpload, setShowUpload] = useState(false);
  const [detailBookId, setDetailBookId] = useState<string | null>(null);

  const cachedBookIds = useMemo(
    () => new Set((liveCached ?? []).map((c) => c.bookId)),
    [liveCached],
  );
  const pinnedSet = useMemo(
    () => new Set((liveCached ?? []).filter((c) => c.pinned).map((c) => c.bookId)),
    [liveCached],
  );

  const books = useMemo(() => {
    const all = (liveBooks ?? []).filter((b) => !b.deleted_at);
    return all.sort((a, b) => {
      switch (sortMode) {
        case 'recent_added':
          return b.updated_at - a.updated_at;
        case 'title':
          return (a.custom_title || a.title).localeCompare(b.custom_title || b.title, 'zh');
        case 'progress':
          return (
            b.progress_percent - a.progress_percent ||
            (b.last_read_at ?? b.updated_at) - (a.last_read_at ?? a.updated_at)
          );
        case 'duration':
          return (
            (b.total_read_seconds || 0) - (a.total_read_seconds || 0) ||
            (b.last_read_at ?? b.updated_at) - (a.last_read_at ?? a.updated_at)
          );
        case 'recent_read':
        default:
          return (b.last_read_at ?? b.updated_at) - (a.last_read_at ?? a.updated_at);
      }
    });
  }, [liveBooks, sortMode]);

  const shelves = useMemo(() => {
    return (liveShelves ?? [])
      .filter((s) => !s.deleted_at)
      .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'zh'));
  }, [liveShelves]);

  const shelfBooksByShelf = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const link of liveShelfBooks ?? []) {
      if (link.deleted_at) continue;
      let ids = map.get(link.shelf_id);
      if (!ids) {
        ids = new Set<string>();
        map.set(link.shelf_id, ids);
      }
      ids.add(link.user_book_id);
    }
    return map;
  }, [liveShelfBooks]);

  const bookUserIds = useMemo(() => new Set(books.map((b) => b.id)), [books]);

  const shelfCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const shelf of shelves) {
      const linked = shelfBooksByShelf.get(shelf.id);
      let count = 0;
      if (linked) {
        for (const userBookId of linked) {
          if (bookUserIds.has(userBookId)) count += 1;
        }
      }
      map.set(shelf.id, count);
    }
    return map;
  }, [shelves, shelfBooksByShelf, bookUserIds]);

  const currentShelfId = useMemo(() => {
    if (!activeShelfId) return null;
    return shelves.some((s) => s.id === activeShelfId) ? activeShelfId : null;
  }, [activeShelfId, shelves]);

  useEffect(() => {
    if (activeShelfId && liveShelves !== undefined && currentShelfId === null) {
      setActiveShelfId(null);
    }
  }, [activeShelfId, liveShelves, currentShelfId]);

  const currentShelf = useMemo(
    () => (currentShelfId ? shelves.find((s) => s.id === currentShelfId) ?? null : null),
    [currentShelfId, shelves],
  );

  const continueBook = useMemo(() => {
    return (
      books
        .filter((b) => b.shelf_status === 'reading')
        .sort(
          (a, b) => (b.last_read_at ?? b.updated_at) - (a.last_read_at ?? a.updated_at),
        )[0] ?? null
    );
  }, [books]);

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

  function handleViewModeChange(next: ViewMode) {
    setViewMode(next);
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      // storage unavailable (private mode / quota): keep in-memory preference
    }
  }

  async function handleCreateShelf(e: FormEvent) {
    e.preventDefault();
    if (shelfBusy) return;
    const name = newShelfName.trim();
    if (!name) return;
    if (shelves.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
      toast('已存在同名分组', 'error');
      return;
    }
    setShelfBusy(true);
    try {
      const id = uuidv7();
      const sortOrder = shelves.reduce((max, s) => Math.max(max, s.sort_order), -1) + 1;
      await syncEngine.enqueueShelf({
        id,
        name,
        sort_order: sortOrder,
        updated_at: Date.now(),
        deleted_at: null,
      });
      setNewShelfName('');
      setCreatingShelf(false);
      setActiveShelfId(id);
      toast(`已创建分组「${name}」`, 'success');
      onSync?.();
    } catch {
      toast('创建分组失败，请稍后重试', 'error');
    } finally {
      setShelfBusy(false);
    }
  }

  async function handleRenameShelf(shelf: LocalShelf) {
    if (shelfBusy) return;
    const input = window.prompt('重命名分组', shelf.name);
    const nextName = input?.trim();
    if (!nextName || nextName === shelf.name) return;
    if (shelves.some((s) => s.id !== shelf.id && s.name.toLowerCase() === nextName.toLowerCase())) {
      toast('已存在同名分组', 'error');
      return;
    }
    setShelfBusy(true);
    try {
      await syncEngine.enqueueShelf({
        id: shelf.id,
        name: nextName,
        sort_order: shelf.sort_order,
        updated_at: Date.now(),
        deleted_at: null,
      });
      toast('分组已重命名', 'success');
      onSync?.();
    } catch {
      toast('重命名失败，请稍后重试', 'error');
    } finally {
      setShelfBusy(false);
    }
  }

  async function handleDeleteShelf(shelf: LocalShelf) {
    if (shelfBusy) return;
    if (!window.confirm(`确定删除分组「${shelf.name}」吗？书籍不会被移出书架。`)) return;
    setShelfBusy(true);
    try {
      const now = Date.now();
      await syncEngine.enqueueShelf({
        id: shelf.id,
        name: shelf.name,
        sort_order: shelf.sort_order,
        updated_at: now,
        deleted_at: now,
      });
      if (activeShelfId === shelf.id) setActiveShelfId(null);
      toast('分组已删除', 'success');
      onSync?.();
    } catch {
      toast('删除分组失败，请稍后重试', 'error');
    } finally {
      setShelfBusy(false);
    }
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
    const shelfBookIds = currentShelfId ? shelfBooksByShelf.get(currentShelfId) : null;
    return books
      .filter((b) => (filter === 'all' ? true : b.shelf_status === filter))
      .filter((b) => (currentShelfId ? (shelfBookIds?.has(b.id) ?? false) : true))
      .filter((b) => {
        if (!trimmedQuery) return true;
        const localMatch =
          (b.custom_title ?? '').toLowerCase().includes(trimmedQuery) ||
          (b.title ?? '').toLowerCase().includes(trimmedQuery) ||
          (b.authors_json ?? '').toLowerCase().includes(trimmedQuery);
        return localMatch || (serverIds?.has(b.book_id) ?? false);
      });
  }, [books, filter, currentShelfId, shelfBooksByShelf, trimmedQuery, serverIds]);

  const visibleItems = useMemo(
    () => visible.map((book) => ({ book, authors: formatAuthors(book.authors_json) })),
    [visible],
  );

  const showContinueHero =
    continueBook !== null && filter === 'all' && !trimmedQuery && !currentShelfId;
  const continueAuthors = continueBook ? formatAuthors(continueBook.authors_json) : '';

  return (
    <div data-testid="bookshelf-root" className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
      {/* Editorial Header */}
      <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="font-editorial text-2xl font-semibold text-[#1C1917] sm:text-3xl">
            我的书架
          </h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-stone-500 tabular-nums">
            <span>共 {liveBooks === undefined ? '…' : books.length} 本藏书</span>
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

      {/* Mobile PWA Install Banner (hidden in standalone mode or after dismissal) */}
      <PwaInstallBanner />

      {/* Continue Reading hero */}
      {showContinueHero && continueBook && (
        <section
          data-testid="continue-reading-hero"
          aria-label="继续阅读"
          className="mb-6"
        >
          <div className="flex flex-col gap-4 rounded-2xl border border-stone-900/10 bg-gradient-to-br from-[#1C1917] to-[#2E2925] p-4 text-[#FAF8F4] shadow-sm sm:flex-row sm:items-center sm:gap-5 sm:p-5">
            <Link
              to={`/read/${continueBook.book_id}`}
              aria-label={`继续阅读《${continueBook.custom_title || continueBook.title}》`}
              className="mx-auto w-28 shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#E6B89C] sm:mx-0 sm:w-32"
            >
              <BookCover
                book={continueBook}
                isCached={cachedBookIds.has(continueBook.book_id)}
              />
            </Link>
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#E6B89C]">
                继续阅读
              </p>
              <h2 className="font-editorial mt-1 line-clamp-2 break-words [overflow-wrap:anywhere] text-lg font-semibold leading-snug sm:text-xl">
                {continueBook.custom_title || continueBook.title}
              </h2>
              {continueAuthors && (
                <p className="mt-0.5 truncate text-xs text-stone-300">{continueAuthors}</p>
              )}
              <div className="mt-3 flex items-center gap-2 text-[11px] text-stone-300 tabular-nums">
                <span>已读 {Math.round(continueBook.progress_percent * 100)}%</span>
                {continueBook.total_read_seconds > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{formatDuration(continueBook.total_read_seconds)}</span>
                  </>
                )}
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                <div
                  className="h-full origin-left rounded-full bg-[#D96B43]"
                  style={{
                    transform: `scaleX(${Math.max(
                      0,
                      Math.min(1, continueBook.progress_percent),
                    )})`,
                    transition: 'transform 240ms var(--ease-out)',
                  }}
                />
              </div>
              <Link
                to={`/read/${continueBook.book_id}`}
                className="pressable mt-4 inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-xl bg-[#D96B43] px-4 py-2 text-xs font-medium text-white hover:bg-[#C25C36] sm:w-auto"
              >
                <BookOpen className="h-3.5 w-3.5" />
                <span>继续阅读</span>
              </Link>
            </div>
          </div>
        </section>
      )}

      {/* Search + Status Filter + Sort/View Toolbar */}
      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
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
                aria-pressed={active}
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

        <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <label htmlFor="shelf-sort-select" className="sr-only">
            排序方式
          </label>
          <div className="relative inline-flex items-center">
            <select
              id="shelf-sort-select"
              data-testid="shelf-sort-select"
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as SortMode)}
              className="h-11 appearance-none rounded-xl border border-stone-900/12 bg-white pl-3 pr-8 text-xs text-stone-700 outline-none focus:border-[#A64B2A] focus:ring-2 focus:ring-[#A64B2A]/15 sm:h-9"
            >
              {SORT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <ChevronDown
              aria-hidden="true"
              className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-stone-400"
            />
          </div>

          <div
            role="group"
            aria-label="展示方式"
            className="inline-flex shrink-0 items-center rounded-xl border border-stone-900/12 bg-white p-0.5"
          >
            <button
              type="button"
              onClick={() => handleViewModeChange('grid')}
              aria-label="网格视图"
              aria-pressed={viewMode === 'grid'}
              title="网格视图"
              className={`pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg sm:min-h-[32px] sm:min-w-[32px] ${
                viewMode === 'grid'
                  ? 'bg-[#1C1917] text-[#FAF8F4]'
                  : 'text-stone-500 hover:text-[#1C1917]'
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => handleViewModeChange('list')}
              aria-label="列表视图"
              aria-pressed={viewMode === 'list'}
              title="列表视图"
              className={`pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg sm:min-h-[32px] sm:min-w-[32px] ${
                viewMode === 'list'
                  ? 'bg-[#1C1917] text-[#FAF8F4]'
                  : 'text-stone-500 hover:text-[#1C1917]'
              }`}
            >
              <List className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="relative flex w-full basis-full min-w-0 items-center sm:w-56 sm:basis-auto sm:flex-none">
            <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-stone-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
              placeholder="搜索书名、作者…"
              aria-label="搜索书名或作者"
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
      </div>

      {/* Custom shelves filter bar */}
      <div className="mb-6 flex flex-wrap items-center gap-1.5" aria-label="自定义分组">
        <button
          type="button"
          onClick={() => setActiveShelfId(null)}
          aria-pressed={currentShelfId === null}
          className={`pressable inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${
            currentShelfId === null
              ? 'bg-[#A64B2A] text-white shadow-2xs'
              : 'bg-white text-stone-600 ring-1 ring-stone-900/[0.08] hover:text-[#1C1917]'
          }`}
        >
          <span>全部</span>
          <span
            className={`tabular-nums text-[10px] ${
              currentShelfId === null ? 'text-white/75' : 'text-stone-400'
            }`}
          >
            {liveBooks === undefined ? '…' : books.length}
          </span>
        </button>

        {shelves.map((shelf) => {
          const active = currentShelfId === shelf.id;
          return (
            <button
              key={shelf.id}
              type="button"
              data-testid={`shelf-chip-${shelf.id}`}
              onClick={() => setActiveShelfId(active ? null : shelf.id)}
              aria-pressed={active}
              className={`pressable inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${
                active
                  ? 'bg-[#A64B2A] text-white shadow-2xs'
                  : 'bg-white text-stone-600 ring-1 ring-stone-900/[0.08] hover:text-[#1C1917]'
              }`}
            >
              <span className="truncate">{shelf.name}</span>
              <span
                className={`tabular-nums text-[10px] ${
                  active ? 'text-white/75' : 'text-stone-400'
                }`}
              >
                {shelfCounts.get(shelf.id) ?? 0}
              </span>
            </button>
          );
        })}

        {creatingShelf ? (
          <form onSubmit={handleCreateShelf} className="flex min-w-0 items-center gap-1.5">
            <input
              autoFocus
              value={newShelfName}
              onChange={(e) => setNewShelfName(e.target.value)}
              maxLength={40}
              aria-label="新分组名称"
              placeholder="分组名称"
              data-testid="new-shelf-input"
              className="min-h-[44px] w-28 rounded-full border border-stone-900/12 bg-white px-3 py-1 text-xs text-[#1C1917] outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:ring-2 focus:ring-[#A64B2A]/15 sm:min-h-[34px]"
            />
            <button
              type="submit"
              disabled={shelfBusy || !newShelfName.trim()}
              data-testid="confirm-create-shelf"
              className="pressable inline-flex min-h-[44px] items-center rounded-full bg-[#1C1917] px-3 py-1 text-xs font-medium text-[#FAF8F4] disabled:opacity-50 sm:min-h-0"
            >
              创建
            </button>
            <button
              type="button"
              onClick={() => {
                setCreatingShelf(false);
                setNewShelfName('');
              }}
              aria-label="取消新建分组"
              className="pressable inline-flex min-h-[44px] items-center rounded-full bg-white px-2.5 py-1 text-xs text-stone-500 ring-1 ring-stone-900/[0.08] hover:text-stone-800 sm:min-h-0"
            >
              取消
            </button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setCreatingShelf(true)}
            data-testid="create-shelf-button"
            className="pressable inline-flex min-h-[44px] items-center gap-1 rounded-full border border-dashed border-stone-900/20 bg-white/60 px-3 py-1.5 text-xs font-medium text-stone-500 hover:border-[#A64B2A]/50 hover:text-[#A64B2A] sm:min-h-0"
          >
            <Plus className="h-3 w-3" />
            <span>新建分组</span>
          </button>
        )}

        {currentShelf && (
          <div className="ml-1 inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => void handleRenameShelf(currentShelf)}
              disabled={shelfBusy}
              data-testid="rename-shelf-button"
              aria-label={`重命名分组 ${currentShelf.name}`}
              className="pressable inline-flex min-h-[44px] items-center gap-1 rounded-full bg-white px-2.5 py-1.5 text-[11px] font-medium text-stone-500 ring-1 ring-stone-900/[0.08] hover:text-[#1C1917] disabled:opacity-50 sm:min-h-0"
            >
              <Pencil className="h-3 w-3" />
              <span>重命名</span>
            </button>
            <button
              type="button"
              onClick={() => void handleDeleteShelf(currentShelf)}
              disabled={shelfBusy}
              data-testid="delete-shelf-button"
              aria-label={`删除分组 ${currentShelf.name}`}
              className="pressable inline-flex min-h-[44px] items-center gap-1 rounded-full bg-white px-2.5 py-1.5 text-[11px] font-medium text-rose-600 ring-1 ring-rose-200 hover:bg-rose-50 disabled:opacity-50 sm:min-h-0"
            >
              <Trash2 className="h-3 w-3" />
              <span>删除分组</span>
            </button>
          </div>
        )}

        {liveShelves !== undefined && shelves.length === 0 && !creatingShelf && (
          <span className="text-[11px] text-stone-400">
            暂无自定义分组，点击“新建分组”整理你的藏书
          </span>
        )}
      </div>

      {/* Books Grid / List */}
      {liveBooks === undefined ? (
        <div
          data-testid="books-loading"
          aria-label="正在加载书架"
          className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
        >
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="animate-pulse">
              <div className="aspect-[2/3] w-full rounded-lg bg-[#EAE3D5]" />
              <div className="mt-2.5 h-3 w-4/5 rounded bg-stone-200" />
              <div className="mt-1.5 h-2.5 w-1/2 rounded bg-stone-200" />
            </div>
          ))}
        </div>
      ) : visible.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-stone-900/15 bg-white/60 px-6 py-16 text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#F2EDE4] text-[#A64B2A]">
            <BookOpen className="h-6 w-6" />
          </div>
          <h2 className="font-editorial text-lg font-medium text-[#1C1917]">
            {trimmedQuery
              ? '没有找到匹配的书籍'
              : currentShelfId
                ? '该分组还没有书籍'
                : filter !== 'all'
                  ? '该状态下暂无书籍'
                  : '书架还是空的'}
          </h2>
          <p className="mt-1 max-w-xs text-xs text-stone-500">
            {trimmedQuery
              ? '试试更换关键词，或清空筛选查看全部藏书。'
              : currentShelfId
                ? '打开书籍详情即可把书加入这个分组。'
                : filter !== 'all'
                  ? '切换到“全部”查看其他藏书。'
                  : '支持上传 EPUB 与 PDF，直传云端并自动跨设备同步进度与划线笔记。'}
          </p>
          {!trimmedQuery && !currentShelfId && filter === 'all' && (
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
      ) : viewMode === 'grid' ? (
        <div
          data-testid="book-grid"
          className="grid grid-cols-2 items-stretch gap-x-4 gap-y-6 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
        >
          {visibleItems.map(({ book, authors }) => {
            const isPinned = pinnedSet.has(book.book_id);

            return (
              <article key={book.book_id} className="book-card group flex h-full flex-col">
                <Link
                  to={`/read/${book.book_id}`}
                  className="flex flex-1 flex-col focus:outline-none"
                >
                  <BookCover book={book} isCached={cachedBookIds.has(book.book_id)} />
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
                      await apiClient.request(`/api/books/${book.book_id}/retry-parse`, {
                        method: 'POST',
                      });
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
      ) : (
        <ul data-testid="book-list" className="flex flex-col gap-2.5">
          {visibleItems.map(({ book, authors }) => {
            const isPinned = pinnedSet.has(book.book_id);
            const isCached = cachedBookIds.has(book.book_id);
            const isCold =
              book.storage_tier === 'cold' && !isCached && book.parse_status === 'ready';
            const progressPct = Math.round(book.progress_percent * 100);
            return (
              <li key={book.book_id} className="book-card group">
                <div className="flex items-center gap-3 rounded-xl border border-stone-900/[0.08] bg-white p-3 shadow-2xs sm:gap-4">
                  <Link
                    to={`/read/${book.book_id}`}
                    aria-label={`阅读《${book.custom_title || book.title}》`}
                    className="w-11 shrink-0 focus:outline-none sm:w-12"
                  >
                    <BookCover book={book} isCached={isCached} compact />
                  </Link>
                  <div className="min-w-0 flex-1">
                    <Link to={`/read/${book.book_id}`} className="block focus:outline-none">
                      <h3 className="line-clamp-2 break-words [overflow-wrap:anywhere] text-[13px] font-semibold leading-snug text-[#1C1917] group-hover:text-[#A64B2A]">
                        {book.custom_title || book.title}
                      </h3>
                      {authors && (
                        <p className="mt-0.5 truncate text-[11px] text-stone-500">{authors}</p>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-stone-500 tabular-nums">
                        {book.parse_status === 'pending' || book.parse_status === 'uploading' ? (
                          <span className="inline-flex items-center gap-1 text-amber-700">
                            <RefreshCw className="h-3 w-3 animate-spin" />
                            解析中
                          </span>
                        ) : book.parse_status === 'failed' ? (
                          <span className="font-medium text-rose-600">解析失败</span>
                        ) : (
                          <span className="font-medium text-stone-600">{progressPct}%</span>
                        )}
                        <span>{formatDuration(book.total_read_seconds)}</span>
                        {isCold && (
                          <span
                            data-testid="cold-tier-inline-badge"
                            title="已归档至 Google Drive，打开时自动取回"
                            aria-label="已归档至 Google Drive"
                            className="inline-flex items-center gap-1 text-stone-500"
                          >
                            <Cloud className="h-3 w-3 shrink-0" />
                            <span>已归档</span>
                          </span>
                        )}
                      </div>
                    </Link>
                    {book.parse_status === 'failed' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await apiClient.request(`/api/books/${book.book_id}/retry-parse`, {
                            method: 'POST',
                          });
                          toast('已重新加入解析队列');
                          onSync?.();
                        }}
                        className="pressable mt-1.5 inline-flex items-center gap-1 rounded-lg bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-700 ring-1 ring-rose-200 hover:bg-rose-100"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>重试解析</span>
                      </button>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-col items-end gap-0.5 sm:flex-row sm:items-center sm:gap-1">
                    <button
                      type="button"
                      onClick={() => void handleTogglePin(book)}
                      aria-label={isPinned ? '已固定离线' : '固定离线'}
                      title={isPinned ? '已固定离线' : '固定离线'}
                      className={`pressable inline-flex min-h-[40px] min-w-[40px] items-center justify-center gap-1 rounded-lg px-2 py-1 text-[11px] ${
                        isPinned
                          ? 'font-medium text-[#A64B2A]'
                          : 'text-stone-400 hover:text-stone-700'
                      }`}
                    >
                      {isPinned ? <Check className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                      <span className="hidden sm:inline">
                        {isPinned ? '已固定' : '固定'}
                      </span>
                    </button>
                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        data-testid={`book-detail-${book.book_id}`}
                        onClick={() => setDetailBookId(book.book_id)}
                        aria-label="书籍详情"
                        title="书籍详情"
                        className="pressable inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg p-1.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700"
                      >
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteBook(book)}
                        aria-label="移出书架"
                        title="移出书架"
                        className="pressable inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg p-1.5 text-stone-400 hover:bg-rose-50 hover:text-rose-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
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
