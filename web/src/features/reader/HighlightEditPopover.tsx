import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, Copy, NotebookPen, Trash2, X } from 'lucide-react';
import type { AnnotationScreenRect, ReaderSettings } from '../../engine/types';
import { themeHighlightColor } from '../../engine/colors';
import { getReaderThemeStyle } from './readerThemes';
import { HoldActionButton } from '../../components/HoldActionButton';
import { toast } from '../../components/Toast';

const HIGHLIGHT_COLORS: Array<{ id: string; label: string }> = [
  { id: 'yellow', label: '暖黄' },
  { id: 'green', label: '青绿' },
  { id: 'blue', label: '浅蓝' },
  { id: 'pink', label: '柔粉' },
];

export interface HighlightEditNote {
  id: string;
  quote: string;
  color: string;
  noteMarkdown: string;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

export function HighlightEditPopover({
  note,
  anchorRect,
  theme: themeKey,
  onColorChange,
  onNoteSave,
  onDelete,
  onClose,
}: {
  note: HighlightEditNote;
  anchorRect: AnnotationScreenRect;
  theme: ReaderSettings['theme'];
  onColorChange: (color: string) => void | Promise<void>;
  onNoteSave: (noteMarkdown: string) => void | Promise<void>;
  onDelete: () => void | Promise<void>;
  onClose: () => void;
}) {
  const theme = getReaderThemeStyle(themeKey);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState(note.noteMarkdown);
  const lastSavedRef = useRef(note.noteMarkdown);
  const copyTimerRef = useRef<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [layout, setLayout] = useState<{ mobile: boolean; left: number; top: number; ready: boolean }>({
    mobile: false,
    left: 0,
    top: 0,
    ready: false,
  });

  useEffect(() => {
    setDraft(note.noteMarkdown);
    lastSavedRef.current = note.noteMarkdown;
  }, [note.id]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  const commitDraft = useCallback(() => {
    if (draft === lastSavedRef.current) return;
    lastSavedRef.current = draft;
    void onNoteSave(draft);
  }, [draft, onNoteSave]);

  const closePopover = useCallback(() => {
    commitDraft();
    onClose();
  }, [commitDraft, onClose]);

  useLayoutEffect(() => {
    const update = () => {
      const el = panelRef.current;
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
      if (vw < 640) {
        setLayout({ mobile: true, left: 0, top: 0, ready: true });
        return;
      }
      const pw = el?.offsetWidth || 304;
      const ph = el?.offsetHeight || 230;
      const margin = 12;
      const hasAnchorRect = anchorRect.width > 0 || anchorRect.height > 0;
      const anchorX = hasAnchorRect ? anchorRect.x : vw / 2;
      const anchorY = hasAnchorRect ? anchorRect.y : vh / 2;
      let left = hasAnchorRect
        ? anchorX + anchorRect.width / 2 - pw / 2
        : anchorX - pw / 2;
      left = Math.max(margin, Math.min(vw - pw - margin, left));
      let top = hasAnchorRect ? anchorY - ph - 10 : anchorY - ph / 2;
      if (hasAnchorRect && top < margin) {
        top = anchorRect.y + anchorRect.height + 10;
      }
      top = Math.max(margin, Math.min(vh - ph - margin, top));
      setLayout({ mobile: false, left, top, ready: true });
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [anchorRect.x, anchorRect.y, anchorRect.width, anchorRect.height, note.id]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePopover();
      }
    };
    const handlePointerDown = (e: PointerEvent) => {
      const el = panelRef.current;
      if (el && e.target instanceof Node && el.contains(e.target)) return;
      closePopover();
    };
    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [closePopover]);

  async function handleCopy() {
    const ok = await copyTextToClipboard(note.quote);
    if (ok) {
      setCopied(true);
      toast('已复制摘录到剪贴板', 'success');
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1300);
    } else {
      toast('复制失败，请手动复制摘录', 'error');
    }
  }

  const panelStyle: CSSProperties = layout.mobile
    ? {
        backgroundColor: theme.panelBg,
        color: theme.panelText,
        borderColor: theme.panelBorder,
        bottom: 'max(5rem, calc(4.5rem + env(safe-area-inset-bottom)))',
        maxHeight: 'min(70dvh, 28rem)',
      }
    : {
        left: `${layout.left}px`,
        top: `${layout.top}px`,
        visibility: layout.ready ? 'visible' : 'hidden',
        backgroundColor: theme.panelBg,
        color: theme.panelText,
        borderColor: theme.panelBorder,
        maxHeight: 'calc(100dvh - 1.5rem)',
      };

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="编辑高亮"
      tabIndex={-1}
      data-testid="highlight-edit-popover"
      className={`z-50 overflow-y-auto rounded-2xl border p-3 shadow-2xl shadow-black/25 outline-none backdrop-blur-md ${
        layout.mobile ? 'fixed inset-x-3' : 'fixed w-[19rem]'
      }`}
      style={panelStyle}
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <blockquote
          className="line-clamp-3 border-l-[3px] pl-2 text-[11px] leading-relaxed opacity-85"
          style={{ borderColor: themeHighlightColor(note.color) }}
        >
          {note.quote}
        </blockquote>
        <button
          type="button"
          onClick={closePopover}
          aria-label="关闭高亮编辑"
          className="pressable shrink-0 rounded-lg p-1 opacity-70 hover:opacity-100"
          style={{ color: theme.muted }}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="mb-2.5 flex items-center gap-1.5">
        <div className="flex items-center gap-1.5">
          {HIGHLIGHT_COLORS.map((c) => {
            const active = note.color === c.id;
            return (
              <button
                key={c.id}
                type="button"
                title={`高亮 · ${c.label}`}
                aria-label={`改为${c.label}高亮`}
                aria-pressed={active}
                onClick={() => {
                  commitDraft();
                  if (!active) void onColorChange(c.id);
                }}
                className={`pressable h-5 w-5 rounded-full ${
                  active ? 'ring-2 ring-current ring-offset-1' : 'ring-1 ring-black/15'
                }`}
                style={{
                  backgroundColor: themeHighlightColor(c.id),
                  color: theme.isDark ? '#E6B89C' : '#A64B2A',
                }}
              />
            );
          })}
        </div>

        <span aria-hidden="true" className="h-4 w-px" style={{ backgroundColor: theme.panelBorder }} />

        <button
          type="button"
          onClick={() => void handleCopy()}
          className="pressable inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium opacity-85 hover:opacity-100"
          style={{ backgroundColor: theme.panelSurface }}
        >
          {copied ? (
            <Check className="h-3 w-3 text-emerald-500" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          <span>{copied ? '已复制' : '复制摘录'}</span>
        </button>

        <div className="ml-auto">
          <HoldActionButton
            label="长按删除"
            holdingLabel="继续按住…"
            icon={<Trash2 className="h-3 w-3" />}
            onConfirm={onDelete}
          />
        </div>
      </div>

      <div className="mb-1.5 flex items-center gap-1 text-[11px] font-medium" style={{ color: theme.muted }}>
        <NotebookPen className="h-3 w-3" />
        <span>笔记（Markdown）</span>
      </div>
      <textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commitDraft}
        rows={3}
        placeholder="写下这段摘录的想法（支持 Markdown）…"
        className="w-full resize-y rounded-xl border px-2.5 py-2 text-[16px] outline-none focus:ring-2 focus:ring-[#A64B2A]/25 sm:text-xs"
        style={{
          backgroundColor: theme.panelSurface,
          borderColor: theme.panelBorder,
          color: theme.panelText,
        }}
      />
      <div className="mt-2 flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={() => {
            commitDraft();
            onClose();
          }}
          className="pressable rounded-lg px-3 py-1 text-[11px] font-medium text-white"
          style={{ backgroundColor: theme.isDark ? '#B85A36' : '#A64B2A' }}
        >
          保存笔记
        </button>
      </div>
    </div>
  );
}
