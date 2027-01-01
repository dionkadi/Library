import { useEffect } from 'react';

interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: string, listener: () => void) => void;
}

interface WakeLockLike {
  request: (type: 'screen') => Promise<WakeLockSentinelLike>;
}

/**
 * Keeps the screen awake while `enabled` is true.
 * Safely no-ops on browsers without the Screen Wake Lock API and re-acquires
 * the lock when the tab becomes visible again (the browser releases it on hide).
 */
export function useWakeLock(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    const wakeLock = (navigator as Navigator & { wakeLock?: WakeLockLike }).wakeLock;
    if (!wakeLock || typeof wakeLock.request !== 'function') return;

    let cancelled = false;
    let sentinel: WakeLockSentinelLike | null = null;
    let pending: Promise<void> | null = null;

    const releaseSentinel = async (lock: WakeLockSentinelLike | null) => {
      if (!lock) return;
      try {
        await lock.release();
      } catch {
        // ignore release failures during teardown / stale lock cleanup
      }
    };

    const acquire = (): Promise<void> => {
      if (cancelled) return Promise.resolve();
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return Promise.resolve();
      }
      if (sentinel && !sentinel.released) return Promise.resolve();
      // Coalesce concurrent requests (e.g. repeated visibilitychange events).
      if (pending) return pending;

      pending = (async () => {
        try {
          const lock = await wakeLock.request('screen');
          if (cancelled) {
            await releaseSentinel(lock);
            return;
          }
          const stale = sentinel;
          sentinel = lock;
          // Release any previously held sentinel that was not cleared by a release event.
          if (stale && stale !== lock) {
            await releaseSentinel(stale);
          }
          lock.addEventListener?.('release', () => {
            if (sentinel === lock) sentinel = null;
          });
        } catch (err) {
          // Unsupported contexts, permissions policy, or NotAllowedError (e.g. low battery).
          console.warn('Screen wake lock request failed:', err);
        } finally {
          pending = null;
        }
      })();
      return pending;
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void acquire();
      }
    };

    void acquire();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      cancelled = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      const lock = sentinel;
      sentinel = null;
      if (lock) {
        void releaseSentinel(lock);
      }
    };
  }, [enabled]);
}
