import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  Link,
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router-dom';
import {
  BookOpen,
  Library,
  NotebookPen,
  BarChart3,
  Shield,
  Settings,
  LogOut,
  RefreshCw,
} from 'lucide-react';
import { apiClient } from './api/client';
import { syncEngine } from './sync/instance';
import { clearUserData, localDb } from './sync/db';
import { Toaster, toast } from './components/Toast';

const AuthPage = lazy(() =>
  import('./features/auth/AuthPage').then((m) => ({ default: m.AuthPage })),
);
const BookshelfPage = lazy(() =>
  import('./features/shelf/BookshelfPage').then((m) => ({ default: m.BookshelfPage })),
);
const NotesPage = lazy(() =>
  import('./features/notes/NotesPage').then((m) => ({ default: m.NotesPage })),
);
const StatsPage = lazy(() =>
  import('./features/stats/StatsPage').then((m) => ({ default: m.StatsPage })),
);
const AdminPage = lazy(() =>
  import('./features/admin/AdminPage').then((m) => ({ default: m.AdminPage })),
);
const SettingsPage = lazy(() =>
  import('./features/settings/SettingsPage').then((m) => ({ default: m.SettingsPage })),
);
const ReaderPage = lazy(() =>
  import('./features/reader/ReaderPage').then((m) => ({ default: m.ReaderPage })),
);

function RouteFallback() {
  return (
    <div
      data-testid="route-loading"
      className="flex min-h-[60vh] flex-col items-center justify-center gap-3 bg-[#FAF8F4] text-stone-600"
    >
      <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#1C1917] text-[#FAF8F4] shadow-sm">
        <BookOpen className="h-5 w-5" />
      </div>
      <div className="flex items-center gap-2 text-xs text-stone-500">
        <RefreshCw className="h-3.5 w-3.5 animate-spin text-[#A64B2A]" />
        <span>正在翻开书页…</span>
      </div>
    </div>
  );
}

interface SessionUser {
  id: string;
  username: string;
  email: string;
  role: string;
}

function Shell({ user, onLogout }: { user: SessionUser; onLogout: () => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const syncingRef = useRef(false);
  const [syncing, setSyncing] = useState(false);

  const isReaderRoute = location.pathname.startsWith('/read/');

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
    const onVisibilityChange = () => {
      if (!document.hidden) void runSync();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    const interval = setInterval(() => {
      if (!document.hidden) void runSync();
    }, 15_000);
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearInterval(interval);
    };
  }, [runSync]);

  async function performLocalLogoutCleanup() {
    apiClient.setAccessToken(null);
    syncEngine.invalidate();
    try {
      await clearUserData();
    } catch (err) {
      console.error('[logout] clearUserData failed', err);
    }
    try {
      const [{ clearOfflineCache }, { clearCoverUrlCache }] = await Promise.all([
        import('./sync/opfs'),
        import('./features/shelf/coverCache'),
      ]);
      await clearOfflineCache();
      clearCoverUrlCache();
    } catch (err) {
      console.error('[logout] offline cache cleanup failed', err);
    }
  }

  async function logout() {
    try {
      await apiClient.request('/api/auth/logout', { method: 'POST' });
    } catch {
      // best-effort logout
    }
    await performLocalLogoutCleanup();
    toast('已安全退出当前账号');
    onLogout();
  }

  async function handleCurrentSessionRevoked() {
    // The revoked session's refresh cookie is already invalid server-side; still
    // clear it best-effort, then run the full local logout cleanup.
    try {
      await apiClient.request('/api/auth/logout', { method: 'POST' });
    } catch {
      // best-effort cookie cleanup
    }
    await performLocalLogoutCleanup();
    toast('当前设备会话已吊销，请重新登录');
    onLogout();
  }

  useEffect(() => {
    if (!apiClient.getAccessToken()) navigate('/login');
  }, [navigate]);

  const navItems = [
    { to: '/', label: '书架', icon: Library },
    { to: '/notes', label: '笔记', icon: NotebookPen },
    { to: '/stats', label: '统计', icon: BarChart3 },
    { to: '/settings', label: '设置', icon: Settings },
    ...(user.role === 'admin' ? [{ to: '/admin', label: '管理', icon: Shield }] : []),
  ];

  const isActive = (to: string) =>
    to === '/' ? location.pathname === '/' : location.pathname.startsWith(to);

  return (
    <div className="min-h-screen bg-[#FAF8F4] text-[#1C1917]">
      {!isReaderRoute && (
        <header
          className="sticky top-0 z-30 border-b border-stone-900/[0.07] bg-[#FAF8F4]/85 backdrop-blur-md"
          style={{ paddingTop: 'env(safe-area-inset-top)' }}
        >
          <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:px-6">
            <div className="flex items-center gap-6">
              <Link
                to="/"
                className="pressable inline-flex items-center gap-2 text-[#1C1917]"
              >
                <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#1C1917] text-[#FAF8F4] shadow-xs">
                  <BookOpen className="h-4 w-4" />
                </span>
                <span className="font-editorial text-base font-semibold tracking-tight">
                  Personal Library
                </span>
              </Link>

              <nav className="hidden items-center gap-1 sm:flex" aria-label="主导航">
                {navItems.map(({ to, label, icon: Icon }) => {
                  const active = isActive(to);
                  return (
                    <Link
                      key={to}
                      to={to}
                      className={`pressable-snap inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium ${
                        active
                          ? 'bg-[#1C1917] text-[#FAF8F4] shadow-xs'
                          : 'text-stone-600 hover:bg-stone-200/60 hover:text-[#1C1917]'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{label}</span>
                    </Link>
                  );
                })}
              </nav>
            </div>

            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                onClick={() => void runSync()}
                title="同步进度与笔记"
                className="pressable inline-flex items-center gap-1.5 rounded-full border border-stone-900/10 bg-white/80 px-2.5 py-1 text-stone-600 hover:border-stone-900/20 hover:text-[#1C1917]"
              >
                <RefreshCw
                  className={`h-3 w-3 ${syncing ? 'animate-spin text-[#A64B2A]' : 'text-emerald-600'}`}
                />
                <span className="hidden sm:inline">{syncing ? '同步中' : '已同步'}</span>
              </button>

              <span className="hidden rounded-full bg-stone-200/60 px-2.5 py-1 font-medium text-stone-700 sm:inline-block">
                {user.username}
              </span>

              <button
                type="button"
                onClick={() => void logout()}
                title="退出登录"
                className="pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-stone-500 hover:bg-rose-50 hover:text-rose-700"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">退出</span>
              </button>
            </div>
          </div>
        </header>
      )}

      <main className={isReaderRoute ? '' : 'pb-20 sm:pb-8'}>
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            <Route path="/" element={<BookshelfPage onSync={() => void runSync()} />} />
            <Route path="/notes" element={<NotesPage />} />
            <Route path="/stats" element={<StatsPage />} />
            <Route
              path="/settings"
              element={
                <SettingsPage user={user} onCurrentSessionRevoked={handleCurrentSessionRevoked} />
              }
            />
            <Route
              path="/admin"
              element={
                user.role === 'admin' ? (
                  <AdminPage onCurrentSessionRevoked={handleCurrentSessionRevoked} />
                ) : (
                  <Navigate to="/" replace />
                )
              }
            />
            <Route path="/read/:bookId" element={<ReaderPage syncEngine={syncEngine} runSync={runSync} />} />
          </Routes>
        </Suspense>
      </main>

      {!isReaderRoute && (
        <nav
          aria-label="移动端导航"
          className="fixed inset-x-0 bottom-0 z-30 border-t border-stone-900/[0.08] bg-[#FAF8F4]/92 backdrop-blur-md sm:hidden"
          style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
        >
          <div className="grid h-14 auto-cols-fr grid-flow-col">
            {navItems.map(({ to, label, icon: Icon }) => {
              const active = isActive(to);
              return (
                <Link
                  key={to}
                  to={to}
                  className={`pressable-snap flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
                    active ? 'text-[#A64B2A]' : 'text-stone-500'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  <span>{label}</span>
                </Link>
              );
            })}
          </div>
        </nav>
      )}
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
            email: session.user.email,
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
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#FAF8F4] text-stone-600">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#1C1917] text-[#FAF8F4] shadow-sm">
          <BookOpen className="h-5 w-5" />
        </div>
        <div className="flex items-center gap-2 text-xs text-stone-500">
          <RefreshCw className="h-3.5 w-3.5 animate-spin text-[#A64B2A]" />
          <span>正在恢复会话…</span>
        </div>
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
              <Suspense fallback={<RouteFallback />}>
                <AuthPage
                  onAuthenticated={(u) =>
                    setUser({ id: u.id, username: u.username, email: u.email, role: u.role })
                  }
                />
              </Suspense>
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
      <Toaster />
    </BrowserRouter>
  );
}
