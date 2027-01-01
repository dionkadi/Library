import { useState, type FormEvent } from 'react';
import { apiClient } from '../../api/client';

type Tab = 'login' | 'bootstrap' | 'register';

interface AuthSuccess {
  access_token?: string;
  user: { id: string; username: string; email: string; role: string };
}

export function AuthPage({ onAuthenticated }: { onAuthenticated: (user: AuthSuccess['user']) => void }) {
  const [tab, setTab] = useState<Tab>('login');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function getDeviceMeta(): { device_id: string; device_name: string } {
    let deviceId = localStorage.getItem('lib_device_id');
    if (!deviceId) {
      deviceId = crypto.randomUUID();
      localStorage.setItem('lib_device_id', deviceId);
    }
    return { device_id: deviceId, device_name: navigator.userAgent.slice(0, 64) || 'Browser' };
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (tab === 'bootstrap') {
        await apiClient.request('/api/auth/bootstrap', {
          method: 'POST',
          body: JSON.stringify({ bootstrap_token: bootstrapToken, username, email, password }),
        });
        // after bootstrap, log in automatically
        const res = await apiClient.request<AuthSuccess>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ identifier: username, password, ...getDeviceMeta() }),
        });
        apiClient.setAccessToken(res.access_token ?? null);
        onAuthenticated(res.user);
      } else if (tab === 'register') {
        await apiClient.request('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({ invite_code: inviteCode, username, email, password }),
        });
        const res = await apiClient.request<AuthSuccess>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ identifier: username, password, ...getDeviceMeta() }),
        });
        apiClient.setAccessToken(res.access_token ?? null);
        onAuthenticated(res.user);
      } else {
        const res = await apiClient.request<AuthSuccess>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ identifier, password, ...getDeviceMeta() }),
        });
        apiClient.setAccessToken(res.access_token ?? null);
        onAuthenticated(res.user);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '认证失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-950 p-4">
      <div className="w-full max-w-md rounded-2xl bg-slate-900 p-6 shadow-xl ring-1 ring-white/10">
        <h1 className="text-xl font-semibold text-white mb-4">Personal Library</h1>
        <div className="mb-4 flex gap-2 text-sm">
          <button
            type="button"
            data-testid="login-tab"
            className={`px-3 py-1.5 rounded-lg ${tab === 'login' ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'}`}
            onClick={() => setTab('login')}
          >
            登录
          </button>
          <button
            type="button"
            data-testid="bootstrap-tab"
            className={`px-3 py-1.5 rounded-lg ${tab === 'bootstrap' ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'}`}
            onClick={() => setTab('bootstrap')}
          >
            初始化
          </button>
          <button
            type="button"
            data-testid="register-tab"
            className={`px-3 py-1.5 rounded-lg ${tab === 'register' ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'}`}
            onClick={() => setTab('register')}
          >
            邀请注册
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          {tab === 'login' && (
            <label className="block text-sm text-slate-300">
              用户名或邮箱
              <input
                aria-label="Username"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                required
                className="mt-1 w-full rounded-lg bg-slate-800 px-3 py-2 text-white outline-none ring-1 ring-slate-700 focus:ring-indigo-500"
              />
            </label>
          )}

          {tab === 'bootstrap' && (
            <label className="block text-sm text-slate-300">
              Bootstrap Token
              <input
                aria-label="Bootstrap Token"
                value={bootstrapToken}
                onChange={(e) => setBootstrapToken(e.target.value)}
                required
                className="mt-1 w-full rounded-lg bg-slate-800 px-3 py-2 text-white outline-none ring-1 ring-slate-700 focus:ring-indigo-500"
              />
            </label>
          )}

          {tab === 'register' && (
            <label className="block text-sm text-slate-300">
              邀请码
              <input
                aria-label="Invite Code"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                required
                className="mt-1 w-full rounded-lg bg-slate-800 px-3 py-2 text-white outline-none ring-1 ring-slate-700 focus:ring-indigo-500"
              />
            </label>
          )}

          {tab !== 'login' && (
            <>
              <label className="block text-sm text-slate-300">
                用户名
                <input
                  aria-label="Username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                  className="mt-1 w-full rounded-lg bg-slate-800 px-3 py-2 text-white outline-none ring-1 ring-slate-700 focus:ring-indigo-500"
                />
              </label>
              <label className="block text-sm text-slate-300">
                Email
                <input
                  aria-label="Email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  className="mt-1 w-full rounded-lg bg-slate-800 px-3 py-2 text-white outline-none ring-1 ring-slate-700 focus:ring-indigo-500"
                />
              </label>
            </>
          )}

          <label className="block text-sm text-slate-300">
            密码
            <input
              aria-label="Password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              className="mt-1 w-full rounded-lg bg-slate-800 px-3 py-2 text-white outline-none ring-1 ring-slate-700 focus:ring-indigo-500"
            />
          </label>

          {error && <p className="text-sm text-rose-400">{error}</p>}

          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {busy ? '处理中...' : tab === 'bootstrap' ? '初始化管理员' : tab === 'register' ? '注册并登录' : '登录'}
          </button>
        </form>
      </div>
    </div>
  );
}
