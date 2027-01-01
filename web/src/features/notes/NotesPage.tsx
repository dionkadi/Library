import { useEffect, useState } from 'react';
import { localDb, type LocalAnnotation } from '../../sync/db';
import { SyncEngine, type SyncTransport } from '../../sync/engine';
import { apiClient } from '../../api/client';

const transport: SyncTransport = {
  push: (payload) =>
    apiClient.request<{ sync_version: number }>('/api/sync/push', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  pull: (since: number) => apiClient.request(`/api/sync/pull?since=${since}`),
};
const engine = new SyncEngine(transport);

export function NotesPage() {
  const [notes, setNotes] = useState<LocalAnnotation[]>([]);
  const [filter, setFilter] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  async function load() {
    const all = await localDb.annotations.toArray();
    setNotes(all.filter((a) => !a.deleted_at));
  }

  useEffect(() => {
    void load();
  }, []);

  async function saveNote(note: LocalAnnotation, markdown: string) {
    const updated: LocalAnnotation = {
      ...note,
      note_markdown: markdown,
      updated_at: Date.now(),
    };
    await engine.enqueueAnnotation(updated);
    await load();
    void engine.syncNow();
  }

  const visible = notes.filter((n) => {
    if (!filter.trim()) return true;
    const q = filter.toLowerCase();
    return n.quote_text.toLowerCase().includes(q) || n.note_markdown.toLowerCase().includes(q);
  });

  return (
    <div className="mx-auto max-w-4xl p-4 sm:p-6">
      <h1 className="mb-4 text-2xl font-bold text-slate-900">笔记中心</h1>
      <input
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="筛选划线或笔记..."
        className="mb-6 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
      />
      <div className="space-y-4">
        {visible.map((note) => (
          <div key={note.id} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
            <blockquote className="border-l-4 border-amber-400 pl-3 text-sm italic text-slate-700">
              {note.quote_text}
            </blockquote>
            <textarea
              defaultValue={note.note_markdown}
              onBlur={(e) => {
                if (e.target.value !== note.note_markdown) {
                  void saveNote(note, e.target.value);
                }
              }}
              rows={3}
              placeholder="写点想法（Markdown）..."
              className="mt-3 w-full rounded-lg border border-slate-200 p-2 text-sm"
            />
            <div className="mt-2 flex justify-end">
              <button
                onClick={() => {
                  void navigator.clipboard.writeText(note.quote_text);
                  setCopiedId(note.id);
                }}
                className="text-xs text-indigo-600 hover:underline"
              >
                {copiedId === note.id ? '已复制' : '复制划线'}
              </button>
            </div>
          </div>
        ))}
        {visible.length === 0 && <p className="text-sm text-slate-500">暂无笔记。</p>}
      </div>
    </div>
  );
}
