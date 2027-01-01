import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { localDb, type LocalUserBook } from '../../sync/db';
import { apiClient, apiFetchBlob } from '../../api/client';
import { opfsCache } from '../../sync/opfs';
import { UploadModal } from '../upload/UploadModal';
import { loadCoverUrl, peekCoverUrl } from './coverCache';

const STATUS_LABELS: Record<string, string> = {
  all: '全部',
  unread: '未读',
  reading: '在读',
  finished: '已读',
  archived: '归档',
};

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function BookCover({ book }: { book: LocalUserBook }) {
  const coverKey = book.parse_status === 'ready' && book.cover_key ? book.cover_key : null;
  const [coverUrl, setCoverUrl] = useState<string | null>(() => peekCoverUrl(book.book_id, coverKey));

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
        // no cover available or cache cleared: keep placeholder
      });
    return () => {
      cancelled = true;
    };
  }, [book.book_id, coverKey]);

  if (coverUrl) {
    return (
      <img
        src={coverUrl}
        alt={book.custom_title || book.title}
        loading="lazy"
        className="aspect-[2/3] w-full rounded-lg bg-slate-200 object-cover"
      />
    );
  }
  return (
    <div className="aspect-[2/3] w-full overflow-hidden rounded-lg bg-slate-200 flex items-center justify-center text-slate-400 text-xs">
      {book.format.toUpperCase()}
    </div>
  );
}

export function BookshelfPage({ onSync }: { onSync?: () => void }) {
  const liveBooks = useLiveQuery(() => localDb.userBooks.toArray(), [], undefined as LocalUserBook[] | undefined);
  const [searchIds, setSearchIds] = useState<Set<string> | null>(null);
  const [filter, setFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [showUpload, setShowUpload] = useState(false);

  const books = (liveBooks ?? []).filter((b) => !b.deleted_at);

  async function handleSearch() {
    if (!query.trim()) {
      setSearchIds(null);
      return;
    }
    try {
      const res = await apiClient.request<{ books: Array<{ book_id: string }> }>(
        `/api/search?q=${encodeURIComponent(query)}&scope=books`,
      );
      setSearchIds(new Set(res.books.map((b) => b.book_id)));
    } catch {
      setSearchIds(null);
    }
  }

  const visible = books
    .filter((b) => (searchIds ? searchIds.has(b.book_id) : true))
    .filter((b) => (filter === 'all' ? true : b.shelf_status === filter));

  return (
    <div data-testid="bookshelf-root" className="min-h-screen bg-slate-50 p-4 sm:p-6">
      <div className="mx-auto max-w-6xl">
        <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-bold text-slate-900">我的书架</h1>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowUpload(true)}
              data-testid="upload-button"
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
            >
              上传书籍
            </button>
            {onSync && (
              <button
                onClick={onSync}
                className="rounded-lg bg-slate-200 px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-300"
              >
                立即同步
              </button>
            )}
          </div>
        </header>

        <div className="mb-4 flex flex-wrap gap-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void handleSearch()}
            placeholder="搜索书名、作者..."
            className="flex-1 min-w-[200px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
          />
          <button
            onClick={() => void handleSearch()}
            className="rounded-lg bg-slate-800 px-4 py-2 text-sm text-white"
          >
            搜索
          </button>
        </div>

        <div className="mb-5 flex flex-wrap gap-2">
          {Object.entries(STATUS_LABELS).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setFilter(key)}
              className={`rounded-full px-3 py-1 text-sm ${
                filter === key ? 'bg-indigo-600 text-white' : 'bg-white text-slate-700 ring-1 ring-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {visible.map((book) => {
            const authors = (() => {
              try {
                return (JSON.parse(book.authors_json) as string[]).join(', ');
              } catch {
                return '';
              }
            })();
            return (
              <div key={book.book_id} className="group relative rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
                <Link to={`/read/${book.book_id}`} className="block">
                  <BookCover book={book} />
                  <h3 className="mt-2 line-clamp-2 text-sm font-semibold text-slate-900">
                    {book.custom_title || book.title}
                  </h3>
                  {authors && <p className="line-clamp-1 text-xs text-slate-500">{authors}</p>}
                </Link>
                <div className="mt-2 flex items-center justify-between text-[11px] text-slate-500">
                  <span>{book.parse_status === 'pending' ? '解析中' : book.parse_status === 'failed' ? '解析失败' : `${Math.round(book.progress_percent * 100)}%`}</span>
                  <span>{formatDuration(book.total_read_seconds)}</span>
                </div>
                {book.parse_status === 'failed' && (
                  <button
                    onClick={async () => {
                      await apiClient.request(`/api/books/${book.book_id}/retry-parse`, { method: 'POST' });
                    }}
                    className="mt-2 w-full rounded bg-rose-100 px-2 py-1 text-xs text-rose-700"
                  >
                    重试解析
                  </button>
                )}
                <button
                  onClick={async () => {
                    const cached = await localDb.cachedFiles.get(book.book_id);
                    await opfsCache.setPinned(book.book_id, !cached?.pinned);
                  }}
                  className="mt-1 w-full text-left text-[11px] text-slate-400 hover:text-indigo-600"
                >
                  固定离线缓存
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {showUpload && (
        <UploadModal
          onClose={() => setShowUpload(false)}
          onUploaded={() => {
            onSync?.();
          }}
        />
      )}
    </div>
  );
}
