import { v7 as uuidv7 } from 'uuid';

const IDLE_TIMEOUT_MS = 60_000;
const MIN_SESSION_SECONDS = 10;

export interface EmittedReadingSession {
  id: string;
  bookId: string;
  deviceId: string;
  startedAt: number;
  endedAt: number;
  durationSeconds: number;
  startPercent: number;
  endPercent: number;
}

function clampPercent(value: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : 0;
}

export class ReadingSessionTracker {
  private activeMs = 0;
  private lastTickAt: number | null = null;
  private lastActivityAt: number | null = null;
  private sessionStartedAt: number | null = null;
  private startPercent: number;
  private currentPercent: number;
  private visible = true;

  constructor(
    private readonly bookId: string,
    private readonly deviceId: string,
    initialPercent: number,
    private readonly onEmit: (session: EmittedReadingSession) => void,
  ) {
    const safeInitial = clampPercent(initialPercent);
    this.startPercent = safeInitial;
    this.currentPercent = safeInitial;
  }

  private accumulate(now: number) {
    if (!this.visible || this.lastTickAt === null || this.lastActivityAt === null) {
      this.lastTickAt = now;
      return;
    }
    const activeUntil = Math.min(now, this.lastActivityAt + IDLE_TIMEOUT_MS);
    if (activeUntil > this.lastTickAt) {
      this.activeMs += activeUntil - this.lastTickAt;
    }
    this.lastTickAt = now;
  }

  recordActivity(percent: number) {
    const safePercent = clampPercent(percent);
    const now = Date.now();
    if (this.sessionStartedAt === null) {
      this.sessionStartedAt = now;
      this.startPercent = safePercent;
    }
    this.accumulate(now);
    this.lastActivityAt = now;
    this.currentPercent = safePercent;
  }

  onVisibilityChange(isVisible: boolean) {
    const now = Date.now();
    this.accumulate(now);
    this.visible = isVisible;
    if (!isVisible) {
      this.flush(this.currentPercent);
    } else {
      this.lastTickAt = now;
    }
  }

  flush(endPercent: number) {
    const safeEnd = clampPercent(endPercent);
    const now = Date.now();
    this.accumulate(now);
    const durationSeconds = Math.floor(this.activeMs / 1000);
    if (durationSeconds >= MIN_SESSION_SECONDS && this.sessionStartedAt !== null) {
      this.onEmit({
        id: uuidv7(),
        bookId: this.bookId,
        deviceId: this.deviceId,
        startedAt: this.sessionStartedAt,
        endedAt: now,
        durationSeconds,
        startPercent: clampPercent(this.startPercent),
        endPercent: safeEnd,
      });
    }
    this.activeMs = 0;
    this.sessionStartedAt = null;
    this.lastTickAt = null;
    this.lastActivityAt = null;
    this.startPercent = safeEnd;
    this.currentPercent = safeEnd;
  }
}
