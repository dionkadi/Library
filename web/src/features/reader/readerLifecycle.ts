import type { Anchor } from '../../engine/types';

export interface ProgressEnqueueInput {
  book_id: string;
  shelf_status?: string;
  progress_anchor_json: string;
  progress_percent: number;
  last_read_at: number;
}

export interface ProgressSyncEngineLike {
  enqueueProgress(input: ProgressEnqueueInput): Promise<unknown> | unknown;
}

const REMOTE_SYNC_EPSILON = 0.005;

/**
 * Fire-and-forget progress flush for unmount cleanup. The returned promise
 * resolves only after both enqueue and sync settle; it never rejects so callers
 * can safely `void` it from unmount cleanup.
 */
export async function flushPendingProgress(
  bookId: string,
  anchor: Anchor | null,
  percent: number,
  dirty: boolean,
  syncEngine: ProgressSyncEngineLike,
  runSync: () => Promise<void> | void,
  shelfStatus?: string,
): Promise<void> {
  if (!dirty || !bookId || !anchor) return;

  try {
    await Promise.resolve(
      syncEngine.enqueueProgress({
        book_id: bookId,
        shelf_status: shelfStatus ?? 'reading',
        progress_anchor_json: JSON.stringify(anchor),
        progress_percent: percent,
        last_read_at: Date.now(),
      }),
    );
  } catch (err) {
    console.error('[reader] failed to enqueue pending progress on unmount', err);
    return;
  }

  try {
    await runSync();
  } catch (err) {
    console.error('[reader] failed to flush sync on unmount', err);
  }
}

/**
 * Only surface the cross-device sync banner when another device owns a
 * meaningfully different reading position.
 */
export function shouldShowRemoteSyncBanner(
  localPercent: number,
  remotePercent: number,
  localDeviceId: string,
  remoteDeviceId: string | null | undefined,
): boolean {
  if (!localDeviceId || !remoteDeviceId || remoteDeviceId === localDeviceId) return false;
  if (!Number.isFinite(localPercent) || !Number.isFinite(remotePercent)) return false;
  return Math.abs(remotePercent - localPercent) >= REMOTE_SYNC_EPSILON;
}
