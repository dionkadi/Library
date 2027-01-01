import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  NotebookPen,
  Pencil,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { localDb, type LocalAnnotation, type LocalUserBook } from '../../sync/db';
import { syncEngine } from '../../sync/instance';
import { themeHighlightColor } from '../../engine/colors';
import { HoldActionButton } from '../../components/HoldActionButton';
import { toast } from '../../components/Toast';
import {
  buildNotesExportFilename,
  downloadMarkdown,
  formatAllNotesMarkdown,
  formatBookNotesMarkdown,
} from './exportMarkdown';
import { MarkdownPreview } from './markdownPreview';
import {
  dismissDailyReview,
  formatNoteDate,
  localDateKey,
  readDismissedDailyReview,
  resolveBookDisplay,
  selectDailyReviewNotes,
} from './notesUtils';

const COLOR_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'yellow', label: '暖黄' },
  { id: 'green', label: '青绿' },
  { id: 'blue', label: '浅蓝' },
  { id: 'pink', label: '柔粉' },
];

type ViewMode = 'time' | 'book';

interface NoteGroup {
  bookId: string;
  title: string;
  authors: string[];
  notes: LocalAnnotation[];
  latestUpdatedAt: number;
}

export function NotesPage() {
  const liveNotes = useLiveQuery(
    () => localDb.annotations.toArray(),
    [],
    undefined as LocalAnnotation[] | undefined,
  );
  const liveBooks = useLiveQuery(
    () => localDb.userBooks.toArray(),
    [],
    undefined as LocalUserBook[] | undefined,
  );
  const [filter, setFilter] = useState('');
  const [colorFilter, setColorFilter] = useState('all');
  const [viewMode, setViewMode] = useState<ViewMode>('time');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [morphingId, setMorphingId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [collapsedBooks, setCollapsedBooks] = useState<Record<string, boolean>>({});
  const [reviewCollapsed, setReviewCollapsed] = useState(false);
  const [dismissedReviewDate, setDismissedReviewDate] = useState<string | null>(() =>
    readDismissedDailyReview(),
  );
  const copyMorphTimerRef = useRef<number | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);
  const saveResetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyMorphTimerRef.current !== null) window.clearTimeout(copyMorphTimerRef.current);
      if (copyResetTimerRef.current !== null) window.clearTimeout(copyResetTimerRef.current);
      if (saveResetTimerRef.current !== null) window.clearTimeout(saveResetTimerRef.current);
    };
  }, []);

  function handleCopy(note: LocalAnnotation) {
    void navigator.clipboard.writeText(note.quote_text);
    if (copyMorphTimerRef.current !== null) window.clearTimeout(copyMorphTimerRef.current);
    if (copyResetTimerRef.current !== null) window.clearTimeout(copyResetTimerRef.current);
    setCopiedId(null);
    setMorphingId(note.id);
    toast('已复制摘录到剪贴板', 'success');
    copyMorphTimerRef.current = window.setTimeout(() => {
      copyMorphTimerRef.current = null;
      setCopiedId(note.id);
      setMorphingId((cur) => (cur === note.id ? null : cur));
    }, 80);
    copyResetTimerRef.current = window.setTimeout(() => {
      copyResetTimerRef.current = null;
      setCopiedId((cur) => (cur === note.id ? null : cur));
    }, 1400);
  }

  const bookMap = useMemo(
    () => new Map((liveBooks ?? []).map((b) => [b.book_id, b])),
    [liveBooks],
  );
  const notes = useMemo(
    () =>
      (liveNotes ?? [])
        .filter((a) => !a.deleted_at)
        .sort((a, b) => b.updated_at - a.updated_at),
    [liveNotes],
  );

  async function saveNote(note: LocalAnnotation, markdown: string): Promise<boolean> {
    const updated: LocalAnnotation = {
      ...note,
      note_markdown: markdown,
      updated_at: Math.max(Date.now(), note.updated_at + 1),
    };
    try {
      await syncEngine.enqueueAnnotation(updated);
    } catch (err) {
      console.error('[notes] failed to save annotation', err);
      toast('保存失败，请重试', 'error');
      return false;
    }
    setSavedId(note.id);
    if (saveResetTimerRef.current !== null) window.clearTimeout(saveResetTimerRef.current);
    saveResetTimerRef.current = window.setTimeout(() => {
      saveResetTimerRef.current = null;
      setSavedId((cur) => (cur === note.id ? null : cur));
    }, 1400);
    void syncEngine.syncNow();
    return true;
  }

  async function handleSaveNote(note: LocalAnnotation) {
    if (draft !== note.note_markdown) {
      const ok = await saveNote(note, draft);
      if (!ok) return;
    }
    setEditingId((cur) => (cur === note.id ? null : cur));
  }

  function startEdit(note: LocalAnnotation) {
    setEditingId(note.id);
    setDraft(note.note_markdown);
  }

  function cancelEdit() {
    setEditingId(null);
  }

  async function deleteNote(note: LocalAnnotation) {
    const now = Date.now();
    await syncEngine.enqueueAnnotation({
      ...note,
      deleted_at: now,
      updated_at: Math.max(now, note.updated_at + 1),
    });
    setEditingId((cur) => (cur === note.id ? null : cur));
    toast('已删除划线笔记', 'success');
    void syncEngine.syncNow();
  }

  const visible = useMemo(
    () =>
      notes.filter((n) => {
        if (colorFilter !== 'all' && n.color !== colorFilter) return false;
        if (!filter.trim()) return true;
        const q = filter.toLowerCase();
        const title = resolveBookDisplay(bookMap.get(n.book_id)).title.toLowerCase();
        return (
          n.quote_text.toLowerCase().includes(q) ||
          n.note_markdown.toLowerCase().includes(q) ||
          title.includes(q)
        );
      }),
    [notes, colorFilter, filter, bookMap],
  );

  const groups = useMemo<NoteGroup[]>(() => {
    const byBook = new Map<string, NoteGroup>();
    for (const note of visible) {
      const book = bookMap.get(note.book_id);
      const display = resolveBookDisplay(book);
      let group = byBook.get(note.book_id);
      if (!group) {
        group = {
          bookId: note.book_id,
          title: display.title,
          authors: display.authors,
          notes: [],
          latestUpdatedAt: 0,
        };
        byBook.set(note.book_id, group);
      }
      group.notes.push(note);
      if (note.updated_at > group.latestUpdatedAt) {
        group.latestUpdatedAt = note.updated_at;
      }
    }
    return Array.from(byBook.values()).sort((a, b) => b.latestUpdatedAt - a.latestUpdatedAt);
  }, [visible, bookMap]);

  const todayKey = localDateKey();
  const reviewNotes = useMemo(
    () => selectDailyReviewNotes(notes, todayKey, 3),
    [notes, todayKey],
  );

  function handleSelectViewMode(mode: ViewMode) {
    setViewMode(mode);
  }

  function toggleBookCollapsed(bookId: string) {
    setCollapsedBooks((cur) => ({ ...cur, [bookId]: !cur[bookId] }));
  }

  function handleDismissReview() {
    dismissDailyReview(todayKey);
    setDismissedReviewDate(todayKey);
  }

  function handleExportVisible() {
    if (groups.length === 0) {
      toast('暂无可导出的笔记', 'error');
      return;
    }
    try {
      if (groups.length === 1) {
        const group = groups[0];
        const md = formatBookNotesMarkdown(group.title, group.authors, group.notes);
        const filename = buildNotesExportFilename(
          group.title === '未知书籍' ? null : group.title,
        );
        downloadMarkdown(filename, md);
      } else {
        const md = formatAllNotesMarkdown(
          groups.map((g) => ({
            bookTitle: g.title,
            authors: g.authors,
            notes: g.notes,
          })),
        );
        downloadMarkdown(buildNotesExportFilename(null), md);
      }
      toast('已导出 Markdown 文件', 'success');
    } catch (err) {
      console.error('[notes] export failed', err);
      toast(err instanceof Error ? `导出失败：${err.message}` : '导出失败', 'error');
    }
  }

  function handleExportGroup(group: NoteGroup) {
    try {
      const md = formatBookNotesMarkdown(group.title, group.authors, group.notes);
      const filename = buildNotesExportFilename(
        group.title === '未知书籍' ? null : group.title,
      );
      downloadMarkdown(filename, md);
      toast(`已导出《${group.title}》笔记`, 'success');
    } catch (err) {
      console.error('[notes] export failed', err);
      toast(err instanceof Error ? `导出失败：${err.message}` : '导出失败', 'error');
    }
  }

  function renderNoteCard(note: LocalAnnotation) {
    const title = resolveBookDisplay(bookMap.get(note.book_id)).title;
    const dateStr = formatNoteDate(note.updated_at);
    const editing = editingId === note.id;

    return (
      <article
        key={note.id}
        className="min-w-0 rounded-2xl border border-stone-900/[0.08] bg-white p-4 shadow-2xs sm:p-5"
      >
        <div className="mb-3 flex items-center justify-between gap-2 text-xs">
          <Link
            to={`/read/${note.book_id}?note=${encodeURIComponent(note.id)}`}
            title="打开原文并定位到此高亮"
            className="inline-flex min-w-0 items-center gap-1.5 font-medium text-stone-600 hover:text-[#A64B2A]"
          >
            <BookOpen className="h-3.5 w-3.5 shrink-0 text-[#A64B2A]" />
            <span className="truncate">{title}</span>
          </Link>
          <span className="shrink-0 text-[11px] text-stone-400 tabular-nums">{dateStr}</span>
        </div>

        <Link
          to={`/read/${note.book_id}?note=${encodeURIComponent(note.id)}`}
          title="打开原文并定位到此高亮"
          className="group block"
        >
          <blockquote
            className="border-l-[3px] pl-3.5 text-sm leading-relaxed text-[#1C1917] transition-colors group-hover:text-[#A64B2A]"
            style={{ borderColor: themeHighlightColor(note.color) }}
          >
            {note.quote_text}
          </blockquote>
          <span className="mt-1.5 inline-flex items-center gap-1 pl-3.5 text-[11px] font-medium text-[#A64B2A]/80 group-hover:text-[#A64B2A]">
            <BookOpen className="h-3 w-3" />
            <span>定位到原文高亮</span>
          </span>
        </Link>

        {editing ? (
          <div className="mt-3.5">
            <textarea
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSaveNote(note);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelEdit();
                }
              }}
              rows={4}
              placeholder="写下你的想法（支持 Markdown）…"
              className="w-full resize-y rounded-xl border border-stone-900/[0.08] bg-[#FAF8F4]/70 px-3 py-2 text-xs leading-relaxed text-stone-800 outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:bg-white focus:ring-2 focus:ring-[#A64B2A]/12"
            />
            <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={cancelEdit}
                className="pressable rounded-lg border border-stone-900/10 bg-white px-2.5 py-1 text-xs font-medium text-stone-600 hover:border-stone-900/20 hover:text-[#1C1917]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSaveNote(note)}
                className="pressable rounded-lg bg-[#1C1917] px-2.5 py-1 text-xs font-medium text-[#FAF8F4] hover:bg-[#A64B2A]"
              >
                保存
              </button>
            </div>
          </div>
        ) : (
          <div
            role="button"
            tabIndex={0}
            onClick={() => startEdit(note)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                startEdit(note);
              }
            }}
            title="点击编辑批注"
            className="pressable mt-3.5 block w-full min-w-0 cursor-text rounded-xl border border-transparent bg-[#FAF8F4]/70 px-3 py-2 text-left text-xs leading-relaxed text-stone-800 hover:border-stone-900/10 hover:bg-[#FAF8F4] focus-visible:border-[#A64B2A] focus-visible:outline-none"
          >
            {note.note_markdown.trim() ? (
              <MarkdownPreview markdown={note.note_markdown} />
            ) : (
              <span className="text-stone-400">写下你的想法（支持 Markdown）…</span>
            )}
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-emerald-700">
            {savedId === note.id ? '已保存并加入同步队列' : ''}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {!editing && (
              <button
                type="button"
                onClick={() => startEdit(note)}
                className="pressable inline-flex items-center gap-1 rounded-lg border border-stone-900/10 bg-white px-2.5 py-1 text-xs font-medium text-stone-600 hover:border-stone-900/20 hover:text-[#1C1917]"
              >
                <Pencil className="h-3 w-3" />
                <span>编辑</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => handleCopy(note)}
              className="pressable inline-flex items-center gap-1 rounded-lg border border-stone-900/10 bg-white px-2.5 py-1 text-xs font-medium text-stone-600 hover:border-stone-900/20 hover:text-[#1C1917]"
            >
              <span className="morph-label" data-transitioning={morphingId === note.id}>
                {copiedId === note.id ? (
                  <Check className="h-3 w-3 text-emerald-600" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                <span>{copiedId === note.id ? '已复制' : '复制'}</span>
              </span>
            </button>

            <HoldActionButton
              label="长按删除"
              holdingLabel="继续按住…"
              icon={<Trash2 className="h-3 w-3" />}
              onConfirm={() => deleteNote(note)}
            />
          </div>
        </div>
      </article>
    );
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6 sm:py-8">
      <header className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-editorial text-2xl font-semibold text-[#1C1917] sm:text-3xl">
            笔记中心
          </h1>
          <p className="mt-1 text-xs text-stone-500 tabular-nums">
            共沉淀 {notes.length} 条划线与思考 · 保存后自动跨设备同步
          </p>
        </div>
        <button
          type="button"
          onClick={handleExportVisible}
          disabled={groups.length === 0}
          className="pressable inline-flex items-center gap-1.5 rounded-xl border border-stone-900/10 bg-white px-3 py-2 text-xs font-medium text-stone-700 hover:border-[#A64B2A]/40 hover:text-[#A64B2A] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Download className="h-3.5 w-3.5 shrink-0" />
          <span>导出 Markdown (.md)</span>
        </button>
      </header>

      {reviewNotes.length > 0 && dismissedReviewDate !== todayKey && (
        <section
          aria-label="今日重温"
          className="mb-5 rounded-2xl border border-[#A64B2A]/15 bg-[#F7F1E7] p-3 sm:p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setReviewCollapsed((v) => !v)}
              aria-expanded={!reviewCollapsed}
              className="pressable inline-flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              <Sparkles className="h-4 w-4 shrink-0 text-[#A64B2A]" />
              <span className="shrink-0 font-editorial text-sm font-medium text-[#1C1917]">
                今日重温
              </span>
              <span className="truncate text-[11px] text-stone-500">
                拾起 {reviewNotes.length} 条旧笔记
              </span>
              {reviewCollapsed ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-stone-400" />
              ) : (
                <ChevronUp className="h-3.5 w-3.5 shrink-0 text-stone-400" />
              )}
            </button>
            <button
              type="button"
              onClick={handleDismissReview}
              aria-label="今日不再显示重温"
              title="今日不再显示"
              className="pressable shrink-0 rounded p-1 text-stone-400 hover:text-stone-700"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          {!reviewCollapsed && (
            <div className="mt-3 grid gap-2 sm:grid-cols-3">
              {reviewNotes.map((note) => {
                const title = resolveBookDisplay(bookMap.get(note.book_id)).title;
                return (
                  <Link
                    key={note.id}
                    to={`/read/${note.book_id}?note=${encodeURIComponent(note.id)}`}
                    title="打开原文并定位到此高亮"
                    className="group block min-w-0 rounded-xl border border-stone-900/[0.06] bg-white/85 p-3 transition-colors hover:border-[#A64B2A]/30"
                  >
                    <blockquote
                      className="line-clamp-3 border-l-2 pl-2 text-xs leading-relaxed text-[#1C1917] transition-colors group-hover:text-[#A64B2A]"
                      style={{ borderColor: themeHighlightColor(note.color) }}
                    >
                      {note.quote_text || '（无摘录文字）'}
                    </blockquote>
                    <p className="mt-2 truncate text-[11px] text-stone-500">{title}</p>
                  </Link>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Filter Toolbar */}
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          {COLOR_FILTERS.map((c) => {
            const active = colorFilter === c.id;
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => setColorFilter(c.id)}
                className={`pressable inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${
                  active
                    ? 'bg-[#1C1917] text-[#FAF8F4]'
                    : 'bg-white text-stone-600 ring-1 ring-stone-900/[0.08] hover:text-[#1C1917]'
                }`}
              >
                {c.id !== 'all' && (
                  <span
                    className="h-2.5 w-2.5 rounded-full ring-1 ring-black/15"
                    style={{ backgroundColor: themeHighlightColor(c.id) }}
                  />
                )}
                <span>{c.label}</span>
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-stone-400" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="筛选书名、划线或笔记…"
            className="w-full rounded-xl border border-stone-900/12 bg-white py-2 pl-8 pr-8 text-xs text-[#1C1917] outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:ring-2 focus:ring-[#A64B2A]/15"
          />
          {filter && (
            <button
              type="button"
              onClick={() => setFilter('')}
              aria-label="清空筛选"
              className="pressable absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-stone-400 hover:text-stone-700"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-xl bg-white p-0.5 ring-1 ring-stone-900/[0.08]">
          <button
            type="button"
            onClick={() => handleSelectViewMode('time')}
            aria-pressed={viewMode === 'time'}
            className={`pressable rounded-[10px] px-3 py-1.5 text-xs font-medium ${
              viewMode === 'time'
                ? 'bg-[#1C1917] text-[#FAF8F4]'
                : 'text-stone-600 hover:text-[#1C1917]'
            }`}
          >
            时间流
          </button>
          <button
            type="button"
            onClick={() => handleSelectViewMode('book')}
            aria-pressed={viewMode === 'book'}
            className={`pressable rounded-[10px] px-3 py-1.5 text-xs font-medium ${
              viewMode === 'book'
                ? 'bg-[#1C1917] text-[#FAF8F4]'
                : 'text-stone-600 hover:text-[#1C1917]'
            }`}
          >
            按书籍分组
          </button>
        </div>
        <span className="text-[11px] text-stone-400 tabular-nums">
          当前显示 {visible.length} 条
        </span>
      </div>

      {visible.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-stone-900/15 bg-white/60 px-6 py-16 text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#F2EDE4] text-[#A64B2A]">
            <NotebookPen className="h-6 w-6" />
          </div>
          <h2 className="font-editorial text-lg font-medium text-[#1C1917]">
            {notes.length === 0 ? '还没有读书笔记' : '没有符合条件的笔记'}
          </h2>
          <p className="mt-1 max-w-xs text-xs text-stone-500">
            在阅读器中划选任意句子即可添加高亮和批注，所有设备实时同步。
          </p>
        </div>
      ) : viewMode === 'book' ? (
        <div className="space-y-5">
          {groups.map((group) => {
            const collapsed = Boolean(collapsedBooks[group.bookId]);
            return (
              <section
                key={group.bookId}
                className="min-w-0 rounded-2xl border border-stone-900/[0.08] bg-[#FAF8F4]/60 p-3 sm:p-4"
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => toggleBookCollapsed(group.bookId)}
                    aria-expanded={!collapsed}
                    className="pressable flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    {collapsed ? (
                      <ChevronRight className="h-4 w-4 shrink-0 text-stone-400" />
                    ) : (
                      <ChevronDown className="h-4 w-4 shrink-0 text-stone-400" />
                    )}
                    <span className="min-w-0">
                      <span className="block truncate font-editorial text-base font-medium text-[#1C1917]">
                        {group.title}
                      </span>
                      <span className="block truncate text-[11px] text-stone-500">
                        {group.authors.length > 0 ? `${group.authors.join('、')} · ` : ''}
                        {group.notes.length} 条笔记
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExportGroup(group)}
                    title="导出本书笔记"
                    className="pressable inline-flex shrink-0 items-center gap-1 rounded-lg border border-stone-900/10 bg-white px-2.5 py-1 text-xs font-medium text-stone-600 hover:border-[#A64B2A]/40 hover:text-[#A64B2A]"
                  >
                    <Download className="h-3 w-3" />
                    <span>导出本书</span>
                  </button>
                </div>
                {!collapsed && (
                  <div className="space-y-4">{group.notes.map((note) => renderNoteCard(note))}</div>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="space-y-4">{visible.map((note) => renderNoteCard(note))}</div>
      )}
    </div>
  );
}
