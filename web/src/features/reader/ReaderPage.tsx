import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { apiClient } from '../../api/client';
import { localDb } from '../../sync/db';
import { opfsCache } from '../../sync/opfs';
import type { SyncEngine } from '../../sync/engine';
import { ReadingSessionTracker } from '../../sync/timer';
import { EpubReaderAdapter } from '../../engine/epubAdapter';
import { PdfReaderAdapter } from '../../engine/pdfAdapter';
import type { Anchor, ReaderEngine, ReaderSelectionEvent } from '../../engine/types';
import { SelectionPopover } from './SelectionPopover';
import { SyncBanner } from './SyncBanner';
import { buildKeepaliveProgressPayload } from './keepalive';
import { v7 as uuidv7 } from 'uuid';

export function ReaderPage({
  syncEngine,
  runSync,
}: {
  syncEngine: SyncEngine;
  runSync: () => Promise<void>;
}) {
  const { bookId } = useParams<{ bookId: string }>();
  const mountRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<ReaderEngine | null>(null);
  const trackerRef = useRef<ReadingSessionTracker | null>(null);
  const progressTimerRef = useRef<number | null>(null);
  const latestAnchorRef = useRef<Anchor | null>(null);
  const latestPercentRef = useRef(0);
  const deviceIdRef = useRef<string>('');
  const annotationsRef = useRef<Array<{ id: string; anchor: Anchor; color: string; quote: string; prefix: string; suffix: string }>>([]);
  const [selection, setSelection] = useState<ReaderSelectionEvent | null>(null);
  const [syncNotice, setSyncNotice] = useState<{ message: string; anchor: Anchor } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      if (!bookId || !mountRef.current) return;
      setLoading(true);
      try {
        const userBook = await localDb.userBooks.get(bookId);
        if (!userBook) throw new Error('书籍不存在于本地书架');
        const format = userBook.format;

        let source: File | string | null = await opfsCache.get(bookId, format);
        if (!source) {
          const signed = await apiClient.request<{ url: string }>(`/api/books/${bookId}/file-url`);
          if (format === 'epub') {
            const res = await fetch(signed.url);
            if (!res.ok) throw new Error('下载电子书失败');
            const blob = await res.blob();
            await opfsCache.put(bookId, format, blob, false);
            source = new File([blob], `${bookId}.epub`, { type: 'application/epub+zip' });
          } else {
            source = signed.url;
          }
        }
        if (cancelled || !mountRef.current) return;

        const adapter: ReaderEngine =
          format === 'epub'
            ? new EpubReaderAdapter(mountRef.current)
            : new PdfReaderAdapter(mountRef.current);
        engineRef.current = adapter;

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

        adapter.onRelocate((anchor, percentage) => {
          latestAnchorRef.current = anchor;
          latestPercentRef.current = percentage;
          tracker.recordActivity(percentage);

          if (progressTimerRef.current !== null) {
            window.clearTimeout(progressTimerRef.current);
          }
          progressTimerRef.current = window.setTimeout(() => {
            if (!bookId) return;
            void syncEngine.enqueueProgress({
              book_id: bookId,
              progress_anchor_json: JSON.stringify(anchor),
              progress_percent: percentage,
              last_read_at: Date.now(),
            });
          }, 4000);
        });

        adapter.onSelect((ev) => setSelection(ev));

        let initialAnchor: Anchor | null = null;
        if (userBook.progress_anchor_json) {
          try {
            initialAnchor = JSON.parse(userBook.progress_anchor_json) as Anchor;
          } catch {
            initialAnchor = null;
          }
        }

        await adapter.open(source, initialAnchor);
        if (initialAnchor) {
          await adapter.goTo(initialAnchor);
        }

        // Load existing annotations for this book and render them
        const localAnnotations = (await localDb.annotations.where('book_id').equals(bookId).toArray())
          .filter((a) => !a.deleted_at)
          .map((a) => {
            let anchor: Anchor = { type: 'epub-cfi', cfi: '', percentage: 0 };
            try {
              anchor = JSON.parse(a.anchor_json) as Anchor;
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
            };
          });
        annotationsRef.current = localAnnotations;
        adapter.renderAnnotations(annotationsRef.current);

        setLoading(false);

        // Cross-device sync banner if last read on another device
        const all = await localDb.userBooks.get(bookId);
        if (all?.last_device_id && all.last_device_id !== deviceId && all.progress_percent > 0) {
          setSyncNotice({
            message: `上次在另一台设备读到 ${Math.round(all.progress_percent * 100)}%`,
            anchor: initialAnchor ?? { type: 'epub-cfi', cfi: '', percentage: all.progress_percent },
          });
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '加载阅读器失败');
          setLoading(false);
        }
      }
    }
    void boot();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === ' ') void engineRef.current?.next();
      if (e.key === 'ArrowLeft') void engineRef.current?.prev();
    };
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
      if (progressTimerRef.current !== null) window.clearTimeout(progressTimerRef.current);
      trackerRef.current?.flush(latestPercentRef.current);
      engineRef.current?.destroy();
      engineRef.current = null;
    };
  }, [bookId, syncEngine, runSync]);

  async function handleHighlight(color: string) {
    if (!bookId || !selection) return;
    const id = uuidv7();
    await syncEngine.enqueueAnnotation({
      id,
      book_id: bookId,
      anchor_type: selection.anchor.type,
      anchor_json: JSON.stringify(selection.anchor),
      quote_text: selection.quote,
      context_prefix: selection.prefix,
      context_suffix: selection.suffix,
      note_markdown: '',
      color,
      tags_json: '[]',
      updated_at: Date.now(),
      deleted_at: null,
    });
    const next = [
      ...annotationsRef.current,
      {
        id,
        anchor: selection.anchor,
        color,
        quote: selection.quote,
        prefix: selection.prefix,
        suffix: selection.suffix,
      },
    ];
    annotationsRef.current = next;
    engineRef.current?.renderAnnotations(next);
    setSelection(null);
    void runSync();
  }

  return (
    <div data-testid="reader-canvas" className="relative h-[calc(100vh-44px)] w-full bg-white">
      {loading && <div className="p-6 text-sm text-slate-500">正在加载电子书...</div>}
      {error && <div className="p-6 text-sm text-rose-600">{error}</div>}
      <div ref={mountRef} className="h-full w-full" />
      {selection && bookId && (
        <div className="absolute bottom-6 left-1/2 z-50 -translate-x-1/2">
          <SelectionPopover
            bookId={bookId}
            quote={selection.quote}
            anchor={selection.anchor}
            onHighlight={(c) => void handleHighlight(c)}
          />
        </div>
      )}
      {syncNotice && (
        <SyncBanner
          message={syncNotice.message}
          onJump={() => {
            void engineRef.current?.goTo(syncNotice.anchor);
            setSyncNotice(null);
          }}
          onDismiss={() => setSyncNotice(null)}
        />
      )}
    </div>
  );
}
