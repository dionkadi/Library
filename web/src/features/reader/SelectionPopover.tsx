import { useState } from 'react';
import { Check, Copy, NotebookPen, Send, X } from 'lucide-react';
import { readerActionRegistry } from '../../engine/actionRegistry';
import { themeHighlightColor } from '../../engine/colors';
import type { Anchor } from '../../engine/types';

const HIGHLIGHT_COLORS: Array<{ id: string; label: string }> = [
  { id: 'yellow', label: '暖黄' },
  { id: 'green', label: '青绿' },
  { id: 'blue', label: '浅蓝' },
  { id: 'pink', label: '柔粉' },
];

export function SelectionPopover({
  bookId,
  quote,
  anchor,
  onHighlight,
  onClose,
  transformOrigin = 'bottom center',
}: {
  bookId: string;
  quote: string;
  anchor: Anchor;
  onHighlight: (color: string, noteMarkdown?: string) => void;
  onClose?: () => void;
  transformOrigin?: 'bottom center' | 'top center';
}) {
  const [noteOpen, setNoteOpen] = useState(false);
  const [selectedColor, setSelectedColor] = useState('yellow');
  const [noteText, setNoteText] = useState('');
  const [copied, setCopied] = useState(false);
  const [copyMorphing, setCopyMorphing] = useState(false);

  const customActions = readerActionRegistry
    .listByPlacement('selection-popover')
    .filter((a) => !['highlight', 'note', 'copy'].includes(a.id));

  function handleCopy() {
    void navigator.clipboard.writeText(quote);
    setCopyMorphing(true);
    window.setTimeout(() => {
      setCopied(true);
      setCopyMorphing(false);
    }, 80);
    window.setTimeout(() => setCopied(false), 1300);
  }

  return (
    <div
      className="popover-surface rounded-2xl border border-white/10 bg-[#1C1917]/95 p-2 text-xs text-[#FAF8F4] shadow-2xl shadow-black/35 backdrop-blur-md"
      style={{ transformOrigin }}
    >
      <div className="flex items-center gap-1.5">
        {/* Highlight color swatches */}
        <div className="flex items-center gap-1.5 px-1.5">
          {HIGHLIGHT_COLORS.map((c) => (
            <button
              key={c.id}
              type="button"
              title={`高亮 · ${c.label}`}
              aria-label={`高亮 ${c.label}`}
              onClick={() => {
                if (noteOpen) {
                  setSelectedColor(c.id);
                } else {
                  onHighlight(c.id);
                }
              }}
              className={`pressable h-5 w-5 rounded-full ring-offset-2 ring-offset-[#1C1917] ${
                noteOpen && selectedColor === c.id ? 'ring-2 ring-white' : 'ring-1 ring-white/25'
              }`}
              style={{ backgroundColor: themeHighlightColor(c.id) }}
            />
          ))}
        </div>

        <span aria-hidden="true" className="h-4 w-px bg-white/15" />

        <button
          type="button"
          onClick={() => setNoteOpen((v) => !v)}
          className={`pressable inline-flex items-center gap-1 rounded-lg px-2 py-1.5 font-medium ${
            noteOpen ? 'bg-white/15 text-white' : 'text-stone-200 hover:bg-white/10'
          }`}
        >
          <NotebookPen className="h-3.5 w-3.5" />
          <span>笔记</span>
        </button>

        <button
          type="button"
          onClick={handleCopy}
          className="pressable inline-flex items-center gap-1 rounded-lg px-2 py-1.5 font-medium text-stone-200 hover:bg-white/10"
        >
          <span className="morph-label" data-transitioning={copyMorphing}>
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </span>
        </button>

        {/* Sub-project 2+ plugin actions */}
        {customActions.map((action) => (
          <button
            key={action.id}
            type="button"
            onClick={() => action.onTrigger({ bookId, quote, anchor })}
            className="pressable rounded-lg px-2 py-1.5 font-medium text-stone-200 hover:bg-white/10"
          >
            {action.label}
          </button>
        ))}

        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭选区菜单"
            className="pressable rounded-lg p-1.5 text-stone-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {noteOpen && (
        <div className="mt-2 border-t border-white/10 pt-2">
          <textarea
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            rows={2}
            autoFocus
            placeholder="写下这段摘录的想法（支持 Markdown）…"
            className="w-64 resize-none rounded-xl bg-white/10 px-2.5 py-2 text-xs text-white outline-none placeholder:text-stone-400 focus:ring-1 focus:ring-white/30 sm:w-72"
          />
          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setNoteOpen(false)}
              className="pressable rounded-lg px-2.5 py-1 text-[11px] text-stone-400 hover:text-white"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => onHighlight(selectedColor, noteText.trim())}
              className="pressable inline-flex items-center gap-1 rounded-lg bg-[#A64B2A] px-3 py-1 text-[11px] font-medium text-white hover:bg-[#8F3E21]"
            >
              <Send className="h-3 w-3" />
              <span>保存高亮与笔记</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
