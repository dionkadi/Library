import { useState, type FormEvent } from 'react';
import { BookOpen, KeyRound, Mail, User, Lock, Sparkles, AlertCircle, Loader2 } from 'lucide-react';
import { apiClient, type AuthSession } from '../../api/client';
import { syncEngine } from '../../sync/instance';
import { formatDeviceName } from '../../utils/deviceLabel';

type Tab = 'login' | 'bootstrap' | 'register';

const TABS: Array<{ id: Tab; label: string; testId: string }> = [
  { id: 'login', label: '登录', testId: 'login-tab' },
  { id: 'bootstrap', label: '初始化', testId: 'bootstrap-tab' },
  { id: 'register', label: '邀请注册', testId: 'register-tab' },
];

export function AuthPage({ onAuthenticated }: { onAuthenticated: (user: AuthSession['user']) => void }) {
  const [tab, setTab] = useState<Tab>('login');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function getDeviceMeta(): Promise<{ device_id: string; device_name: string }> {
    const device_id = await syncEngine.getOrCreateDeviceId();
    return { device_id, device_name: formatDeviceName(navigator.userAgent) };
  }

  async function loginByIdentifier(ident: string) {
    const res = await apiClient.request<AuthSession>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: ident, password, ...(await getDeviceMeta()) }),
    });
    apiClient.setAccessToken(res.access_token);
    onAuthenticated(res.user);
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
        await loginByIdentifier(username);
      } else if (tab === 'register') {
        await apiClient.request('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({ invite_code: inviteCode, username, email, password }),
        });
        await loginByIdentifier(username);
      } else {
        await loginByIdentifier(identifier);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '认证失败');
    } finally {
      setBusy(false);
    }
  }

  const activeIndex = TABS.findIndex((t) => t.id === tab);

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-[#FAF8F4] px-4 py-10">
      {/* Subtle warm editorial vignette */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(circle at 50% 0%, rgba(166, 75, 42, 0.08), transparent 55%)',
        }}
      />

      <div className="modal-panel relative w-full max-w-[400px] rounded-2xl border border-stone-900/[0.08] bg-white p-7 shadow-xl shadow-stone-900/[0.06]">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-[#1C1917] text-[#FAF8F4] shadow-sm">
            <BookOpen className="h-5 w-5" />
          </div>
          <h1 className="font-editorial text-2xl font-semibold text-[#1C1917]">Personal Library</h1>
          <p className="mt-1 text-xs text-stone-500">
            私有跨设备书房 · 离线优先与进度同步
          </p>
        </div>

        {/* Segmented tab bar with smooth sliding pill */}
        <div className="relative mb-6 grid grid-cols-3 rounded-xl bg-[#F2EDE4] p-1">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-1 left-1 w-[calc((100%-8px)/3)] rounded-lg bg-white shadow-xs"
            style={{
              transform: `translateX(${activeIndex * 100}%)`,
              transition: 'transform 220ms var(--ease-out)',
            }}
          />
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              data-testid={t.testId}
              onClick={() => {
                setTab(t.id);
                setError(null);
              }}
              className={`pressable relative z-10 rounded-lg py-1.5 text-xs font-medium ${
                tab === t.id ? 'text-[#1C1917]' : 'text-stone-500 hover:text-stone-800'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5">
          {tab === 'login' && (
            <label className="block text-xs font-medium text-stone-700">
              用户名或邮箱
              <div className="relative mt-1.5">
                <User className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
                <input
                  aria-label="用户名或邮箱"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  enterKeyHint="go"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  required
                  placeholder="输入用户名或邮箱"
                  className="w-full rounded-xl border border-stone-900/12 bg-[#FAF8F4]/70 py-2.5 pl-9 pr-3 text-sm text-[#1C1917] outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:bg-white focus:ring-2 focus:ring-[#A64B2A]/15"
                />
              </div>
            </label>
          )}

          {tab === 'bootstrap' && (
            <label className="block text-xs font-medium text-stone-700">
              Bootstrap 初始化令牌
              <div className="relative mt-1.5">
                <Sparkles className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
                <input
                  aria-label="Bootstrap 初始化令牌"
                  type="password"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={bootstrapToken}
                  onChange={(e) => setBootstrapToken(e.target.value)}
                  required
                  placeholder="服务端预设的初始化口令"
                  className="w-full rounded-xl border border-stone-900/12 bg-[#FAF8F4]/70 py-2.5 pl-9 pr-3 font-mono text-sm text-[#1C1917] outline-none placeholder:font-sans placeholder:text-stone-400 focus:border-[#A64B2A] focus:bg-white focus:ring-2 focus:ring-[#A64B2A]/15"
                />
              </div>
            </label>
          )}

          {tab === 'register' && (
            <label className="block text-xs font-medium text-stone-700">
              邀请码
              <div className="relative mt-1.5">
                <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
                <input
                  aria-label="邀请码"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                  required
                  placeholder="粘贴管理员发放的一次性邀请码"
                  className="w-full rounded-xl border border-stone-900/12 bg-[#FAF8F4]/70 py-2.5 pl-9 pr-3 font-mono text-sm text-[#1C1917] outline-none placeholder:font-sans placeholder:text-stone-400 focus:border-[#A64B2A] focus:bg-white focus:ring-2 focus:ring-[#A64B2A]/15"
                />
              </div>
            </label>
          )}

          {tab !== 'login' && (
            <>
              <label className="block text-xs font-medium text-stone-700">
                用户名
                <div className="relative mt-1.5">
                  <User className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
                  <input
                    aria-label="用户名"
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                    placeholder="用于登录与展示的名称"
                    className="w-full rounded-xl border border-stone-900/12 bg-[#FAF8F4]/70 py-2.5 pl-9 pr-3 text-sm text-[#1C1917] outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:bg-white focus:ring-2 focus:ring-[#A64B2A]/15"
                  />
                </div>
              </label>
              <label className="block text-xs font-medium text-stone-700">
                邮箱
                <div className="relative mt-1.5">
                  <Mail className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
                  <input
                    aria-label="邮箱"
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    autoCapitalize="none"
                    autoCorrect="off"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                    placeholder="you@example.com"
                    className="w-full rounded-xl border border-stone-900/12 bg-[#FAF8F4]/70 py-2.5 pl-9 pr-3 text-sm text-[#1C1917] outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:bg-white focus:ring-2 focus:ring-[#A64B2A]/15"
                  />
                </div>
              </label>
            </>
          )}

          <label className="block text-xs font-medium text-stone-700">
            密码
            <div className="relative mt-1.5">
              <Lock className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
              <input
                aria-label="密码"
                type="password"
                autoComplete={tab === 'login' ? 'current-password' : 'new-password'}
                autoCapitalize="none"
                autoCorrect="off"
                enterKeyHint="go"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={8}
                placeholder="至少 8 位字符"
                className="w-full rounded-xl border border-stone-900/12 bg-[#FAF8F4]/70 py-2.5 pl-9 pr-3 text-sm text-[#1C1917] outline-none placeholder:text-stone-400 focus:border-[#A64B2A] focus:bg-white focus:ring-2 focus:ring-[#A64B2A]/15"
              />
            </div>
          </label>

          {error && (
            <div className="popover-surface flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="pressable mt-1 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#1C1917] px-4 py-2.5 text-sm font-medium text-[#FAF8F4] shadow-sm hover:bg-[#2E2925] disabled:opacity-60"
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            <span>
              {busy
                ? '正在验证…'
                : tab === 'bootstrap'
                  ? '初始化管理员'
                  : tab === 'register'
                    ? '注册并登录'
                    : '登录'}
            </span>
          </button>
        </form>
      </div>
    </div>
  );
}
