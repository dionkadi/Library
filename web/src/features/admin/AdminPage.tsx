import { useEffect, useState } from 'react';
import { apiClient } from '../../api/client';

interface SessionItem {
  id: string;
  device_id: string;
  device_name: string;
  created_at: number;
  last_used_at: number;
}

export function AdminPage() {
  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionItem[]>([]);

  async function loadSessions() {
    try {
      const data = await apiClient.request<SessionItem[]>('/api/auth/sessions');
      setSessions(data);
    } catch {
      setSessions([]);
    }
  }

  useEffect(() => {
    void loadSessions();
  }, []);

  async function generateInvite() {
    const res = await apiClient.request<{ invite_code: string }>('/api/admin/invitations', {
      method: 'POST',
      body: JSON.stringify({ role: 'member', ttl_hours: 72 }),
    });
    setInviteCode(res.invite_code);
  }

  return (
    <div className="mx-auto max-w-4xl p-4 sm:p-6 space-y-6">
      <h1 className="text-2xl font-bold text-slate-900">管理后台</h1>
      <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <h2 className="font-semibold text-slate-800 mb-2">邀请码</h2>
        <button
          onClick={() => void generateInvite()}
          className="rounded-lg bg-indigo-600 px-4 py-2 text-sm text-white"
        >
          生成一次性邀请码
        </button>
        {inviteCode && <p className="mt-3 font-mono text-sm text-slate-700">邀请码：{inviteCode}</p>}
      </section>

      <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <h2 className="font-semibold text-slate-800 mb-2">活跃会话</h2>
        <ul className="divide-y divide-slate-100">
          {sessions.map((s) => (
            <li key={s.id} className="flex items-center justify-between py-2 text-sm">
              <span>{s.device_name} ({s.device_id})</span>
              <button
                onClick={async () => {
                  await apiClient.request(`/api/auth/sessions/${s.id}`, { method: 'DELETE' });
                  await loadSessions();
                }}
                className="text-rose-600 hover:underline"
              >
                吊销
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
