import { memo, useEffect, useState } from 'react';
import { Download, Pencil, Trash2, X } from 'lucide-react';
import { themeHighlightColor } from '../../engine/colors';
import type { Anchor } from '../../engine/types';
import { HoldActionButton } from '../../components/HoldActionButton';
import { toast } from '../../components/Toast';
import { localDb } from '../../sync/db';
import type { ReaderThemeStyle } from './readerThemes';
import {
  buildNotesExportFilename,
  downloadMarkdown,
  formatBookNotesMarkdown,
} from '../notes/exportMarkdown';
import { MarkdownPreview } from '../notes/markdownPreview';
import { resolveBookDisplay } from '../notes/notesUtils';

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
  /** Optional metadata for Markdown export; falls back to the route book id + localDb. */
  bookId?: string;
  bookTitle?: string;
  authors?: string[];
}

function resolveBookIdFromPath(): string | null {
  if (typeof window === 'undefined') return null;
  const match = window.location.pathname.match(/^\/read\/([^/?#]+)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export const ReaderNotesDrawer = memo(function ReaderNotesDrawer({
  theme,
  notes,
  onJump,
  onUpdateNote,
  onDeleteNote,
  onClose,
  bookId,
  bookTitle,
  authors,
}: ReaderNotesDrawerProps) {
  const [fetchedMeta, setFetchedMeta] = useState<{ title: string; authors: string[] } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  const resolvedBookId = bookId ?? resolveBookIdFromPath();

  useEffect(() => {
    if (!resolvedBookId) {
      setFetchedMeta(null);
      return;
    }
    let cancelled = false;
    void localDb.userBooks
      .get(resolvedBookId)
      .then((book) => {
        if (!cancelled) setFetchedMeta(book ? resolveBookDisplay(book) : null);
      })
      .catch(() => {
        if (!cancelled) setFetchedMeta(null);
      });
    return () => {
      cancelled = true;
    };
  }, [resolvedBookId]);

  const resolvedTitle = bookTitle || fetchedMeta?.title || '本书';
  const resolvedAuthors = authors ?? fetchedMeta?.authors ?? [];
  const exportBookTitle = bookTitle || fetchedMeta?.title || null;

  function startEdit(note: LocalBookNote) {
    setEditingId(note.id);
    setDraft(note.noteMarkdown);
  }

  function cancelEdit() {
    setEditingId(null);
  }

  async function commitEdit(note: LocalBookNote) {
    if (draft !== note.noteMarkdown) {
      await Promise.resolve(onUpdateNote(note, draft));
    }
    setEditingId((cur) => (cur === note.id ? null : cur));
  }

  function handleExport() {
    if (notes.length === 0) return;
    try {
      const markdown = formatBookNotesMarkdown(
        resolvedTitle,
        resolvedAuthors,
        notes.map((n) => ({
          quote_text: n.quote,
          note_markdown: n.noteMarkdown,
          color: n.color,
          updated_at: n.updatedAt,
        })),
      );
      downloadMarkdown(buildNotesExportFilename(exportBookTitle), markdown);
      toast('已导出本书笔记', 'success');
    } catch (err) {
      console.error('[reader] notes export failed', err);
      toast(err instanceof Error ? `导出失败：${err.message}` : '导出失败', 'error');
    }
  }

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
          <div className="min-w-0">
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
            notes.map((n) => {
              const editing = editingId === n.id;
              return (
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

                  {editing ? (
                    <div className="mt-2.5">
                      <textarea
                        autoFocus
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault();
                            void commitEdit(n);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            cancelEdit();
                          }
                        }}
                        rows={3}
                        placeholder="添加批注（支持 Markdown）…"
                        className="w-full resize-y rounded-lg border px-2.5 py-1.5 text-xs outline-none placeholder:text-stone-400 focus-visible:ring-2 focus-visible:ring-[#A64B2A]/40"
                        style={{
                          backgroundColor: theme.panelBg,
                          borderColor: theme.panelBorder,
                          color: theme.text,
                        }}
                      />
                      <div className="mt-2 flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={cancelEdit}
                          className="pressable rounded-lg border px-2.5 py-1 text-[11px] font-medium"
                          style={{
                            backgroundColor: theme.pillBg,
                            borderColor: theme.panelBorder,
                            color: theme.text,
                          }}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          onClick={() => void commitEdit(n)}
                          className="pressable rounded-lg px-2.5 py-1 text-[11px] font-medium text-white"
                          style={{ backgroundColor: '#A64B2A' }}
                        >
                          保存
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => startEdit(n)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          startEdit(n);
                        }
                      }}
                      title="点击编辑批注"
                      className="mt-2.5 block min-w-0 cursor-text rounded-lg border px-2.5 py-1.5 text-xs leading-relaxed"
                      style={{
                        backgroundColor: theme.panelBg,
                        borderColor: theme.panelBorder,
                        color: theme.text,
                      }}
                    >
                      {n.noteMarkdown.trim() ? (
                        <MarkdownPreview markdown={n.noteMarkdown} />
                      ) : (
                        <span style={{ color: theme.muted }}>添加批注（支持 Markdown）…</span>
                      )}
                    </div>
                  )}

                  <div className="mt-2 flex items-center justify-between gap-2">
                    {!editing ? (
                      <button
                        type="button"
                        onClick={() => startEdit(n)}
                        className="pressable inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium"
                        style={{
                          backgroundColor: theme.pillBg,
                          borderColor: theme.panelBorder,
                          color: theme.muted,
                        }}
                      >
                        <Pencil className="h-3 w-3" />
                        <span>编辑</span>
                      </button>
                    ) : (
                      <span />
                    )}
                    <HoldActionButton
                      label="长按删除"
                      holdingLabel="继续按住…"
                      icon={<Trash2 className="h-3 w-3" />}
                      onConfirm={() => onDeleteNote(n)}
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
        <div
          className="border-t px-4 py-3"
          style={{ borderColor: theme.panelBorder }}
        >
          <button
            type="button"
            onClick={handleExport}
            disabled={notes.length === 0}
            className="pressable inline-flex w-full items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-40"
            style={{
              backgroundColor: theme.pillBg,
              borderColor: theme.panelBorder,
              color: theme.text,
            }}
          >
            <Download className="h-3.5 w-3.5" />
            <span>导出本书笔记</span>
          </button>
        </div>
      </aside>
    </div>
  );
});
