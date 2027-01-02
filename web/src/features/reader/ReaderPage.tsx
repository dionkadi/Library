import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  ChevronLeft,
  ChevronRight,
  X,
  Loader2,
  Undo2,
} from 'lucide-react';
import { useLiveQuery } from 'dexie-react-hooks';
import { apiClient } from '../../api/client';
import { localDb, type LocalUserBook } from '../../sync/db';
import type { SyncEngine } from '../../sync/engine';
import { ReadingSessionTracker } from '../../sync/timer';
import type {
  Anchor,
  AnnotationScreenRect,
  PageSnapshot,
  ReaderEngine,
  ReaderFootnoteEvent,
  ReaderSelectionEvent,
  ReaderSettings,
  SearchMatch,
  TocEntry,
} from '../../engine/types';
import { SelectionPopover } from './SelectionPopover';
import { HighlightEditPopover } from './HighlightEditPopover';
import { SyncBanner } from './SyncBanner';
import { InBookSearchDrawer } from './InBookSearchDrawer';
import { FootnoteModal } from './FootnoteModal';
import { ImageLightbox } from './ImageLightbox';
import { THEME_STYLES } from './readerThemes';
import {
  flushPendingProgress,
  resolveReadingShelfStatus,
  shouldShowRemoteSyncBanner,
} from './readerLifecycle';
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
import { ReaderHeader } from './ReaderHeader';
import { ReaderFooter } from './ReaderFooter';
import { ReaderSettingsSheet } from './ReaderSettingsPanel';
import { ReaderTocDrawer } from './ReaderTocDrawer';
import { ReaderNotesDrawer, type LocalBookNote } from './ReaderNotesDrawer';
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
  lineHeight: 1.8,
  fontFamily: 'serif',
  pageWidth: 'medium',
  columns: 'auto',
  pageAnimation: 'flip',
  keepAwake: false,
  textAlign: 'justify',
  letterSpacing: 'normal',
  paragraphSpacing: 'comfortable',
  brightness: 1,
};

function formatClockHHMM(date = new Date()): string {
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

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
  const dragSnapshotRef = useRef<PageSnapshot | null>(null);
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
  const [clockLabel, setClockLabel] = useState<string>(() => formatClockHHMM());
  const [isFullscreen, setIsFullscreen] = useState<boolean>(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenElement),
  );
  const fullscreenSupported =
    typeof document !== 'undefined' && Boolean(document.fullscreenEnabled);
  const [tocOpen, setTocOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [footnote, setFootnote] = useState<ReaderFootnoteEvent | null>(null);
  const [imageLightbox, setImageLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfPageCount, setPdfPageCount] = useState(0);
  const [bookNotes, setBookNotes] = useState<LocalBookNote[]>([]);
  const [settings, setSettings] = useState<ReaderSettings>(() => loadReaderSettings());
  const [selection, setSelection] = useState<ReaderSelectionEvent | null>(null);
  const [syncNotice, setSyncNotice] = useState<{ message: string; anchor: Anchor } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadStage, setLoadStage] = useState<'loading' | 'restoring'>('loading');
  const [reloadNonce, setReloadNonce] = useState(0);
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

  // Keep live local clock fresh for the whisper-quiet immersive running folio
  useEffect(() => {
    setClockLabel(formatClockHHMM());
    const timer = window.setInterval(() => {
      setClockLabel(formatClockHHMM());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Track Fullscreen API state (Android Chrome/Edge/Firefox & Desktop)
  useEffect(() => {
    if (!fullscreenSupported) return;
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, [fullscreenSupported]);

  const toggleFullscreen = useCallback(() => {
    if (!fullscreenSupported) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
    } else {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    }
  }, [fullscreenSupported]);

  // Sync browser status bar theme-color AND root html/body background with active reader theme
  // so iOS/Android safe-area bars and rubber-band edges never flash a mismatched cream strip.
  useEffect(() => {
    const nextColor = (THEME_STYLES[settings.theme] ?? THEME_STYLES.light).bg;
    const metas = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
    const prevMetas = metas.map((meta) => meta.content);
    for (const meta of metas) {
      meta.content = nextColor;
    }
    const prevHtmlBg = document.documentElement.style.backgroundColor;
    const prevBodyBg = document.body.style.backgroundColor;
    document.documentElement.style.backgroundColor = nextColor;
    document.body.style.backgroundColor = nextColor;
    return () => {
      metas.forEach((meta, i) => {
        meta.content = prevMetas[i] || '#FAF8F4';
      });
      document.documentElement.style.backgroundColor = prevHtmlBg;
      document.body.style.backgroundColor = prevBodyBg;
    };
  }, [settings.theme]);

  // Re-apply responsive EPUB margins/columns when crossing mobile/desktop breakpoint
  useEffect(() => {
    let wasNarrow = window.innerWidth < 640;
    const onResize = () => {
      const isNarrow = window.innerWidth < 640;
      if (isNarrow !== wasNarrow) {
        wasNarrow = isNarrow;
        engineRef.current?.applySettings(settingsRef.current);
      }
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, []);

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

  const triggerPageTurn = useCallback((dir: 1 | -1, opts: { instant?: boolean } = {}) => {
    resumeProgressTracking();
    setSelection(null);
    selectionRef.current = null;
    engineRef.current?.clearSelection?.();
    if (!opts.instant) {
      // Auto-hide top/bottom chrome when flipping pages via tap, touch, or edge rail
      setChromeVisible(false);
    }
    const cur = settingsRef.current;
    const anim = cur.pageAnimation ?? 'flip';
    const isPaginated = cur.flow === 'paginated' || bookFormatRef.current === 'pdf';
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const isRapid = now - lastTurnAtRef.current < 130;
    lastTurnAtRef.current = now;

    if (opts.instant || isRapid) {
      // Instant turns (keyboard shortcuts) skip the paper-peel overlay entirely.
      pageFlipRef.current?.cancel();
    } else if (anim === 'flip' && isPaginated) {
      // Capture outgoing page snapshot BEFORE advancing so the real text curls away cleanly
      const snapshot = engineRef.current?.capturePageSnapshot?.() ?? null;
      pageFlipRef.current?.playTurn(dir, snapshot);
    }

    if (dir === 1) {
      void engineRef.current?.next();
    } else {
      void engineRef.current?.prev();
    }
  }, [resumeProgressTracking]);

  const openSearch = useCallback(() => {
    setTocOpen(false);
    setSettingsOpen(false);
    setNotesOpen(false);
    setSearchOpen(true);
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
  }, []);

  const closeFootnote = useCallback(() => setFootnote(null), []);
  const closeLightbox = useCallback(() => setImageLightbox(null), []);

  const modalOpenRef = useRef(false);
  useEffect(() => {
    modalOpenRef.current = footnote !== null || imageLightbox !== null;
  }, [footnote, imageLightbox]);

  useEffect(() => {
    if (!searchOpen) engineRef.current?.clearSearch?.();
  }, [searchOpen]);

  const handleReaderKeyDown = useCallback(
    (e: KeyboardEvent) => {
      // Footnote modal and image lightbox own all keyboard interaction
      // (including Escape) and must not let page-turn keys reach the reader.
      if (modalOpenRef.current) return;

      const target = e.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (typing) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        openSearch();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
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
        triggerPageTurn(1, { instant: true });
      } else if (
        e.key === 'ArrowLeft' ||
        e.key === 'PageUp' ||
        e.key === 'k' ||
        e.key === 'K' ||
        (e.key === ' ' && e.shiftKey) ||
        (e.key === 'ArrowUp' && isPaginated)
      ) {
        e.preventDefault();
        triggerPageTurn(-1, { instant: true });
      } else if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        setTocOpen((v) => !v);
        setSettingsOpen(false);
        setNotesOpen(false);
        setSearchOpen(false);
      } else if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        setSettingsOpen((v) => !v);
        setTocOpen(false);
        setNotesOpen(false);
        setSearchOpen(false);
      } else if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        setNotesOpen((v) => !v);
        setTocOpen(false);
        setSettingsOpen(false);
        setSearchOpen(false);
      } else if (e.key === '/') {
        e.preventDefault();
        openSearch();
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
        setSearchOpen(false);
        setFootnote(null);
        setImageLightbox(null);
        setSelection(null);
        engineRef.current?.clearSelection?.();
      }
    },
    [triggerPageTurn, updateSettings, resumeProgressTracking, openSearch],
  );

  const rememberReturnSpot = useCallback(() => {
    if (latestAnchorRef.current) {
      setReturnSpot({
        anchor: latestAnchorRef.current,
        pct: Math.round(latestPercentRef.current * 100),
      });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setReaderReady(false);
    async function boot() {
      if (!bookId || !mountRef.current) return;
      setLoading(true);
      setLoadStage('loading');
      setError(null);
      setSearchOpen(false);
      setFootnote(null);
      setImageLightbox(null);
      setPdfPage(1);
      setPdfPageCount(0);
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

        const source = await loadBookSource(bookId, format, undefined, {
          onStatus: setLoadStage,
          signal: controller.signal,
        });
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
          if (typeof meta?.page === 'number') setPdfPage(meta.page);
          if (typeof meta?.pageCount === 'number') setPdfPageCount(meta.pageCount);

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
          const nextStatus = resolveReadingShelfStatus(localShelfStatusRef.current);
          if (nextStatus !== localShelfStatusRef.current) {
            localShelfStatusRef.current = nextStatus;
            setLocalShelfStatus(nextStatus);
          }

          if (progressTimerRef.current !== null) {
            window.clearTimeout(progressTimerRef.current);
          }
          progressTimerRef.current = window.setTimeout(() => {
            progressTimerRef.current = null;
            if (!bookId) {
              progressDirtyRef.current = false;
              return;
            }
            const effectiveStatus = resolveReadingShelfStatus(localShelfStatusRef.current);
            void syncEngine
              .enqueueProgress({
                book_id: bookId,
                shelf_status: effectiveStatus,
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

        adapter.onImageClick?.((ev) => {
          setHighlightEdit(null);
          setSettingsOpen(false);
          setSelection(null);
          selectionRef.current = null;
          adapter.clearSelection?.();
          setImageLightbox({ src: ev.src, alt: ev.alt });
        });

        adapter.onFootnote?.((ev) => {
          setHighlightEdit(null);
          setSettingsOpen(false);
          setSelection(null);
          selectionRef.current = null;
          adapter.clearSelection?.();
          setFootnote(ev);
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
              if (!dragSnapshotRef.current) {
                dragSnapshotRef.current = adapter.capturePageSnapshot?.() ?? null;
              }
              pageFlipRef.current?.updateDrag(ev.dx, ev.viewportWidth, dragSnapshotRef.current);
            }
          } else if (ev.phase === 'end') {
            const dir = ev.commitDir ?? 0;
            dragSnapshotRef.current = null;
            if (dir !== 0) {
              resumeProgressTracking();
              setSettingsOpen(false);
              setChromeVisible(false);
              setSelection(null);
              selectionRef.current = null;
              adapter.clearSelection?.();
              if (dir === 1) void adapter.next();
              else void adapter.prev();
            }
            if (anim === 'flip') {
              pageFlipRef.current?.finishDrag(dir, ev.dx, ev.viewportWidth, ev.vx);
            }
          } else if (ev.phase === 'cancel') {
            dragSnapshotRef.current = null;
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
          resolveReadingShelfStatus(localShelfStatusRef.current),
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
      controller.abort();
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
          resolveReadingShelfStatus(localShelfStatusRef.current),
        );
      }
      trackerRef.current?.flush(latestPercentRef.current);
      engineRef.current?.destroy();
      engineRef.current = null;
    };
  }, [bookId, noteIdParam, reloadNonce, syncEngine, runSync, triggerPageTurn, handleReaderKeyDown, resumeProgressTracking]);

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

  const persistAnnotation = useCallback(
    async (
      noteId: string,
      patch: Partial<Pick<LocalBookNote, 'color' | 'noteMarkdown'>>,
      successMessage: string,
    ) => {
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
    },
    [bookId, syncEngine, runSync],
  );

  const handleUpdateNote = useCallback(
    async (note: LocalBookNote, nextMarkdown: string) => {
      await persistAnnotation(note.id, { noteMarkdown: nextMarkdown }, '笔记已更新');
    },
    [persistAnnotation],
  );

  const handleUpdateColor = useCallback(
    async (noteId: string, color: string) => {
      await persistAnnotation(noteId, { color }, '已更新高亮颜色');
    },
    [persistAnnotation],
  );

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

  const handleDeleteNote = useCallback(
    async (note: LocalBookNote) => {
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
    },
    [bookId, syncEngine, runSync],
  );

  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const closeToc = useCallback(() => setTocOpen(false), []);
  const closeNotes = useCallback(() => setNotesOpen(false), []);

  const toggleToc = useCallback(() => {
    setTocOpen((v) => !v);
    setSettingsOpen(false);
    setNotesOpen(false);
    setSearchOpen(false);
  }, []);

  const toggleSettings = useCallback(() => {
    setSettingsOpen((v) => !v);
    setNotesOpen(false);
    setTocOpen(false);
    setSearchOpen(false);
  }, []);

  const toggleNotes = useCallback(() => {
    setNotesOpen((v) => !v);
    setSettingsOpen(false);
    setTocOpen(false);
    setSearchOpen(false);
  }, []);

  const toggleSearch = useCallback(() => {
    setSearchOpen((v) => !v);
    setSettingsOpen(false);
    setTocOpen(false);
    setNotesOpen(false);
  }, []);

  const searchInBook = useCallback((query: string, signal: AbortSignal) => {
    const engine = engineRef.current;
    if (!engine?.search) return null;
    return engine.search(query, signal);
  }, []);

  const handleSearchSelect = useCallback(
    (match: SearchMatch) => {
      rememberReturnSpot();
      resumeProgressTracking();
      const engine = engineRef.current;
      setSearchOpen(false);
      if (!engine) return;
      if (bookFormatRef.current === 'pdf' && match.page != null) {
        if (engine.goToPage) void engine.goToPage(match.page);
        else if (match.href) void engine.goToHref?.(match.href);
        return;
      }
      if (match.cfi) {
        void engine.goToHref?.(match.cfi);
      } else if (match.href) {
        void engine.goToHref?.(match.href);
      } else if (match.page != null) {
        void engine.goToPage?.(match.page);
      }
    },
    [rememberReturnSpot, resumeProgressTracking],
  );

  const handleJumpToPage = useCallback(
    (page: number) => {
      rememberReturnSpot();
      resumeProgressTracking();
      const engine = engineRef.current;
      if (!engine) return;
      if (engine.goToPage) void engine.goToPage(page);
      else void engine.goToHref?.(`page:${page}`);
      setSettingsOpen(false);
    },
    [rememberReturnSpot, resumeProgressTracking],
  );

  const handleTocSelect = useCallback(
    (href: string) => {
      rememberReturnSpot();
      resumeProgressTracking();
      void engineRef.current?.goToHref?.(href);
      setTocOpen(false);
    },
    [rememberReturnSpot, resumeProgressTracking],
  );

  const handleJumpToNote = useCallback(
    (note: LocalBookNote) => {
      rememberReturnSpot();
      resumeProgressTracking();
      void engineRef.current?.goTo(note.anchor);
      setNotesOpen(false);
    },
    [rememberReturnSpot, resumeProgressTracking],
  );

  const handleScrubCommit = useCallback(
    (fraction: number) => {
      resumeProgressTracking();
      void engineRef.current?.goToFraction?.(fraction);
    },
    [resumeProgressTracking],
  );

  const handlePrevPage = useCallback(() => triggerPageTurn(-1), [triggerPageTurn]);
  const handleNextPage = useCallback(() => triggerPageTurn(1), [triggerPageTurn]);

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
  const pctDisplay = Math.round(Math.max(0, Math.min(1, progressPct)) * 100);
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

  return (
    <div
      data-testid="reader-canvas"
      className="reader-viewport relative flex w-full flex-col overflow-hidden select-none"
      style={{
        backgroundColor: theme.bg,
        color: theme.text,
      }}
    >
      {/* Balanced 3-Column Floating Top Chrome */}
      <ReaderHeader
        chromeVisible={chromeVisible}
        theme={theme}
        bookTitle={bookTitle}
        chapterLabel={chapterLabel}
        bookNotesCount={bookNotes.length}
        bookFormat={bookFormat}
        settings={settings}
        settingsOpen={settingsOpen}
        searchOpen={searchOpen}
        fullscreenSupported={fullscreenSupported}
        isFullscreen={isFullscreen}
        onToggleFullscreen={toggleFullscreen}
        pdfPage={pdfPage}
        pdfPageCount={pdfPageCount}
        onJumpToPage={handleJumpToPage}
        onToggleToc={toggleToc}
        onToggleSettings={toggleSettings}
        onToggleNotes={toggleNotes}
        onToggleSearch={toggleSearch}
        onCloseSettings={closeSettings}
        onUpdateSettings={updateSettings}
      />

      {/* Mobile Bottom Sheet for Typography & Animation Settings */}
      {settingsOpen && (
        <ReaderSettingsSheet
          settings={settings}
          bookFormat={bookFormat}
          onUpdate={updateSettings}
          onClose={closeSettings}
        />
      )}

      {/* Full-Bleed Reading Viewport */}
      <div
        ref={viewportRef}
        className={`relative flex-1 ${
          bookFormat === 'epub' && settings.flow === 'paginated'
            ? 'overflow-hidden overscroll-none'
            : 'overflow-auto'
        }`}
        style={
          bookFormat === 'epub' && settings.flow === 'paginated' && (settings.pageAnimation ?? 'flip') !== 'slide'
            ? { touchAction: 'pan-y pinch-zoom' }
            : undefined
        }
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
          const vw = window.innerWidth || 390;
          if (vw < 768 && (t.clientX < 16 || t.clientX > vw - 16)) {
            touchDragRef.current = null;
            return;
          }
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
            if (!dragSnapshotRef.current) {
              dragSnapshotRef.current = engineRef.current?.capturePageSnapshot?.() ?? null;
            }
            pageFlipRef.current?.updateDrag(dx, window.innerWidth, dragSnapshotRef.current);
          }
        }}
        onTouchEnd={(e) => {
          const drag = touchDragRef.current;
          touchDragRef.current = null;
          dragSnapshotRef.current = null;
          if (!drag || bookFormat !== 'pdf' || selectionRef.current) return;
          const t = e.changedTouches[0];
          const dx = t.clientX - drag.startX;
          const vw = window.innerWidth || 390;
          const commitByDist = Math.abs(dx) > vw * 0.22;
          const commitByVel = Math.abs(drag.vx) > 0.35 && Math.abs(dx) > 28;
          const commitDir: 1 | -1 | 0 =
            drag.dragging && (commitByDist || commitByVel) ? (dx < 0 ? 1 : -1) : 0;

          if (commitDir !== 0) {
            resumeProgressTracking();
            setSettingsOpen(false);
            setChromeVisible(false);
            if (commitDir === 1) void engineRef.current?.next();
            else void engineRef.current?.prev();
          }
          if (drag.dragging && (settingsRef.current.pageAnimation ?? 'flip') === 'flip') {
            pageFlipRef.current?.finishDrag(commitDir, dx, vw, drag.vx);
          }
        }}
        onTouchCancel={() => {
          dragSnapshotRef.current = null;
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
            <span>
              {loadStage === 'restoring'
                ? '正在从 Google Drive 取回电子书，请稍候…'
                : '正在打开电子书…'}
            </span>
          </div>
        )}
        {error && (
          <div
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 p-6 text-center"
            style={{ backgroundColor: theme.bg }}
          >
            <p className="text-sm font-medium text-rose-500">{error}</p>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setReloadNonce((n) => n + 1);
                }}
                className="pressable rounded-xl bg-[#A64B2A] px-4 py-2 text-xs font-medium text-white hover:bg-[#8F3E21]"
              >
                重试
              </button>
              <Link
                to="/"
                className="pressable rounded-xl bg-[#1C1917] px-4 py-2 text-xs font-medium text-white"
              >
                返回书架
              </Link>
            </div>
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

      {/* Whisper-Quiet Immersive Running Folio (top chapter + bottom progress & clock when chrome is hidden) */}
      {!chromeVisible && !loading && !error && (
        <>
          <div
            data-testid="reader-running-top"
            className="pointer-events-none fixed inset-x-0 top-0 z-20"
            style={{
              color: theme.muted,
              paddingTop: 'max(0.6rem, env(safe-area-inset-top))',
            }}
          >
            <div className="mx-auto flex max-w-[1160px] items-center justify-between px-6 text-[11px] tracking-[0.02em] opacity-55 sm:px-10">
              <span className="font-editorial max-w-[75%] truncate">
                {chapterLabel || bookTitle}
              </span>
              <span className="tabular-nums font-medium">{clockLabel}</span>
            </div>
          </div>
          <div
            data-testid="reader-running-bottom"
            className="pointer-events-none fixed inset-x-0 bottom-0 z-20"
            style={{
              color: theme.muted,
              paddingBottom: 'max(0.6rem, env(safe-area-inset-bottom))',
            }}
          >
            <div className="mx-auto flex max-w-[1160px] items-center justify-between px-6 text-[11px] tracking-[0.02em] opacity-55 sm:px-10">
              <span className="font-editorial max-w-[68%] truncate">{bookTitle}</span>
              <span className="tabular-nums font-medium">
                {bookFormat === 'pdf' && pdfPageCount > 0
                  ? `${pdfPage}/${pdfPageCount} · ${pctDisplay}%`
                  : `${pctDisplay}%`}
              </span>
            </div>
          </div>
        </>
      )}

      {/* Software Night Dimmer Veil (0-cost pointer-events-none dimming below hardware minimum) */}
      {(settings.brightness ?? 1) < 0.99 && (
        <div
          data-testid="reader-dimmer-veil"
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-45"
          style={{
            backgroundColor: `rgba(0, 0, 0, ${(1 - Math.max(0.4, Math.min(1, settings.brightness ?? 1))).toFixed(2)})`,
            transition: 'background-color 140ms ease',
          }}
        />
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
      <ReaderFooter
        chromeVisible={chromeVisible}
        theme={theme}
        progressPct={progressPct}
        onScrubStart={rememberReturnSpot}
        onScrubCommit={handleScrubCommit}
        onPrev={handlePrevPage}
        onNext={handleNextPage}
      />

      {/* Left Slide-Over Table of Contents Drawer */}
      {tocOpen && (
        <ReaderTocDrawer
          theme={theme}
          bookTitle={bookTitle}
          toc={toc}
          chapterHref={chapterHref}
          chapterLabel={chapterLabel}
          onSelect={handleTocSelect}
          onClose={closeToc}
        />
      )}

      {/* Right Slide-Over Book Notes Drawer */}
      {notesOpen && (
        <ReaderNotesDrawer
          theme={theme}
          notes={bookNotes}
          onJump={handleJumpToNote}
          onUpdateNote={handleUpdateNote}
          onDeleteNote={handleDeleteNote}
          onClose={closeNotes}
        />
      )}

      {/* Right Slide-Over In-Book Search Drawer */}
      {searchOpen && (
        <InBookSearchDrawer
          theme={theme}
          bookTitle={bookTitle}
          search={searchInBook}
          onSelect={handleSearchSelect}
          onClose={closeSearch}
        />
      )}

      {/* Pop-Up Footnote Card */}
      {footnote && (
        <FootnoteModal footnote={footnote} theme={theme} onClose={closeFootnote} />
      )}

      {/* Fullscreen Image Lightbox */}
      {imageLightbox && (
        <ImageLightbox
          src={imageLightbox.src}
          alt={imageLightbox.alt}
          onClose={closeLightbox}
        />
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
          className="toast-pill fixed left-1/2 z-30 flex w-max max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-2 rounded-full border py-2 pl-3.5 pr-2 text-xs shadow-xl backdrop-blur-md"
          style={{
            bottom: syncNotice ? '7.25rem' : '4rem',
            backgroundColor: theme.panelBg,
            color: theme.text,
            borderColor: theme.panelBorder,
          }}
        >
          <span className="truncate font-medium">已读完本书，标记为已读？</span>
          <button
            type="button"
            onClick={() => void handleMarkFinished()}
            disabled={markingFinished}
            className="pressable inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-60"
            style={{ backgroundColor: theme.isDark ? '#B85A36' : '#A64B2A' }}
          >
            {markingFinished ? '标记中…' : '标记已读'}
          </button>
          <button
            type="button"
            onClick={dismissFinishPrompt}
            aria-label="忽略已读完提示"
            className="pressable shrink-0 rounded-full p-1 opacity-70 hover:opacity-100"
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
