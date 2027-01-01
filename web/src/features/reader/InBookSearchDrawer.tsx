import { memo, useEffect, useRef, useState, type FormEvent } from 'react';
import { Loader2, Search, X } from 'lucide-react';
import type { SearchMatch } from '../../engine/types';
import type { ReaderThemeStyle } from './readerThemes';

const MAX_RESULTS = 200;
const DEBOUNCE_MS = 240;

export interface InBookSearchDrawerProps {
  theme: ReaderThemeStyle;
  bookTitle: string;
  search?: (query: string, signal: AbortSignal) => AsyncGenerator<SearchMatch> | null;
  onSelect: (match: SearchMatch) => void;
  onClose: () => void;
}

function matchLabel(match: SearchMatch): string {
  if (match.label) return match.label;
  if (match.page != null) return `第 ${match.page} 页`;
  return '正文';
}

function ResultExcerpt({ match }: { match: SearchMatch }) {
  const { prefix, match: hit, suffix, excerpt } = match;
  if (hit) {
    return (
      <span className="line-clamp-3 whitespace-normal break-words leading-relaxed">
        {prefix}
        <mark
          className="rounded-[2px] px-0.5 text-inherit"
          style={{ backgroundColor: 'rgba(230, 184, 156, 0.55)' }}
        >
          {hit}
        </mark>
        {suffix}
      </span>
    );
  }
  return <span className="line-clamp-3 whitespace-normal break-words leading-relaxed">{excerpt}</span>;
}

export const InBookSearchDrawer = memo(function InBookSearchDrawer({
  theme,
  bookTitle,
  search,
  onSelect,
  onClose,
}: InBookSearchDrawerProps) {
  const [query, setQuery] = useState('');
  const [nonce, setNonce] = useState(0);
  const [results, setResults] = useState<SearchMatch[]>([]);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);
  const lastNonceRef = useRef(0);
  const composingRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  // Abort any in-flight search when the drawer unmounts.
  useEffect(() => {
    return () => {
      requestIdRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    abortRef.current?.abort();
    abortRef.current = null;
    const requestId = ++requestIdRef.current;

    if (!trimmed) {
      setResults([]);
      setLoading(false);
      setSearched(false);
      setTruncated(false);
      setError(null);
      return;
    }

    // Wait for IME composition to finish before searching; otherwise pinyin
    // intermediate text would trigger searches and Enter could submit mid-IME.
    if (composing) {
      setResults([]);
      setLoading(false);
      setSearched(false);
      setTruncated(false);
      setError(null);
      return;
    }

    if (!search) {
      setResults([]);
      setLoading(false);
      setSearched(true);
      setTruncated(false);
      setError('当前书籍暂不支持全文搜索');
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    // Clear results for the previous query immediately so stale hits from an
    // earlier query cannot be clicked while the new query is loading.
    setResults([]);
    setLoading(true);
    setSearched(false);
    setTruncated(false);
    setError(null);

    const isImmediate = nonce !== lastNonceRef.current;
    lastNonceRef.current = nonce;
    const delay = isImmediate ? 0 : DEBOUNCE_MS;

    const timer = window.setTimeout(() => {
      void (async () => {
        const iterable = search(trimmed, controller.signal);
        if (!iterable) {
          if (requestId === requestIdRef.current) {
            setResults([]);
            setLoading(false);
            setSearched(true);
            setError('当前书籍暂不支持全文搜索');
          }
          return;
        }
        const acc: SearchMatch[] = [];
        let lastFlush = 0;
        try {
          for await (const match of iterable) {
            if (controller.signal.aborted || requestId !== requestIdRef.current) break;
            acc.push(match);
            if (acc.length >= MAX_RESULTS) {
              if (requestId === requestIdRef.current) setTruncated(true);
              break;
            }
            const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
            if (acc.length <= 3 || now - lastFlush > 90) {
              lastFlush = now;
              if (requestId === requestIdRef.current) setResults([...acc]);
            }
          }
          if (requestId === requestIdRef.current) {
            setResults([...acc]);
            setSearched(true);
          }
        } catch (err) {
          if (!controller.signal.aborted && requestId === requestIdRef.current) {
            setResults([...acc]);
            setSearched(true);
            setError(err instanceof Error ? err.message : '搜索失败，请重试');
          }
        } finally {
          if (requestId === requestIdRef.current) {
            setLoading(false);
          }
          if (abortRef.current === controller) {
            abortRef.current = null;
          }
        }
      })();
    }, delay);

    return () => {
      window.clearTimeout(timer);
    };
  }, [query, nonce, search, composing]);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (composingRef.current || composing) return;
    const native = e.nativeEvent as { isComposing?: boolean } | undefined;
    if (native?.isComposing) return;
    if (!query.trim()) return;
    setNonce((n) => n + 1);
  }

  function handleSelect(match: SearchMatch) {
    const controller = abortRef.current;
    abortRef.current = null;
    controller?.abort();
    requestIdRef.current += 1;
    onSelect(match);
  }

  return (
    <div
      className="modal-backdrop fixed inset-0 z-40 flex justify-end bg-black/30 backdrop-blur-[1px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        data-testid="reader-search-drawer"
        className="drawer-surface flex h-full w-full max-w-sm flex-col shadow-2xl"
        style={{ backgroundColor: theme.panelBg, color: theme.text }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-4"
          style={{ borderColor: theme.panelBorder }}
        >
          <div className="min-w-0">
            <h2 className="font-editorial text-base font-semibold">搜索本书</h2>
            <p className="truncate text-[11px]" style={{ color: theme.muted }}>
              {bookTitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭搜索"
            className="pressable rounded-lg p-1.5 opacity-70 hover:opacity-100"
            style={{ color: theme.muted }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form className="px-4 pt-3" onSubmit={handleSubmit} role="search">
          <div
            className="flex items-center gap-2 rounded-xl border px-3 py-2"
            style={{
              backgroundColor: theme.panelSurface,
              borderColor: theme.panelBorder,
            }}
          >
            <Search className="h-4 w-4 shrink-0" style={{ color: theme.muted }} />
            <input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="输入关键词搜索全书…"
              aria-label="搜索本书内容"
              enterKeyHint="search"
              autoComplete="off"
              spellCheck={false}
              onCompositionStart={() => {
                composingRef.current = true;
                setComposing(true);
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
                setComposing(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  onClose();
                  return;
                }
                if (e.key === 'Enter' && (composingRef.current || e.nativeEvent.isComposing)) {
                  // Let the IME confirm composition instead of submitting.
                  return;
                }
              }}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-current/40"
              style={{ color: theme.text }}
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
                aria-label="清空搜索词"
                className="pressable rounded p-0.5 opacity-60 hover:opacity-100"
                style={{ color: theme.muted }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </form>

        <div
          className="drawer-scroll flex-1 overflow-y-auto overscroll-contain p-3"
          aria-live="polite"
        >
          {!query.trim() ? (
            <p className="py-12 text-center text-xs" style={{ color: theme.muted }}>
              输入关键词即可在全书范围内搜索正文。
            </p>
          ) : error && results.length === 0 ? (
            <p className="py-12 text-center text-xs text-rose-500">{error}</p>
          ) : loading && results.length === 0 ? (
            <div
              className="flex items-center justify-center gap-2 py-12 text-xs"
              style={{ color: theme.muted }}
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>正在搜索…</span>
            </div>
          ) : searched && results.length === 0 && !error ? (
            <p className="py-12 text-center text-xs" style={{ color: theme.muted }}>
              未找到与「{query.trim()}」匹配的内容。
            </p>
          ) : (
            <>
              {loading && (
                <div
                  className="mb-2 flex items-center gap-1.5 px-1 text-[11px]"
                  style={{ color: theme.muted }}
                >
                  <Loader2 className="h-3 w-3 animate-spin" />
                  正在继续搜索…
                </div>
              )}
              {error && (
                <p className="mb-2 px-1 text-[11px] text-rose-500">{error}</p>
              )}
              <ul className="space-y-1.5">
                {results.map((match, idx) => (
                  <li key={`${match.id}-${idx}`}>
                    <button
                      type="button"
                      onClick={() => handleSelect(match)}
                      className="pressable block w-full rounded-xl border px-3 py-2.5 text-left transition-colors hover:opacity-85"
                      style={{
                        backgroundColor: theme.panelSurface,
                        borderColor: theme.panelBorder,
                        color: theme.text,
                      }}
                    >
                      <span
                        className="mb-1 block truncate text-[10px] font-medium"
                        style={{ color: theme.muted }}
                      >
                        {matchLabel(match)}
                      </span>
                      <span className="block text-xs">
                        <ResultExcerpt match={match} />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {truncated && (
                <p className="mt-3 text-center text-[11px]" style={{ color: theme.muted }}>
                  结果较多，仅显示前 {MAX_RESULTS} 条，请尝试更精确的关键词。
                </p>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
});
