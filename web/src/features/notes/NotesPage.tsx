import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { BookOpen, Check, Copy, NotebookPen, Search, Trash2, X } from 'lucide-react';
import { localDb, type LocalAnnotation, type LocalUserBook } from '../../sync/db';
import { syncEngine } from '../../sync/instance';
import { themeHighlightColor } from '../../engine/colors';
import { HoldActionButton } from '../../components/HoldActionButton';
import { toast } from '../../components/Toast';

const COLOR_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'yellow', label: '暖黄' },
  { id: 'green', label: '青绿' },
  { id: 'blue', label: '浅蓝' },
  { id: 'pink', label: '柔粉' },
];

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
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [morphingId, setMorphingId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const copyMorphTimerRef = useRef<number | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyMorphTimerRef.current !== null) window.clearTimeout(copyMorphTimerRef.current);
      if (copyResetTimerRef.current !== null) window.clearTimeout(copyResetTimerRef.current);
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

  async function saveNote(note: LocalAnnotation, markdown: string) {
    const updated: LocalAnnotation = {
      ...note,
      note_markdown: markdown,
      updated_at: Date.now(),
    };
    await syncEngine.enqueueAnnotation(updated);
    setSavedId(note.id);
    window.setTimeout(() => setSavedId((cur) => (cur === note.id ? null : cur)), 1400);
    void syncEngine.syncNow();
  }

  async function deleteNote(note: LocalAnnotation) {
    const now = Date.now();
    await syncEngine.enqueueAnnotation({
      ...note,
      deleted_at: now,
      updated_at: now,
    });
    toast('已删除划线笔记', 'success');
    void syncEngine.syncNow();
  }

  const visible = useMemo(
    () =>
      notes.filter((n) => {
        if (colorFilter !== 'all' && n.color !== colorFilter) return false;
        if (!filter.trim()) return true;
        const q = filter.toLowerCase();
        const title = (
          bookMap.get(n.book_id)?.custom_title ||
          bookMap.get(n.book_id)?.title ||
          ''
        ).toLowerCase();
        return (
          n.quote_text.toLowerCase().includes(q) ||
          n.note_markdown.toLowerCase().includes(q) ||
          title.includes(q)
        );
      }),
    [notes, colorFilter, filter, bookMap],
  );

  return (
    <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6 sm:py-8">
      <header className="mb-6">
        <h1 className="font-editorial text-2xl font-semibold text-[#1C1917] sm:text-3xl">
          笔记中心
        </h1>
        <p className="mt-1 text-xs text-stone-500 tabular-nums">
          共沉淀 {notes.length} 条划线与思考 · 修改失焦后自动跨设备同步
        </p>
      </header>

      {/* Filter Toolbar */}
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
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
      ) : (
        <div className="space-y-4">
          {visible.map((note) => {
            const book = bookMap.get(note.book_id);
            const title = book?.custom_title || book?.title || '未知书籍';
            const dateStr = new Date(note.updated_at).toLocaleDateString('zh-CN', {
              month: 'short',
              day: 'numeric',
            });

            return (
              <article
                key={note.id}
                className="rounded-2xl border border-stone-900/[0.08] bg-white p-5 shadow-2xs"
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

                <textarea
                  key={`${note.id}:${note.updated_at}`}
                  defaultValue={note.note_markdown}
                  onBlur={(e) => {
                    if (e.target.value !== note.note_markdown) {
                      void saveNote(note, e.target.value);
                    }
                  }}
                  rows={2}
                  placeholder="写下你的想法（支持 Markdown，失焦自动保存）…"
                  className="mt-3.5 w-full resize-y rounded-xl border border-stone-900/[0.08] bg-[#FAF8F4]/70 px-3 py-2 text-xs leading-relaxed text-stone-800 outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:bg-white focus:ring-2 focus:ring-[#A64B2A]/12"
                />

                <div className="mt-3 flex items-center justify-between">
                  <span className="text-[11px] text-emerald-700">
                    {savedId === note.id ? '已保存并加入同步队列' : ''}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleCopy(note)}
                      className="pressable inline-flex items-center gap-1 rounded-lg border border-stone-900/10 bg-white px-2.5 py-1 text-xs font-medium text-stone-600 hover:border-stone-900/20 hover:text-[#1C1917]"
                    >
                      <span
                        className="morph-label"
                        data-transitioning={morphingId === note.id}
                      >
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
          })}
        </div>
      )}
    </div>
  );
}
