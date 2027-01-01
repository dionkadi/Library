import { memo } from 'react';
import { X } from 'lucide-react';
import type { TocEntry } from '../../engine/types';
import type { ReaderThemeStyle } from './readerThemes';

export interface ReaderTocDrawerProps {
  theme: ReaderThemeStyle;
  bookTitle: string;
  toc: TocEntry[];
  chapterHref: string;
  chapterLabel: string;
  onSelect: (href: string) => void;
  onClose: () => void;
}

export const ReaderTocDrawer = memo(function ReaderTocDrawer({
  theme,
  bookTitle,
  toc,
  chapterHref,
  chapterLabel,
  onSelect,
  onClose,
}: ReaderTocDrawerProps) {
  return (
    <div
      className="modal-backdrop fixed inset-0 z-40 flex justify-start bg-black/30 backdrop-blur-[1px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        data-testid="reader-toc-drawer"
        className="drawer-surface-left flex h-full w-full max-w-xs flex-col shadow-2xl sm:max-w-sm"
        style={{ backgroundColor: theme.panelBg, color: theme.text }}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-4"
          style={{ borderColor: theme.panelBorder }}
        >
          <div className="min-w-0">
            <h2 className="font-editorial truncate text-base font-semibold">目录</h2>
            <p className="truncate text-[11px]" style={{ color: theme.muted }}>
              {bookTitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭目录"
            className="pressable rounded-lg p-1.5 opacity-70 hover:opacity-100"
            style={{ color: theme.muted }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="drawer-scroll flex-1 overflow-y-auto p-2.5">
          {toc.length === 0 ? (
            <p className="py-12 text-center text-xs" style={{ color: theme.muted }}>
              本书未包含章节目录。
            </p>
          ) : (
            <ul className="space-y-0.5">
              {toc.map((item, idx) => {
                const active =
                  (chapterHref && item.href === chapterHref) ||
                  (chapterLabel && item.label === chapterLabel);
                const activeColor = theme.isDark ? '#E6B89C' : '#A64B2A';
                return (
                  <li key={`${item.href}-${idx}`}>
                    <button
                      type="button"
                      onClick={() => onSelect(item.href)}
                      style={{
                        paddingLeft: `${12 + Math.min(item.depth, 3) * 14}px`,
                        backgroundColor: active
                          ? theme.isDark
                            ? 'rgba(166, 75, 42, 0.20)'
                            : '#F7EBE5'
                          : undefined,
                        color: active ? activeColor : theme.text,
                      }}
                      className={`pressable flex w-full items-center gap-2 rounded-xl py-2 pr-3 text-left text-xs ${
                        active ? 'font-semibold' : 'hover:opacity-75'
                      }`}
                    >
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: active ? activeColor : 'transparent' }}
                      />
                      <span className="line-clamp-2 leading-snug">{item.label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>
    </div>
  );
});
