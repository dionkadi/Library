import 'foliate-js/view.js';
import type { View, FoliateLocation, FoliateTocItem } from 'foliate-js/view.js';
import { Overlayer } from 'foliate-js/overlayer.js';
import type {
  Anchor,
  ReaderEngine,
  ReaderSettings,
  ReaderSelectionEvent,
  RelocateMeta,
  TocEntry,
} from './types';
import { findQuoteOffsets } from './cfiFallback';
import { themeHighlightColor } from './colors';
import { rangeFromTextOffsets } from './textRange';
import { convertXhtmlToHtml } from './xhtmlToHtml';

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
  annotation: { color?: string; value?: string };
  doc?: Document;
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
  private relocateCb: ((anchor: Anchor, percentage: number, meta?: RelocateMeta) => void) | null = null;
  private selectCb: ((ev: ReaderSelectionEvent) => void) | null = null;
  private tapCb: ((zone: 'left' | 'center' | 'right') => void) | null = null;

  constructor(private readonly mountTo: HTMLElement) {}

  async open(source: File | string, initialAnchor?: Anchor | null): Promise<void> {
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
      detail.draw(Overlayer.highlight, { color });
    });

    this.annotationsLoaded = false;

    await view.open(source);

    // Rewrite `application/xhtml+xml` chapter blobs to `text/html; charset=utf-8` before
    // foliate-js creates blob URLs. Mobile browsers (iOS Safari / WKWebView / Quark / UC)
    // often refuse to render `application/xhtml+xml` blob URLs inside sandboxed iframes
    // and instead pop up a `.xhtml` file download dialog.
    const bookWithTransform = view.book as unknown as { transformTarget?: EventTarget } | undefined;
    bookWithTransform?.transformTarget?.addEventListener('data', (ev: Event) => {
      const detail = (ev as CustomEvent<{ data: unknown; type: unknown; name?: string }>).detail;
      if (!detail) return;
      const mime = typeof detail.type === 'string' ? detail.type.toLowerCase() : '';
      if (mime === 'application/xhtml+xml' || mime.startsWith('application/xhtml+xml;')) {
        detail.type = 'text/html; charset=utf-8';
        detail.data = Promise.resolve(detail.data).then(async (raw) => {
          if (typeof raw === 'string') return convertXhtmlToHtml(raw);
          if (raw instanceof Blob) return convertXhtmlToHtml(await raw.text());
          return raw;
        });
      }
    });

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

    const handleSelection = () => {
      window.setTimeout(() => this.emitSelection(doc), 0);
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      pointerDownPos = { x: e.clientX, y: e.clientY };
    };

    const handleClick = (e: MouseEvent) => {
      if (!this.tapCb) return;
      const target = e.target as Element | null;
      if (target?.closest('a, button, input, summary, details, video, audio')) return;

      const sel = doc.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
      if (pointerDownPos) {
        const dx = Math.abs(e.clientX - pointerDownPos.x);
        const dy = Math.abs(e.clientY - pointerDownPos.y);
        if (dx > 8 || dy > 8) return;
      }

      const frameRect = (doc.defaultView?.frameElement as HTMLElement | null)?.getBoundingClientRect();
      const viewportX = e.clientX + (frameRect?.left ?? 0);
      const ratio = window.innerWidth > 0 ? viewportX / window.innerWidth : 0.5;
      const zone: 'left' | 'center' | 'right' =
        ratio < 0.22 ? 'left' : ratio > 0.78 ? 'right' : 'center';
      this.tapCb(zone);
    };

    doc.addEventListener('pointerdown', handlePointerDown);
    doc.addEventListener('click', handleClick);
    doc.addEventListener('mouseup', handleSelection);
    doc.addEventListener('touchend', handleSelection);
    doc.addEventListener('keyup', handleSelection);
    this.attachedDocs.set(doc, () => {
      doc.removeEventListener('pointerdown', handlePointerDown);
      doc.removeEventListener('click', handleClick);
      doc.removeEventListener('mouseup', handleSelection);
      doc.removeEventListener('touchend', handleSelection);
      doc.removeEventListener('keyup', handleSelection);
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
        overlayer.add(pending.id, pending.range, Overlayer.highlight, { color: pending.color });
      } catch {
        // document may have been replaced
      }
    }
  }

  renderAnnotations(annotations: EpubAnnotationInput[]): void {
    this.annotationsLoaded = true;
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

  onTap(cb: (zone: 'left' | 'center' | 'right') => void): void {
    this.tapCb = cb;
  }

  destroy(): void {
    this.activePageAnim?.cancel();
    for (const cleanup of this.attachedDocs.values()) cleanup();
    this.attachedDocs.clear();
    this.currentDocs.clear();
    this.view?.close();
    this.view?.remove();
    this.view = null;
    this.relocateCb = null;
    this.selectCb = null;
    this.tapCb = null;
  }
}
