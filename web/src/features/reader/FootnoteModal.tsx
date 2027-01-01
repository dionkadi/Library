import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { ReaderFootnoteEvent } from '../../engine/types';
import type { ReaderThemeStyle } from './readerThemes';

export interface FootnoteModalProps {
  footnote: ReaderFootnoteEvent;
  theme: ReaderThemeStyle;
  onClose: () => void;
}

/** Pop-up footnote reader rendered as a centered modal (bottom sheet on mobile). */
export function FootnoteModal({ footnote, theme, onClose }: FootnoteModalProps) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [onClose]);

  const paragraphs = (footnote.content || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  return (
    <div
      data-testid="reader-footnote-modal"
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/45 backdrop-blur-[1px] sm:items-center sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={footnote.label ? `脚注：${footnote.label}` : '脚注'}
        className="modal-panel flex max-h-[72dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl border shadow-2xl sm:rounded-2xl"
        style={{
          backgroundColor: theme.panelBg,
          color: theme.text,
          borderColor: theme.panelBorder,
        }}
      >
        <div
          className="flex items-center justify-between gap-3 border-b px-5 py-3.5"
          style={{ borderColor: theme.panelBorder }}
        >
          <div className="min-w-0">
            <p className="text-[10px] font-medium uppercase tracking-wide" style={{ color: theme.muted }}>
              脚注
            </p>
            <h2 className="truncate text-sm font-semibold">{footnote.label || '注释'}</h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="关闭脚注"
            className="pressable rounded-lg p-1.5 opacity-70 hover:opacity-100"
            style={{ color: theme.muted }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div
          className="drawer-scroll flex-1 overflow-y-auto px-5 py-4 text-sm leading-relaxed"
          style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }}
        >
          {paragraphs.length > 0 ? (
            <div className="space-y-3 whitespace-pre-wrap">
              {paragraphs.map((p, idx) => (
                <p key={idx}>{p}</p>
              ))}
            </div>
          ) : (
            <p style={{ color: theme.muted }}>该脚注暂无可显示的内容。</p>
          )}
        </div>
      </div>
    </div>
  );
}
