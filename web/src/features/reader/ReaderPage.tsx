import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  List,
  Type,
  NotebookPen,
  Minus,
  Plus,
  X,
  Loader2,
  Undo2,
  Trash2,
} from 'lucide-react';
import { useLiveQuery } from 'dexie-react-hooks';
import { apiClient } from '../../api/client';
import { localDb, type LocalUserBook } from '../../sync/db';
import type { SyncEngine } from '../../sync/engine';
import { ReadingSessionTracker } from '../../sync/timer';
import { themeHighlightColor } from '../../engine/colors';
import type {
  Anchor,
  AnnotationScreenRect,
  ReaderEngine,
  ReaderSelectionEvent,
  ReaderSettings,
  TocEntry,
} from '../../engine/types';
import { SelectionPopover } from './SelectionPopover';
import { HighlightEditPopover } from './HighlightEditPopover';
import { SyncBanner } from './SyncBanner';
import { THEME_STYLES } from './readerThemes';
import { flushPendingProgress, shouldShowRemoteSyncBanner } from './readerLifecycle';
import {
  createProgressSuppressionState,
  resolveInitialReaderTarget,
  resumeProgressRecording,
  shouldRecordRelocate,
} from './readerNavigation';
import { buildKeepaliveProgressPayload } from './keepalive';
import { loadBookSource } from './bookLoader';
import { useWakeLock } from './useWakeLock';
import { PageFlipOverlay, type PageFlipHandle } from './PageFlipOverlay';
import { HoldActionButton } from '../../components/HoldActionButton';
import { toast } from '../../components/Toast';
import { v7 as uuidv7 } from 'uuid';

const SETTINGS_STORAGE_KEY = 'lib_reader_settings_v1';
const FINISH_PROMPT_DISMISS_PREFIX = 'lib_reader_finish_prompt_dismissed:';

function finishPromptDismissKey(bookId: string): string {
  return `${FINISH_PROMPT_DISMISS_PREFIX}${bookId}`;
}

function isFinishPromptDismissed(bookId: string): boolean {
  try {
    return sessionStorage.getItem(finishPromptDismissKey(bookId)) === '1';
  } catch {
    return false;
  }
}

const DEFAULT_SETTINGS: ReaderSettings = {
  flow: 'paginated',
  theme: 'light',
  fontSize: 18,
  lineHeight: 1.75,
  fontFamily: 'serif',
  pageWidth: 'medium',
  columns: 'auto',
  pageAnimation: 'flip',
  keepAwake: false,
};

function isCoarsePointerDevice(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches
  );
}

function loadReaderSettings(): ReaderSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<ReaderSettings>) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

interface LocalBookNote {
  id: string;
  anchor: Anchor;
  color: string;
  quote: string;
  prefix: string;
  suffix: string;
  noteMarkdown: string;
  updatedAt: number;
  tagsJson: string;
  anchorValid: boolean;
}

function parseStoredAnchor(raw: string | null): Anchor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Anchor | null;
    return parsed ?? null;
  } catch {
    return null;
  }
}

async function loadLocalBookNotes(bookId: string): Promise<LocalBookNote[]> {
  const rows = await localDb.annotations.where('book_id').equals(bookId).toArray();
  return rows
    .filter((a) => !a.deleted_at)
    .map((a) => {
      let anchor: Anchor = { type: 'epub-cfi', cfi: '', percentage: 0 };
      let anchorValid = false;
      try {
        const parsed = JSON.parse(a.anchor_json) as Anchor | null;
        if (parsed) {
          anchor = parsed;
          anchorValid = true;
        }
      } catch {
        // keep safe default
      }
      return {
        id: a.id,
        anchor,
        color: a.color,
        quote: a.quote_text,
        prefix: a.context_prefix,
        suffix: a.context_suffix,
        noteMarkdown: a.note_markdown,
        updatedAt: a.updated_at,
        tagsJson: a.tags_json,
        anchorValid,
      };
    });
}

export function ReaderPage({
  syncEngine,
  runSync,
}: {
  syncEngine: SyncEngine;
  runSync: () => Promise<void>;
}) {
  const { bookId } = useParams<{ bookId: string }>();
  const [searchParams] = useSearchParams();
  const noteIdParam = searchParams.get('note');
  const mountRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<ReaderEngine | null>(null);
  const trackerRef = useRef<ReadingSessionTracker | null>(null);
  const progressTimerRef = useRef<number | null>(null);
  const progressDirtyRef = useRef(false);
  const progressSuppressionRef = useRef(createProgressSuppressionState(false));
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const latestAnchorRef = useRef<Anchor | null>(null);
  const latestPercentRef = useRef(0);
  const deviceIdRef = useRef<string>('');
  const dismissedRemoteNoticeRef = useRef<string | null>(null);
  const syncNoticeKeyRef = useRef<string | null>(null);
  const localShelfStatusRef = useRef<LocalUserBook['shelf_status'] | null>(null);
  const markingFinishedRef = useRef(false);
  const annotationsRef = useRef<LocalBookNote[]>([]);
  const settingsRef = useRef<ReaderSettings>(loadReaderSettings());
  const selectionRef = useRef<ReaderSelectionEvent | null>(null);
  const bookFormatRef = useRef<'epub' | 'pdf'>('epub');
  const pageFlipRef = useRef<PageFlipHandle | null>(null);
  const lastTurnAtRef = useRef(0);
  const lastPdfWheelAtRef = useRef(0);
  const touchDragRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastT: number;
    vx: number;
    dragging: boolean;
  } | null>(null);

  const [bookTitle, setBookTitle] = useState<string>('');
  const [bookFormat, setBookFormat] = useState<'epub' | 'pdf'>('epub');
  const [chapterLabel, setChapterLabel] = useState<string>('');
  const [chapterHref, setChapterHref] = useState<string>('');
  const [columnCount, setColumnCount] = useState<number>(1);
  const [toc, setToc] = useState<TocEntry[]>([]);
  const [progressPct, setProgressPct] = useState(0);
  const [scrubValue, setScrubValue] = useState<number | null>(null);
  const [returnSpot, setReturnSpot] = useState<{
    anchor: Anchor | null;
    pct: number;
    reason?: 'note-deep-link';
  } | null>(null);
  const [highlightEdit, setHighlightEdit] = useState<{
    noteId: string;
    rect: AnnotationScreenRect;
  } | null>(null);

  const [chromeVisible, setChromeVisible] = useState(true);
  const [tocOpen, setTocOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [bookNotes, setBookNotes] = useState<LocalBookNote[]>([]);
  const [settings, setSettings] = useState<ReaderSettings>(() => loadReaderSettings());
  const [selection, setSelection] = useState<ReaderSelectionEvent | null>(null);
  const [syncNotice, setSyncNotice] = useState<{ message: string; anchor: Anchor } | null>(null);
  const [loading, setLoading] = useState(true);
  const [readerReady, setReaderReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localShelfStatus, setLocalShelfStatus] = useState<LocalUserBook['shelf_status'] | null>(null);
  const [finishPromptDismissed, setFinishPromptDismissed] = useState<boolean>(() =>
    bookId ? isFinishPromptDismissed(bookId) : false,
  );
  const [markingFinished, setMarkingFinished] = useState(false);
  const editingNote = highlightEdit
    ? bookNotes.find((n) => n.id === highlightEdit.noteId) ?? null
    : null;

  useWakeLock(Boolean(settings.keepAwake));

  const liveBook = useLiveQuery(
    () => (bookId ? localDb.userBooks.get(bookId) : undefined),
    [bookId],
  );

  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);

  /**
   * Lift note-deep-link progress suppression on genuine user interaction/navigation.
   * Until this runs, initial `open()` relocate events only update display state and
   * never overwrite the user's saved progress refs/timer/outbox/keepalive.
   */
  const resumeProgressTracking = useCallback(() => {
    progressSuppressionRef.current = resumeProgressRecording(progressSuppressionRef.current);
  }, []);

  // First pointer/touch/wheel on the reading surface lifts note-deep-link progress
  // suppression. (EPUB iframe events are forwarded via adapter.onUserInteraction;
  // keyboard interactions are handled in handleReaderKeyDown.)
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const resume = () => resumeProgressTracking();
    el.addEventListener('pointerdown', resume, { passive: true });
    el.addEventListener('touchstart', resume, { passive: true });
    el.addEventListener('wheel', resume, { passive: true });
    return () => {
      el.removeEventListener('pointerdown', resume);
      el.removeEventListener('touchstart', resume);
      el.removeEventListener('wheel', resume);
    };
  }, [resumeProgressTracking]);

  useEffect(() => {
    setFinishPromptDismissed(bookId ? isFinishPromptDismissed(bookId) : false);
  }, [bookId]);

  useEffect(() => {
    if (liveBook?.shelf_status) {
      localShelfStatusRef.current = liveBook.shelf_status;
    }
  }, [liveBook]);

  // Sync browser status bar theme-color with active reader theme on mobile Safari / Chrome.
  // Both media-scoped tags are updated so either color scheme picks up the active reader theme.
  useEffect(() => {
    const metas = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
    if (metas.length === 0) return;
    const prev = metas.map((meta) => meta.content);
    const nextColor = THEME_STYLES[settings.theme].bg;
    for (const meta of metas) {
      meta.content = nextColor;
    }
    return () => {
      metas.forEach((meta, i) => {
        meta.content = prev[i] || '#FAF8F4';
      });
    };
  }, [settings.theme]);

  const updateSettings = useCallback((patch: Partial<ReaderSettings>) => {
    setHighlightEdit(null);
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      settingsRef.current = next;
      try {
        localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      engineRef.current?.applySettings(next);
      return next;
    });
  }, []);

  const triggerPageTurn = useCallback((dir: 1 | -1, opts?: { instant?: boolean }) => {
    resumeProgressTracking();
    setSelection(null);
    selectionRef.current = null;
    engineRef.current?.clearSelection?.();
    const cur = settingsRef.current;
    const anim = cur.pageAnimation ?? 'flip';
    const isPaginated = cur.flow === 'paginated' || bookFormatRef.current === 'pdf';
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const isRapid = now - lastTurnAtRef.current < 130;
    lastTurnAtRef.current = now;

    if (opts?.instant || isRapid) {
      pageFlipRef.current?.cancel();
    } else if (anim === 'flip' && isPaginated) {
      pageFlipRef.current?.playTurn(dir);
    }

    if (dir === 1) {
      void engineRef.current?.next();
    } else {
      void engineRef.current?.prev();
    }
  }, [resumeProgressTracking]);

  const handleReaderKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      resumeProgressTracking();

      const isPaginated =
        settingsRef.current.flow === 'paginated' || bookFormatRef.current === 'pdf';

      if (
        e.key === 'ArrowRight' ||
        e.key === 'PageDown' ||
        e.key === 'j' ||
        e.key === 'J' ||
        (e.key === ' ' && !e.shiftKey) ||
        (e.key === 'ArrowDown' && isPaginated)
      ) {
        e.preventDefault();
        triggerPageTurn(1, { instant: e.repeat });
      } else if (
        e.key === 'ArrowLeft' ||
        e.key === 'PageUp' ||
        e.key === 'k' ||
        e.key === 'K' ||
        (e.key === ' ' && e.shiftKey) ||
        (e.key === 'ArrowUp' && isPaginated)
      ) {
        e.preventDefault();
        triggerPageTurn(-1, { instant: e.repeat });
      } else if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        setTocOpen((v) => !v);
        setSettingsOpen(false);
        setNotesOpen(false);
      } else if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        setSettingsOpen((v) => !v);
        setTocOpen(false);
        setNotesOpen(false);
      } else if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        setNotesOpen((v) => !v);
        setTocOpen(false);
        setSettingsOpen(false);
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        setChromeVisible((v) => !v);
        setSettingsOpen(false);
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        updateSettings({ fontSize: Math.min(28, settingsRef.current.fontSize + 1) });
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        updateSettings({ fontSize: Math.max(12, settingsRef.current.fontSize - 1) });
      } else if (e.key === 'Escape') {
        setTocOpen(false);
        setSettingsOpen(false);
        setNotesOpen(false);
        setSelection(null);
        engineRef.current?.clearSelection?.();
      }
    },
    [triggerPageTurn, updateSettings, resumeProgressTracking],
  );

  function rememberReturnSpot() {
    if (latestAnchorRef.current) {
      setReturnSpot({
        anchor: latestAnchorRef.current,
        pct: Math.round(latestPercentRef.current * 100),
      });
    }
  }

  useEffect(() => {
    let cancelled = false;
    setReaderReady(false);
    async function boot() {
      if (!bookId || !mountRef.current) return;
      setLoading(true);
      setError(null);
      progressDirtyRef.current = false;
      progressSuppressionRef.current = createProgressSuppressionState(false);
      if (progressTimerRef.current !== null) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      try {
        const userBook = await localDb.userBooks.get(bookId);
        if (!userBook) throw new Error('书籍不存在于本地书架');
        const format = userBook.format;
        bookFormatRef.current = format;
        setBookTitle(userBook.custom_title || userBook.title);
        setBookFormat(format);
        setProgressPct(userBook.progress_percent);
        setLocalShelfStatus(userBook.shelf_status);
        localShelfStatusRef.current = userBook.shelf_status;
        latestAnchorRef.current = null;
        latestPercentRef.current = userBook.progress_percent;

        // Notes are loaded before adapter.open() so ?note=<id> can resolve its anchor.
        const localAnnotations = await loadLocalBookNotes(bookId);
        if (cancelled) return;
        annotationsRef.current = localAnnotations;
        setBookNotes(localAnnotations);
        setHighlightEdit(null);
        setReturnSpot(null);
        const bookAnchor = parseStoredAnchor(userBook.progress_anchor_json);
        const resolvedTarget = resolveInitialReaderTarget(
          bookAnchor,
          localAnnotations.map((n) => ({ id: n.id, anchor: n.anchorValid ? n.anchor : null })),
          noteIdParam,
        );
        const initialAnchor = resolvedTarget.anchor;
        const isNoteDeepLink = Boolean(resolvedTarget.highlightNoteId);
        progressSuppressionRef.current = createProgressSuppressionState(isNoteDeepLink);

        const source = await loadBookSource(bookId, format);
        if (cancelled || !mountRef.current) return;

        let adapter: ReaderEngine;
        if (format === 'epub') {
          const { EpubReaderAdapter } = await import('../../engine/epubAdapter');
          if (cancelled || !mountRef.current) return;
          adapter = new EpubReaderAdapter(mountRef.current);
        } else {
          const { PdfReaderAdapter } = await import('../../engine/pdfAdapter');
          if (cancelled || !mountRef.current) return;
          adapter = new PdfReaderAdapter(mountRef.current);
        }
        engineRef.current = adapter;
        // Pre-seed settings so first render immediately uses the active theme & margins
        adapter.applySettings(settingsRef.current);

        const deviceId = await syncEngine.getOrCreateDeviceId();
        deviceIdRef.current = deviceId;
        const tracker = new ReadingSessionTracker(bookId, deviceId, userBook.progress_percent, (session) => {
          void syncEngine.enqueueReadingSession({
            id: session.id,
            book_id: session.bookId,
            device_id: session.deviceId,
            started_at: session.startedAt,
            ended_at: session.endedAt,
            duration_seconds: session.durationSeconds,
            start_percent: session.startPercent,
            end_percent: session.endPercent,
          });
          void runSync();
        });
        trackerRef.current = tracker;

        adapter.onRelocate((anchor, percentage, meta) => {
          setHighlightEdit(null);
          setProgressPct(percentage);
          if (meta?.chapterLabel !== undefined) setChapterLabel(meta.chapterLabel);
          if (meta?.chapterHref !== undefined) setChapterHref(meta.chapterHref);
          if (typeof meta?.columnCount === 'number') setColumnCount(meta.columnCount);

          // While a note deep-link's initial open() is settling, only update
          // visual state. Do not touch saved-progress refs/timer/session until
          // the user genuinely interacts or navigates.
          if (!shouldRecordRelocate(progressSuppressionRef.current.suppressed, false)) {
            return;
          }

          latestAnchorRef.current = anchor;
          latestPercentRef.current = percentage;
          tracker.recordActivity(percentage);
          progressDirtyRef.current = true;

          if (progressTimerRef.current !== null) {
            window.clearTimeout(progressTimerRef.current);
          }
          progressTimerRef.current = window.setTimeout(() => {
            progressTimerRef.current = null;
            if (!bookId) {
              progressDirtyRef.current = false;
              return;
            }
            void syncEngine
              .enqueueProgress({
                book_id: bookId,
                shelf_status: localShelfStatusRef.current ?? 'reading',
                progress_anchor_json: JSON.stringify(anchor),
                progress_percent: percentage,
                last_read_at: Date.now(),
              })
              .then(() => {
                progressDirtyRef.current = false;
              })
              .catch((err) => {
                console.error('[reader] failed to enqueue progress', err);
              });
          }, 4000);
        });

        adapter.onSelect((ev) => setSelection(ev));

        adapter.onAnnotationClick?.((id, rect) => {
          // Do not steal an active text selection (PDF selection lives in the
          // parent document; EPUB selection is also guarded in the adapter).
          const sel = typeof window !== 'undefined' ? window.getSelection() : null;
          if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
          const note = annotationsRef.current.find((n) => n.id === id);
          if (!note) return;
          setSelection(null);
          selectionRef.current = null;
          adapter.clearSelection?.();
          setSettingsOpen(false);
          setHighlightEdit({ noteId: id, rect });
        });

        adapter.onUserInteraction?.(() => resumeProgressTracking());

        adapter.onTap?.((zone) => {
          if (selectionRef.current) {
            setSelection(null);
            adapter.clearSelection?.();
            return;
          }
          if (zone === 'center') {
            setSettingsOpen(false);
            setChromeVisible((v) => !v);
          } else if (settingsRef.current.flow === 'paginated' || format === 'pdf') {
            setSettingsOpen(false);
            triggerPageTurn(zone === 'left' ? -1 : 1);
          } else {
            setSettingsOpen(false);
            setChromeVisible((v) => !v);
          }
        });

        adapter.onKeyDown?.((ev) => handleReaderKeyDown(ev));

        adapter.onSwipe?.((ev) => {
          const anim = settingsRef.current.pageAnimation ?? 'flip';
          if (ev.phase === 'move') {
            if (anim === 'flip') {
              pageFlipRef.current?.updateDrag(ev.dx, ev.viewportWidth);
            }
          } else if (ev.phase === 'end') {
            const dir = ev.commitDir ?? 0;
            if (anim === 'flip') {
              pageFlipRef.current?.finishDrag(dir, ev.dx, ev.viewportWidth);
            }
            if (dir !== 0) {
              resumeProgressTracking();
              setSettingsOpen(false);
              setSelection(null);
              selectionRef.current = null;
              adapter.clearSelection?.();
              if (dir === 1) void adapter.next();
              else void adapter.prev();
            }
          } else if (ev.phase === 'cancel') {
            pageFlipRef.current?.cancel();
          }
        });

        adapter.onWheelTurn?.((dir) => {
          setSettingsOpen(false);
          triggerPageTurn(dir);
        });

        if (isNoteDeepLink) {
          // The note anchor is only a temporary viewing position: keep the
          // saved-progress refs anchored to the user's real prior progress.
          latestAnchorRef.current = bookAnchor;
          latestPercentRef.current = userBook.progress_percent;
        } else {
          latestAnchorRef.current = initialAnchor;
        }
        // Both adapters position to initialAnchor during open() (invariant §4.4)
        await adapter.open(source, initialAnchor);
        adapter.applySettings(settingsRef.current);
        setToc(adapter.getToc?.() ?? []);

        // Render annotations loaded before open
        adapter.renderAnnotations(localAnnotations);

        if (resolvedTarget.highlightNoteId) {
          engineRef.current?.pulseAnnotation?.(resolvedTarget.highlightNoteId);
          const hasPriorSpot = Boolean(bookAnchor) || userBook.progress_percent > 0.001;
          if (hasPriorSpot) {
            setReturnSpot({
              anchor: bookAnchor,
              pct: Math.round(userBook.progress_percent * 100),
              reason: 'note-deep-link',
            });
          }
        }

        setLoading(false);
        setReaderReady(true);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '加载阅读器失败');
          setLoading(false);
        }
      }
    }
    void boot();

    const onKeyDown = (e: KeyboardEvent) => handleReaderKeyDown(e);
    const onVisibility = () => {
      const visible = document.visibilityState === 'visible';
      trackerRef.current?.onVisibilityChange(visible);
    };
    const onPageHide = () => {
      if (!bookId) return;
      trackerRef.current?.flush(latestPercentRef.current);
      const anchor = latestAnchorRef.current;
      const deviceId = deviceIdRef.current;
      if (anchor && deviceId) {
        const payload = buildKeepaliveProgressPayload(
          bookId,
          anchor,
          latestPercentRef.current,
          deviceId,
          Date.now(),
          localShelfStatusRef.current ?? 'reading',
        );
        try {
          void fetch('/api/sync/push', {
            method: 'POST',
            keepalive: true,
            credentials: 'same-origin',
            headers: {
              'Content-Type': 'application/json',
              ...(apiClient.getAccessToken()
                ? { Authorization: `Bearer ${apiClient.getAccessToken()}` }
                : {}),
            },
            body: JSON.stringify(payload),
          });
        } catch {
          // ignore keepalive failure
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);

    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      if (progressTimerRef.current !== null) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      const pendingAnchor = latestAnchorRef.current;
      if (progressDirtyRef.current && pendingAnchor && bookId) {
        progressDirtyRef.current = false;
        void flushPendingProgress(
          bookId,
          pendingAnchor,
          latestPercentRef.current,
          true,
          syncEngine,
          runSync,
          localShelfStatusRef.current ?? undefined,
        );
      }
      trackerRef.current?.flush(latestPercentRef.current);
      engineRef.current?.destroy();
      engineRef.current = null;
    };
  }, [bookId, noteIdParam, syncEngine, runSync, triggerPageTurn, handleReaderKeyDown, resumeProgressTracking]);

  // Observe remote-device progress pulled into IndexedDB while reading, and only
  // show the banner if the other device's position differs from our own.
  useEffect(() => {
    if (!bookId || !liveBook || liveBook.deleted_at || !readerReady) return;
    const remoteDeviceId = liveBook.last_device_id;
    const localDeviceId = deviceIdRef.current;
    if (!localDeviceId) return;
    if (!remoteDeviceId) {
      setSyncNotice(null);
      syncNoticeKeyRef.current = null;
      return;
    }
    const remotePercent = liveBook.progress_percent;
    if (
      !shouldShowRemoteSyncBanner(
        latestPercentRef.current,
        remotePercent,
        localDeviceId,
        remoteDeviceId,
      )
    ) {
      setSyncNotice(null);
      syncNoticeKeyRef.current = null;
      return;
    }
    const noticeKey = `${bookId}:${remoteDeviceId}:${remotePercent.toFixed(4)}`;
    if (dismissedRemoteNoticeRef.current === noticeKey) return;
    let anchor: Anchor = { type: 'epub-cfi', cfi: '', percentage: remotePercent };
    if (liveBook.progress_anchor_json) {
      try {
        anchor = JSON.parse(liveBook.progress_anchor_json) as Anchor;
      } catch {
        // keep fallback anchor
      }
    }
    syncNoticeKeyRef.current = noticeKey;
    setSyncNotice({
      message: `另一台设备已读到 ${Math.round(remotePercent * 100)}%`,
      anchor,
    });
  }, [bookId, liveBook, readerReady]);

  async function handleHighlight(color: string, noteMarkdown = '') {
    if (!bookId || !selection) return;
    const id = uuidv7();
    const now = Date.now();
    await syncEngine.enqueueAnnotation({
      id,
      book_id: bookId,
      anchor_type: selection.anchor.type,
      anchor_json: JSON.stringify(selection.anchor),
      quote_text: selection.quote,
      context_prefix: selection.prefix,
      context_suffix: selection.suffix,
      note_markdown: noteMarkdown,
      color,
      tags_json: '[]',
      updated_at: now,
      deleted_at: null,
    });
    const next: LocalBookNote[] = [
      ...annotationsRef.current,
      {
        id,
        anchor: selection.anchor,
        color,
        quote: selection.quote,
        prefix: selection.prefix,
        suffix: selection.suffix,
        noteMarkdown,
        updatedAt: now,
        tagsJson: '[]',
        anchorValid: true,
      },
    ];
    annotationsRef.current = next;
    setBookNotes(next);
    engineRef.current?.renderAnnotations(next);
    engineRef.current?.clearSelection?.();
    setSelection(null);
    toast(noteMarkdown ? '已保存高亮与笔记' : '已添加高亮', 'success');
    void runSync();
  }

  async function persistAnnotation(
    noteId: string,
    patch: Partial<Pick<LocalBookNote, 'color' | 'noteMarkdown'>>,
    successMessage: string,
  ) {
    if (!bookId) return;
    const current = annotationsRef.current.find((n) => n.id === noteId);
    if (!current) return;
    const updatedAt = Math.max(Date.now(), current.updatedAt + 1);
    const updated: LocalBookNote = { ...current, ...patch, updatedAt };
    // Optimistic local update before awaiting Dexie so back-to-back edits
    // (e.g. textarea blur save then color click) compose instead of racing.
    const next = annotationsRef.current.map((n) => (n.id === noteId ? updated : n));
    annotationsRef.current = next;
    setBookNotes(next);
    if (patch.color !== undefined) {
      engineRef.current?.renderAnnotations(next);
    }
    try {
      await syncEngine.enqueueAnnotation({
        id: updated.id,
        book_id: bookId,
        anchor_type: updated.anchor.type,
        anchor_json: JSON.stringify(updated.anchor),
        quote_text: updated.quote,
        context_prefix: updated.prefix,
        context_suffix: updated.suffix,
        note_markdown: updated.noteMarkdown,
        color: updated.color,
        tags_json: updated.tagsJson || '[]',
        updated_at: updatedAt,
        deleted_at: null,
      });
    } catch (err) {
      const currentNotes = annotationsRef.current;
      const stillOptimistic = currentNotes.some(
        (n) => n.id === noteId && n.updatedAt === updatedAt,
      );
      if (stillOptimistic) {
        const rolledBack = currentNotes.map((n) => (n.id === noteId ? current : n));
        annotationsRef.current = rolledBack;
        setBookNotes(rolledBack);
        if (patch.color !== undefined) {
          engineRef.current?.renderAnnotations(rolledBack);
        }
      }
      console.error('[reader] failed to persist annotation', err);
      toast(err instanceof Error ? `保存失败：${err.message}` : '保存失败，请重试', 'error');
      return;
    }
    toast(successMessage, 'success');
    void runSync();
  }

  async function handleUpdateNote(note: LocalBookNote, nextMarkdown: string) {
    await persistAnnotation(note.id, { noteMarkdown: nextMarkdown }, '笔记已更新');
  }

  async function handleUpdateColor(noteId: string, color: string) {
    await persistAnnotation(noteId, { color }, '已更新高亮颜色');
  }

  function dismissFinishPrompt() {
    setFinishPromptDismissed(true);
    if (!bookId) return;
    try {
      sessionStorage.setItem(finishPromptDismissKey(bookId), '1');
    } catch {
      // ignore sessionStorage failures (private browsing)
    }
  }

  async function handleMarkFinished() {
    if (!bookId || markingFinishedRef.current) return;
    markingFinishedRef.current = true;
    setMarkingFinished(true);
    const previousShelfStatus = localShelfStatusRef.current;
    localShelfStatusRef.current = 'finished';
    try {
      await apiClient.request(`/api/books/${bookId}`, {
        method: 'PATCH',
        body: JSON.stringify({ shelf_status: 'finished' }),
      });
      setLocalShelfStatus('finished');
      const outboxId = `progress:${bookId}`;
      const pendingProgress = await localDb.outbox.get(outboxId);
      if (pendingProgress) {
        await localDb.outbox.update(outboxId, {
          payload: { ...pendingProgress.payload, shelf_status: 'finished' },
        });
      }
      await localDb.userBooks.update(bookId, { shelf_status: 'finished' });
      toast('已标记为读完', 'success');
      void runSync();
    } catch (err) {
      localShelfStatusRef.current = previousShelfStatus;
      toast(err instanceof Error ? err.message : '标记已读失败', 'error');
    } finally {
      markingFinishedRef.current = false;
      setMarkingFinished(false);
    }
  }

  async function handleDeleteNote(note: LocalBookNote) {
    if (!bookId) return;
    const current = annotationsRef.current.find((n) => n.id === note.id) ?? note;
    const deletedAt = Math.max(Date.now(), current.updatedAt + 1);
    await syncEngine.enqueueAnnotation({
      id: current.id,
      book_id: bookId,
      anchor_type: current.anchor.type,
      anchor_json: JSON.stringify(current.anchor),
      quote_text: current.quote,
      context_prefix: current.prefix,
      context_suffix: current.suffix,
      note_markdown: current.noteMarkdown,
      color: current.color,
      tags_json: current.tagsJson || '[]',
      updated_at: deletedAt,
      deleted_at: deletedAt,
    });
    const next = annotationsRef.current.filter((n) => n.id !== current.id);
    annotationsRef.current = next;
    setBookNotes(next);
    engineRef.current?.renderAnnotations(next);
    setHighlightEdit((cur) => (cur?.noteId === current.id ? null : cur));
    toast('已删除划线笔记', 'success');
    void runSync();
  }

  const popoverPosition = useMemo(() => {
    if (!selection) return null;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const { x, y, width, height } = selection.screenRect;
    const hasRect = width > 0 || height > 0;
    if (!hasRect) {
      return {
        left: vw / 2,
        top: (typeof window !== 'undefined' ? window.innerHeight : 768) - 88,
        placement: 'above' as const,
      };
    }
    const centerX = Math.max(150, Math.min(vw - 150, x + width / 2));
    const placeAbove = y > 110;
    return {
      left: centerX,
      top: placeAbove ? y - 10 : y + height + 10,
      placement: placeAbove ? ('above' as const) : ('below' as const),
    };
  }, [selection]);

  const theme = THEME_STYLES[settings.theme];
  const activePillStyle = { backgroundColor: theme.pillBg, color: theme.text };
  const activeFraction = scrubValue !== null ? scrubValue / 1000 : progressPct;
  const pctDisplay = Math.round(Math.max(0, Math.min(1, activeFraction)) * 100);
  const showSideRails = settings.flow === 'paginated' || bookFormat === 'pdf';
  const showCenterSpine =
    bookFormat === 'epub' &&
    settings.flow === 'paginated' &&
    columnCount >= 2 &&
    !loading &&
    !error;
  const isTouchDevice = isCoarsePointerDevice();
  const shelfStatus = liveBook?.shelf_status ?? localShelfStatus;
  const showFinishPrompt =
    !loading &&
    !error &&
    progressPct >= 0.98 &&
    shelfStatus !== null &&
    shelfStatus !== 'finished' &&
    !finishPromptDismissed;

  const settingsPanelBody = (
    <>
      {/* Themes */}
      <div className="mb-4 grid grid-cols-4 gap-2">
        {(Object.keys(THEME_STYLES) as ReaderSettings['theme'][]).map((key) => {
          const t = THEME_STYLES[key];
          const active = settings.theme === key;
          return (
            <button
              key={key}
              type="button"
              onClick={() => updateSettings({ theme: key })}
              className={`pressable flex flex-col items-center gap-1 rounded-xl border p-1.5 text-[11px] ${
                active ? 'ring-2 ring-[#A64B2A]' : ''
              }`}
              style={{
                borderColor: theme.panelBorder,
                backgroundColor: active ? theme.panelSurface : 'transparent',
              }}
            >
              <span
                className="h-7 w-full rounded-lg border sm:h-6"
                style={{ backgroundColor: t.swatch, borderColor: theme.panelBorder }}
              />
              <span style={{ color: theme.text }}>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* Font Family (EPUB) */}
      {bookFormat === 'epub' && (
        <div className="mb-3 flex items-center justify-between">
          <span className="text-xs" style={{ color: theme.muted }}>字体</span>
          <div
            className="grid grid-cols-3 gap-1 rounded-lg p-0.5 text-[11px]"
            style={{ backgroundColor: theme.panelSurface }}
          >
            {(
              [
                { id: 'serif', label: '衬线' },
                { id: 'sans', label: '黑体' },
                { id: 'publisher', label: '原书' },
              ] as const
            ).map((f) => {
              const selected = (settings.fontFamily ?? 'serif') === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => updateSettings({ fontFamily: f.id })}
                  className={`pressable rounded-md px-2.5 py-1.5 font-medium sm:py-1 ${
                    selected ? 'shadow-2xs' : ''
                  }`}
                  style={selected ? activePillStyle : { color: theme.muted }}
                >
                  {f.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Font Size / PDF Scale */}
      <div className="mb-3 flex items-center justify-between">
        <span className="text-xs" style={{ color: theme.muted }}>
          {bookFormat === 'pdf' ? '页面缩放' : '字号'}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="减小字号"
            onClick={() => updateSettings({ fontSize: Math.max(12, settings.fontSize - 1) })}
            className="pressable flex h-8 w-8 items-center justify-center rounded-lg border sm:h-7 sm:w-7"
            style={{
              borderColor: theme.panelBorder,
              backgroundColor: theme.panelSurface,
              color: theme.text,
            }}
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <span className="tabular-nums w-9 text-center text-xs font-medium">
            {settings.fontSize}
          </span>
          <button
            type="button"
            aria-label="增大字号"
            onClick={() => updateSettings({ fontSize: Math.min(28, settings.fontSize + 1) })}
            className="pressable flex h-8 w-8 items-center justify-center rounded-lg border sm:h-7 sm:w-7"
            style={{
              borderColor: theme.panelBorder,
              backgroundColor: theme.panelSurface,
              color: theme.text,
            }}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {bookFormat === 'epub' && (
        <>
          <div className="mb-3 flex items-center justify-between">
            <span className="text-xs" style={{ color: theme.muted }}>行距</span>
            <div className="flex items-center gap-1.5">
              {[1.5, 1.75, 2.0].map((lh) => {
                const selected = Math.abs(settings.lineHeight - lh) < 0.05;
                return (
                  <button
                    key={lh}
                    type="button"
                    onClick={() => updateSettings({ lineHeight: lh })}
                    className={`pressable rounded-lg px-2.5 py-1.5 text-[11px] font-medium tabular-nums sm:px-2 sm:py-1 ${
                      selected ? 'shadow-2xs' : ''
                    }`}
                    style={
                      selected
                        ? activePillStyle
                        : { backgroundColor: theme.panelSurface, color: theme.muted }
                    }
                  >
                    {lh.toFixed(lh === 1.75 ? 2 : 1)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mb-3 hidden items-center justify-between sm:flex">
            <span className="text-xs" style={{ color: theme.muted }}>版面栏数</span>
            <div
              className="grid grid-cols-3 gap-1 rounded-lg p-0.5 text-[11px]"
              style={{ backgroundColor: theme.panelSurface }}
            >
              {(
                [
                  { id: 'auto', label: '自动' },
                  { id: 1, label: '单页' },
                  { id: 2, label: '双页' },
                ] as const
              ).map((c) => {
                const selected = (settings.columns ?? 'auto') === c.id;
                return (
                  <button
                    key={String(c.id)}
                    type="button"
                    onClick={() => updateSettings({ columns: c.id })}
                    className={`pressable rounded-md px-2.5 py-1 font-medium ${
                      selected ? 'shadow-2xs' : ''
                    }`}
                    style={selected ? activePillStyle : { color: theme.muted }}
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mb-3 hidden items-center justify-between sm:flex">
            <span className="text-xs" style={{ color: theme.muted }}>版心宽度</span>
            <div
              className="grid grid-cols-3 gap-1 rounded-lg p-0.5 text-[11px]"
              style={{ backgroundColor: theme.panelSurface }}
            >
              {(
                [
                  { id: 'narrow', label: '窄栏' },
                  { id: 'medium', label: '适中' },
                  { id: 'wide', label: '宽栏' },
                ] as const
              ).map((w) => {
                const selected = (settings.pageWidth ?? 'medium') === w.id;
                return (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => updateSettings({ pageWidth: w.id })}
                    className={`pressable rounded-md px-2.5 py-1 font-medium ${
                      selected ? 'shadow-2xs' : ''
                    }`}
                    style={selected ? activePillStyle : { color: theme.muted }}
                  >
                    {w.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mb-3 flex items-center justify-between">
            <span className="text-xs" style={{ color: theme.muted }}>翻页方式</span>
            <div
              className="grid grid-cols-2 gap-1 rounded-lg p-0.5 text-[11px]"
              style={{ backgroundColor: theme.panelSurface }}
            >
              {(['paginated', 'scrolled'] as const).map((flow) => {
                const selected = settings.flow === flow;
                return (
                  <button
                    key={flow}
                    type="button"
                    onClick={() => updateSettings({ flow })}
                    className={`pressable rounded-md px-2.5 py-1.5 font-medium sm:py-1 ${
                      selected ? 'shadow-2xs' : ''
                    }`}
                    style={selected ? activePillStyle : { color: theme.muted }}
                  >
                    {flow === 'paginated' ? '分页' : '滚动'}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}

      {/* Page-Turn Animation Selector (EPUB & PDF) */}
      <div className="flex items-center justify-between gap-2">
        <span className="shrink-0 text-xs" style={{ color: theme.muted }}>翻页动画</span>
        <div
          className="grid grid-cols-4 gap-1 rounded-lg p-0.5 text-[11px]"
          style={{ backgroundColor: theme.panelSurface }}
        >
          {(
            [
              { id: 'flip', label: '仿真' },
              { id: 'slide', label: '滑动' },
              { id: 'fade', label: '淡入' },
              { id: 'none', label: '无' },
            ] as const
          ).map((anim) => {
            const selected = (settings.pageAnimation ?? 'flip') === anim.id;
            return (
              <button
                key={anim.id}
                type="button"
                onClick={() => updateSettings({ pageAnimation: anim.id })}
                className={`pressable rounded-md px-2 py-1.5 font-medium sm:py-1 ${
                  selected ? 'shadow-2xs' : ''
                }`}
                style={selected ? activePillStyle : { color: theme.muted }}
              >
                {anim.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Keep Screen Awake Toggle */}
      <div className="mt-3 flex items-center justify-between">
        <span className="text-xs" style={{ color: theme.muted }}>阅读时屏幕常亮</span>
        <button
          type="button"
          role="switch"
          aria-checked={Boolean(settings.keepAwake)}
          aria-label="阅读时屏幕常亮"
          onClick={() => updateSettings({ keepAwake: !settings.keepAwake })}
          className="pressable relative h-6 w-11 rounded-full border"
          style={{
            backgroundColor: settings.keepAwake ? '#A64B2A' : theme.panelSurface,
            borderColor: settings.keepAwake ? '#A64B2A' : theme.panelBorder,
          }}
        >
          <span
            className="absolute top-0.5 h-[18px] w-[18px] rounded-full bg-white shadow-sm"
            style={{
              left: settings.keepAwake ? 'calc(100% - 20px)' : '2px',
              transition: 'left 160ms var(--ease-out)',
            }}
          />
        </button>
      </div>
    </>
  );

  return (
    <div
      data-testid="reader-canvas"
      className="reader-viewport relative flex w-full flex-col overflow-hidden select-none"
      style={{
        backgroundColor: theme.bg,
        color: theme.text,
        transition: 'background-color 200ms ease, color 200ms ease',
      }}
    >
      {/* Balanced 3-Column Floating Top Chrome */}
      <header
        data-testid="reader-header"
        data-visible={chromeVisible ? 'true' : 'false'}
        className="reader-chrome fixed inset-x-0 top-0 z-30 grid min-h-12 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-2.5 backdrop-blur-md sm:gap-3 sm:px-5"
        style={{
          backgroundColor: theme.chromeBg,
          color: theme.text,
          borderBottom: `1px solid ${theme.border}`,
          paddingTop: 'env(safe-area-inset-top)',
          transform: chromeVisible ? 'translateY(0)' : 'translateY(-100%)',
        }}
      >
        {/* Left Navigation */}
        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
          <Link
            to="/"
            aria-label="返回书架"
            className="pressable inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium opacity-80 hover:opacity-100 sm:min-h-0 sm:min-w-0"
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="hidden sm:inline">书架</span>
          </Link>

          <button
            type="button"
            onClick={() => {
              setTocOpen((v) => !v);
              setSettingsOpen(false);
              setNotesOpen(false);
            }}
            aria-label="目录"
            title="目录 (T)"
            className="pressable inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium opacity-80 hover:opacity-100 sm:min-h-0 sm:min-w-0"
          >
            <List className="h-4 w-4" />
            <span className="hidden sm:inline">目录</span>
          </button>
        </div>

        {/* Center Bounded Title & Chapter (strictly single-line truncated, never clips or overflows) */}
        <div className="mx-auto flex w-full min-w-0 max-w-md flex-col items-center justify-center overflow-hidden py-1 text-center lg:max-w-lg">
          <h1 className="font-editorial w-full truncate text-[13px] font-medium leading-4">
            {bookTitle || '阅读器'}
          </h1>
          {chapterLabel && (
            <p className="mt-0.5 w-full truncate text-[10px] leading-3" style={{ color: theme.muted }}>
              {chapterLabel}
            </p>
          )}
        </div>

        {/* Right Controls */}
        <div className="relative flex shrink-0 items-center gap-0.5 sm:gap-1">
          <button
            type="button"
            onClick={() => {
              setSettingsOpen((v) => !v);
              setNotesOpen(false);
              setTocOpen(false);
            }}
            aria-label="排版与主题设置"
            title="排版与主题 (S)"
            className="pressable inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
          >
            <Type className="h-4 w-4" />
            <span className="hidden sm:inline">排版</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setNotesOpen((v) => !v);
              setSettingsOpen(false);
              setTocOpen(false);
            }}
            aria-label="本书笔记"
            title="本书笔记 (N)"
            className="pressable inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
          >
            <NotebookPen className="h-4 w-4" />
            {bookNotes.length > 0 && (
              <span className="tabular-nums rounded-full bg-[#A64B2A] px-1.5 py-0.2 text-[10px] font-semibold text-white">
                {bookNotes.length}
              </span>
            )}
          </button>

          {/* Desktop Origin-Aware Typography & Animation Popover */}
          {settingsOpen && (
            <div
              data-testid="reader-settings-panel"
              className="popover-surface absolute right-0 top-11 z-40 hidden w-80 rounded-2xl border p-4 shadow-2xl shadow-black/20 sm:block"
              style={{
                transformOrigin: 'top right',
                backgroundColor: theme.panelBg,
                color: theme.text,
                borderColor: theme.panelBorder,
              }}
            >
              <div className="mb-3 flex items-center justify-between">
                <span className="text-xs font-semibold" style={{ color: theme.text }}>阅读排版与动效</span>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  aria-label="关闭设置"
                  className="pressable rounded p-0.5 opacity-70 hover:opacity-100"
                  style={{ color: theme.muted }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              {settingsPanelBody}
            </div>
          )}
        </div>
      </header>

      {/* Mobile Bottom Sheet for Typography & Animation Settings */}
      {settingsOpen && (
        <div
          className="modal-backdrop fixed inset-0 z-40 flex items-end bg-black/35 backdrop-blur-[1px] sm:hidden"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSettingsOpen(false);
          }}
        >
          <div
            data-testid="reader-settings-sheet"
            className="sheet-surface max-h-[82dvh] w-full overflow-y-auto rounded-t-3xl border-t px-5 pt-3 shadow-2xl"
            style={{
              paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))',
              backgroundColor: theme.panelBg,
              color: theme.text,
              borderColor: theme.panelBorder,
            }}
          >
            <div
              className="mx-auto mb-3 h-1 w-10 rounded-full"
              style={{ backgroundColor: theme.muted, opacity: 0.5 }}
            />
            <div className="mb-4 flex items-center justify-between">
              <span className="text-sm font-semibold" style={{ color: theme.text }}>阅读排版与动效</span>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                aria-label="关闭设置"
                className="pressable rounded-lg p-1 opacity-70 hover:opacity-100"
                style={{ color: theme.muted }}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {settingsPanelBody}
          </div>
        </div>
      )}

      {/* Full-Bleed Reading Viewport */}
      <div
        ref={viewportRef}
        className="relative flex-1 overflow-auto"
        onWheel={(e) => {
          if (bookFormat !== 'pdf' || e.ctrlKey || e.metaKey) return;
          const absX = Math.abs(e.deltaX);
          const absY = Math.abs(e.deltaY);
          const primary = absX > absY ? e.deltaX : e.deltaY;
          if (Math.abs(primary) < 36) return;
          const now = Date.now();
          if (now - lastPdfWheelAtRef.current < 420) return;
          lastPdfWheelAtRef.current = now;
          setSettingsOpen(false);
          triggerPageTurn(primary > 0 ? 1 : -1);
        }}
        onTouchStart={(e) => {
          if (bookFormat !== 'pdf' || e.touches.length !== 1 || selectionRef.current) return;
          const t = e.touches[0];
          const now = e.timeStamp || Date.now();
          touchDragRef.current = {
            startX: t.clientX,
            startY: t.clientY,
            lastX: t.clientX,
            lastT: now,
            vx: 0,
            dragging: false,
          };
        }}
        onTouchMove={(e) => {
          const drag = touchDragRef.current;
          if (!drag || bookFormat !== 'pdf' || e.touches.length !== 1 || selectionRef.current) return;
          const t = e.touches[0];
          const dx = t.clientX - drag.startX;
          const dy = t.clientY - drag.startY;
          const now = e.timeStamp || Date.now();
          const dt = Math.max(1, now - drag.lastT);
          drag.vx = (t.clientX - drag.lastX) / dt;
          drag.lastX = t.clientX;
          drag.lastT = now;

          if (!drag.dragging) {
            if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.3) {
              drag.dragging = true;
            } else if (Math.abs(dy) > 14) {
              touchDragRef.current = null;
              return;
            }
          }
          if (drag.dragging && (settingsRef.current.pageAnimation ?? 'flip') === 'flip') {
            pageFlipRef.current?.updateDrag(dx, window.innerWidth);
          }
        }}
        onTouchEnd={(e) => {
          const drag = touchDragRef.current;
          touchDragRef.current = null;
          if (!drag || bookFormat !== 'pdf' || selectionRef.current) return;
          const t = e.changedTouches[0];
          const dx = t.clientX - drag.startX;
          const vw = window.innerWidth || 390;
          const commitByDist = Math.abs(dx) > vw * 0.22;
          const commitByVel = Math.abs(drag.vx) > 0.35 && Math.abs(dx) > 28;
          const commitDir: 1 | -1 | 0 =
            drag.dragging && (commitByDist || commitByVel) ? (dx < 0 ? 1 : -1) : 0;

          if (drag.dragging && (settingsRef.current.pageAnimation ?? 'flip') === 'flip') {
            pageFlipRef.current?.finishDrag(commitDir, dx, vw);
          }
          if (commitDir !== 0) {
            resumeProgressTracking();
            setSettingsOpen(false);
            if (commitDir === 1) void engineRef.current?.next();
            else void engineRef.current?.prev();
          }
        }}
        onTouchCancel={() => {
          if (touchDragRef.current?.dragging) {
            pageFlipRef.current?.cancel();
          }
          touchDragRef.current = null;
        }}
      >
        <div ref={mountRef} className="h-full w-full select-text" />

        {loading && (
          <div
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2.5 text-xs opacity-90"
            style={{ backgroundColor: theme.bg }}
          >
            <Loader2 className="h-5 w-5 animate-spin text-[#A64B2A]" />
            <span>正在打开电子书…</span>
          </div>
        )}
        {error && (
          <div
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 p-6 text-center"
            style={{ backgroundColor: theme.bg }}
          >
            <p className="text-sm font-medium text-rose-500">{error}</p>
            <Link
              to="/"
              className="pressable rounded-xl bg-[#1C1917] px-4 py-2 text-xs font-medium text-white"
            >
              返回书架
            </Link>
          </div>
        )}

        {/* Optical GPU Paper-Peel Overlay (WAAPI + Live Touch Drag Handoff) */}
        <PageFlipOverlay
          ref={pageFlipRef}
          theme={settings.theme}
          spread={showCenterSpine}
        />

        {/* Subtle Center Book-Spine Crease for Two-Page Open-Book Spread */}
        {showCenterSpine && (
          <div
            aria-hidden="true"
            className="pointer-events-none fixed inset-y-14 left-1/2 z-10 w-8 -translate-x-1/2"
            style={{ background: theme.spineShadow }}
          />
        )}

        {/* Desktop Fine-Pointer Quiet Edge Page-Turn Rails */}
        {showSideRails && !loading && !error && (
          <>
            <button
              type="button"
              onClick={() => triggerPageTurn(-1)}
              aria-label="上一页"
              className="reader-edge-rail fixed inset-y-16 left-0 z-20 hidden w-14 items-center justify-center sm:flex"
            >
              <span className="pressable flex h-9 w-9 items-center justify-center rounded-full border border-stone-500/20 bg-black/10 backdrop-blur-xs">
                <ChevronLeft className="h-4 w-4" />
              </span>
            </button>
            <button
              type="button"
              onClick={() => triggerPageTurn(1)}
              aria-label="下一页"
              className="reader-edge-rail fixed inset-y-16 right-0 z-20 hidden w-14 items-center justify-center sm:flex"
            >
              <span className="pressable flex h-9 w-9 items-center justify-center rounded-full border border-stone-500/20 bg-black/10 backdrop-blur-xs">
                <ChevronRight className="h-4 w-4" />
              </span>
            </button>
          </>
        )}
      </div>

      {/* Whisper-Quiet Running Folio (visible when chrome is hidden) */}
      {!chromeVisible && !loading && !error && (
        <div
          className="pointer-events-none fixed inset-x-0 bottom-0 z-20 flex items-center justify-between px-6 py-2.5 text-[11px] opacity-55"
          style={{
            color: theme.muted,
            paddingBottom: 'max(0.6rem, env(safe-area-inset-bottom))',
          }}
        >
          <span className="max-w-[65%] truncate">{chapterLabel || bookTitle}</span>
          <span className="tabular-nums font-medium">{pctDisplay}%</span>
        </div>
      )}

      {/* Return-to-Previous-Location Undo Pill */}
      {returnSpot && (chromeVisible || returnSpot.reason === 'note-deep-link') && (
        <div
          className={`toast-pill fixed bottom-16 left-4 z-30 inline-flex items-center gap-1 rounded-full border border-stone-900/15 bg-[#1C1917]/90 py-1.5 pl-3 text-[11px] font-medium text-[#FAF8F4] shadow-lg backdrop-blur-md ${
            returnSpot.reason === 'note-deep-link' ? 'pr-1.5' : 'pr-3'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              const target = returnSpot;
              setReturnSpot(null);
              resumeProgressTracking();
              engineRef.current?.clearAnnotationPulse?.();
              if (target.anchor) {
                void engineRef.current?.goTo(target.anchor);
              } else {
                void engineRef.current?.goToFraction?.((target.pct ?? 0) / 100);
              }
            }}
            className="pressable inline-flex items-center gap-1.5"
          >
            <Undo2 className="h-3 w-3 text-[#E6B89C]" />
            <span className="whitespace-nowrap">
              {returnSpot.reason === 'note-deep-link' ? '返回上次阅读位置' : `返回 ${returnSpot.pct}%`}
            </span>
          </button>
          {returnSpot.reason === 'note-deep-link' && (
            <button
              type="button"
              onClick={() => setReturnSpot(null)}
              aria-label="关闭返回提示"
              className="pressable rounded-full p-0.5 text-stone-400 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      )}

      {/* Floating Bottom Scrubber & Navigation Bar */}
      <footer
        className="reader-chrome fixed inset-x-0 bottom-0 z-30 px-3 pt-2 backdrop-blur-md sm:px-6"
        style={{
          backgroundColor: theme.chromeBg,
          color: theme.text,
          borderTop: `1px solid ${theme.border}`,
          transform: chromeVisible ? 'translateY(0)' : 'translateY(100%)',
          paddingBottom: 'max(0.55rem, env(safe-area-inset-bottom))',
        }}
      >
        <div className="mx-auto flex max-w-2xl items-center gap-2 sm:gap-3">
          <button
            type="button"
            onClick={() => triggerPageTurn(-1)}
            aria-label="上一页"
            className="pressable inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1 rounded-lg px-2 py-1 text-xs font-medium opacity-80 hover:opacity-100 sm:min-h-0 sm:min-w-0"
          >
            <ChevronLeft className="h-4 w-4" />
            <span className="hidden sm:inline">上一页</span>
          </button>

          <div className="relative flex flex-1 items-center">
            {scrubValue !== null && (
              <div className="popover-surface pointer-events-none absolute -top-9 left-1/2 -translate-x-1/2 rounded-full bg-[#1C1917] px-3 py-1 text-[11px] font-medium text-[#FAF8F4] shadow-md tabular-nums">
                跳至 {pctDisplay}%
              </div>
            )}
            <div className="relative flex h-5 w-full items-center">
              <div className="pointer-events-none h-1 w-full overflow-hidden rounded-full bg-current/15">
                <div
                  className="h-full origin-left rounded-full bg-[#A64B2A]"
                  style={{
                    transform: `scaleX(${Math.max(0.005, activeFraction)})`,
                    transition: scrubValue !== null ? 'none' : 'transform 220ms var(--ease-out)',
                  }}
                />
              </div>
              <input
                type="range"
                aria-label="阅读进度拖动条"
                min={0}
                max={1000}
                value={Math.round(activeFraction * 1000)}
                onPointerDown={() => rememberReturnSpot()}
                onChange={(e) => setScrubValue(Number(e.target.value))}
                onPointerUp={(e) => {
                  const v = Number(e.currentTarget.value);
                  setScrubValue(null);
                  resumeProgressTracking();
                  void engineRef.current?.goToFraction?.(v / 1000);
                }}
                onKeyUp={(e) => {
                  const v = Number(e.currentTarget.value);
                  setScrubValue(null);
                  resumeProgressTracking();
                  void engineRef.current?.goToFraction?.(v / 1000);
                }}
                className="reader-scrubber absolute inset-0 h-full w-full"
              />
            </div>
          </div>

          <span className="tabular-nums w-9 text-right text-[11px] font-medium opacity-75">
            {pctDisplay}%
          </span>

          <button
            type="button"
            onClick={() => triggerPageTurn(1)}
            aria-label="下一页"
            className="pressable inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1 rounded-lg px-2 py-1 text-xs font-medium opacity-80 hover:opacity-100 sm:min-h-0 sm:min-w-0"
          >
            <span className="hidden sm:inline">下一页</span>
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      </footer>

      {/* Left Slide-Over Table of Contents Drawer */}
      {tocOpen && (
        <div
          className="modal-backdrop fixed inset-0 z-40 flex justify-start bg-black/30 backdrop-blur-[1px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) setTocOpen(false);
          }}
        >
          <aside
            data-testid="reader-toc-drawer"
            className="drawer-surface-left flex h-full w-full max-w-xs flex-col shadow-2xl sm:max-w-sm"
            style={{ backgroundColor: theme.panelBg, color: theme.text }}
          >
            <div
              className="flex items-center justify-between border-b px-5 py-4"
              style={{ borderColor: theme.panelBorder }}
            >
              <div className="min-w-0">
                <h2 className="font-editorial truncate text-base font-semibold">目录</h2>
                <p className="truncate text-[11px]" style={{ color: theme.muted }}>{bookTitle}</p>
              </div>
              <button
                type="button"
                onClick={() => setTocOpen(false)}
                aria-label="关闭目录"
                className="pressable rounded-lg p-1.5 opacity-70 hover:opacity-100"
                style={{ color: theme.muted }}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="drawer-scroll flex-1 overflow-y-auto p-2.5">
              {toc.length === 0 ? (
                <p className="py-12 text-center text-xs" style={{ color: theme.muted }}>本书未包含章节目录。</p>
              ) : (
                <ul className="space-y-0.5">
                  {toc.map((item, idx) => {
                    const active =
                      (chapterHref && item.href === chapterHref) ||
                      (chapterLabel && item.label === chapterLabel);
                    const activeColor = theme.isDark ? '#E6B89C' : '#A64B2A';
                    return (
                      <li key={`${item.href}-${idx}`}>
                        <button
                          type="button"
                          onClick={() => {
                            rememberReturnSpot();
                            resumeProgressTracking();
                            void engineRef.current?.goToHref?.(item.href);
                            setTocOpen(false);
                          }}
                          style={{
                            paddingLeft: `${12 + Math.min(item.depth, 3) * 14}px`,
                            backgroundColor: active
                              ? theme.isDark
                                ? 'rgba(166, 75, 42, 0.20)'
                                : '#F7EBE5'
                              : undefined,
                            color: active ? activeColor : theme.text,
                          }}
                          className={`pressable flex w-full items-center gap-2 rounded-xl py-2 pr-3 text-left text-xs ${
                            active ? 'font-semibold' : 'hover:opacity-75'
                          }`}
                        >
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: active ? activeColor : 'transparent' }}
                          />
                          <span className="line-clamp-2 leading-snug">{item.label}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Right Slide-Over Book Notes Drawer */}
      {notesOpen && (
        <div
          className="modal-backdrop fixed inset-0 z-40 flex justify-end bg-black/30 backdrop-blur-[1px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) setNotesOpen(false);
          }}
        >
          <aside
            data-testid="reader-notes-drawer"
            className="drawer-surface flex h-full w-full max-w-sm flex-col shadow-2xl"
            style={{ backgroundColor: theme.panelBg, color: theme.text }}
          >
            <div
              className="flex items-center justify-between border-b px-5 py-4"
              style={{ borderColor: theme.panelBorder }}
            >
              <div>
                <h2 className="font-editorial text-base font-semibold">本书划线与笔记</h2>
                <p className="text-[11px] tabular-nums" style={{ color: theme.muted }}>
                  共 {bookNotes.length} 条记录
                </p>
              </div>
              <button
                type="button"
                onClick={() => setNotesOpen(false)}
                aria-label="关闭笔记抽屉"
                className="pressable rounded-lg p-1.5 opacity-70 hover:opacity-100"
                style={{ color: theme.muted }}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="drawer-scroll flex-1 space-y-3 overflow-y-auto p-4">
              {bookNotes.length === 0 ? (
                <p className="py-12 text-center text-xs" style={{ color: theme.muted }}>
                  在正文中选中任意文字即可高亮或记笔记。
                </p>
              ) : (
                bookNotes.map((n) => (
                  <div
                    key={n.id}
                    className="rounded-xl border p-3.5 shadow-2xs"
                    style={{
                      backgroundColor: theme.panelSurface,
                      borderColor: theme.panelBorder,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        rememberReturnSpot();
                        resumeProgressTracking();
                        void engineRef.current?.goTo(n.anchor);
                        setNotesOpen(false);
                      }}
                      className="pressable block w-full text-left"
                    >
                      <blockquote
                        className="border-l-[3px] pl-2.5 text-xs leading-relaxed hover:opacity-80"
                        style={{
                          color: theme.text,
                          borderColor: themeHighlightColor(n.color),
                        }}
                      >
                        {n.quote}
                      </blockquote>
                    </button>
                    <textarea
                      key={`${n.id}:${n.noteMarkdown}`}
                      defaultValue={n.noteMarkdown}
                      rows={2}
                      placeholder="添加批注（失焦保存）…"
                      onBlur={(e) => {
                        if (e.target.value !== n.noteMarkdown) {
                          void handleUpdateNote(n, e.target.value);
                        }
                      }}
                      className="mt-2.5 w-full resize-none rounded-lg border px-2.5 py-1.5 text-xs outline-none placeholder:text-stone-400 focus-visible:ring-2 focus-visible:ring-[#A64B2A]/40"
                      style={{
                        backgroundColor: theme.panelBg,
                        borderColor: theme.panelBorder,
                        color: theme.text,
                      }}
                    />
                    <div className="mt-2 flex justify-end">
                      <HoldActionButton
                        label="长按删除"
                        holdingLabel="继续按住…"
                        icon={<Trash2 className="h-3 w-3" />}
                        onConfirm={() => handleDeleteNote(n)}
                      />
                    </div>
                  </div>
                ))
              )}
            </div>
          </aside>
        </div>
      )}

      {/* In-Page Highlight Editor Popover */}
      {editingNote && highlightEdit && (
        <HighlightEditPopover
          key={editingNote.id}
          note={{
            id: editingNote.id,
            quote: editingNote.quote,
            color: editingNote.color,
            noteMarkdown: editingNote.noteMarkdown,
          }}
          anchorRect={highlightEdit.rect}
          theme={settings.theme}
          onColorChange={(color) => handleUpdateColor(editingNote.id, color)}
          onNoteSave={(noteMarkdown) => handleUpdateNote(editingNote, noteMarkdown)}
          onDelete={() => handleDeleteNote(editingNote)}
          onClose={() => setHighlightEdit(null)}
        />
      )}

      {/* Origin-Aware Selection Popover (docked cleanly at bottom on touch devices to avoid iOS native callout overlap) */}
      {selection && bookId && popoverPosition && (
        isTouchDevice ? (
          <div
            className="fixed inset-x-3 z-50 flex justify-center"
            style={{ bottom: 'max(4.5rem, calc(3.75rem + env(safe-area-inset-bottom)))' }}
          >
            <SelectionPopover
              bookId={bookId}
              quote={selection.quote}
              anchor={selection.anchor}
              transformOrigin="bottom center"
              onHighlight={(c, note) => void handleHighlight(c, note)}
              onClose={() => {
                engineRef.current?.clearSelection?.();
                setSelection(null);
              }}
            />
          </div>
        ) : (
          <div
            className="fixed z-50"
            style={{
              left: `${popoverPosition.left}px`,
              top: `${popoverPosition.top}px`,
              transform:
                popoverPosition.placement === 'above'
                  ? 'translate(-50%, -100%)'
                  : 'translate(-50%, 0)',
            }}
          >
            <SelectionPopover
              bookId={bookId}
              quote={selection.quote}
              anchor={selection.anchor}
              transformOrigin={popoverPosition.placement === 'above' ? 'bottom center' : 'top center'}
              onHighlight={(c, note) => void handleHighlight(c, note)}
              onClose={() => {
                engineRef.current?.clearSelection?.();
                setSelection(null);
              }}
            />
          </div>
        )
      )}

      {/* Finished-Book Completion Prompt */}
      {showFinishPrompt && (
        <div
          data-testid="reader-finish-banner"
          className="toast-pill fixed left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border py-2 pl-3.5 pr-2 text-xs shadow-xl backdrop-blur-md"
          style={{
            bottom: syncNotice ? '7.25rem' : '4rem',
            backgroundColor: theme.panelBg,
            color: theme.text,
            borderColor: theme.panelBorder,
          }}
        >
          <span className="whitespace-nowrap font-medium">已读完本书，标记为已读？</span>
          <button
            type="button"
            onClick={() => void handleMarkFinished()}
            disabled={markingFinished}
            className="pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-60"
            style={{ backgroundColor: theme.isDark ? '#B85A36' : '#A64B2A' }}
          >
            {markingFinished ? '标记中…' : '标记已读'}
          </button>
          <button
            type="button"
            onClick={dismissFinishPrompt}
            aria-label="忽略已读完提示"
            className="pressable rounded-full p-1 opacity-70 hover:opacity-100"
            style={{ color: theme.muted }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Cross-Device Progress Banner */}
      {syncNotice && (
        <SyncBanner
          message={syncNotice.message}
          onJump={() => {
            rememberReturnSpot();
            resumeProgressTracking();
            void engineRef.current?.goTo(syncNotice.anchor);
            dismissedRemoteNoticeRef.current = syncNoticeKeyRef.current;
            syncNoticeKeyRef.current = null;
            setSyncNotice(null);
          }}
          onDismiss={() => {
            dismissedRemoteNoticeRef.current = syncNoticeKeyRef.current;
            syncNoticeKeyRef.current = null;
            setSyncNotice(null);
          }}
        />
      )}
    </div>
  );
}
