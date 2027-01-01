import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, BrowserRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { AuthPage } from './features/auth/AuthPage';
import { BookshelfPage } from './features/shelf/BookshelfPage';
import { NotesPage } from './features/notes/NotesPage';
import { StatsPage } from './features/stats/StatsPage';
import { AdminPage } from './features/admin/AdminPage';
import { ReaderPage } from './features/reader/ReaderPage';
import { apiClient } from './api/client';
import { syncEngine } from './sync/instance';
import { clearUserData, localDb } from './sync/db';
import { clearCoverUrlCache } from './features/shelf/coverCache';

interface SessionUser {
  id: string;
  username: string;
  role: string;
}

function Shell({ user, onLogout }: { user: SessionUser; onLogout: () => void }) {
  const navigate = useNavigate();
  const syncingRef = useRef(false);
  const [syncing, setSyncing] = useState(false);

  const runSync = useCallback(async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      await syncEngine.syncNow();
      // Poll again soon while any uploaded book is still being parsed
      const books = await localDb.userBooks.toArray();
      if (books.some((b) => !b.deleted_at && (b.parse_status === 'pending' || b.parse_status === 'uploading'))) {
        window.setTimeout(() => void runSync(), 1500);
      }
    } catch {
      // offline: local outbox will retry later
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  }, []);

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
    syncEngine.invalidate();
    await clearUserData();
    clearCoverUrlCache();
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
          {syncing && <span>同步中...</span>}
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
  const [restoring, setRestoring] = useState(true);

  useEffect(() => {
    let active = true;
    apiClient
      .restoreSession()
      .then((session) => {
        if (active && session) {
          setUser({
            id: session.user.id,
            username: session.user.username,
            role: session.user.role,
          });
        }
      })
      .finally(() => {
        if (active) setRestoring(false);
      });
    return () => {
      active = false;
    };
  }, []);

  if (restoring) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-sm text-slate-300">
        正在恢复会话...
      </div>
    );
  }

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
