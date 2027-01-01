import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { Clock, Flame, CalendarDays, BookCheck } from 'lucide-react';
import { apiClient } from '../../api/client';
import { localDb, type LocalUserBook } from '../../sync/db';

interface StatsData {
  total_seconds: number;
  daily: Array<{ day: string; seconds: number }>;
}

const EMPTY_STATS: StatsData = { total_seconds: 0, daily: [] };

function formatReadTime(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h} 小时 ${remM} 分` : `${h} 小时`;
}

/** Local calendar day key (YYYY-MM-DD) matching the server's tz-shifted bucket. */
function localDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatCalendarDay(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function StatsPage() {
  // Server response reconciled after the instant local IndexedDB render.
  const [serverStats, setServerStats] = useState<StatsData | null>(null);
  const liveBooks = useLiveQuery(
    () => localDb.userBooks.toArray(),
    [],
    undefined as LocalUserBook[] | undefined,
  );

  // Local calendar sessions from IndexedDB render immediately (0ms).
  const windowFrom = useMemo(() => Date.now() - 90 * 24 * 3600 * 1000, []);
  const localSessions = useLiveQuery(
    () => localDb.readingSessions.where('started_at').aboveOrEqual(windowFrom).toArray(),
    [windowFrom],
    undefined,
  );
  const localStats = useMemo<StatsData | undefined>(() => {
    if (!localSessions) return undefined;
    const byDay = new Map<string, number>();
    for (const s of localSessions) {
      const day = localDayKey(s.started_at);
      byDay.set(day, (byDay.get(day) ?? 0) + s.duration_seconds);
    }
    return {
      total_seconds: localSessions.reduce((a, b) => a + b.duration_seconds, 0),
      daily: Array.from(byDay.entries()).map(([day, seconds]) => ({ day, seconds })),
    };
  }, [localSessions]);

  const stats = serverStats ?? localStats ?? EMPTY_STATS;

  useEffect(() => {
    async function load() {
      const now = Date.now();
      const from = now - 90 * 24 * 3600 * 1000;
      const tzOffset = -new Date().getTimezoneOffset();
      try {
        const res = await apiClient.request<StatsData>(
          `/api/stats/reading?from=${from}&to=${now}&tz_offset=${tzOffset}`,
        );
        setServerStats(res);
      } catch {
        // Keep the instant local IndexedDB view as the offline fallback.
      }
    }
    void load();
  }, []);

  const dayMap = useMemo(() => new Map(stats.daily.map((d) => [d.day, d.seconds])), [stats.daily]);

  // Build 91-day (13 weeks) trailing local calendar cells
  const calendarDays = useMemo(() => {
    const today = new Date();
    const list: Array<{ day: string; seconds: number }> = [];
    for (let i = 90; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const key = formatCalendarDay(d);
      list.push({ day: key, seconds: dayMap.get(key) ?? 0 });
    }
    return list;
  }, [dayMap]);

  const activeDays = stats.daily.filter((d) => d.seconds > 0).length;

  const currentStreak = useMemo(() => {
    let streak = 0;
    for (let i = calendarDays.length - 1; i >= 0; i--) {
      if (calendarDays[i].seconds > 0) streak += 1;
      else if (i < calendarDays.length - 1) break;
    }
    return streak;
  }, [calendarDays]);

  const books = (liveBooks ?? []).filter((b) => !b.deleted_at);
  const topBooks = [...books]
    .filter((b) => b.total_read_seconds > 0)
    .sort((a, b) => b.total_read_seconds - a.total_read_seconds)
    .slice(0, 6);
  const maxBookSeconds = topBooks[0]?.total_read_seconds || 1;
  const finishedCount = books.filter((b) => b.shelf_status === 'finished').length;

  const hours = (stats.total_seconds / 3600).toFixed(1);

  return (
    <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6 sm:py-8">
      <header className="mb-6">
        <h1 className="font-editorial text-2xl font-semibold text-[#1C1917] sm:text-3xl">
          阅读统计
        </h1>
        <p className="mt-1 text-xs text-stone-500">
          自动剔除锁屏与 60 秒无操作空闲，记录你的真实专注阅读时光
        </p>
      </header>

      {/* KPI Cards */}
      <section className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          { label: '近 90 天累计', value: `${hours} h`, icon: Clock },
          { label: '活跃阅读天数', value: `${activeDays} 天`, icon: CalendarDays },
          { label: '当前连续阅读', value: `${currentStreak} 天`, icon: Flame },
          { label: '已读完书籍', value: `${finishedCount} 本`, icon: BookCheck },
        ].map(({ label, value, icon: Icon }, idx) => (
          <div
            key={label}
            className="card-enter rounded-2xl border border-stone-900/[0.08] bg-white p-4 shadow-2xs"
            style={{ animationDelay: `${idx * 40}ms` }}
          >
            <div className="mb-2 flex items-center justify-between text-stone-400">
              <span className="text-[11px] font-medium text-stone-500">{label}</span>
              <Icon className="h-3.5 w-3.5 text-[#A64B2A]" />
            </div>
            <p className="font-editorial text-2xl font-semibold text-[#1C1917] tabular-nums">
              {value}
            </p>
          </div>
        ))}
      </section>

      {/* 91-Day Terracotta Heatmap */}
      <section className="mb-6 rounded-2xl border border-stone-900/[0.08] bg-white p-5 shadow-2xs">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[#1C1917]">近 90 天阅读热力图</h2>
          <div className="flex items-center gap-1.5 text-[10px] text-stone-400">
            <span>少</span>
            {[0, 0.25, 0.5, 0.75, 1].map((lvl) => (
              <span
                key={lvl}
                className="h-2.5 w-2.5 rounded-[3px]"
                style={{
                  backgroundColor:
                    lvl === 0 ? '#EFEAE0' : `rgba(166, 75, 42, ${0.22 + lvl * 0.78})`,
                }}
              />
            ))}
            <span>多</span>
          </div>
        </div>

        <div className="max-w-xl overflow-x-auto pb-1">
          <div className="grid grid-flow-col grid-rows-7 gap-1.5">
            {calendarDays.map((d) => {
              const intensity = d.seconds > 0 ? Math.min(1, d.seconds / 3600) : 0;
              return (
                <div
                  key={d.day}
                  title={`${d.day}: ${d.seconds > 0 ? formatReadTime(d.seconds) : '未阅读'}`}
                  className="h-3.5 w-3.5 rounded-[3px] ring-1 ring-stone-900/[0.04] sm:h-4 sm:w-4"
                  style={{
                    backgroundColor:
                      d.seconds === 0
                        ? '#EFEAE0'
                        : `rgba(166, 75, 42, ${0.24 + intensity * 0.76})`,
                  }}
                />
              );
            })}
          </div>
        </div>
      </section>

      {/* Top Read Books */}
      <section className="rounded-2xl border border-stone-900/[0.08] bg-white p-5 shadow-2xs">
        <h2 className="mb-4 text-sm font-semibold text-[#1C1917]">投入时长最多的书籍</h2>
        {topBooks.length === 0 ? (
          <p className="py-6 text-center text-xs text-stone-500">
            打开一本书阅读超过 10 秒后，这里会展示你的书籍阅读时长分布。
          </p>
        ) : (
          <div className="space-y-3.5">
            {topBooks.map((book) => {
              const ratio = Math.max(0.04, book.total_read_seconds / maxBookSeconds);
              return (
                <Link
                  key={book.book_id}
                  to={`/read/${book.book_id}`}
                  className="block group"
                >
                  <div className="mb-1 flex items-center justify-between gap-3 text-xs">
                    <span className="truncate font-medium text-[#1C1917] group-hover:text-[#A64B2A]">
                      {book.custom_title || book.title}
                    </span>
                    <span className="shrink-0 text-stone-500 tabular-nums">
                      {formatReadTime(book.total_read_seconds)} · {Math.round(book.progress_percent * 100)}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#F2EDE4]">
                    <div
                      className="h-full origin-left rounded-full bg-[#A64B2A]"
                      style={{
                        transform: `scaleX(${ratio})`,
                        transition: 'transform 320ms var(--ease-out)',
                      }}
                    />
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
