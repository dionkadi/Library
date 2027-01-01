import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Type,
  NotebookPen,
  Minus,
  Plus,
  X,
  Loader2,
  Eye,
  EyeOff,
} from 'lucide-react';
import { apiClient } from '../../api/client';
import { localDb } from '../../sync/db';
import { opfsCache } from '../../sync/opfs';
import type { SyncEngine } from '../../sync/engine';
import { ReadingSessionTracker } from '../../sync/timer';
import { EpubReaderAdapter } from '../../engine/epubAdapter';
import { PdfReaderAdapter } from '../../engine/pdfAdapter';
import { themeHighlightColor } from '../../engine/colors';
import type { Anchor, ReaderEngine, ReaderSelectionEvent, ReaderSettings } from '../../engine/types';
import { SelectionPopover } from './SelectionPopover';
import { SyncBanner } from './SyncBanner';
import { buildKeepaliveProgressPayload } from './keepalive';
import { toast } from '../../components/Toast';
import { v7 as uuidv7 } from 'uuid';

const SETTINGS_STORAGE_KEY = 'lib_reader_settings_v1';

const DEFAULT_SETTINGS: ReaderSettings = {
  flow: 'paginated',
  theme: 'light',
  fontSize: 18,
  lineHeight: 1.75,
};

const THEME_STYLES: Record<
  ReaderSettings['theme'],
  { label: string; bg: string; chromeBg: string; text: string; border: string; swatch: string }
> = {
  light: {
    label: '纯白',
    bg: '#FFFFFF',
    chromeBg: 'rgba(255, 255, 255, 0.92)',
    text: '#1C1917',
    border: 'rgba(28, 25, 23, 0.08)',
    swatch: '#FFFFFF',
  },
  sepia: {
    label: '纸张',
    bg: '#F5ECD9',
    chromeBg: 'rgba(245, 236, 217, 0.92)',
    text: '#3B2F2F',
    border: 'rgba(59, 47, 47, 0.12)',
    swatch: '#F5ECD9',
  },
  dark: {
    label: '夜读',
    bg: '#1F2937',
    chromeBg: 'rgba(24, 32, 44, 0.92)',
    text: '#E5E7EB',
    border: 'rgba(255, 255, 255, 0.1)',
    swatch: '#1F2937',
  },
  oled: {
    label: '纯黑',
    bg: '#000000',
    chromeBg: 'rgba(12, 12, 14, 0.92)',
    text: '#F3F4F6',
    border: 'rgba(255, 255, 255, 0.12)',
    swatch: '#000000',
  },
};

function loadReaderSettings(): ReaderSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<ReaderSettings>) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

interface LocalBookNote {
  id: string;
  anchor: Anchor;
  color: string;
  quote: string;
  prefix: string;
  suffix: string;
  noteMarkdown: string;
}

export function ReaderPage({
  syncEngine,
  runSync,
}: {
  syncEngine: SyncEngine;
  runSync: () => Promise<void>;
}) {
  const { bookId } = useParams<{ bookId: string }>();
  const mountRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<ReaderEngine | null>(null);
  const trackerRef = useRef<ReadingSessionTracker | null>(null);
  const progressTimerRef = useRef<number | null>(null);
  const latestAnchorRef = useRef<Anchor | null>(null);
  const latestPercentRef = useRef(0);
  const deviceIdRef = useRef<string>('');
  const annotationsRef = useRef<LocalBookNote[]>([]);
  const settingsRef = useRef<ReaderSettings>(loadReaderSettings());

  const [bookTitle, setBookTitle] = useState<string>('');
  const [bookFormat, setBookFormat] = useState<'epub' | 'pdf'>('epub');
  const [progressPct, setProgressPct] = useState(0);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [bookNotes, setBookNotes] = useState<LocalBookNote[]>([]);
  const [settings, setSettings] = useState<ReaderSettings>(() => loadReaderSettings());
  const [selection, setSelection] = useState<ReaderSelectionEvent | null>(null);
  const [syncNotice, setSyncNotice] = useState<{ message: string; anchor: Anchor } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  function updateSettings(patch: Partial<ReaderSettings>) {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      settingsRef.current = next;
      try {
        localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      engineRef.current?.applySettings(next);
      return next;
    });
  }

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      if (!bookId || !mountRef.current) return;
      setLoading(true);
      setError(null);
      try {
        const userBook = await localDb.userBooks.get(bookId);
        if (!userBook) throw new Error('书籍不存在于本地书架');
        const format = userBook.format;
        setBookTitle(userBook.custom_title || userBook.title);
        setBookFormat(format);
        setProgressPct(userBook.progress_percent);

        let source: File | string | null = await opfsCache.get(bookId, format);
        if (!source) {
          const signed = await apiClient.request<{ url: string }>(`/api/books/${bookId}/file-url`);
          if (format === 'epub') {
            const res = await fetch(signed.url);
            if (!res.ok) throw new Error('下载电子书失败');
            const blob = await res.blob();
            await opfsCache.put(bookId, format, blob, false);
            source = new File([blob], `${bookId}.epub`, { type: 'application/epub+zip' });
          } else {
            source = signed.url;
          }
        }
        if (cancelled || !mountRef.current) return;

        const adapter: ReaderEngine =
          format === 'epub'
            ? new EpubReaderAdapter(mountRef.current)
            : new PdfReaderAdapter(mountRef.current);
        engineRef.current = adapter;

        const deviceId = await syncEngine.getOrCreateDeviceId();
        deviceIdRef.current = deviceId;
        const tracker = new ReadingSessionTracker(bookId, deviceId, userBook.progress_percent, (session) => {
          void syncEngine.enqueueReadingSession({
            id: session.id,
            book_id: session.bookId,
            device_id: session.deviceId,
            started_at: session.startedAt,
            ended_at: session.endedAt,
            duration_seconds: session.durationSeconds,
            start_percent: session.startPercent,
            end_percent: session.endPercent,
          });
          void runSync();
        });
        trackerRef.current = tracker;

        adapter.onRelocate((anchor, percentage) => {
          latestAnchorRef.current = anchor;
          latestPercentRef.current = percentage;
          setProgressPct(percentage);
          tracker.recordActivity(percentage);

          if (progressTimerRef.current !== null) {
            window.clearTimeout(progressTimerRef.current);
          }
          progressTimerRef.current = window.setTimeout(() => {
            if (!bookId) return;
            void syncEngine.enqueueProgress({
              book_id: bookId,
              progress_anchor_json: JSON.stringify(anchor),
              progress_percent: percentage,
              last_read_at: Date.now(),
            });
          }, 4000);
        });

        adapter.onSelect((ev) => setSelection(ev));

        let initialAnchor: Anchor | null = null;
        if (userBook.progress_anchor_json) {
          try {
            initialAnchor = JSON.parse(userBook.progress_anchor_json) as Anchor;
          } catch {
            initialAnchor = null;
          }
        }

        // Both adapters position to initialAnchor during open()
        await adapter.open(source, initialAnchor);
        adapter.applySettings(settingsRef.current);

        // Load existing annotations for this book and render them
        const localAnnotations: LocalBookNote[] = (
          await localDb.annotations.where('book_id').equals(bookId).toArray()
        )
          .filter((a) => !a.deleted_at)
          .map((a) => {
            let anchor: Anchor = { type: 'epub-cfi', cfi: '', percentage: 0 };
            try {
              anchor = JSON.parse(a.anchor_json) as Anchor;
            } catch {
              // keep safe default
            }
            return {
              id: a.id,
              anchor,
              color: a.color,
              quote: a.quote_text,
              prefix: a.context_prefix,
              suffix: a.context_suffix,
              noteMarkdown: a.note_markdown,
            };
          });
        annotationsRef.current = localAnnotations;
        setBookNotes(localAnnotations);
        adapter.renderAnnotations(localAnnotations);

        setLoading(false);

        // Cross-device sync banner if last read on another device
        const all = await localDb.userBooks.get(bookId);
        if (all?.last_device_id && all.last_device_id !== deviceId && all.progress_percent > 0) {
          setSyncNotice({
            message: `另一台设备已读到 ${Math.round(all.progress_percent * 100)}%`,
            anchor: initialAnchor ?? { type: 'epub-cfi', cfi: '', percentage: all.progress_percent },
          });
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '加载阅读器失败');
          setLoading(false);
        }
      }
    }
    void boot();

    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      if (e.key === 'ArrowRight' || e.key === ' ') void engineRef.current?.next();
      if (e.key === 'ArrowLeft') void engineRef.current?.prev();
      if (e.key === 'Escape') {
        setSettingsOpen(false);
        setNotesOpen(false);
        setSelection(null);
      }
    };
    const onVisibility = () => {
      const visible = document.visibilityState === 'visible';
      trackerRef.current?.onVisibilityChange(visible);
    };
    const onPageHide = () => {
      if (!bookId) return;
      trackerRef.current?.flush(latestPercentRef.current);
      const anchor = latestAnchorRef.current;
      const deviceId = deviceIdRef.current;
      if (anchor && deviceId) {
        const payload = buildKeepaliveProgressPayload(
          bookId,
          anchor,
          latestPercentRef.current,
          deviceId,
        );
        try {
          void fetch('/api/sync/push', {
            method: 'POST',
            keepalive: true,
            credentials: 'same-origin',
            headers: {
              'Content-Type': 'application/json',
              ...(apiClient.getAccessToken()
                ? { Authorization: `Bearer ${apiClient.getAccessToken()}` }
                : {}),
            },
            body: JSON.stringify(payload),
          });
        } catch {
          // ignore keepalive failure
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);

    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      if (progressTimerRef.current !== null) window.clearTimeout(progressTimerRef.current);
      trackerRef.current?.flush(latestPercentRef.current);
      engineRef.current?.destroy();
      engineRef.current = null;
    };
  }, [bookId, syncEngine, runSync]);

  async function handleHighlight(color: string, noteMarkdown = '') {
    if (!bookId || !selection) return;
    const id = uuidv7();
    await syncEngine.enqueueAnnotation({
      id,
      book_id: bookId,
      anchor_type: selection.anchor.type,
      anchor_json: JSON.stringify(selection.anchor),
      quote_text: selection.quote,
      context_prefix: selection.prefix,
      context_suffix: selection.suffix,
      note_markdown: noteMarkdown,
      color,
      tags_json: '[]',
      updated_at: Date.now(),
      deleted_at: null,
    });
    const next: LocalBookNote[] = [
      ...annotationsRef.current,
      {
        id,
        anchor: selection.anchor,
        color,
        quote: selection.quote,
        prefix: selection.prefix,
        suffix: selection.suffix,
        noteMarkdown,
      },
    ];
    annotationsRef.current = next;
    setBookNotes(next);
    engineRef.current?.renderAnnotations(next);
    setSelection(null);
    toast(noteMarkdown ? '已保存高亮与笔记' : '已添加高亮', 'success');
    void runSync();
  }

  const theme = THEME_STYLES[settings.theme];
  const pctDisplay = Math.round(Math.max(0, Math.min(1, progressPct)) * 100);

  return (
    <div
      data-testid="reader-canvas"
      className="relative flex h-screen w-full flex-col overflow-hidden"
      style={{
        backgroundColor: theme.bg,
        color: theme.text,
        transition: 'background-color 200ms ease, color 200ms ease',
      }}
    >
      {/* Floating Top Chrome */}
      <header
        className="fixed inset-x-0 top-0 z-30 flex h-12 items-center justify-between px-3 backdrop-blur-md sm:px-4"
        style={{
          backgroundColor: theme.chromeBg,
          borderBottom: `1px solid ${theme.border}`,
          transform: chromeVisible ? 'translateY(0)' : 'translateY(-100%)',
          transition: 'transform 220ms var(--ease-drawer)',
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Link
            to="/"
            aria-label="返回书架"
            className="pressable inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium opacity-80 hover:opacity-100"
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="hidden sm:inline">书架</span>
          </Link>
          <span aria-hidden="true" className="h-3.5 w-px opacity-20" style={{ backgroundColor: theme.text }} />
          <h1 className="font-editorial truncate text-sm font-medium">
            {bookTitle || '阅读器'}
          </h1>
        </div>

        <div className="relative flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setSettingsOpen((v) => !v);
              setNotesOpen(false);
            }}
            aria-label="排版与主题设置"
            title="排版与主题"
            className="pressable inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium opacity-85 hover:opacity-100"
          >
            <Type className="h-4 w-4" />
            <span className="hidden sm:inline">排版</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setNotesOpen((v) => !v);
              setSettingsOpen(false);
            }}
            aria-label="本书笔记"
            title="本书笔记"
            className="pressable inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium opacity-85 hover:opacity-100"
          >
            <NotebookPen className="h-4 w-4" />
            {bookNotes.length > 0 && (
              <span className="tabular-nums rounded-full bg-[#A64B2A] px-1.5 py-0.2 text-[10px] font-semibold text-white">
                {bookNotes.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setChromeVisible(false);
              setSettingsOpen(false);
            }}
            aria-label="沉浸模式"
            title="沉浸模式"
            className="pressable rounded-lg p-1.5 opacity-70 hover:opacity-100"
          >
            <EyeOff className="h-4 w-4" />
          </button>

          {/* Origin-Aware Typography & Theme Popover */}
          {settingsOpen && (
            <div
              className="popover-surface absolute right-0 top-11 z-40 w-68 rounded-2xl border border-stone-900/12 bg-white p-4 text-[#1C1917] shadow-2xl shadow-black/20"
              style={{ transformOrigin: 'top right' }}
            >
              <div className="mb-3 flex items-center justify-between">
                <span className="text-xs font-semibold text-stone-800">阅读外观</span>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  aria-label="关闭设置"
                  className="pressable rounded p-0.5 text-stone-400 hover:text-stone-700"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Themes */}
              <div className="mb-4 grid grid-cols-4 gap-2">
                {(Object.keys(THEME_STYLES) as ReaderSettings['theme'][]).map((key) => {
                  const t = THEME_STYLES[key];
                  const active = settings.theme === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => updateSettings({ theme: key })}
                      className={`pressable flex flex-col items-center gap-1 rounded-xl p-1.5 text-[11px] ${
                        active ? 'ring-2 ring-[#A64B2A]' : 'ring-1 ring-stone-900/10'
                      }`}
                    >
                      <span
                        className="h-6 w-full rounded-lg border border-stone-900/15"
                        style={{ backgroundColor: t.swatch }}
                      />
                      <span className="text-stone-700">{t.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* Font Size / Scale */}
              <div className="mb-3 flex items-center justify-between">
                <span className="text-xs text-stone-600">{bookFormat === 'pdf' ? '页面缩放' : '字号'}</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => updateSettings({ fontSize: Math.max(12, settings.fontSize - 1) })}
                    className="pressable flex h-7 w-7 items-center justify-center rounded-lg border border-stone-900/12 bg-[#FAF8F4] text-stone-700"
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <span className="tabular-nums w-9 text-center text-xs font-medium">
                    {settings.fontSize}
                  </span>
                  <button
                    type="button"
                    onClick={() => updateSettings({ fontSize: Math.min(28, settings.fontSize + 1) })}
                    className="pressable flex h-7 w-7 items-center justify-center rounded-lg border border-stone-900/12 bg-[#FAF8F4] text-stone-700"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {bookFormat === 'epub' && (
                <>
                  <div className="mb-3 flex items-center justify-between">
                    <span className="text-xs text-stone-600">行距</span>
                    <div className="flex items-center gap-1.5">
                      {[1.5, 1.75, 2.0].map((lh) => (
                        <button
                          key={lh}
                          type="button"
                          onClick={() => updateSettings({ lineHeight: lh })}
                          className={`pressable rounded-lg px-2 py-1 text-[11px] font-medium tabular-nums ${
                            Math.abs(settings.lineHeight - lh) < 0.05
                              ? 'bg-[#1C1917] text-white'
                              : 'bg-[#F2EDE4] text-stone-700'
                          }`}
                        >
                          {lh.toFixed(lh === 1.75 ? 2 : 1)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-xs text-stone-600">翻页方式</span>
                    <div className="grid grid-cols-2 gap-1 rounded-lg bg-[#F2EDE4] p-0.5 text-[11px]">
                      {(['paginated', 'scrolled'] as const).map((flow) => (
                        <button
                          key={flow}
                          type="button"
                          onClick={() => updateSettings({ flow })}
                          className={`pressable rounded-md px-2.5 py-1 font-medium ${
                            settings.flow === flow ? 'bg-white text-[#1C1917] shadow-2xs' : 'text-stone-500'
                          }`}
                        >
                          {flow === 'paginated' ? '分页' : '滚动'}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </header>

      {/* Subtle restore-chrome pill when hidden */}
      {!chromeVisible && (
        <button
          type="button"
          onClick={() => setChromeVisible(true)}
          aria-label="显示阅读工具栏"
          title="显示工具栏"
          className="pressable fixed right-3 top-3 z-30 flex h-8 w-8 items-center justify-center rounded-full border border-stone-500/20 bg-black/15 opacity-50 backdrop-blur-xs hover:opacity-95"
        >
          <Eye className="h-3.5 w-3.5" />
        </button>
      )}

      {/* Main Reading Viewport */}
      <div className="relative flex-1 overflow-auto pt-12 pb-12">
        {loading && (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-xs opacity-70">
            <Loader2 className="h-5 w-5 animate-spin text-[#A64B2A]" />
            <span>正在打开电子书…</span>
          </div>
        )}
        {error && (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm font-medium text-rose-500">{error}</p>
            <Link
              to="/"
              className="pressable rounded-xl bg-[#1C1917] px-4 py-2 text-xs font-medium text-white"
            >
              返回书架
            </Link>
          </div>
        )}
        <div ref={mountRef} className="h-full w-full" />
      </div>

      {/* Floating Bottom Navigation & Progress Bar */}
      <footer
        className="fixed inset-x-0 bottom-0 z-30 flex h-12 items-center justify-between gap-4 px-3 backdrop-blur-md sm:px-6"
        style={{
          backgroundColor: theme.chromeBg,
          borderTop: `1px solid ${theme.border}`,
          transform: chromeVisible ? 'translateY(0)' : 'translateY(100%)',
          transition: 'transform 220ms var(--ease-drawer)',
          paddingBottom: 'env(safe-area-inset-bottom)',
        }}
      >
        <button
          type="button"
          onClick={() => void engineRef.current?.prev()}
          aria-label="上一页"
          className="pressable inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium opacity-80 hover:opacity-100"
        >
          <ChevronLeft className="h-4 w-4" />
          <span className="hidden sm:inline">上一页</span>
        </button>

        <div className="flex flex-1 items-center gap-3 max-w-md">
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-current/15">
            <div
              className="h-full origin-left rounded-full bg-[#A64B2A]"
              style={{
                transform: `scaleX(${Math.max(0.01, pctDisplay / 100)})`,
                transition: 'transform 240ms var(--ease-out)',
              }}
            />
          </div>
          <span className="tabular-nums text-[11px] font-medium opacity-75">
            {pctDisplay}%
          </span>
        </div>

        <button
          type="button"
          onClick={() => void engineRef.current?.next()}
          aria-label="下一页"
          className="pressable inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium opacity-80 hover:opacity-100"
        >
          <span className="hidden sm:inline">下一页</span>
          <ChevronRight className="h-4 w-4" />
        </button>
      </footer>

      {/* Slide-Over Book Notes Drawer */}
      {notesOpen && (
        <div
          className="modal-backdrop fixed inset-0 z-40 flex justify-end bg-black/30 backdrop-blur-[1px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) setNotesOpen(false);
          }}
        >
          <aside className="drawer-surface flex h-full w-full max-w-sm flex-col bg-[#FAF8F4] text-[#1C1917] shadow-2xl">
            <div className="flex items-center justify-between border-b border-stone-900/[0.08] px-5 py-4">
              <div>
                <h2 className="font-editorial text-base font-semibold">本书划线与笔记</h2>
                <p className="text-[11px] text-stone-500 tabular-nums">共 {bookNotes.length} 条记录</p>
              </div>
              <button
                type="button"
                onClick={() => setNotesOpen(false)}
                aria-label="关闭笔记抽屉"
                className="pressable rounded-lg p-1.5 text-stone-400 hover:bg-stone-200/70 hover:text-stone-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 space-y-3 overflow-y-auto p-4">
              {bookNotes.length === 0 ? (
                <p className="py-12 text-center text-xs text-stone-500">
                  在正文中选中任意文字即可高亮或记笔记。
                </p>
              ) : (
                bookNotes.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => {
                      void engineRef.current?.goTo(n.anchor);
                      setNotesOpen(false);
                    }}
                    className="pressable block w-full rounded-xl border border-stone-900/[0.08] bg-white p-3.5 text-left shadow-2xs hover:border-stone-900/20"
                  >
                    <blockquote
                      className="border-l-2 pl-2.5 text-xs leading-relaxed text-stone-700"
                      style={{ borderColor: themeHighlightColor(n.color) }}
                    >
                      {n.quote}
                    </blockquote>
                    {n.noteMarkdown && (
                      <p className="mt-2 text-xs text-stone-500">{n.noteMarkdown}</p>
                    )}
                  </button>
                ))
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Selection Popover */}
      {selection && bookId && (
        <div className="fixed bottom-16 left-1/2 z-50 -translate-x-1/2">
          <SelectionPopover
            bookId={bookId}
            quote={selection.quote}
            anchor={selection.anchor}
            onHighlight={(c, note) => void handleHighlight(c, note)}
            onClose={() => setSelection(null)}
          />
        </div>
      )}

      {/* Cross-Device Progress Banner */}
      {syncNotice && (
        <SyncBanner
          message={syncNotice.message}
          onJump={() => {
            void engineRef.current?.goTo(syncNotice.anchor);
            setSyncNotice(null);
          }}
          onDismiss={() => setSyncNotice(null)}
        />
      )}
    </div>
  );
}
