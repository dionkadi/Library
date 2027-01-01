import { memo } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, List, NotebookPen, Type } from 'lucide-react';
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
  onToggleToc: () => void;
  onToggleSettings: () => void;
  onToggleNotes: () => void;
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
  onToggleToc,
  onToggleSettings,
  onToggleNotes,
  onCloseSettings,
  onUpdateSettings,
}: ReaderHeaderProps) {
  return (
    <header
      data-testid="reader-header"
      data-visible={chromeVisible ? 'true' : 'false'}
      className="reader-chrome fixed inset-x-0 top-0 z-30 grid min-h-12 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-2.5 backdrop-blur-md sm:gap-3 sm:px-5"
      style={{
        backgroundColor: theme.chromeBg,
        color: theme.text,
        borderBottom: `1px solid ${theme.border}`,
        paddingTop: 'env(safe-area-inset-top)',
        transform: chromeVisible ? 'translateY(0)' : 'translateY(-100%)',
      }}
    >
      {/* Left Navigation */}
      <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
        <Link
          to="/"
          aria-label="返回书架"
          className="pressable inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium opacity-80 hover:opacity-100 sm:min-h-0 sm:min-w-0"
        >
          <ArrowLeft className="h-4 w-4" />
          <span className="hidden sm:inline">书架</span>
        </Link>

        <button
          type="button"
          onClick={onToggleToc}
          aria-label="目录"
          title="目录 (T)"
          className="pressable inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium opacity-80 hover:opacity-100 sm:min-h-0 sm:min-w-0"
        >
          <List className="h-4 w-4" />
          <span className="hidden sm:inline">目录</span>
        </button>
      </div>

      {/* Center Bounded Title & Chapter (strictly single-line truncated, never clips or overflows) */}
      <div className="mx-auto flex w-full min-w-0 max-w-md flex-col items-center justify-center overflow-hidden py-1 text-center lg:max-w-lg">
        <h1 className="font-editorial w-full truncate text-[13px] font-medium leading-4">
          {bookTitle || '阅读器'}
        </h1>
        {chapterLabel && (
          <p className="mt-0.5 w-full truncate text-[10px] leading-3" style={{ color: theme.muted }}>
            {chapterLabel}
          </p>
        )}
      </div>

      {/* Right Controls */}
      <div className="relative flex shrink-0 items-center gap-0.5 sm:gap-1">
        <button
          type="button"
          onClick={onToggleSettings}
          aria-label="排版与主题设置"
          title="排版与主题 (S)"
          className="pressable inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
        >
          <Type className="h-4 w-4" />
          <span className="hidden sm:inline">排版</span>
        </button>

        <button
          type="button"
          onClick={onToggleNotes}
          aria-label="本书笔记"
          title="本书笔记 (N)"
          className="pressable inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
        >
          <NotebookPen className="h-4 w-4" />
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
