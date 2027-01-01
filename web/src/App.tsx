import { useCallback, useEffect, useState } from 'react';
import { Link, BrowserRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { AuthPage } from './features/auth/AuthPage';
import { BookshelfPage } from './features/shelf/BookshelfPage';
import { NotesPage } from './features/notes/NotesPage';
import { StatsPage } from './features/stats/StatsPage';
import { AdminPage } from './features/admin/AdminPage';
import { ReaderPage } from './features/reader/ReaderPage';
import { apiClient } from './api/client';
import { SyncEngine } from './sync/engine';
import { localDb } from './sync/db';

interface SessionUser {
  id: string;
  username: string;
  role: string;
}

const syncEngine = new SyncEngine({
  push: (payload) =>
    apiClient.request('/api/sync/push', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  pull: (since) => apiClient.request(`/api/sync/pull?since=${since}`),
});

function Shell({ user, onLogout }: { user: SessionUser; onLogout: () => void }) {
  const navigate = useNavigate();
  const [syncing, setSyncing] = useState(false);

  const runSync = useCallback(async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await syncEngine.syncNow();
    } catch {
      // offline: local outbox will retry later
    } finally {
      setSyncing(false);
    }
  }, [syncing]);

  useEffect(() => {
    void runSync();
    const onOnline = () => void runSync();
    window.addEventListener('online', onOnline);
    const interval = setInterval(() => void runSync(), 15_000);
    return () => {
      window.removeEventListener('online', onOnline);
      clearInterval(interval);
    };
  }, [runSync]);

  async function logout() {
    try {
      await apiClient.request('/api/auth/logout', { method: 'POST' });
    } catch {
      // best-effort logout
    }
    apiClient.setAccessToken(null);
    await localDb.syncMeta.clear();
    onLogout();
  }

  useEffect(() => {
    if (!apiClient.getAccessToken()) navigate('/login');
  }, [navigate]);

  return (
    <div className="min-h-screen bg-slate-50">
      <nav className="sticky top-0 z-30 flex items-center justify-between border-b border-slate-200 bg-white px-4 py-2.5">
        <div className="flex items-center gap-4 text-sm">
          <Link to="/" className="font-semibold text-slate-900">书架</Link>
          <Link to="/notes" className="text-slate-600 hover:text-indigo-600">笔记</Link>
          <Link to="/stats" className="text-slate-600 hover:text-indigo-600">统计</Link>
          {user.role === 'admin' && (
            <Link to="/admin" className="text-slate-600 hover:text-indigo-600">管理</Link>
          )}
        </div>
        <div className="flex items-center gap-3 text-xs text-slate-500">
          <span>{user.username}</span>
          <button onClick={() => void logout()} className="text-slate-600 hover:text-rose-600">退出</button>
        </div>
      </nav>
      <main>
        <Routes>
          <Route path="/" element={<BookshelfPage onSync={() => void runSync()} />} />
          <Route path="/notes" element={<NotesPage />} />
          <Route path="/stats" element={<StatsPage />} />
          <Route path="/admin" element={user.role === 'admin' ? <AdminPage /> : <Navigate to="/" replace />} />
          <Route path="/read/:bookId" element={<ReaderPage syncEngine={syncEngine} runSync={runSync} />} />
        </Routes>
      </main>
    </div>
  );
}

export function App() {
  const [user, setUser] = useState<SessionUser | null>(null);

  return (
    <BrowserRouter>
      <Routes>
        <Route
          path="/login"
          element={
            user ? (
              <Navigate to="/" replace />
            ) : (
              <AuthPage onAuthenticated={(u) => setUser({ id: u.id, username: u.username, role: u.role })} />
            )
          }
        />
        <Route
          path="/*"
          element={
            user ? (
              <Shell user={user} onLogout={() => setUser(null)} />
            ) : (
              <Navigate to="/login" replace />
            )
          }
        />
      </Routes>
    </BrowserRouter>
  );
}
