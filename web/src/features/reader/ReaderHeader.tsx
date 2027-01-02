import { memo, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, List, Maximize2, Minimize2, NotebookPen, Search, Type } from 'lucide-react';
import type { ReaderSettings } from '../../engine/types';
import type { ReaderThemeStyle } from './readerThemes';
import { ReaderSettingsPanel } from './ReaderSettingsPanel';

export interface ReaderHeaderProps {
  chromeVisible: boolean;
  theme: ReaderThemeStyle;
  bookTitle: string;
  chapterLabel: string;
  bookNotesCount: number;
  bookFormat: 'epub' | 'pdf';
  settings: ReaderSettings;
  settingsOpen: boolean;
  searchOpen?: boolean;
  fullscreenSupported?: boolean;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  pdfPage?: number;
  pdfPageCount?: number;
  onJumpToPage?: (page: number) => void;
  onToggleToc: () => void;
  onToggleSettings: () => void;
  onToggleNotes: () => void;
  onToggleSearch: () => void;
  onCloseSettings: () => void;
  onUpdateSettings: (patch: Partial<ReaderSettings>) => void;
}

export const ReaderHeader = memo(function ReaderHeader({
  chromeVisible,
  theme,
  bookTitle,
  chapterLabel,
  bookNotesCount,
  bookFormat,
  settings,
  settingsOpen,
  searchOpen,
  fullscreenSupported,
  isFullscreen,
  onToggleFullscreen,
  pdfPage,
  pdfPageCount,
  onJumpToPage,
  onToggleToc,
  onToggleSettings,
  onToggleNotes,
  onToggleSearch,
  onCloseSettings,
  onUpdateSettings,
}: ReaderHeaderProps) {
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpValue, setJumpValue] = useState('1');
  const jumpInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!jumpOpen) return;
    setJumpValue(String(pdfPage ?? 1));
    const id = window.setTimeout(() => {
      jumpInputRef.current?.focus();
      jumpInputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(id);
  }, [jumpOpen, pdfPage]);

  useEffect(() => {
    if (!jumpOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setJumpOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [jumpOpen]);

  const canJumpPage =
    bookFormat === 'pdf' &&
    typeof pdfPage === 'number' &&
    typeof pdfPageCount === 'number' &&
    pdfPageCount > 0 &&
    typeof onJumpToPage === 'function';

  function submitPageJump() {
    if (!onJumpToPage || !pdfPageCount) return;
    const parsed = Number(jumpValue);
    if (!Number.isFinite(parsed)) {
      setJumpValue(String(pdfPage ?? 1));
      return;
    }
    const clamped = Math.max(1, Math.min(pdfPageCount, Math.floor(parsed)));
    onJumpToPage(clamped);
    setJumpOpen(false);
  }

  return (
    <header
      data-testid="reader-header"
      data-visible={chromeVisible ? 'true' : 'false'}
      className="reader-chrome fixed inset-x-0 top-0 z-30 grid min-h-13 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-2 backdrop-blur-xl sm:min-h-12 sm:gap-3 sm:px-5"
      style={{
        backgroundColor: theme.chromeBg,
        color: theme.text,
        borderBottom: `1px solid ${theme.border}`,
        paddingTop: 'env(safe-area-inset-top)',
        transform: chromeVisible ? 'translateY(0)' : 'translateY(-100%)',
      }}
    >
      {/* Left Navigation */}
      <div className="flex shrink-0 items-center gap-1">
        <Link
          to="/"
          aria-label="返回书架"
          className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
        >
          <ArrowLeft className="h-[18px] w-[18px] sm:h-4 sm:w-4" strokeWidth={1.75} />
          <span className="hidden sm:inline">书架</span>
        </Link>

        <button
          type="button"
          onClick={onToggleToc}
          aria-label="目录"
          title="目录 (T)"
          className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
        >
          <List className="h-[18px] w-[18px] sm:h-4 sm:w-4" strokeWidth={1.75} />
          <span className="hidden sm:inline">目录</span>
        </button>
      </div>

      {/* Center Bounded Title & Chapter (strictly single-line truncated, never clips or overflows) */}
      <div className="relative mx-auto flex w-full min-w-0 max-w-md flex-col items-center justify-center overflow-visible py-1 text-center lg:max-w-lg">
        <h1 className="font-editorial w-full truncate text-[14px] font-medium leading-4 tracking-[0.01em] sm:text-[13.5px]">
          {bookTitle || '阅读器'}
        </h1>
        {canJumpPage ? (
          <div className="relative mt-0.5">
            <button
              type="button"
              onClick={() => setJumpOpen((v) => !v)}
              aria-label="跳转到页码"
              aria-haspopup="dialog"
              aria-expanded={jumpOpen}
              title="点击跳转页码"
              className="pressable rounded-md px-1.5 py-0.5 text-[10px] leading-3 tabular-nums underline decoration-dotted underline-offset-2 hover:opacity-100"
              style={{ color: theme.muted }}
            >
              第 {pdfPage} / {pdfPageCount} 页
            </button>
            {jumpOpen && (
              <div
                data-testid="pdf-page-jump-popover"
                className="popover-surface absolute left-1/2 top-6 z-40 w-48 -translate-x-1/2 rounded-xl border p-2.5 text-left shadow-xl"
                style={{
                  backgroundColor: theme.panelBg,
                  color: theme.text,
                  borderColor: theme.panelBorder,
                }}
              >
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    submitPageJump();
                  }}
                  className="flex items-center gap-1.5"
                >
                  <input
                    ref={jumpInputRef}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={pdfPageCount}
                    value={jumpValue}
                    onChange={(e) => setJumpValue(e.target.value)}
                    aria-label={`输入页码（1-${pdfPageCount}）`}
                    className="min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-xs font-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-[#A64B2A]/40"
                    style={{
                      colorScheme: theme.isDark ? 'dark' : 'light',
                      backgroundColor: theme.isDark ? '#11151C' : theme.panelSurface,
                      borderColor: theme.isDark ? 'rgba(255, 255, 255, 0.24)' : theme.panelBorder,
                      color: theme.isDark ? '#F8FAFC' : theme.text,
                    }}
                  />
                  <button
                    type="submit"
                    className="pressable rounded-lg bg-[#A64B2A] px-2.5 py-1.5 text-xs font-medium text-white"
                  >
                    跳转
                  </button>
                </form>
                <p className="mt-1.5 text-[10px]" style={{ color: theme.muted }}>
                  共 {pdfPageCount} 页，输入 1–{pdfPageCount}
                </p>
              </div>
            )}
          </div>
        ) : (
          chapterLabel && (
            <p className="mt-0.5 w-full truncate text-[10px] leading-3" style={{ color: theme.muted }}>
              {chapterLabel}
            </p>
          )
        )}
      </div>

      {/* Right Controls */}
      <div className="relative flex shrink-0 items-center gap-0.5 sm:gap-1">
        {fullscreenSupported && onToggleFullscreen && (
          <button
            type="button"
            onClick={onToggleFullscreen}
            aria-label={isFullscreen ? '退出全屏' : '进入全屏'}
            aria-pressed={Boolean(isFullscreen)}
            title={isFullscreen ? '退出全屏' : '沉浸全屏'}
            className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-xl px-2 py-1.5 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2"
          >
            {isFullscreen ? (
              <Minimize2 className="h-[18px] w-[18px] sm:h-4 sm:w-4" strokeWidth={1.75} />
            ) : (
              <Maximize2 className="h-[18px] w-[18px] sm:h-4 sm:w-4" strokeWidth={1.75} />
            )}
          </button>
        )}

        <button
          type="button"
          onClick={onToggleSearch}
          aria-label="搜索本书"
          aria-pressed={Boolean(searchOpen)}
          title="搜索本书 (/ 或 Ctrl+F)"
          className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
        >
          <Search className="h-[18px] w-[18px] sm:h-4 sm:w-4" strokeWidth={1.75} />
          <span className="hidden sm:inline">搜索</span>
        </button>

        <button
          type="button"
          onClick={onToggleSettings}
          aria-label="排版与主题设置"
          title="排版与主题 (S)"
          className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
        >
          <Type className="h-[18px] w-[18px] sm:h-4 sm:w-4" strokeWidth={1.75} />
          <span className="hidden sm:inline">排版</span>
        </button>

        <button
          type="button"
          onClick={onToggleNotes}
          aria-label="本书笔记"
          title="本书笔记 (N)"
          className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
        >
          <NotebookPen className="h-[18px] w-[18px] sm:h-4 sm:w-4" strokeWidth={1.75} />
          {bookNotesCount > 0 && (
            <span className="tabular-nums rounded-full bg-[#A64B2A] px-1.5 py-0.2 text-[10px] font-semibold text-white">
              {bookNotesCount}
            </span>
          )}
        </button>

        {/* Desktop Origin-Aware Typography & Animation Popover */}
        {settingsOpen && (
          <ReaderSettingsPanel
            settings={settings}
            bookFormat={bookFormat}
            onUpdate={onUpdateSettings}
            onClose={onCloseSettings}
          />
        )}
      </div>
    </header>
  );
});
