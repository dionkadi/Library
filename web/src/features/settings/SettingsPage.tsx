import { useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  BookOpen,
  Check,
  Clock,
  HardDrive,
  Laptop,
  Loader2,
  Pin,
  ShieldAlert,
  Smartphone,
  Trash2,
  UserRound,
} from 'lucide-react';
import { apiClient } from '../../api/client';
import { HoldActionButton } from '../../components/HoldActionButton';
import { toast } from '../../components/Toast';
import { clearUserData, localDb, type CachedFileMeta, type LocalUserBook } from '../../sync/db';
import { clearOfflineCache, DEFAULT_QUOTA_BYTES, opfsCache } from '../../sync/opfs';
import { clearCoverUrlCache } from '../shelf/coverCache';
import { syncEngine } from '../../sync/instance';
import { downloadBookBlobWithFallback } from '../reader/bookLoader';
import { formatDeviceName } from '../../utils/deviceLabel';

export const CACHE_QUOTA_BYTES = DEFAULT_QUOTA_BYTES;

export interface SettingsUser {
  username: string;
  email?: string;
  role: string;
}

interface SessionItem {
  id: string;
  device_id: string;
  device_name: string;
  created_at: number;
  last_used_at: number;
}

export function cacheUsagePercent(
  totalBytes: number,
  quotaBytes: number = CACHE_QUOTA_BYTES,
): number {
  if (quotaBytes <= 0) return 0;
  return Math.min(100, Math.max(0, (totalBytes / quotaBytes) * 100));
}

export function formatCacheMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function selectUnpinnedCaches(items: CachedFileMeta[]): CachedFileMeta[] {
  return items.filter((item) => !item.pinned);
}

export interface ClearUnpinnedResult {
  removed: number;
  failed: number;
}

/**
 * Remove every currently-unpinned cached book. Queries `cachedFiles` fresh at
 * execution time (re-checking each row) so an item pinned just before cleanup
 * is never deleted.
 */
export async function clearUnpinnedCaches(): Promise<ClearUnpinnedResult> {
  const unpinned = selectUnpinnedCaches(await localDb.cachedFiles.toArray());
  let removed = 0;
  let failed = 0;
  for (const candidate of unpinned) {
    const current = await localDb.cachedFiles.get(candidate.bookId);
    if (!current || current.pinned) continue;
    try {
      await opfsCache.remove(current.bookId, current.format);
      removed += 1;
    } catch {
      failed += 1;
    }
  }
  return { removed, failed };
}

function isMobileDevice(name: string): boolean {
  return /iphone|ipad|android|mobile/i.test(name);
}

function formatDateTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

export function SettingsPage({
  user,
  onCurrentSessionRevoked,
}: {
  user: SettingsUser;
  onCurrentSessionRevoked?: () => void | Promise<void>;
}) {
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const mountedRef = useRef(true);
  const sessionsSeqRef = useRef(0);

  const cachedFiles = useLiveQuery(() => localDb.cachedFiles.toArray(), [], [] as CachedFileMeta[]);
  const userBooks = useLiveQuery(() => localDb.userBooks.toArray(), [], [] as LocalUserBook[]);

  async function loadSessions() {
    const seq = ++sessionsSeqRef.current;
    setSessionsError(null);
    try {
      const data = await apiClient.request<SessionItem[]>('/api/auth/sessions');
      if (seq !== sessionsSeqRef.current || !mountedRef.current) return;
      setSessions(data);
    } catch {
      if (seq !== sessionsSeqRef.current || !mountedRef.current) return;
      setSessions([]);
      setSessionsError('无法获取登录设备列表，请稍后重试');
    } finally {
      if (seq === sessionsSeqRef.current && mountedRef.current) {
        setSessionsLoading(false);
      }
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
        // device id unavailable (e.g. restricted storage); badge stays hidden
      });
    return () => {
      active = false;
      mountedRef.current = false;
      sessionsSeqRef.current += 1;
    };
  }, []);

  const cachedList = cachedFiles ?? [];
  const totalBytes = cachedList.reduce((sum, item) => sum + item.sizeBytes, 0);
  const usagePct = cacheUsagePercent(totalBytes);
  const unpinned = selectUnpinnedCaches(cachedList);

  const titleByBookId = new Map<string, string>();
  for (const book of userBooks ?? []) {
    titleByBookId.set(book.book_id, book.custom_title || book.title);
  }
  const sortedCached = [...cachedList].sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || b.lastAccessedAt - a.lastAccessedAt,
  );

  async function handleTogglePin(item: CachedFileMeta) {
    try {
      const existing = await localDb.cachedFiles.get(item.bookId);
      if (existing) {
        const nextPinned = !existing.pinned;
        await opfsCache.setPinned(item.bookId, nextPinned);
        toast(nextPinned ? '已固定离线缓存' : '已取消离线固定', 'success');
      } else {
        // Row disappeared (evicted/cleared) while UI was stale: re-cache and pin.
        toast('正在缓存电子书到离线空间…');
        const blob = await downloadBookBlobWithFallback(item.bookId);
        await opfsCache.put(item.bookId, item.format, blob, true);
        toast('已缓存并固定至离线书架', 'success');
      }
    } catch {
      toast('离线缓存失败，请检查网络连接', 'error');
    }
  }

  async function handleClearUnpinned() {
    const freshUnpinned = selectUnpinnedCaches(await localDb.cachedFiles.toArray());
    if (freshUnpinned.length === 0) {
      toast('没有未固定的离线缓存');
      return;
    }
    const freedBytes = freshUnpinned.reduce((sum, item) => sum + item.sizeBytes, 0);
    const ok = window.confirm(
      `确定清理 ${freshUnpinned.length} 个未固定的离线缓存（约 ${formatCacheMB(freedBytes)}）吗？已固定的书籍会保留。`,
    );
    if (!ok) return;
    setCleaning(true);
    try {
      const { removed, failed } = await clearUnpinnedCaches();
      if (removed > 0) toast(`已清理 ${removed} 个未固定缓存`, 'success');
      if (failed > 0) toast(`${failed} 个缓存未能清理，请稍后重试`, 'error');
    } catch {
      toast('清理离线缓存失败', 'error');
    } finally {
      setCleaning(false);
    }
  }

  async function handleRevoke(s: SessionItem) {
    const isCurrent = currentDeviceId !== null && s.device_id === currentDeviceId;
    if (isCurrent) {
      const sameDeviceCount = sessions.filter((x) => x.device_id === currentDeviceId).length;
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
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
      <header>
        <h1 className="font-editorial text-2xl font-semibold text-[#1C1917] sm:text-3xl">
          个人设置
        </h1>
        <p className="mt-1 text-xs text-stone-500">
          管理账号、登录设备会话与离线缓存空间
        </p>
      </header>

      {/* Account Card */}
      <section className="rounded-2xl border border-stone-900/[0.08] bg-white p-4 shadow-2xs sm:p-5">
        <div className="mb-4 flex items-center gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#F7EBE5] text-[#A64B2A]">
            <UserRound className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-[#1C1917]">个人账号</h2>
            <p className="text-[11px] text-stone-500">当前登录账号信息</p>
          </div>
        </div>

        <dl className="grid grid-cols-1 gap-3 text-xs min-[420px]:grid-cols-2">
          <div className="rounded-xl bg-[#FAF8F4] px-3.5 py-3 ring-1 ring-stone-900/[0.05]">
            <dt className="text-[11px] text-stone-500">用户名</dt>
            <dd className="mt-1 break-all font-medium text-[#1C1917]">{user.username}</dd>
          </div>
          <div className="rounded-xl bg-[#FAF8F4] px-3.5 py-3 ring-1 ring-stone-900/[0.05]">
            <dt className="text-[11px] text-stone-500">账号角色</dt>
            <dd className="mt-1">
              <span
                className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  user.role === 'admin'
                    ? 'bg-[#1C1917] text-[#FAF8F4]'
                    : 'bg-white text-stone-600 ring-1 ring-stone-900/10'
                }`}
              >
                {user.role === 'admin' ? '管理员' : '普通成员'}
              </span>
            </dd>
          </div>
          {user.email && (
            <div className="rounded-xl bg-[#FAF8F4] px-3.5 py-3 ring-1 ring-stone-900/[0.05] min-[420px]:col-span-2">
              <dt className="text-[11px] text-stone-500">邮箱</dt>
              <dd className="mt-1 break-all font-medium text-[#1C1917]">{user.email}</dd>
            </div>
          )}
        </dl>
      </section>

      {/* Sessions Card */}
      <section className="rounded-2xl border border-stone-900/[0.08] bg-white p-4 shadow-2xs sm:p-5">
        <div className="mb-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-[#1C1917]">登录设备会话</h2>
            <p className="text-[11px] text-stone-500">
              长按「吊销」可让对应设备强制下线；吊销当前设备会话会退出登录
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

        {sessionsLoading ? (
          <div className="flex items-center justify-center gap-2 py-6 text-xs text-stone-500">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>正在加载设备会话…</span>
          </div>
        ) : sessionsError ? (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-xs text-rose-700">
            {sessionsError}
          </div>
        ) : sessions.length === 0 ? (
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
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3 shrink-0" />
                          登录于 {formatDateTime(s.created_at)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>最近活跃 {formatRelative(s.last_used_at)}</span>
                      </p>
                      <p className="mt-0.5 truncate font-mono text-[10px] text-stone-400">
                        {s.device_id.slice(0, 8)} · {formatDateTime(s.last_used_at)}
                      </p>
                    </div>
                  </div>
                  <HoldActionButton
                    label="长按吊销"
                    holdingLabel="释放取消…"
                    icon={<ShieldAlert className="h-3 w-3" />}
                    className="self-start min-[420px]:self-center"
                    onConfirm={() => handleRevoke(s)}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Offline Storage Card */}
      <section className="rounded-2xl border border-stone-900/[0.08] bg-white p-4 shadow-2xs sm:p-5">
        <div className="mb-4 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#F7EBE5] text-[#A64B2A]">
              <HardDrive className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[#1C1917]">离线存储空间</h2>
              <p className="text-[11px] text-stone-500">本地缓存的电子书文件，固定后不会被自动淘汰</p>
            </div>
          </div>
        </div>

        <div className="rounded-xl bg-[#FAF8F4] px-3.5 py-3 ring-1 ring-stone-900/[0.05]">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <span className="text-xs font-medium text-[#1C1917] tabular-nums">
              {formatCacheMB(totalBytes)}{' '}
              <span className="font-normal text-stone-500">/ {formatCacheMB(CACHE_QUOTA_BYTES)}</span>
            </span>
            <span className="text-[11px] text-stone-500 tabular-nums">
              已使用 {Math.round(usagePct)}% · 共 {cachedList.length} 本
            </span>
          </div>
          <div
            role="progressbar"
            aria-label="离线存储使用量"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(usagePct)}
            className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-[#F2EDE4]"
          >
            <div
              className={`h-full rounded-full transition-[width] duration-300 ${
                usagePct >= 90 ? 'bg-rose-600' : 'bg-[#A64B2A]'
              }`}
              style={{ width: `${usagePct}%` }}
            />
          </div>
          <p className="mt-2 text-[11px] text-stone-500">
            已固定 {cachedList.length - unpinned.length} 本 · 未固定 {unpinned.length} 本
          </p>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-[#1C1917]">已缓存书籍</h3>
          <button
            type="button"
            disabled={cleaning || unpinned.length === 0}
            onClick={() => void handleClearUnpinned()}
            className="pressable inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-rose-200/80 bg-rose-50/60 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-45 sm:min-h-0"
          >
            {cleaning ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            <span>清理未固定缓存{unpinned.length > 0 ? `（${unpinned.length}）` : ''}</span>
          </button>
        </div>

        {sortedCached.length === 0 ? (
          <div className="mt-3 rounded-xl border border-dashed border-stone-900/15 bg-white/60 px-4 py-8 text-center">
            <BookOpen className="mx-auto h-5 w-5 text-stone-400" />
            <p className="mt-2 text-xs text-stone-500">暂无离线缓存的书籍。</p>
          </div>
        ) : (
          <ul className="mt-2 divide-y divide-stone-900/[0.06]">
            {sortedCached.map((item) => {
              const title = titleByBookId.get(item.bookId) ?? `书籍 ${item.bookId.slice(0, 8)}`;
              return (
                <li
                  key={item.bookId}
                  className="flex flex-col gap-2.5 py-3 min-[420px]:flex-row min-[420px]:items-center min-[420px]:justify-between"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#FAF8F4] text-stone-600 ring-1 ring-stone-900/[0.06]">
                      <BookOpen className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="truncate text-xs font-medium text-[#1C1917]">{title}</p>
                        <span className="shrink-0 rounded bg-[#F2EDE4] px-1.5 py-0.5 text-[10px] font-semibold uppercase text-stone-600">
                          {item.format}
                        </span>
                        {item.pinned && (
                          <span className="shrink-0 rounded-full bg-[#F7EBE5] px-1.5 py-0.5 text-[10px] font-medium text-[#A64B2A]">
                            已固定
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11px] text-stone-500 tabular-nums">
                        {formatCacheMB(item.sizeBytes)} · 最近读取 {formatRelative(item.lastAccessedAt)}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-pressed={item.pinned}
                    onClick={() => void handleTogglePin(item)}
                    className={`pressable inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1 whitespace-nowrap self-start rounded-lg border px-2.5 py-1.5 text-xs font-medium min-[420px]:self-center sm:min-h-[34px] ${
                      item.pinned
                        ? 'border-[#A64B2A]/25 bg-[#F7EBE5]/60 text-[#A64B2A]'
                        : 'border-stone-900/10 bg-white text-stone-600 hover:border-stone-900/20 hover:text-[#1C1917]'
                    }`}
                  >
                    {item.pinned ? <Check className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                    <span>{item.pinned ? '取消固定' : '固定离线'}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
