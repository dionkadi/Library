import { memo } from 'react';
import { Trash2, X } from 'lucide-react';
import { themeHighlightColor } from '../../engine/colors';
import type { Anchor } from '../../engine/types';
import { HoldActionButton } from '../../components/HoldActionButton';
import type { ReaderThemeStyle } from './readerThemes';

export interface LocalBookNote {
  id: string;
  anchor: Anchor;
  color: string;
  quote: string;
  prefix: string;
  suffix: string;
  noteMarkdown: string;
  updatedAt: number;
  tagsJson: string;
  anchorValid: boolean;
}

export interface ReaderNotesDrawerProps {
  theme: ReaderThemeStyle;
  notes: LocalBookNote[];
  onJump: (note: LocalBookNote) => void;
  onUpdateNote: (note: LocalBookNote, markdown: string) => void | Promise<void>;
  onDeleteNote: (note: LocalBookNote) => void | Promise<void>;
  onClose: () => void;
}

export const ReaderNotesDrawer = memo(function ReaderNotesDrawer({
  theme,
  notes,
  onJump,
  onUpdateNote,
  onDeleteNote,
  onClose,
}: ReaderNotesDrawerProps) {
  return (
    <div
      className="modal-backdrop fixed inset-0 z-40 flex justify-end bg-black/30 backdrop-blur-[1px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        data-testid="reader-notes-drawer"
        className="drawer-surface flex h-full w-full max-w-sm flex-col shadow-2xl"
        style={{ backgroundColor: theme.panelBg, color: theme.text }}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-4"
          style={{ borderColor: theme.panelBorder }}
        >
          <div>
            <h2 className="font-editorial text-base font-semibold">本书划线与笔记</h2>
            <p className="text-[11px] tabular-nums" style={{ color: theme.muted }}>
              共 {notes.length} 条记录
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭笔记抽屉"
            className="pressable rounded-lg p-1.5 opacity-70 hover:opacity-100"
            style={{ color: theme.muted }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="drawer-scroll flex-1 space-y-3 overflow-y-auto p-4">
          {notes.length === 0 ? (
            <p className="py-12 text-center text-xs" style={{ color: theme.muted }}>
              在正文中选中任意文字即可高亮或记笔记。
            </p>
          ) : (
            notes.map((n) => (
              <div
                key={n.id}
                className="rounded-xl border p-3.5 shadow-2xs"
                style={{
                  backgroundColor: theme.panelSurface,
                  borderColor: theme.panelBorder,
                }}
              >
                <button
                  type="button"
                  onClick={() => onJump(n)}
                  className="pressable block w-full text-left"
                >
                  <blockquote
                    className="border-l-[3px] pl-2.5 text-xs leading-relaxed hover:opacity-80"
                    style={{
                      color: theme.text,
                      borderColor: themeHighlightColor(n.color),
                    }}
                  >
                    {n.quote}
                  </blockquote>
                </button>
                <textarea
                  key={`${n.id}:${n.noteMarkdown}`}
                  defaultValue={n.noteMarkdown}
                  rows={2}
                  placeholder="添加批注（失焦保存）…"
                  onBlur={(e) => {
                    if (e.target.value !== n.noteMarkdown) {
                      void onUpdateNote(n, e.target.value);
                    }
                  }}
                  className="mt-2.5 w-full resize-none rounded-lg border px-2.5 py-1.5 text-xs outline-none placeholder:text-stone-400 focus-visible:ring-2 focus-visible:ring-[#A64B2A]/40"
                  style={{
                    backgroundColor: theme.panelBg,
                    borderColor: theme.panelBorder,
                    color: theme.text,
                  }}
                />
                <div className="mt-2 flex justify-end">
                  <HoldActionButton
                    label="长按删除"
                    holdingLabel="继续按住…"
                    icon={<Trash2 className="h-3 w-3" />}
                    onConfirm={() => onDeleteNote(n)}
                  />
                </div>
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
});
