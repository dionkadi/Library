import type { Anchor } from '../../engine/types';

export function buildKeepaliveProgressPayload(
  bookId: string,
  anchor: Anchor,
  percent: number,
  deviceId: string,
  now = Date.now(),
  shelfStatus?: string,
) {
  return {
    progress: [
      {
        book_id: bookId,
        ...(shelfStatus ? { shelf_status: shelfStatus } : {}),
        progress_anchor_json: JSON.stringify(anchor),
        progress_percent: percent,
        device_id: deviceId,
        last_read_at: now,
      },
    ],
  };
}
