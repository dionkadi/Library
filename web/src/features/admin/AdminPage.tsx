import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  KeyRound,
  Laptop,
  Smartphone,
  ShieldAlert,
  Loader2,
  UserPlus,
} from 'lucide-react';
import { apiClient } from '../../api/client';
import { HoldActionButton } from '../../components/HoldActionButton';
import { toast } from '../../components/Toast';
import { formatDeviceName } from '../../utils/deviceLabel';
import { syncEngine } from '../../sync/instance';
import { clearUserData } from '../../sync/db';
import { clearOfflineCache } from '../../sync/opfs';
import { clearCoverUrlCache } from '../shelf/coverCache';

interface SessionItem {
  id: string;
  device_id: string;
  device_name: string;
  created_at: number;
  last_used_at: number;
}

interface GeneratedInvite {
  code: string;
  role: 'member' | 'admin';
  expiresAt: number;
}

function isMobileDevice(name: string): boolean {
  return /iphone|ipad|android|mobile/i.test(name);
}

function formatRelative(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  return `${d} 天前`;
}

function formatExpiresAt(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function AdminPage({
  onCurrentSessionRevoked,
}: {
  onCurrentSessionRevoked?: () => void | Promise<void>;
}) {
  const [invite, setInvite] = useState<GeneratedInvite | null>(null);
  const [role, setRole] = useState<'member' | 'admin'>('member');
  const [ttlHours, setTtlHours] = useState<number>(72);
  const [generating, setGenerating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const sessionsSeqRef = useRef(0);

  async function loadSessions() {
    const seq = ++sessionsSeqRef.current;
    try {
      const data = await apiClient.request<SessionItem[]>('/api/auth/sessions');
      if (seq !== sessionsSeqRef.current || !mountedRef.current) return;
      setSessions(data);
    } catch {
      if (seq !== sessionsSeqRef.current || !mountedRef.current) return;
      setSessions([]);
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    void loadSessions();
    syncEngine
      .getOrCreateDeviceId()
      .then((id) => {
        if (active) setCurrentDeviceId(id);
      })
      .catch(() => {
        // device id unavailable (e.g. restricted storage); badge simply stays hidden
      });
    return () => {
      active = false;
      mountedRef.current = false;
      sessionsSeqRef.current += 1;
    };
  }, []);

  async function generateInvite() {
    setGenerating(true);
    try {
      const requestedRole = role;
      const requestedTtl = ttlHours;
      const res = await apiClient.request<{ invite_code: string }>('/api/admin/invitations', {
        method: 'POST',
        body: JSON.stringify({ role: requestedRole, ttl_hours: requestedTtl }),
      });
      // The backend response only returns invite_code; role/expiry are derived from
      // the submitted request parameters (matching backend TTL clamp 1..720h).
      const clampedTtlHours = Math.min(720, Math.max(1, requestedTtl));
      setInvite({
        code: res.invite_code,
        role: requestedRole,
        expiresAt: Date.now() + clampedTtlHours * 3600 * 1000,
      });
      toast('已生成一次性邀请码', 'success');
    } catch {
      toast('生成邀请码失败', 'error');
    } finally {
      setGenerating(false);
    }
  }

  function copyCode() {
    if (!invite) return;
    void navigator.clipboard.writeText(invite.code);
    setCopied(true);
    toast('已复制邀请码', 'success');
    window.setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
      <header>
        <h1 className="font-editorial text-2xl font-semibold text-[#1C1917] sm:text-3xl">
          管理后台
        </h1>
        <p className="mt-1 text-xs text-stone-500">
          邀请制小圈子管理与多设备登录会话控制
        </p>
      </header>

      {/* Invitation Generator Card */}
      <section className="rounded-2xl border border-stone-900/[0.08] bg-white p-4 shadow-2xs sm:p-5">
        <div className="mb-4 flex items-center gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#F7EBE5] text-[#A64B2A]">
            <UserPlus className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-[#1C1917]">生成一次性邀请码</h2>
            <p className="text-[11px] text-stone-500">每个邀请码仅可使用一次，过期自动失效</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5 rounded-xl bg-[#F2EDE4] p-1 text-xs">
            {(['member', 'admin'] as const).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setRole(r)}
                className={`pressable rounded-lg px-3 py-1.5 font-medium ${
                  role === r ? 'bg-white text-[#1C1917] shadow-2xs' : 'text-stone-500'
                }`}
              >
                {r === 'member' ? '普通成员' : '管理员'}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5 rounded-xl bg-[#F2EDE4] p-1 text-xs">
            {[
              { h: 24, label: '24 小时' },
              { h: 72, label: '3 天' },
              { h: 168, label: '7 天' },
            ].map((opt) => (
              <button
                key={opt.h}
                type="button"
                onClick={() => setTtlHours(opt.h)}
                className={`pressable rounded-lg px-2.5 py-1.5 font-medium ${
                  ttlHours === opt.h ? 'bg-white text-[#1C1917] shadow-2xs' : 'text-stone-500'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={generating}
            onClick={() => void generateInvite()}
            className="pressable inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-[#1C1917] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#2E2925] disabled:opacity-50"
          >
            {generating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />}
            <span>生成邀请码</span>
          </button>
        </div>

        {invite && (
          <div className="popover-surface mt-4 rounded-xl border border-[#A64B2A]/20 bg-[#F7EBE5]/50 px-3.5 py-3">
            <div className="flex flex-col gap-2 min-[380px]:flex-row min-[380px]:items-center min-[380px]:justify-between">
              <code className="break-all font-mono text-xs font-semibold text-[#1C1917]">
                {invite.code}
              </code>
              <button
                type="button"
                onClick={copyCode}
                className="pressable inline-flex w-full shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg bg-white px-2.5 py-1.5 text-xs font-medium text-[#A64B2A] shadow-2xs ring-1 ring-[#A64B2A]/20 min-[380px]:w-auto min-[380px]:py-1"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copied ? '已复制' : '复制邀请码'}</span>
              </button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-stone-600">
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  invite.role === 'admin'
                    ? 'bg-[#1C1917] text-[#FAF8F4]'
                    : 'bg-white text-stone-600 ring-1 ring-stone-900/10'
                }`}
              >
                {invite.role === 'admin' ? '管理员' : '普通成员'}
              </span>
              <span
                className="tabular-nums inline-flex items-center gap-1"
                title="按生成时选择的时长估算（后端响应未返回到期时间）"
              >
                <Clock className="h-3 w-3 shrink-0" />
                预计有效期至 {formatExpiresAt(invite.expiresAt)}
              </span>
            </div>
          </div>
        )}
      </section>

      {/* Active Sessions Card */}
      <section className="rounded-2xl border border-stone-900/[0.08] bg-white p-4 shadow-2xs sm:p-5">
        <div className="mb-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-[#1C1917]">已登录设备会话</h2>
            <p className="text-[11px] text-stone-500">
              长按「吊销」可将对应设备强制下线；吊销当前设备会话会退出登录
            </p>
            {currentDeviceId !== null &&
              sessions.filter((s) => s.device_id === currentDeviceId).length > 1 && (
                <p className="mt-1 text-[11px] text-[#A64B2A]">
                  当前设备存在多个会话，吊销其中任意一个都会退出登录并清除本机数据。
                </p>
              )}
          </div>
          <span className="tabular-nums shrink-0 whitespace-nowrap rounded-full bg-[#F2EDE4] px-2.5 py-0.5 text-xs font-medium text-stone-600">
            {sessions.length} 台设备
          </span>
        </div>

        {sessions.length === 0 ? (
          <p className="py-6 text-center text-xs text-stone-500">暂无活跃会话记录。</p>
        ) : (
          <ul className="divide-y divide-stone-900/[0.06]">
            {sessions.map((s) => {
              const mobile = isMobileDevice(s.device_name);
              const isCurrent = currentDeviceId !== null && s.device_id === currentDeviceId;
              const label = formatDeviceName(s.device_name);
              return (
                <li
                  key={s.id}
                  className="flex flex-col gap-3 py-3 min-[420px]:flex-row min-[420px]:items-center min-[420px]:justify-between"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#FAF8F4] text-stone-600 ring-1 ring-stone-900/[0.06]">
                      {mobile ? <Smartphone className="h-4 w-4" /> : <Laptop className="h-4 w-4" />}
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p
                          className="truncate text-xs font-medium text-[#1C1917]"
                          title={s.device_name}
                        >
                          {label}
                        </p>
                        {isCurrent && (
                          <span className="shrink-0 rounded-full bg-[#F7EBE5] px-1.5 py-0.5 text-[10px] font-medium text-[#A64B2A]">
                            当前设备
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-stone-500 tabular-nums">
                        <span className="font-mono">{s.device_id.slice(0, 8)}</span>
                        <span aria-hidden="true">·</span>
                        <span>最近活跃 {formatRelative(s.last_used_at)}</span>
                      </p>
                    </div>
                  </div>
                  <HoldActionButton
                    label="长按吊销"
                    holdingLabel="释放取消…"
                    icon={<ShieldAlert className="h-3 w-3" />}
                    className="self-start min-[420px]:self-center"
                    onConfirm={async () => {
                      if (isCurrent) {
                        const sameDeviceCount = sessions.filter(
                          (x) => x.device_id === currentDeviceId,
                        ).length;
                        const multiNote =
                          sameDeviceCount > 1
                            ? `（当前设备共有 ${sameDeviceCount} 个会话，吊销其中任意一个都会退出登录）`
                            : '';
                        const ok = window.confirm(
                          `吊销当前设备会话将立即退出登录并清除本机数据${multiNote}，是否继续？`,
                        );
                        if (!ok) return;
                      }
                      try {
                        await apiClient.request(`/api/auth/sessions/${s.id}`, { method: 'DELETE' });
                      } catch {
                        toast('吊销设备会话失败', 'error');
                        return;
                      }
                      if (isCurrent) {
                        if (onCurrentSessionRevoked) {
                          await onCurrentSessionRevoked();
                        } else {
                          apiClient.setAccessToken(null);
                          syncEngine.invalidate();
                          await clearUserData();
                          await clearOfflineCache();
                          clearCoverUrlCache();
                        }
                        return;
                      }
                      toast('已吊销该设备会话', 'success');
                      await loadSessions();
                    }}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
