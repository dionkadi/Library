import { useEffect, useState } from 'react';
import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react';

export type ToastTone = 'default' | 'success' | 'error';

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
  exiting?: boolean;
}

type Listener = (items: ToastItem[]) => void;

const EXIT_MS = 180;

let seq = 0;
let toasts: ToastItem[] = [];
const listeners = new Set<Listener>();
const timers = new Map<number, { remaining: number; startedAt: number; handle: number | null }>();
const exitTimers = new Map<number, number>();

function emit() {
  for (const fn of listeners) fn([...toasts]);
}

function clearAutoTimer(id: number) {
  const timer = timers.get(id);
  if (timer?.handle !== null && timer?.handle !== undefined) {
    window.clearTimeout(timer.handle);
  }
  timers.delete(id);
}

function clearExitTimer(id: number) {
  const handle = exitTimers.get(id);
  if (handle !== undefined) {
    window.clearTimeout(handle);
    exitTimers.delete(id);
  }
}

function removeToast(id: number) {
  clearAutoTimer(id);
  clearExitTimer(id);
  const next = toasts.filter((t) => t.id !== id);
  if (next.length !== toasts.length) {
    toasts = next;
    emit();
  }
}

function dismissToast(id: number) {
  const target = toasts.find((t) => t.id === id);
  if (!target || target.exiting) return;
  clearAutoTimer(id);
  if (typeof window === 'undefined') {
    removeToast(id);
    return;
  }
  toasts = toasts.map((t) => (t.id === id ? { ...t, exiting: true } : t));
  emit();
  const handle = window.setTimeout(() => {
    exitTimers.delete(id);
    removeToast(id);
  }, EXIT_MS);
  exitTimers.set(id, handle);
}

function scheduleDismiss(id: number, ms: number) {
  const handle = window.setTimeout(() => dismissToast(id), ms);
  timers.set(id, { remaining: ms, startedAt: Date.now(), handle });
}

function clearAllToastTimers() {
  for (const [, t] of timers) {
    if (t.handle !== null) window.clearTimeout(t.handle);
    t.handle = null;
  }
  timers.clear();
  for (const [, handle] of exitTimers) {
    window.clearTimeout(handle);
  }
  exitTimers.clear();
}

/** Pause toast timers when tab is hidden (Sonner principle). */
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    const now = Date.now();
    if (document.hidden) {
      for (const [, t] of timers) {
        if (t.handle !== null) {
          window.clearTimeout(t.handle);
          t.handle = null;
          t.remaining = Math.max(400, t.remaining - (now - t.startedAt));
        }
      }
    } else {
      for (const [id, t] of timers) {
        if (t.handle === null) {
          t.startedAt = now;
          t.handle = window.setTimeout(() => dismissToast(id), t.remaining);
        }
      }
    }
  });
}

export function toast(message: string, tone: ToastTone = 'default', durationMs = 2800) {
  const id = ++seq;
  const kept = toasts.slice(-2);
  const keptIds = new Set(kept.map((t) => t.id));
  for (const item of toasts) {
    if (!keptIds.has(item.id)) {
      clearAutoTimer(item.id);
      clearExitTimer(item.id);
    }
  }
  toasts = [...kept, { id, message, tone }];
  emit();
  if (typeof window !== 'undefined') {
    scheduleDismiss(id, durationMs);
  }
}

export function Toaster() {
  const [items, setItems] = useState<ToastItem[]>(toasts);

  useEffect(() => {
    listeners.add(setItems);
    return () => {
      listeners.delete(setItems);
      clearAllToastTimers();
    };
  }, []);

  if (items.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed bottom-20 left-1/2 z-50 flex w-full max-w-sm -translate-x-1/2 flex-col items-center gap-2 px-4 sm:bottom-6 sm:left-auto sm:right-6 sm:translate-x-0 sm:items-end"
    >
      {items.map((item) => (
        <div
          key={item.id}
          data-exiting={item.exiting ? 'true' : 'false'}
          className="toast-pill pointer-events-auto flex items-center gap-2.5 rounded-full border border-stone-900/10 bg-[#1C1917] px-4 py-2.5 text-xs font-medium text-[#FAF8F4] shadow-lg shadow-stone-900/20"
        >
          {item.tone === 'success' ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : item.tone === 'error' ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
          ) : (
            <Info className="h-3.5 w-3.5 shrink-0 text-stone-400" />
          )}
          <span className="leading-snug">{item.message}</span>
          <button
            type="button"
            onClick={() => dismissToast(item.id)}
            aria-label="关闭提示"
            className="pressable ml-1 rounded-full p-0.5 text-stone-400 hover:text-white"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>
  );
}
