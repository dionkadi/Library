import 'foliate-js/view.js';
import type { View, FoliateLocation, FoliateTocItem } from 'foliate-js/view.js';
import { Overlayer } from 'foliate-js/overlayer.js';
import type {
  Anchor,
  AnnotationScreenRect,
  ReaderEngine,
  ReaderSettings,
  ReaderSelectionEvent,
  ReaderSwipeEvent,
  RelocateMeta,
  TocEntry,
} from './types';
import { findQuoteOffsets } from './cfiFallback';
import { themeHighlightColor } from './colors';
import { rangeFromTextOffsets } from './textRange';
import { convertXhtmlToHtml } from './xhtmlToHtml';
import {
  acquireIframeSrcdocBridge,
  registerIframeSrcdoc,
  unregisterIframeSrcdoc,
} from './iframeSrcdocBridge';

export interface EpubAnnotationInput {
  id: string;
  anchor: Anchor;
  color: string;
  quote: string;
  prefix: string;
  suffix: string;
}

interface DrawAnnotationDetail {
  draw: (func: typeof Overlayer.highlight, opts: { color: string }) => void;
  annotation: { color?: string; value?: string; id?: string };
  doc?: Document;
  range?: Range;
}

interface ShowAnnotationDetail {
  value?: string;
  index?: number;
  range?: Range;
}

function flattenToc(items: FoliateTocItem[] | undefined, depth = 0, out: TocEntry[] = []): TocEntry[] {
  if (!items) return out;
  for (const item of items) {
    const label = (item.label ?? '').trim();
    const href = item.href ?? '';
    if (label && href) {
      out.push({ label, href, depth });
    }
    if (item.subitems?.length) {
      flattenToc(item.subitems, depth + 1, out);
    }
  }
  return out;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

export class EpubReaderAdapter implements ReaderEngine {
  private view: View | null = null;
  private toc: TocEntry[] = [];
  private annotations: EpubAnnotationInput[] = [];
  private previousAnnotations: EpubAnnotationInput[] = [];
  private annotationsLoaded = false;
  private pendingFallbackRanges: Array<{ sectionIndex: number; id: string; range: Range; color: string }> = [];
  private currentSectionIndex = 0;
  private currentDocs = new Map<number, Document>();
  private attachedDocs = new Map<Document, () => void>();
  private settings: ReaderSettings | null = null;
  private lastTurnDirection: 1 | -1 | 0 = 0;
  private activePageAnim: Animation | null = null;
  private releaseSrcdocBridge: (() => void) | null = null;
  private boundSrcdocUrls = new Set<string>();
  private relocateCb: ((anchor: Anchor, percentage: number, meta?: RelocateMeta) => void) | null = null;
  private selectCb: ((ev: ReaderSelectionEvent) => void) | null = null;
  private annotationClickCb: ((id: string, rect: AnnotationScreenRect) => void) | null = null;
  private userInteractionCb: (() => void) | null = null;
  private annotationIdByKey = new Map<string, string>();
  private annotationElements = new Map<string, SVGElement>();
  private pulseTargetId: string | null = null;
  private pulseTimer: number | null = null;
  private pulseAnimations: Animation[] = [];
  private suppressAnnotationTapUntil = 0;
  private pendingTapTimers = new Set<number>();
  private tapCb: ((zone: 'left' | 'center' | 'right') => void) | null = null;
  private keyDownCb: ((ev: KeyboardEvent) => void) | null = null;
  private swipeCb: ((ev: ReaderSwipeEvent) => void) | null = null;
  private wheelTurnCb: ((dir: 1 | -1) => void) | null = null;
  private lastWheelTurnAt = 0;

  constructor(private readonly mountTo: HTMLElement) {}

  async open(source: File | string, initialAnchor?: Anchor | null): Promise<void> {
    this.releaseSrcdocBridge?.();
    this.releaseSrcdocBridge = acquireIframeSrcdocBridge();
    this.annotationIdByKey.clear();
    this.annotationElements.clear();
    this.cancelPulse();
    this.cancelPendingTaps();

    const view = document.createElement('foliate-view') as View;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    this.mountTo.replaceChildren(view);
    this.view = view;

    view.addEventListener('load', (ev: Event) => {
      const detail = (ev as CustomEvent<{ doc: Document; index: number }>).detail;
      if (!detail) return;
      const changedSection = detail.index !== this.currentSectionIndex;
      this.currentSectionIndex = detail.index;
      this.currentDocs.set(detail.index, detail.doc);
      this.attachDocListeners(detail.doc);

      // Block scripts in EPUB documents as a second line of defense beside CSP
      try {
        const { doc } = detail;
        for (const el of Array.from(doc.querySelectorAll('script'))) {
          el.remove();
        }
      } catch {
        // best-effort script stripping
      }

      // Smooth cross-chapter transition (paginator animates intra-chapter slides,
      // while chapter swaps replace the iframe so a gentle WAAPI glide keeps motion cohesive)
      if (changedSection && this.lastTurnDirection !== 0) {
        this.playPageTransition(this.lastTurnDirection);
        this.lastTurnDirection = 0;
      }

      // Re-apply theme styles & overlays now that this document is loaded
      if (this.settings) {
        this.applySettings(this.settings);
      }
      window.setTimeout(() => {
        this.applyAnnotationsToIndex(detail.index);
      }, 0);
    });

    view.addEventListener('relocate', (ev: Event) => {
      const detail = (ev as CustomEvent<FoliateLocation>).detail;
      if (!detail) return;
      if (typeof detail.section?.current === 'number') {
        this.currentSectionIndex = detail.section.current;
      }
      if (!this.relocateCb) return;
      const fraction = detail.fraction ?? 0;
      const rendererAny = view.renderer as unknown as { columnCount?: number } | undefined;
      const meta: RelocateMeta = {
        chapterLabel: detail.tocItem?.label?.trim() || undefined,
        chapterHref: detail.tocItem?.href || undefined,
        columnCount: rendererAny?.columnCount,
      };
      this.relocateCb(
        { type: 'epub-cfi', cfi: detail.cfi ?? '', percentage: fraction },
        fraction,
        meta,
      );
    });

    view.addEventListener('create-overlay', (ev: Event) => {
      const detail = (ev as CustomEvent<{ index: number }>).detail;
      if (!detail) return;
      const { index } = detail;
      window.setTimeout(() => {
        this.applyAnnotationsToIndex(index);
      }, 0);
    });

    view.addEventListener('draw-annotation', (ev: Event) => {
      const detail = (ev as CustomEvent<DrawAnnotationDetail>).detail;
      if (!detail) return;
      const color = themeHighlightColor(detail.annotation?.color ?? 'yellow');
      const annotationId =
        detail.annotation?.id ??
        (detail.annotation?.value ? this.annotationIdByKey.get(detail.annotation.value) : undefined);
      detail.draw(
        (rects, opts) => {
          const element = Overlayer.highlight(rects, opts);
          if (annotationId) {
            // Keep the map pointing at the latest element even after foliate
            // overlayer.redraw() calls this draw wrapper again.
            this.annotationElements.set(annotationId, element);
            if (this.pulseTargetId === annotationId) {
              this.animatePulse(element);
            }
          }
          return element;
        },
        { color },
      );
    });

    view.addEventListener('show-annotation', (ev: Event) => {
      const detail = (ev as CustomEvent<ShowAnnotationDetail>).detail;
      if (!detail?.value) return;
      this.cancelPendingTaps();
      // A drag-selection that ends on a highlight still fires click/show-annotation.
      // Keep the selection flow intact instead of opening the edit popover.
      const selectionDoc =
        detail.range?.startContainer?.ownerDocument ??
        (detail.index !== undefined ? this.currentDocs.get(detail.index) : undefined);
      const sel = selectionDoc?.getSelection() ?? window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
      if (!this.annotationClickCb) return;
      const annotationId =
        this.annotationIdByKey.get(detail.value) ??
        (this.annotations.some((a) => a.id === detail.value) ? detail.value : null);
      if (!annotationId) return;
      this.suppressAnnotationTapUntil = Date.now() + 300;
      this.annotationClickCb(annotationId, this.annotationRect(detail.range, detail.index));
    });

    this.annotationsLoaded = false;

    await view.open(source);

    // Guard upstream foliate-paginator `render()` against firing from ResizeObserver
    // during the 1-frame window while `iframe.srcdoc` is parsing and `doc.documentElement`
    // is momentarily null (which otherwise throws getComputedStyle(null) in #replaceBackground).
    const rendererGuard = view.renderer as unknown as {
      render?: () => void;
      getContents?: () => Array<{ doc?: Document | null }>;
    } | undefined;
    if (rendererGuard?.render) {
      const origRender = rendererGuard.render.bind(rendererGuard);
      rendererGuard.render = () => {
        const doc = rendererGuard.getContents?.()[0]?.doc;
        if (doc && (!doc.documentElement || !doc.defaultView)) return;
        origRender();
      };
    }

    // Eliminate `iframe.src = "blob:..."` frame navigations completely so mobile browsers
    // (iOS Safari, WKWebView, Quark, UC, WeChat) never pop up `.xhtml` / `.html` downloads:
    // 1. Transform chapter XHTML/HTML strings into clean standards-mode HTML5 via `transformTarget`.
    // 2. Capture the chapter HTML by section href and register it with `iframeSrcdocBridge`
    //    when `section.load()` resolves its blob URL, so foliate's `iframe.src = url` writes
    //    directly to `iframe.srcdoc` instead of navigating to a blob URL.
    const chapterHtmlByHref = new Map<string, Promise<string>>();
    const bookAny = view.book as unknown as {
      transformTarget?: EventTarget;
      sections?: Array<{
        id: string;
        load: () => Promise<string>;
        unload?: () => void;
      }>;
    } | undefined;

    bookAny?.transformTarget?.addEventListener('data', (ev: Event) => {
      const detail = (ev as CustomEvent<{ data: unknown; type: unknown; name?: string }>).detail;
      if (!detail) return;
      const mime = typeof detail.type === 'string' ? detail.type.toLowerCase() : '';
      const isXhtml = mime === 'application/xhtml+xml' || mime.startsWith('application/xhtml+xml;');
      const isHtml = mime === 'text/html' || mime.startsWith('text/html;');
      if (!isXhtml && !isHtml) return;

      const htmlPromise = Promise.resolve(detail.data).then(async (raw) => {
        const text = typeof raw === 'string' ? raw : raw instanceof Blob ? await raw.text() : '';
        if (!text) return '';
        return isXhtml ? convertXhtmlToHtml(text) : text.replace(/<script[\s\S]*?<\/script>/gi, '');
      });

      if (detail.name) {
        chapterHtmlByHref.set(detail.name, htmlPromise);
      }
      detail.type = 'text/html; charset=utf-8';
      detail.data = htmlPromise;
    });

    if (bookAny?.sections) {
      for (const section of bookAny.sections) {
        const origLoad = section.load.bind(section);
        const origUnload = section.unload?.bind(section);
        let boundUrl: string | null = null;

        section.load = async () => {
          const url = await origLoad();
          if (typeof url === 'string' && url.startsWith('blob:')) {
            const htmlPromise = chapterHtmlByHref.get(section.id);
            if (htmlPromise) {
              const html = await htmlPromise;
              if (html) {
                registerIframeSrcdoc(url, html);
                this.boundSrcdocUrls.add(url);
                boundUrl = url;
              }
            }
          }
          return url;
        };

        if (origUnload) {
          section.unload = () => {
            if (boundUrl) {
              unregisterIframeSrcdoc(boundUrl);
              this.boundSrcdocUrls.delete(boundUrl);
              boundUrl = null;
            }
            origUnload();
          };
        }
      }
    }

    this.toc = flattenToc(view.book?.toc);
    if (this.settings) {
      this.applySettings(this.settings);
    }

    let lastLocation: string | Record<string, unknown> | undefined;
    if (initialAnchor?.type === 'epub-cfi') {
      if (initialAnchor.cfi) {
        try {
          const resolved = view.resolveCFI(initialAnchor.cfi);
          if (resolved && resolved.index >= 0) {
            lastLocation = initialAnchor.cfi;
          }
        } catch {
          // invalid CFI; fall back to percentage below
        }
      }
      if (!lastLocation && initialAnchor.percentage > 0) {
        lastLocation = { fraction: initialAnchor.percentage };
      }
    }

    await view.init({
      lastLocation,
      showTextStart: lastLocation === undefined,
    });
  }

  getToc(): TocEntry[] {
    return this.toc;
  }

  async goToHref(href: string): Promise<void> {
    if (!this.view || !href) return;
    this.lastTurnDirection = 0;
    await this.view.goTo(href);
  }

  async goToFraction(fraction: number): Promise<void> {
    if (!this.view) return;
    this.lastTurnDirection = 0;
    await this.view.goToFraction(Math.max(0, Math.min(1, fraction)));
  }

  clearSelection(): void {
    for (const doc of this.currentDocs.values()) {
      try {
        doc.getSelection()?.removeAllRanges();
      } catch {
        // ignore detached documents
      }
    }
  }

  private playPageTransition(dir: 1 | -1) {
    const mode = this.settings?.pageAnimation ?? 'flip';
    if (mode === 'none' || mode === 'flip' || prefersReducedMotion()) return;
    if (!this.mountTo || typeof this.mountTo.animate !== 'function') return;

    this.activePageAnim?.cancel();
    if (mode === 'fade') {
      this.activePageAnim = this.mountTo.animate(
        [
          { opacity: 0.45, transform: `translateX(${dir * 10}px)` },
          { opacity: 1, transform: 'translateX(0)' },
        ],
        {
          duration: 190,
          easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
        },
      );
    } else {
      this.activePageAnim = this.mountTo.animate(
        [
          { opacity: 0.65, transform: `translateX(${dir * 22}px)` },
          { opacity: 1, transform: 'translateX(0)' },
        ],
        {
          duration: 240,
          easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
        },
      );
    }
  }

  private attachDocListeners(doc: Document) {
    if (this.attachedDocs.has(doc)) return;
    let pointerDownPos: { x: number; y: number } | null = null;
    let suppressClickUntil = 0;
    let touchState: {
      startX: number;
      startY: number;
      lastX: number;
      lastT: number;
      vx: number;
      locked: boolean;
    } | null = null;

    const handleSelection = () => {
      window.setTimeout(() => this.emitSelection(doc), 0);
    };

    const handlePointerDown = (e: PointerEvent) => {
      this.userInteractionCb?.();
      if (e.button !== 0) return;
      pointerDownPos = { x: e.clientX, y: e.clientY };
    };

    const handleClick = (e: MouseEvent) => {
      if (!this.tapCb) return;
      if (Date.now() < suppressClickUntil) return;
      if (Date.now() < this.suppressAnnotationTapUntil) return;
      const target = e.target as Element | null;
      if (target?.closest('a, button, input, summary, details, video, audio')) {
        this.cancelPendingTaps();
        return;
      }

      const sel = doc.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        this.cancelPendingTaps();
        return;
      }
      if (pointerDownPos) {
        const dx = Math.abs(e.clientX - pointerDownPos.x);
        const dy = Math.abs(e.clientY - pointerDownPos.y);
        if (dx > 8 || dy > 8) return;
      }

      const frameRect = (doc.defaultView?.frameElement as HTMLElement | null)?.getBoundingClientRect();
      const viewportX = e.clientX + (frameRect?.left ?? 0);
      const ratio = window.innerWidth > 0 ? viewportX / window.innerWidth : 0.5;
      const zone: 'left' | 'center' | 'right' =
        ratio < 0.26 ? 'left' : ratio > 0.74 ? 'right' : 'center';

      // Defer tap dispatch so foliate's document click listener (which may run
      // before or after ours depending on section load timing) can emit
      // `show-annotation` and cancel the pending tap first. Selection/deferred
      // timer checks keep drag-selections safe too.
      const timer = window.setTimeout(() => {
        this.pendingTapTimers.delete(timer);
        if (!this.tapCb) return;
        if (Date.now() < this.suppressAnnotationTapUntil) return;
        const currentSel = doc.getSelection();
        if (currentSel && !currentSel.isCollapsed && currentSel.toString().trim().length > 0) return;
        this.tapCb(zone);
      }, 0);
      this.pendingTapTimers.add(timer);
    };

    // Forward keyboard shortcuts when focus is inside the EPUB iframe
    const handleKeyDown = (e: KeyboardEvent) => {
      this.userInteractionCb?.();
      this.keyDownCb?.(e);
    };

    // Smooth finger-coupled horizontal swipe inside EPUB iframe (capture phase so
    // foliate-paginator's un-animated drag does not fight our paper-peel curl in flip mode)
    const handleTouchStart = (e: TouchEvent) => {
      this.userInteractionCb?.();
      if (this.settings?.flow === 'scrolled' || !this.swipeCb) return;
      if (e.touches.length !== 1) {
        touchState = null;
        return;
      }
      if ((window.visualViewport?.scale ?? 1) > 1.05) {
        touchState = null;
        return;
      }
      const sel = doc.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        touchState = null;
        return;
      }
      const t = e.touches[0];
      const now = e.timeStamp || Date.now();
      touchState = {
        startX: t.screenX,
        startY: t.screenY,
        lastX: t.screenX,
        lastT: now,
        vx: 0,
        locked: false,
      };
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (!touchState || !this.swipeCb || this.settings?.flow === 'scrolled') return;
      if (e.touches.length !== 1 || (window.visualViewport?.scale ?? 1) > 1.05) {
        if (touchState.locked) {
          this.swipeCb({ phase: 'cancel', dx: 0, vx: 0, viewportWidth: window.innerWidth || 390 });
        }
        touchState = null;
        return;
      }
      const anim = this.settings?.pageAnimation ?? 'flip';
      if (anim === 'slide') return; // let foliate-paginator handle native slide drag

      const t = e.touches[0];
      const dx = t.screenX - touchState.startX;
      const dy = t.screenY - touchState.startY;
      const now = e.timeStamp || Date.now();
      const dt = Math.max(1, now - touchState.lastT);
      touchState.vx = (t.screenX - touchState.lastX) / dt;
      touchState.lastX = t.screenX;
      touchState.lastT = now;

      if (!touchState.locked) {
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.25) {
          touchState.locked = true;
        } else if (Math.abs(dy) > 14) {
          touchState = null;
          return;
        }
      }

      if (touchState.locked) {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.swipeCb({
          phase: 'move',
          dx,
          vx: touchState.vx,
          viewportWidth: window.innerWidth || 390,
        });
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      const state = touchState;
      touchState = null;
      if (!state || !state.locked || !this.swipeCb) return;
      const anim = this.settings?.pageAnimation ?? 'flip';
      if (anim === 'slide') return;

      e.stopImmediatePropagation();
      suppressClickUntil = Date.now() + 350;

      const t = e.changedTouches[0];
      const dx = (t?.screenX ?? state.lastX) - state.startX;
      const vw = window.innerWidth || 390;
      const commitByDist = Math.abs(dx) > vw * 0.18;
      const commitByVel = Math.abs(state.vx) > 0.32 && Math.abs(dx) > 24;
      const commitDir: 1 | -1 | 0 = commitByDist || commitByVel ? (dx < 0 ? 1 : -1) : 0;

      this.swipeCb({
        phase: 'end',
        dx,
        vx: state.vx,
        viewportWidth: vw,
        commitDir,
      });
    };

    const handleTouchCancel = () => {
      if (touchState?.locked) {
        this.swipeCb?.({ phase: 'cancel', dx: 0, vx: 0, viewportWidth: window.innerWidth || 390 });
      }
      touchState = null;
    };

    const handleWheel = (e: WheelEvent) => {
      this.userInteractionCb?.();
      if (this.settings?.flow === 'scrolled' || !this.wheelTurnCb) return;
      if (e.ctrlKey || e.metaKey) return; // allow pinch-zoom
      const absX = Math.abs(e.deltaX);
      const absY = Math.abs(e.deltaY);
      const primary = absX > absY ? e.deltaX : e.deltaY;
      if (Math.abs(primary) < 28) return;
      e.preventDefault();
      const now = Date.now();
      if (now - this.lastWheelTurnAt < 420) return;
      this.lastWheelTurnAt = now;
      this.wheelTurnCb(primary > 0 ? 1 : -1);
    };

    doc.addEventListener('pointerdown', handlePointerDown);
    doc.addEventListener('click', handleClick);
    doc.addEventListener('keydown', handleKeyDown);
    doc.addEventListener('mouseup', handleSelection);
    doc.addEventListener('touchend', handleSelection);
    doc.addEventListener('keyup', handleSelection);
    doc.addEventListener('touchstart', handleTouchStart, { capture: true, passive: true });
    doc.addEventListener('touchmove', handleTouchMove, { capture: true, passive: false });
    doc.addEventListener('touchend', handleTouchEnd, { capture: true });
    doc.addEventListener('touchcancel', handleTouchCancel, { capture: true });
    doc.addEventListener('wheel', handleWheel, { passive: false });

    this.attachedDocs.set(doc, () => {
      doc.removeEventListener('pointerdown', handlePointerDown);
      doc.removeEventListener('click', handleClick);
      doc.removeEventListener('keydown', handleKeyDown);
      doc.removeEventListener('mouseup', handleSelection);
      doc.removeEventListener('touchend', handleSelection);
      doc.removeEventListener('keyup', handleSelection);
      doc.removeEventListener('touchstart', handleTouchStart, true);
      doc.removeEventListener('touchmove', handleTouchMove, true);
      doc.removeEventListener('touchend', handleTouchEnd, true);
      doc.removeEventListener('touchcancel', handleTouchCancel, true);
      doc.removeEventListener('wheel', handleWheel);
      this.cancelPendingTaps();
    });
  }

  private emitSelection(doc: Document) {
    if (!this.selectCb || !this.view) return;
    const sel = doc.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed) return;
    const quote = range.toString().replace(/\s+/g, ' ').trim();
    if (!quote) return;

    const body = doc.body;
    if (!body) return;
    let prefix = '';
    let suffix = '';
    try {
      const pre = doc.createRange();
      pre.selectNodeContents(body);
      pre.setEnd(range.startContainer, range.startOffset);
      prefix = pre.toString().slice(-40);

      const post = doc.createRange();
      post.selectNodeContents(body);
      post.setStart(range.endContainer, range.endOffset);
      suffix = post.toString().slice(0, 40);
    } catch {
      // context extraction is best-effort
    }

    let cfi = '';
    try {
      cfi = this.view.getCFI(this.currentSectionIndex, range);
    } catch {
      cfi = '';
    }
    const fraction = this.view.lastLocation?.fraction ?? 0;
    const rect = range.getBoundingClientRect();
    const frameRect = (doc.defaultView?.frameElement as HTMLElement | null)?.getBoundingClientRect();
    this.selectCb({
      quote,
      prefix,
      suffix,
      anchor: { type: 'epub-cfi', cfi, percentage: fraction },
      screenRect: {
        x: rect.left + (frameRect?.left ?? 0),
        y: rect.top + (frameRect?.top ?? 0),
        width: rect.width,
        height: rect.height,
      },
    });
  }

  async goTo(anchor: Anchor): Promise<void> {
    if (anchor.type !== 'epub-cfi' || !this.view) return;
    this.lastTurnDirection = 0;
    if (anchor.cfi) {
      try {
        const resolved = this.view.resolveCFI(anchor.cfi);
        if (resolved && resolved.index >= 0) {
          await this.view.goTo(anchor.cfi);
          return;
        }
      } catch {
        // fall through to fraction navigation
      }
    }
    await this.view.goToFraction(anchor.percentage);
  }

  async next(): Promise<void> {
    if (!this.view) return;
    const mode = this.settings?.pageAnimation ?? 'flip';
    this.lastTurnDirection = 1;
    await this.view.next();
    if (mode === 'fade') {
      this.playPageTransition(1);
    }
  }

  async prev(): Promise<void> {
    if (!this.view) return;
    const mode = this.settings?.pageAnimation ?? 'flip';
    this.lastTurnDirection = -1;
    await this.view.prev();
    if (mode === 'fade') {
      this.playPageTransition(-1);
    }
  }

  applySettings(settings: ReaderSettings): void {
    this.settings = settings;
    const renderer = this.view?.renderer;
    if (!renderer) return;

    const theme = {
      light: { bg: '#ffffff', fg: '#1c1917', link: '#a64b2a', imgFilter: 'none' },
      sepia: { bg: '#f5ecd9', fg: '#3b2f2f', link: '#9a4122', imgFilter: 'sepia(8%)' },
      dark: { bg: '#1b1f27', fg: '#e2e6ed', link: '#e29578', imgFilter: 'brightness(0.88)' },
      oled: { bg: '#000000', fg: '#e5e7eb', link: '#e29578', imgFilter: 'brightness(0.85)' },
    }[settings.theme];

    const setAttrIfChanged = (name: string, value: string) => {
      if (renderer.getAttribute(name) !== value) {
        renderer.setAttribute(name, value);
      }
    };

    const animMode = settings.pageAnimation ?? 'flip';
    if (animMode === 'slide' && !prefersReducedMotion()) {
      if (!renderer.hasAttribute('animated')) renderer.setAttribute('animated', '');
    } else if (renderer.hasAttribute('animated')) {
      renderer.removeAttribute('animated');
    }

    const isNarrowMobile = typeof window !== 'undefined' && window.innerWidth < 640;
    const colSetting = isNarrowMobile ? 1 : (settings.columns ?? 'auto');
    const maxCols = colSetting === 1 ? '1' : '2';
    const widthPx =
      colSetting === 1
        ? settings.pageWidth === 'narrow'
          ? '580px'
          : settings.pageWidth === 'wide'
            ? '820px'
            : '700px'
        : settings.pageWidth === 'narrow'
          ? '520px'
          : settings.pageWidth === 'wide'
            ? '720px'
            : '620px';

    const fontFamilyCss =
      settings.fontFamily === 'serif'
        ? 'font-family: "Iowan Old Style", "New York", "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", Georgia, serif !important;'
        : settings.fontFamily === 'sans'
          ? 'font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", sans-serif !important;'
          : '';

    setAttrIfChanged('flow', settings.flow);
    setAttrIfChanged('max-column-count', maxCols);
    setAttrIfChanged('max-inline-size', widthPx);
    setAttrIfChanged('max-block-size', '920px');
    setAttrIfChanged('gap', isNarrowMobile ? '4%' : colSetting === 1 ? '6%' : '8%');
    // Generous vertical margin (68px desktop / 56px mobile) prevents line clipping under floating bars
    setAttrIfChanged(
      'margin',
      settings.flow === 'scrolled' ? '72px' : isNarrowMobile ? '56px' : '68px',
    );

    // Setting `--theme-bg-color` on `:root` tells foliate-paginator's `#replaceBackground`
    // to paint the full-bleed viewport gutter in `theme.bg`, eliminating white sidebars.
    renderer.setStyles?.(
      `:root, html {
         --theme-bg-color: ${theme.bg};
         font-size: ${settings.fontSize}px !important;
         line-height: ${settings.lineHeight} !important;
         background: ${theme.bg} !important;
         color: ${theme.fg} !important;
         -webkit-font-smoothing: antialiased;
         text-rendering: optimizeLegibility;
         ${fontFamilyCss}
       }
       body {
         background: transparent !important;
         color: ${theme.fg} !important;
         letter-spacing: 0.012em;
         ${fontFamilyCss}
       }
       p {
         line-height: ${settings.lineHeight} !important;
         text-align: justify;
         hanging-punctuation: first allow-end;
       }
       h1, h2, h3, h4 {
         line-height: 1.35 !important;
         letter-spacing: -0.01em;
       }
       a:link, a:visited {
         color: ${theme.link} !important;
         text-decoration-thickness: 1px;
         text-underline-offset: 2px;
       }
       img, svg {
         max-width: 100% !important;
         height: auto !important;
         filter: ${theme.imgFilter};
       }
       ::selection {
         background: rgba(166, 75, 42, 0.24);
       }`,
    );
  }

  private applyAnnotationsToIndex(index: number) {
    const view = this.view;
    if (!view || !this.annotationsLoaded) return;
    const doc = this.currentDocs.get(index);
    for (const anno of this.annotations) {
      if (anno.anchor.type !== 'epub-cfi') continue;
      const cfi = anno.anchor.cfi;
      let resolvedOtherIndex = false;
      if (cfi) {
        try {
          const resolved = view.resolveCFI(cfi);
          if (resolved.index === index) {
            this.annotationIdByKey.set(cfi, anno.id);
            this.annotationIdByKey.set(anno.id, anno.id);
            void view.addAnnotation({ value: cfi, color: anno.color, id: anno.id });
            continue;
          }
          resolvedOtherIndex = true;
        } catch {
          // CFI invalid; fall back to quote search below
        }
      }
      if (!resolvedOtherIndex && doc) {
        this.addFallbackOverlay(index, doc, anno);
      }
    }
    this.applyPendingFallback(index);
  }

  private addFallbackOverlay(index: number, doc: Document, anno: EpubAnnotationInput) {
    if (!this.view || !anno.quote) return;
    const text = doc.body?.textContent ?? '';
    const hit = findQuoteOffsets(text, anno.quote, anno.prefix, anno.suffix);
    if (!hit) return;
    const range = rangeFromTextOffsets(doc, hit.start, hit.end);
    if (!range) return;
    this.pendingFallbackRanges = this.pendingFallbackRanges.filter((p) => p.id !== anno.id);
    this.pendingFallbackRanges.push({
      sectionIndex: index,
      id: anno.id,
      range,
      color: themeHighlightColor(anno.color),
    });
    this.applyPendingFallback(index);
  }

  private applyPendingFallback(index: number) {
    const overlayer = this.view?.renderer
      .getContents()
      .find((c) => c.index === index && c.overlayer)?.overlayer;
    if (!overlayer) return;
    for (const pending of this.pendingFallbackRanges) {
      if (pending.sectionIndex !== index) continue;
      try {
        overlayer.add(
          pending.id,
          pending.range,
          (rects, opts) => {
            const element = Overlayer.highlight(rects, opts);
            // Updated on every Overlayer.redraw() call as well as initial add.
            this.annotationElements.set(pending.id, element);
            if (this.pulseTargetId === pending.id) {
              this.animatePulse(element);
            }
            return element;
          },
          { color: pending.color },
        );
        this.annotationIdByKey.set(pending.id, pending.id);
      } catch {
        // document may have been replaced
      }
    }
  }

  private annotationRect(range: Range | undefined, index: number | undefined): AnnotationScreenRect {
    let rect: DOMRect | null = null;
    if (range) {
      try {
        const box = range.getBoundingClientRect();
        if (box.width > 0 || box.height > 0) rect = box;
      } catch {
        // detached range
      }
    }
    const doc = range?.startContainer?.ownerDocument ?? (index !== undefined ? this.currentDocs.get(index) : undefined);
    const frameRect = (doc?.defaultView?.frameElement as HTMLElement | null)?.getBoundingClientRect();
    if (rect) {
      return {
        x: rect.left + (frameRect?.left ?? 0),
        y: rect.top + (frameRect?.top ?? 0),
        width: rect.width,
        height: rect.height,
      };
    }
    if (frameRect) {
      return {
        x: frameRect.left + frameRect.width / 2,
        y: frameRect.top + frameRect.height / 2,
        width: 0,
        height: 0,
      };
    }
    const mountRect = this.mountTo.getBoundingClientRect();
    return {
      x: mountRect.left + mountRect.width / 2,
      y: mountRect.top + mountRect.height / 2,
      width: 0,
      height: 0,
    };
  }

  private animatePulse(element: SVGElement) {
    if (prefersReducedMotion()) return;
    if (typeof element.animate !== 'function') return;
    try {
      const anim = element.animate(
        [
          { opacity: 1 },
          { opacity: 0.2 },
          { opacity: 1 },
          { opacity: 0.2 },
          { opacity: 1 },
        ],
        { duration: 1200, easing: 'ease-in-out' },
      );
      this.pulseAnimations.push(anim);
      anim.onfinish = () => {
        this.pulseAnimations = this.pulseAnimations.filter((a) => a !== anim);
      };
    } catch {
      // WAAPI unavailable
    }
  }

  private cancelPulse() {
    for (const anim of this.pulseAnimations) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    this.pulseAnimations = [];
    if (this.pulseTimer !== null) {
      window.clearTimeout(this.pulseTimer);
      this.pulseTimer = null;
    }
    this.pulseTargetId = null;
  }

  private cancelPendingTaps() {
    for (const timer of this.pendingTapTimers) {
      window.clearTimeout(timer);
    }
    this.pendingTapTimers.clear();
  }

  renderAnnotations(annotations: EpubAnnotationInput[]): void {
    this.annotationsLoaded = true;
    this.cancelPulse();
    this.annotationIdByKey.clear();
    this.annotationElements.clear();
    const contents = this.view?.renderer.getContents() ?? [];
    for (const content of contents) {
      for (const prev of this.previousAnnotations) {
        if (prev.anchor.type === 'epub-cfi' && prev.anchor.cfi) {
          content.overlayer?.remove(prev.anchor.cfi);
        }
        content.overlayer?.remove(prev.id);
      }
    }
    this.previousAnnotations = annotations.map((a) => ({ ...a }));
    this.annotations = annotations;
    this.pendingFallbackRanges = [];
    for (const content of contents) {
      this.applyAnnotationsToIndex(content.index);
    }
  }

  onRelocate(cb: (anchor: Anchor, percentage: number, meta?: RelocateMeta) => void): void {
    this.relocateCb = cb;
  }

  onSelect(cb: (ev: ReaderSelectionEvent) => void): void {
    this.selectCb = cb;
  }

  onAnnotationClick(cb: (id: string, rect: AnnotationScreenRect) => void): void {
    this.annotationClickCb = cb;
  }

  onUserInteraction(cb: () => void): void {
    this.userInteractionCb = cb;
  }

  pulseAnnotation(id: string): void {
    this.cancelPulse();
    this.pulseTargetId = id;
    const existing = this.annotationElements.get(id);
    if (existing) {
      this.animatePulse(existing);
    }
    this.pulseTimer = window.setTimeout(() => {
      this.pulseTimer = null;
      if (this.pulseTargetId === id) this.pulseTargetId = null;
    }, 2400);
  }

  clearAnnotationPulse(): void {
    this.cancelPulse();
  }

  onTap(cb: (zone: 'left' | 'center' | 'right') => void): void {
    this.tapCb = cb;
  }

  onKeyDown(cb: (ev: KeyboardEvent) => void): void {
    this.keyDownCb = cb;
  }

  onSwipe(cb: (ev: ReaderSwipeEvent) => void): void {
    this.swipeCb = cb;
  }

  onWheelTurn(cb: (dir: 1 | -1) => void): void {
    this.wheelTurnCb = cb;
  }

  destroy(): void {
    this.activePageAnim?.cancel();
    this.cancelPulse();
    this.cancelPendingTaps();
    this.annotationIdByKey.clear();
    this.annotationElements.clear();
    for (const cleanup of this.attachedDocs.values()) cleanup();
    this.attachedDocs.clear();
    this.currentDocs.clear();
    this.view?.close();
    this.view?.remove();
    this.view = null;
    for (const url of this.boundSrcdocUrls) {
      unregisterIframeSrcdoc(url);
    }
    this.boundSrcdocUrls.clear();
    this.releaseSrcdocBridge?.();
    this.releaseSrcdocBridge = null;
    this.relocateCb = null;
    this.selectCb = null;
    this.annotationClickCb = null;
    this.userInteractionCb = null;
    this.tapCb = null;
    this.keyDownCb = null;
    this.swipeCb = null;
    this.wheelTurnCb = null;
  }
}
