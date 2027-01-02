import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  HardDrive,
  KeyRound,
  Laptop,
  RefreshCw,
  Smartphone,
  ShieldAlert,
  Loader2,
  UserPlus,
} from 'lucide-react';
import { ApiError, apiClient } from '../../api/client';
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

interface MaintenanceReport {
  books_backed_up: number;
  covers_backed_up: number;
  db_snapshot_uploaded: boolean;
  books_evicted: number;
  orphans_cleaned: number;
  stale_chunks_cleaned: number;
}

interface StorageStatus {
  storage_backend: string;
  archive_backend: string;
  cold_evict_after_days: number;
  local_book_count: number;
  cold_book_count: number;
  restoring_book_count: number;
  unbacked_book_count: number;
  local_bytes: number;
  maintenance_running: boolean;
  last_run_at: number | null;
  last_report: MaintenanceReport | null;
  last_error: string | null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatReportSummary(report: MaintenanceReport): string {
  return [
    `备份 ${report.books_backed_up} 本书 / ${report.covers_backed_up} 张封面`,
    `DB 快照${report.db_snapshot_uploaded ? '已上传' : '未上传'}`,
    `归档回收 ${report.books_evicted} 本`,
    `清理孤儿 ${report.orphans_cleaned} 个 / 过期分片 ${report.stale_chunks_cleaned} 个`,
  ].join(' · ');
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
  const [storageStatus, setStorageStatus] = useState<StorageStatus | null>(null);
  const [storageLoading, setStorageLoading] = useState(true);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [startingMaintenance, setStartingMaintenance] = useState(false);
  const mountedRef = useRef(true);
  const sessionsSeqRef = useRef(0);
  const storageSeqRef = useRef(0);
  const storagePollTimerRef = useRef<number | null>(null);
  const storagePollRetriesRef = useRef(0);
  const maintenanceRunningRef = useRef(false);

  const MAX_STORAGE_POLL_RETRIES = 4;

  function clearStoragePollTimer() {
    if (storagePollTimerRef.current !== null) {
      window.clearTimeout(storagePollTimerRef.current);
      storagePollTimerRef.current = null;
    }
  }

  async function loadStorageStatus() {
    clearStoragePollTimer();
    const seq = ++storageSeqRef.current;
    try {
      const data = await apiClient.request<StorageStatus>('/api/admin/storage/status');
      if (seq !== storageSeqRef.current || !mountedRef.current) return;
      storagePollRetriesRef.current = 0;
      maintenanceRunningRef.current = data.maintenance_running;
      setStorageStatus(data);
      setStorageError(null);
      if (data.maintenance_running) {
        storagePollTimerRef.current = window.setTimeout(() => {
          storagePollTimerRef.current = null;
          void loadStorageStatus();
        }, 3000);
      }
    } catch (err) {
      if (seq !== storageSeqRef.current || !mountedRef.current) return;
      if (maintenanceRunningRef.current && storagePollRetriesRef.current < MAX_STORAGE_POLL_RETRIES) {
        const attempt = ++storagePollRetriesRef.current;
        const delayMs = Math.min(12_000, 3000 * attempt);
        setStorageError(`网络波动，正在自动重试刷新状态（${attempt}/${MAX_STORAGE_POLL_RETRIES}）…`);
        storagePollTimerRef.current = window.setTimeout(() => {
          storagePollTimerRef.current = null;
          void loadStorageStatus();
        }, delayMs);
        return;
      }
      setStorageError(err instanceof Error ? err.message : '加载存储状态失败');
    } finally {
      if (seq === storageSeqRef.current && mountedRef.current) {
        setStorageLoading(false);
      }
    }
  }

  async function triggerMaintenance() {
    if (startingMaintenance || storageStatus?.maintenance_running) return;
    setStartingMaintenance(true);
    try {
      await apiClient.request<void>('/api/admin/storage/maintenance', { method: 'POST' });
      if (!mountedRef.current) return;
      toast('已启动备份与清理任务', 'success');
      storagePollRetriesRef.current = 0;
      maintenanceRunningRef.current = true;
      setStorageError(null);
      setStorageStatus((prev) => (prev ? { ...prev, maintenance_running: true } : prev));
      void loadStorageStatus();
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 409) {
        toast('备份与清理任务已在运行中');
        storagePollRetriesRef.current = 0;
        maintenanceRunningRef.current = true;
        void loadStorageStatus();
      } else {
        toast('启动备份与清理失败', 'error');
      }
    } finally {
      if (mountedRef.current) {
        setStartingMaintenance(false);
      }
    }
  }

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
    void loadStorageStatus();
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
      storageSeqRef.current += 1;
      clearStoragePollTimer();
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
                className={`pressable inline-flex min-h-[40px] items-center rounded-lg px-3 py-1.5 font-medium sm:min-h-0 ${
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
                className={`pressable inline-flex min-h-[40px] items-center rounded-lg px-2.5 py-1.5 font-medium sm:min-h-0 ${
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
            className="pressable inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-[#1C1917] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#2E2925] disabled:opacity-50 sm:min-h-0"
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

      {/* Storage & Backup Card */}
      <section
        data-testid="admin-storage-section"
        className="rounded-2xl border border-stone-900/[0.08] bg-white p-4 shadow-2xs sm:p-5"
      >
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#F7EBE5] text-[#A64B2A]">
              <HardDrive className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-[#1C1917]">存储与备份</h2>
              <p className="text-[11px] text-stone-500">
                本地容量统计、冷书归档状态与云端备份维护
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label="刷新存储状态"
              disabled={storageLoading}
              onClick={() => {
                storagePollRetriesRef.current = 0;
                setStorageLoading(true);
                void loadStorageStatus();
              }}
              className="pressable inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-stone-900/12 bg-white px-3 py-2 text-xs font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50 sm:min-h-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${storageLoading ? 'animate-spin' : ''}`} />
              <span>刷新状态</span>
            </button>

            <button
              type="button"
              disabled={startingMaintenance || Boolean(storageStatus?.maintenance_running)}
              onClick={() => void triggerMaintenance()}
              className="pressable inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-[#1C1917] px-3.5 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#2E2925] disabled:opacity-50 sm:min-h-0"
            >
              {startingMaintenance || storageStatus?.maintenance_running ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>
                {storageStatus?.maintenance_running ? '备份与清理中…' : '立即备份与清理'}
              </span>
            </button>
          </div>
        </div>

        {storageLoading && !storageStatus ? (
          <p className="py-4 text-center text-xs text-stone-500">正在加载存储状态…</p>
        ) : storageError && !storageStatus ? (
          <p className="py-4 text-center text-xs text-rose-600">{storageError}</p>
        ) : storageStatus ? (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
              {[
                { label: '本地书籍', value: `${storageStatus.local_book_count} 本` },
                { label: '冷存归档', value: `${storageStatus.cold_book_count} 本` },
                { label: '取回中', value: `${storageStatus.restoring_book_count} 本` },
                { label: '待备份', value: `${storageStatus.unbacked_book_count} 本` },
                { label: '本地占用', value: formatBytes(storageStatus.local_bytes) },
              ].map((item) => (
                <div
                  key={item.label}
                  className="rounded-xl bg-[#FAF8F4] px-3 py-2.5 ring-1 ring-stone-900/[0.06]"
                >
                  <p className="text-[10px] font-medium text-stone-500">{item.label}</p>
                  <p className="mt-0.5 text-sm font-semibold text-[#1C1917] tabular-nums">
                    {item.value}
                  </p>
                </div>
              ))}
            </div>

            <div className="space-y-1 text-[11px] text-stone-600">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span>主存储：{storageStatus.storage_backend}</span>
                <span aria-hidden="true">·</span>
                <span>归档：{storageStatus.archive_backend}</span>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">
                  自动归档：
                  {storageStatus.cold_evict_after_days > 0
                    ? `${storageStatus.cold_evict_after_days} 天未读`
                    : '未启用'}
                </span>
              </p>
              <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                <Clock className="h-3 w-3 shrink-0 text-stone-400" />
                <span>
                  上次维护：
                  {storageStatus.last_run_at
                    ? `${formatExpiresAt(storageStatus.last_run_at)}（${formatRelative(storageStatus.last_run_at)}）`
                    : '尚未执行'}
                </span>
              </p>
              {storageStatus.last_report && (
                <p className="text-stone-500">{formatReportSummary(storageStatus.last_report)}</p>
              )}
              {storageStatus.last_error && (
                <p className="font-medium text-rose-600">上次错误：{storageStatus.last_error}</p>
              )}
              {storageError && (
                <p className="text-rose-600">状态刷新失败：{storageError}</p>
              )}
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
