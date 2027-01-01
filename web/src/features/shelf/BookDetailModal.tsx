import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { BookOpen, Check, Download, Loader2, Plus, X } from 'lucide-react';
import { apiClient } from '../../api/client';
import {
  localDb,
  type LocalShelf,
  type LocalShelfBook,
  type LocalUserBook,
} from '../../sync/db';
import { syncEngine } from '../../sync/instance';
import { downloadBookBlobWithFallback } from '../reader/bookLoader';
import { toast } from '../../components/Toast';

export type ShelfStatus = LocalUserBook['shelf_status'];

export interface UpdateBookPayload {
  custom_title?: string;
  shelf_status?: ShelfStatus;
  shared_title?: string;
  shared_authors_json?: string;
}

const STATUS_OPTIONS: Array<{ value: ShelfStatus; label: string }> = [
  { value: 'unread', label: '未读' },
  { value: 'reading', label: '在读' },
  { value: 'finished', label: '已读' },
  { value: 'archived', label: '归档' },
];

function parseAuthorsJson(authorsJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(authorsJson);
    if (Array.isArray(parsed)) {
      return parsed.filter((a): a is string => typeof a === 'string');
    }
  } catch {
    // malformed authors_json: render empty list
  }
  return [];
}

function parseAuthorsInput(input: string): string[] {
  return input
    .split(/[,，、\n]/)
    .map((a) => a.trim())
    .filter(Boolean);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function formatDate(ts: number | null | undefined): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleDateString('zh-CN');
  } catch {
    return '—';
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return '操作失败，请稍后重试';
}

/** Read the `role` claim from the current JWT access token (server still enforces admin). */
function tokenHasAdminRole(token: string | null): boolean {
  if (!token) return false;
  try {
    const payload = token.split('.')[1];
    if (!payload || typeof atob !== 'function') return false;
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const claims = JSON.parse(atob(padded)) as { role?: string };
    return claims.role === 'admin';
  } catch {
    return false;
  }
}

export interface BookDetailModalProps {
  book: LocalUserBook;
  onClose: () => void;
  onSync?: () => void;
  /** Optional override for tests / callers that already know the role. */
  isAdmin?: boolean;
}

export function BookDetailModal({ book, onClose, onSync, isAdmin }: BookDetailModalProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const customTitleInputId = useId();
  const sharedTitleInputId = useId();
  const sharedAuthorsInputId = useId();

  const admin = isAdmin ?? tokenHasAdminRole(apiClient.getAccessToken());
  const authors = parseAuthorsJson(book.authors_json);

  const [status, setStatus] = useState<ShelfStatus>(book.shelf_status);
  const [customTitle, setCustomTitle] = useState(book.custom_title ?? '');
  const [sharedTitle, setSharedTitle] = useState(book.title);
  const [authorsInput, setAuthorsInput] = useState(authors.join(', '));
  const [cachedSize, setCachedSize] = useState<number | null>(null);
  const [busy, setBusy] = useState<'status' | 'title' | 'shared' | 'download' | null>(null);
  const [shelfBusy, setShelfBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);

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
  const shelves = useMemo(
    () =>
      (liveShelves ?? [])
        .filter((s) => !s.deleted_at)
        .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'zh')),
    [liveShelves],
  );
  const memberShelfIds = useMemo(
    () =>
      new Set(
        (liveShelfBooks ?? [])
          .filter((link) => !link.deleted_at && link.user_book_id === book.id)
          .map((link) => link.shelf_id),
      ),
    [liveShelfBooks, book.id],
  );

  useEffect(() => {
    setStatus(book.shelf_status);
  }, [book.book_id, book.shelf_status]);

  useEffect(() => {
    setCustomTitle(book.custom_title ?? '');
  }, [book.book_id, book.custom_title]);

  useEffect(() => {
    setSharedTitle(book.title);
    const parsed = parseAuthorsJson(book.authors_json);
    setAuthorsInput(parsed.join(', '));
  }, [book.book_id, book.title, book.authors_json]);

  useEffect(() => {
    let cancelled = false;
    localDb.cachedFiles
      .get(book.book_id)
      .then((meta) => {
        if (!cancelled) setCachedSize(meta?.sizeBytes ?? null);
      })
      .catch(() => {
        if (!cancelled) setCachedSize(null);
      });
    return () => {
      cancelled = true;
    };
  }, [book.book_id]);

  // Restore focus to the previously focused element when the modal unmounts.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    return () => {
      previous?.focus?.();
    };
  }, []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (focusables.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  async function patchBook(payload: UpdateBookPayload): Promise<void> {
    await apiClient.request(`/api/books/${book.book_id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async function handleStatusChange(next: ShelfStatus) {
    if (busy) return;
    setError(null);
    setSavedNote(null);
    setBusy('status');
    try {
      await patchBook({ shelf_status: next });
      setStatus(next);
      await localDb.userBooks.update(book.book_id, { shelf_status: next });
      setSavedNote('阅读状态已保存');
      toast('阅读状态已更新', 'success');
      onSync?.();
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast(message, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveCustomTitle(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setSavedNote(null);
    const nextTitle = customTitle.trim();
    setBusy('title');
    try {
      // An empty string is sent (not null) so the backend can clear a previous override.
      await patchBook({ custom_title: nextTitle });
      await localDb.userBooks.update(book.book_id, {
        custom_title: nextTitle || null,
      });
      setSavedNote(nextTitle ? '自定义书名已保存' : '已恢复默认书名');
      toast(nextTitle ? '自定义书名已保存' : '已恢复默认书名', 'success');
      onSync?.();
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast(message, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveSharedMetadata(e: FormEvent) {
    e.preventDefault();
    if (!admin || busy) return;
    const nextSharedTitle = sharedTitle.trim();
    if (!nextSharedTitle) {
      setError('共享书名不能为空');
      return;
    }
    setError(null);
    setSavedNote(null);
    const payload: UpdateBookPayload = {
      shared_title: nextSharedTitle,
      shared_authors_json: JSON.stringify(parseAuthorsInput(authorsInput)),
    };
    setBusy('shared');
    try {
      await patchBook(payload);
      await localDb.userBooks.update(book.book_id, {
        title: payload.shared_title!,
        authors_json: payload.shared_authors_json!,
      });
      setSavedNote('共享书目信息已保存');
      toast('共享书目信息已保存', 'success');
      onSync?.();
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast(message, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleToggleShelf(shelf: LocalShelf) {
    if (shelfBusy) return;
    setError(null);
    setSavedNote(null);
    setShelfBusy(shelf.id);
    try {
      const existing = await localDb.shelfBooks.get([shelf.id, book.id]);
      const now = Date.now();
      const removing = existing !== undefined && !existing.deleted_at;
      await syncEngine.enqueueShelfBook({
        shelf_id: shelf.id,
        user_book_id: book.id,
        added_at: existing?.added_at ?? now,
        deleted_at: removing ? now : null,
      });
      const message = removing
        ? `已从分组「${shelf.name}」移除`
        : `已加入分组「${shelf.name}」`;
      setSavedNote(message);
      toast(message, 'success');
      onSync?.();
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast(message, 'error');
    } finally {
      setShelfBusy(null);
    }
  }

  async function handleDownload() {
    if (busy) return;
    setError(null);
    setBusy('download');
    try {
      const blob = await downloadBookBlobWithFallback(book.book_id);
      const url = URL.createObjectURL(blob);
      const baseName =
        (book.custom_title || book.title || book.book_id)
          .replace(/[\\/:*?"<>|]+/g, '_')
          .trim() || 'book';
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${baseName}.${book.format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('已开始下载原文件', 'success');
    } catch (err) {
      const message = `下载失败：${errorMessage(err)}`;
      setError(message);
      toast(message, 'error');
    } finally {
      setBusy(null);
    }
  }

  const displayTitle = book.custom_title || book.title;

  return (
    <div
      className="modal-backdrop fixed inset-0 z-50 flex items-end justify-center bg-[#1C1917]/45 p-4 backdrop-blur-xs sm:items-center"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="book-detail-modal"
        className="modal-panel flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-stone-900/10 bg-[#FAF8F4] shadow-2xl shadow-stone-900/20 outline-none"
      >
        <header className="flex items-start justify-between gap-3 border-b border-stone-900/[0.07] bg-white/70 px-5 py-4">
          <div className="min-w-0">
            <p className="mb-1 inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#A64B2A]">
              <BookOpen className="h-3 w-3" />
              <span>书籍详情</span>
            </p>
            <h2
              id={titleId}
              className="font-editorial break-words [overflow-wrap:anywhere] text-lg font-semibold leading-snug text-[#1C1917]"
            >
              {displayTitle}
            </h2>
            {authors.length > 0 && (
              <p className="mt-0.5 truncate text-xs text-stone-500">{authors.join(', ')}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="pressable inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-stone-400 hover:bg-stone-100 hover:text-stone-700"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl bg-white/75 p-3.5 text-xs ring-1 ring-stone-900/[0.06]">
            <div className="min-w-0">
              <dt className="text-stone-400">作者</dt>
              <dd className="mt-0.5 break-words [overflow-wrap:anywhere] text-stone-700">
                {authors.length > 0 ? authors.join(', ') : '未知作者'}
              </dd>
            </div>
            <div>
              <dt className="text-stone-400">格式</dt>
              <dd className="mt-0.5 font-medium uppercase text-stone-700">{book.format}</dd>
            </div>
            <div>
              <dt className="text-stone-400">阅读进度</dt>
              <dd className="mt-0.5 tabular-nums text-stone-700">
                {Math.round(book.progress_percent * 100)}%
              </dd>
            </div>
            <div>
              <dt className="text-stone-400">页数</dt>
              <dd className="mt-0.5 tabular-nums text-stone-700">
                {book.page_count ?? '—'}
              </dd>
            </div>
            <div>
              <dt className="text-stone-400">文件大小</dt>
              <dd className="mt-0.5 tabular-nums text-stone-700">
                {cachedSize !== null ? formatBytes(cachedSize) : '—'}
              </dd>
            </div>
            <div>
              <dt className="text-stone-400">最近更新</dt>
              <dd className="mt-0.5 tabular-nums text-stone-700">{formatDate(book.updated_at)}</dd>
            </div>
          </dl>

          <section aria-labelledby={`${titleId}-status`}>
            <h3 id={`${titleId}-status`} className="text-xs font-semibold text-stone-700">
              阅读状态
            </h3>
            <div className="mt-2 grid grid-cols-4 gap-1.5" role="group" aria-label="阅读状态">
              {STATUS_OPTIONS.map(({ value, label }) => {
                const active = status === value;
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={active}
                    disabled={busy === 'status'}
                    onClick={() => void handleStatusChange(value)}
                    className={`pressable inline-flex min-h-[40px] items-center justify-center gap-1 rounded-xl px-2 py-2 text-xs font-medium disabled:opacity-60 ${
                      active
                        ? 'bg-[#A64B2A] text-white shadow-2xs'
                        : 'bg-white text-stone-600 ring-1 ring-stone-900/[0.08] hover:text-[#1C1917]'
                    }`}
                  >
                    {active && <Check className="h-3 w-3" />}
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section aria-labelledby={`${titleId}-shelves`}>
            <h3 id={`${titleId}-shelves`} className="text-xs font-semibold text-stone-700">
              自定义分组
            </h3>
            {liveShelves === undefined || liveShelfBooks === undefined ? (
              <p className="mt-2 text-[11px] text-stone-400">正在加载分组…</p>
            ) : shelves.length === 0 ? (
              <p className="mt-2 text-[11px] text-stone-400" data-testid="detail-no-shelves">
                还没有自定义分组，可在书架页创建分组后再将本书加入。
              </p>
            ) : (
              <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="加入自定义分组">
                {shelves.map((shelf) => {
                  const active = memberShelfIds.has(shelf.id);
                  return (
                    <button
                      key={shelf.id}
                      type="button"
                      aria-pressed={active}
                      data-testid={`book-shelf-toggle-${shelf.id}`}
                      disabled={shelfBusy !== null}
                      onClick={() => void handleToggleShelf(shelf)}
                      className={`pressable inline-flex max-w-full min-h-[36px] items-center gap-1 rounded-full px-3 py-1.5 text-xs font-medium disabled:opacity-60 ${
                        active
                          ? 'bg-[#A64B2A] text-white shadow-2xs'
                          : 'bg-white text-stone-600 ring-1 ring-stone-900/[0.08] hover:text-[#1C1917]'
                      }`}
                    >
                      {active ? <Check className="h-3 w-3 shrink-0" /> : <Plus className="h-3 w-3 shrink-0" />}
                      <span className="truncate">{shelf.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <form onSubmit={handleSaveCustomTitle} className="space-y-2">
            <label
              htmlFor={customTitleInputId}
              className="block text-xs font-semibold text-stone-700"
            >
              自定义书名
            </label>
            <div className="flex gap-2">
              <input
                id={customTitleInputId}
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                placeholder={book.title}
                data-testid="custom-title-input"
                className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-stone-900/12 bg-white px-3 py-2 text-xs text-[#1C1917] outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:ring-2 focus:ring-[#A64B2A]/15"
              />
              <button
                type="submit"
                disabled={busy === 'title'}
                data-testid="save-custom-title"
                className="pressable inline-flex min-h-[40px] shrink-0 items-center justify-center rounded-xl bg-[#1C1917] px-4 text-xs font-medium text-[#FAF8F4] hover:bg-[#2E2925] disabled:opacity-60"
              >
                {busy === 'title' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : '保存'}
              </button>
            </div>
            <p className="text-[11px] text-stone-400">仅影响当前账号的书架显示；留空保存可恢复默认书名。</p>
          </form>

          {admin && (
            <section className="rounded-xl border border-stone-900/[0.08] bg-white/75 p-3.5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-stone-700">共享书目信息</h3>
                <span className="rounded-full bg-[#F2EDE4] px-2 py-0.5 text-[10px] font-medium text-[#A64B2A]">
                  管理员
                </span>
              </div>
              <p className="mb-3 text-[11px] text-stone-400">
                修改后将同步给所有拥有此书的用户。
              </p>
              <form onSubmit={handleSaveSharedMetadata} className="space-y-3">
                <div>
                  <label
                    htmlFor={sharedTitleInputId}
                    className="mb-1 block text-[11px] font-medium text-stone-600"
                  >
                    共享书名
                  </label>
                  <input
                    id={sharedTitleInputId}
                    value={sharedTitle}
                    onChange={(e) => setSharedTitle(e.target.value)}
                    data-testid="shared-title-input"
                    className="min-h-[40px] w-full rounded-xl border border-stone-900/12 bg-white px-3 py-2 text-xs text-[#1C1917] outline-none focus:border-[#A64B2A] focus:ring-2 focus:ring-[#A64B2A]/15"
                  />
                </div>
                <div>
                  <label
                    htmlFor={sharedAuthorsInputId}
                    className="mb-1 block text-[11px] font-medium text-stone-600"
                  >
                    作者（逗号分隔）
                  </label>
                  <input
                    id={sharedAuthorsInputId}
                    value={authorsInput}
                    onChange={(e) => setAuthorsInput(e.target.value)}
                    placeholder="作者一, 作者二"
                    data-testid="shared-authors-input"
                    className="min-h-[40px] w-full rounded-xl border border-stone-900/12 bg-white px-3 py-2 text-xs text-[#1C1917] outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:ring-2 focus:ring-[#A64B2A]/15"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy === 'shared'}
                  data-testid="save-shared-metadata"
                  className="pressable inline-flex min-h-[40px] w-full items-center justify-center rounded-xl bg-[#F2EDE4] px-4 text-xs font-medium text-stone-700 hover:bg-stone-300/60 disabled:opacity-60"
                >
                  {busy === 'shared' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    '保存共享信息'
                  )}
                </button>
              </form>
            </section>
          )}

          {error && (
            <p role="alert" className="text-xs text-rose-600">
              {error}
            </p>
          )}
          {savedNote && (
            <p role="status" className="text-xs font-medium text-emerald-700">
              {savedNote}
            </p>
          )}
        </div>

        <footer className="border-t border-stone-900/[0.07] bg-white/70 px-5 py-4">
          <button
            type="button"
            onClick={() => void handleDownload()}
            disabled={busy === 'download'}
            data-testid="download-book-button"
            className="pressable inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[#1C1917] px-4 py-2.5 text-sm font-medium text-[#FAF8F4] shadow-sm hover:bg-[#2E2925] disabled:opacity-60"
          >
            {busy === 'download' ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Download className="h-4 w-4" />
            )}
            <span>{busy === 'download' ? '准备下载…' : `下载原文件（${book.format.toUpperCase()}）`}</span>
          </button>
        </footer>
      </div>
    </div>
  );
}
