import { useEffect, useState } from 'react';
import { apiClient } from '../../api/client';
import { localDb } from '../../sync/db';

interface StatsData {
  total_seconds: number;
  daily: Array<{ day: string; seconds: number }>;
}

export function StatsPage() {
  const [stats, setStats] = useState<StatsData>({ total_seconds: 0, daily: [] });

  useEffect(() => {
    async function load() {
      const now = Date.now();
      const from = now - 90 * 24 * 3600 * 1000;
      try {
        const res = await apiClient.request<StatsData>(`/api/stats/reading?from=${from}&to=${now}`);
        setStats(res);
      } catch {
        const sessions = await localDb.readingSessions.where('started_at').aboveOrEqual(from).toArray();
        const byDay = new Map<string, number>();
        for (const s of sessions) {
          const day = new Date(s.started_at).toISOString().slice(0, 10);
          byDay.set(day, (byDay.get(day) ?? 0) + s.duration_seconds);
        }
        const daily = Array.from(byDay.entries()).map(([day, seconds]) => ({ day, seconds }));
        setStats({ total_seconds: sessions.reduce((a, b) => a + b.duration_seconds, 0), daily });
      }
    }
    void load();
  }, []);

  const hours = (stats.total_seconds / 3600).toFixed(1);

  return (
    <div className="mx-auto max-w-4xl p-4 sm:p-6">
      <h1 className="mb-2 text-2xl font-bold text-slate-900">阅读统计</h1>
      <p className="mb-6 text-sm text-slate-600">近 90 天累计有效阅读 {hours} 小时</p>
      <div className="grid grid-cols-10 gap-1.5 sm:grid-cols-15">
        {stats.daily.map((d) => {
          const intensity = Math.min(1, d.seconds / 3600);
          return (
            <div
              key={d.day}
              title={`${d.day}: ${Math.round(d.seconds / 60)} 分钟`}
              className="aspect-square rounded"
              style={{ backgroundColor: `rgba(79, 70, 229, ${0.15 + intensity * 0.85})` }}
            />
          );
        })}
      </div>
    </div>
  );
}
