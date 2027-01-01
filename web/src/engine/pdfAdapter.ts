import * as pdfjsLib from 'pdfjs-dist';
import type {
  Anchor,
  AnnotationScreenRect,
  PageSnapshot,
  ReaderEngine,
  ReaderSettings,
  ReaderSelectionEvent,
  RelocateMeta,
  SearchMatch,
  TocEntry,
} from './types';
import { configurePdfWorker } from './pdfjsSetup';
import { themeHighlightColor } from './colors';
import { getPdfCanvasFilter, getReaderThemeStyle } from '../features/reader/readerThemes';
import { flattenPdfOutline, type PdfOutlineItem } from './pdfOutline';

export { flattenPdfOutline } from './pdfOutline';
export type { PdfOutlineItem } from './pdfOutline';

export interface PdfAnnotationInput {
  id: string;
  anchor: Anchor;
  color: string;
  quote: string;
  prefix: string;
  suffix: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

export class PdfReaderAdapter implements ReaderEngine {
  private loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
  private pdf: pdfjsLib.PDFDocumentProxy | null = null;
  private toc: TocEntry[] = [];
  private loadGeneration = 0;
  private pageEl: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private textLayerEl: HTMLDivElement;
  private highlightSvg: SVGSVGElement;
  private textLayer: pdfjsLib.TextLayer | null = null;
  private currentPage = 1;
  private pageCount = 0;
  private scale = 1.25;
  private theme: ReaderSettings['theme'] = 'light';
  private pageAnimation: 'flip' | 'slide' | 'fade' | 'none' = 'flip';
  private userAdjustedScale = false;
  private activePageAnim: Animation | null = null;
  private annotations: PdfAnnotationInput[] = [];
  private relocateCb: ((anchor: Anchor, percentage: number, meta?: RelocateMeta) => void) | null = null;
  private selectCb: ((ev: ReaderSelectionEvent) => void) | null = null;
  private annotationClickCb: ((id: string, rect: AnnotationScreenRect) => void) | null = null;
  private rectCleanups: Array<() => void> = [];
  private pulseAnimations: Animation[] = [];
  private tapCb: ((zone: 'left' | 'center' | 'right') => void) | null = null;
  private renderGeneration = 0;
  private selectionCleanup: (() => void) | null = null;
  private gestureCleanup: (() => void) | null = null;

  constructor(private readonly mountTo: HTMLElement) {
    this.pageEl = document.createElement('div');
    this.pageEl.className = 'pdf-page relative mx-auto my-16 rounded-sm bg-white shadow-xl shadow-black/10 ring-1 ring-black/[0.06]';
    this.pageEl.style.position = 'relative';

    this.canvas = document.createElement('canvas');
    this.canvas.style.display = 'block';
    this.pageEl.append(this.canvas);

    this.textLayerEl = document.createElement('div');
    this.textLayerEl.className = 'textLayer';
    this.pageEl.append(this.textLayerEl);

    this.highlightSvg = document.createElementNS(SVG_NS, 'svg');
    this.highlightSvg.setAttribute('class', 'pdf-highlight-layer');
    this.highlightSvg.style.position = 'absolute';
    this.highlightSvg.style.inset = '0';
    this.highlightSvg.style.width = '100%';
    this.highlightSvg.style.height = '100%';
    this.highlightSvg.style.pointerEvents = 'none';
    this.pageEl.append(this.highlightSvg);

    // Momentum-aware horizontal swipe + tap zone handler
    let touchStart: { x: number; y: number; time: number } | null = null;
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        touchStart = null;
        return;
      }
      const t = e.touches[0];
      touchStart = { x: t.clientX, y: t.clientY, time: Date.now() };
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (!touchStart || e.changedTouches.length !== 1) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        touchStart = null;
        return;
      }
      const t = e.changedTouches[0];
      const dx = t.clientX - touchStart.x;
      const dy = t.clientY - touchStart.y;
      const dt = Math.max(1, Date.now() - touchStart.time);
      const velocity = Math.abs(dx) / dt;
      touchStart = null;

      if (Math.abs(dx) > Math.abs(dy) * 1.4 && (Math.abs(dx) >= 56 || velocity > 0.18)) {
        if (dx < 0) void this.next();
        else void this.prev();
      }
    };
    const onClick = (e: MouseEvent) => {
      if (!this.tapCb) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      const xRatio = e.clientX / vw;
      const yRatio = e.clientY / vh;
      const isMobile = vw < 768;
      let zone: 'left' | 'center' | 'right';
      if (isMobile) {
        if (xRatio < 0.3) zone = 'left';
        else if (xRatio > 0.7 || yRatio > 0.76 || yRatio < 0.24) zone = 'right';
        else zone = 'center';
      } else {
        zone = xRatio < 0.22 ? 'left' : xRatio > 0.78 ? 'right' : 'center';
      }
      this.tapCb(zone);
    };

    this.pageEl.addEventListener('touchstart', onTouchStart, { passive: true });
    this.pageEl.addEventListener('touchend', onTouchEnd, { passive: true });
    this.pageEl.addEventListener('click', onClick);
    this.gestureCleanup = () => {
      this.pageEl.removeEventListener('touchstart', onTouchStart);
      this.pageEl.removeEventListener('touchend', onTouchEnd);
      this.pageEl.removeEventListener('click', onClick);
    };

    mountTo.replaceChildren(this.pageEl);
  }

  async open(source: File | string, initialAnchor?: Anchor | null): Promise<void> {
    configurePdfWorker();
    const generation = ++this.loadGeneration;
    const params =
      typeof source === 'string'
        ? { url: source, rangeChunkSize: 131072, disableAutoFetch: true, disableStream: false }
        : { data: new Uint8Array(await source.arrayBuffer()) };
    this.loadingTask = pdfjsLib.getDocument(params);
    const pdf = await this.loadingTask.promise;
    if (generation !== this.loadGeneration) return;
    this.pdf = pdf;
    this.pageCount = pdf.numPages;
    this.toc = [];
    const outlinePromise = this.loadOutlineToc(generation).catch(() => {
      if (generation === this.loadGeneration) this.toc = [];
    });
    // Start directly on the saved page so we never briefly report page 1 (0%)
    // for a book the reader had already progressed through.
    const startPage =
      initialAnchor?.type === 'pdf-rect' && initialAnchor.page >= 1
        ? Math.min(initialAnchor.page, this.pageCount)
        : 1;
    await this.renderPage(startPage, 0);
    // Await outline resolution inside open() so `getToc()` immediately returns
    // the real PDF outline when called right after open resolves.
    await outlinePromise;
  }

  private async resolveDestToPage(dest: unknown): Promise<number | null> {
    const pdf = this.pdf;
    if (!pdf || dest === undefined || dest === null) return null;
    try {
      let resolved: unknown = dest;
      if (typeof dest === 'string') {
        if (typeof pdf.getDestination !== 'function') return null;
        resolved = await pdf.getDestination(dest);
      }
      if (!Array.isArray(resolved) || resolved.length === 0) return null;
      const first = resolved[0];
      let pageIndex: number | null = null;
      if (typeof first === 'number' && Number.isFinite(first)) {
        pageIndex = first;
      } else if (first && typeof first === 'object' && typeof pdf.getPageIndex === 'function') {
        pageIndex = await pdf.getPageIndex(
          first as Parameters<pdfjsLib.PDFDocumentProxy['getPageIndex']>[0],
        );
      }
      if (typeof pageIndex !== 'number' || !Number.isFinite(pageIndex)) return null;
      const page = Math.floor(pageIndex) + 1;
      if (page < 1 || page > this.pageCount) return null;
      return page;
    } catch {
      return null;
    }
  }

  private async loadOutlineToc(generation: number): Promise<void> {
    const isAlive = () => generation === this.loadGeneration && this.pdf !== null;
    const pdf = this.pdf;
    if (!pdf || typeof pdf.getOutline !== 'function') {
      if (isAlive()) this.toc = [];
      return;
    }
    let raw: PdfOutlineItem[] | null = null;
    try {
      raw = (await pdf.getOutline()) as PdfOutlineItem[] | null;
    } catch {
      raw = null;
    }
    if (!isAlive()) return;
    if (!raw || raw.length === 0) {
      this.toc = [];
      return;
    }

    const resolvedPages = new Map<unknown, number | null>();
    const walk = async (items: PdfOutlineItem[]) => {
      for (const item of items) {
        if (!isAlive()) return;
        if (!item) continue;
        if (item.dest !== undefined && item.dest !== null && !resolvedPages.has(item.dest)) {
          const page = await this.resolveDestToPage(item.dest);
          if (!isAlive()) return;
          resolvedPages.set(item.dest, page);
        }
        if (Array.isArray(item.items) && item.items.length > 0) {
          await walk(item.items);
          if (!isAlive()) return;
        }
      }
    };
    await walk(raw);
    if (!isAlive()) return;

    const entries = flattenPdfOutline(
      raw,
      (dest) => resolvedPages.get(dest) ?? null,
    );
    this.toc = entries.length > 0 ? entries : [];
  }

  private buildFallbackToc(): TocEntry[] {
    if (this.pageCount <= 0) return [];
    const step = this.pageCount > 40 ? Math.ceil(this.pageCount / 25) : 1;
    const entries: TocEntry[] = [];
    for (let p = 1; p <= this.pageCount; p += step) {
      entries.push({ label: `第 ${p} 页`, href: `page:${p}`, depth: 0, page: p });
    }
    return entries;
  }

  getToc(): TocEntry[] {
    if (this.toc.length > 0) return this.toc;
    return this.buildFallbackToc();
  }

  async goToPage(page: number): Promise<void> {
    if (!Number.isFinite(page) || this.pageCount <= 0) return;
    const target = Math.max(1, Math.min(this.pageCount, Math.floor(page)));
    const dir: 1 | -1 | 0 =
      target > this.currentPage ? 1 : target < this.currentPage ? -1 : 0;
    await this.renderPage(target, dir);
  }

  async goToHref(href: string): Promise<void> {
    let raw: number | null = null;
    if (href.startsWith('page:')) {
      raw = Number(href.slice(5));
    } else if (href.startsWith('#page=')) {
      raw = Number(href.slice(6));
    }
    if (raw !== null && Number.isFinite(raw) && raw >= 1 && raw <= this.pageCount) {
      const dir: 1 | -1 | 0 = raw > this.currentPage ? 1 : raw < this.currentPage ? -1 : 0;
      await this.renderPage(raw, dir);
    }
  }

  async *search(query: string, signal?: AbortSignal): AsyncGenerator<SearchMatch> {
    const pdf = this.pdf;
    const q = query.trim();
    if (!pdf || !q || this.pageCount <= 0) return;
    const needle = q.toLocaleLowerCase();

    for (let p = 1; p <= this.pageCount; p++) {
      if (signal?.aborted) return;
      let text = '';
      try {
        const page = await pdf.getPage(p);
        if (typeof page.getTextContent !== 'function') continue;
        const content = await page.getTextContent();
        const items = (content?.items ?? []) as Array<{ str?: string; hasEOL?: boolean }>;
        let buf = '';
        for (const item of items) {
          if (typeof item.str === 'string') buf += item.str;
          if (item.hasEOL) buf += '\n';
        }
        text = buf;
      } catch (err) {
        console.warn('PDF text extraction failed on page', p, err);
        continue;
      }
      if (signal?.aborted) return;
      const haystack = text.toLocaleLowerCase();
      if (!haystack.includes(needle)) continue;

      let from = 0;
      let matchIndex = 0;
      while (true) {
        if (signal?.aborted) return;
        const pos = haystack.indexOf(needle, from);
        if (pos === -1) break;
        const ctxStart = Math.max(0, pos - 40);
        const ctxEnd = Math.min(text.length, pos + q.length + 40);
        let prefix = text.slice(ctxStart, pos).replace(/\s+/g, ' ');
        if (ctxStart > 0) prefix = `…${prefix.trimStart()}`;
        let suffix = text.slice(pos + q.length, ctxEnd).replace(/\s+/g, ' ');
        if (ctxEnd < text.length) suffix = `${suffix.trimEnd()}…`;
        const matchText = text.slice(pos, pos + q.length);
        yield {
          id: `pdf:${p}:${matchIndex}`,
          page: p,
          href: `page:${p}`,
          label: `第 ${p} 页`,
          excerpt: `${prefix}${matchText}${suffix}`,
          prefix,
          match: matchText,
          suffix,
        };
        matchIndex += 1;
        from = pos + Math.max(1, q.length);
      }
    }
  }

  async goToFraction(fraction: number): Promise<void> {
    if (this.pageCount <= 0) return;
    const clamped = Math.max(0, Math.min(1, fraction));
    const targetPage = Math.max(1, Math.min(this.pageCount, Math.round(clamped * (this.pageCount - 1)) + 1));
    await this.renderPage(targetPage, 0);
  }

  clearSelection(): void {
    window.getSelection()?.removeAllRanges();
  }

  capturePageSnapshot(): PageSnapshot | null {
    if (!this.pdf || this.canvas.width <= 0 || this.canvas.height <= 0) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const clone = document.createElement('canvas');
    clone.width = this.canvas.width;
    clone.height = this.canvas.height;
    const ctx = clone.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(this.canvas, 0, 0);
    return {
      kind: 'pdf-canvas',
      canvas: clone,
      rect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
      filter: this.canvas.style.filter || 'none',
      bg: getReaderThemeStyle(this.theme).bg,
    };
  }

  private playPageTransition(dir: 1 | -1 | 0) {
    if (dir === 0 || this.pageAnimation === 'none' || this.pageAnimation === 'flip' || prefersReducedMotion()) return;
    if (typeof this.pageEl.animate !== 'function') return;
    this.activePageAnim?.cancel();

    if (this.pageAnimation === 'fade') {
      this.activePageAnim = this.pageEl.animate(
        [
          { opacity: 0.45, transform: 'scale(0.992)' },
          { opacity: 1, transform: 'scale(1)' },
        ],
        {
          duration: 190,
          easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
        },
      );
    } else {
      this.activePageAnim = this.pageEl.animate(
        [
          { opacity: 0.4, transform: `translateX(${dir * 28}px)` },
          { opacity: 1, transform: 'translateX(0)' },
        ],
        {
          duration: 240,
          easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
        },
      );
    }
  }

  private async renderPage(pageNumber: number, dir: 1 | -1 | 0 = 0): Promise<void> {
    if (!this.pdf) return;
    const generation = ++this.renderGeneration;
    const page = await this.pdf.getPage(pageNumber);
    if (generation !== this.renderGeneration) return;

    const baseViewport = page.getViewport({ scale: 1 });
    // Auto-fit narrow mobile screens cleanly unless user manually zoomed
    let effectiveScale = this.scale;
    if (!this.userAdjustedScale && typeof window !== 'undefined' && window.innerWidth < 768 && baseViewport.width > 0) {
      effectiveScale = Math.min(this.scale, Math.max(0.5, (window.innerWidth - 24) / baseViewport.width));
    }
    const viewport = page.getViewport({ scale: effectiveScale });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.pageEl.style.width = `${viewport.width}px`;
    this.pageEl.style.height = `${viewport.height}px`;
    this.pageEl.style.setProperty('--scale-factor', String(viewport.scale));
    this.pageEl.style.setProperty('--total-scale-factor', String(viewport.scale));
    this.pageEl.style.setProperty('--user-unit', '1');
    this.pageEl.style.setProperty('--scale-round-x', '1px');
    this.pageEl.style.setProperty('--scale-round-y', '1px');

    this.canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    this.canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
    this.canvas.style.width = `${viewport.width}px`;
    this.canvas.style.height = `${viewport.height}px`;
    this.applyTheme();
    const ctx = this.canvas.getContext('2d');
    if (ctx) {
      await page.render({
        canvas: this.canvas,
        canvasContext: ctx,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      }).promise;
    }
    if (generation !== this.renderGeneration) return;

    // Render selectable text layer
    this.textLayer?.cancel();
    this.textLayer = null;
    this.selectionCleanup?.();
    this.selectionCleanup = null;
    this.textLayerEl.replaceChildren();

    try {
      const textLayer = new pdfjsLib.TextLayer({
        textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
        container: this.textLayerEl,
        viewport,
      });
      this.textLayer = textLayer;
      await textLayer.render();
      const endOfContent = document.createElement('div');
      endOfContent.className = 'endOfContent';
      this.textLayerEl.append(endOfContent);
      this.bindSelection();
    } catch (err) {
      if (generation === this.renderGeneration) {
        console.warn('PDF text layer failed', err);
      }
    }

    if (generation !== this.renderGeneration) return;

    this.currentPage = pageNumber;
    this.redrawHighlights();
    this.playPageTransition(dir);
    const pct = this.pageCount > 1 ? (pageNumber - 1) / (this.pageCount - 1) : 1;
    this.relocateCb?.(
      { type: 'pdf-rect', page: pageNumber, rects: [] },
      pct,
      {
        chapterLabel: `第 ${pageNumber} / ${this.pageCount} 页`,
        page: pageNumber,
        pageCount: this.pageCount,
      },
    );
  }

  private bindSelection() {
    if (!this.selectCb) return;
    const handle = () => {
      window.setTimeout(() => this.emitSelection(), 0);
    };
    this.textLayerEl.addEventListener('mouseup', handle);
    this.textLayerEl.addEventListener('touchend', handle);
    this.textLayerEl.addEventListener('keyup', handle);
    this.selectionCleanup = () => {
      this.textLayerEl.removeEventListener('mouseup', handle);
      this.textLayerEl.removeEventListener('touchend', handle);
      this.textLayerEl.removeEventListener('keyup', handle);
    };
  }

  private emitSelection() {
    if (!this.selectCb) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed) return;
    if (!this.textLayerEl.contains(range.commonAncestorContainer)) return;

    const quote = range.toString().replace(/\s+/g, ' ').trim();
    if (!quote) return;

    let prefix = '';
    let suffix = '';
    try {
      const pre = document.createRange();
      pre.selectNodeContents(this.textLayerEl);
      pre.setEnd(range.startContainer, range.startOffset);
      prefix = pre.toString().slice(-40);

      const post = document.createRange();
      post.selectNodeContents(this.textLayerEl);
      post.setStart(range.endContainer, range.endOffset);
      suffix = post.toString().slice(0, 40);
    } catch {
      // best-effort context
    }

    const containerRect = this.pageEl.getBoundingClientRect();
    if (containerRect.width === 0 || containerRect.height === 0) return;

    const rects: [number, number, number, number][] = [];
    for (const r of Array.from(range.getClientRects())) {
      if (r.width <= 0 || r.height <= 0) continue;
      const x0 = Math.max(0, Math.min(1, (r.left - containerRect.left) / containerRect.width));
      const y0 = Math.max(0, Math.min(1, (r.top - containerRect.top) / containerRect.height));
      const x1 = Math.max(0, Math.min(1, (r.right - containerRect.left) / containerRect.width));
      const y1 = Math.max(0, Math.min(1, (r.bottom - containerRect.top) / containerRect.height));
      if (x1 > x0 && y1 > y0) rects.push([x0, y0, x1, y1]);
    }

    const screen = range.getBoundingClientRect();
    this.selectCb({
      quote,
      prefix,
      suffix,
      anchor: { type: 'pdf-rect', page: this.currentPage, rects },
      screenRect: { x: screen.left, y: screen.top, width: screen.width, height: screen.height },
    });
  }

  private clearHighlightListeners() {
    for (const cleanup of this.rectCleanups) cleanup();
    this.rectCleanups = [];
  }

  private cancelPulseAnimations() {
    for (const anim of this.pulseAnimations) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    this.pulseAnimations = [];
  }

  private redrawHighlights() {
    this.clearHighlightListeners();
    this.cancelPulseAnimations();
    this.highlightSvg.replaceChildren();
    const w = parseFloat(this.pageEl.style.width) || 1;
    const h = parseFloat(this.pageEl.style.height) || 1;
    for (const anno of this.annotations) {
      if (anno.anchor.type !== 'pdf-rect' || anno.anchor.page !== this.currentPage) continue;
      const fill = themeHighlightColor(anno.color);
      for (const [x0, y0, x1, y1] of anno.anchor.rects) {
        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', String(x0 * w));
        rect.setAttribute('y', String(y0 * h));
        rect.setAttribute('width', String((x1 - x0) * w));
        rect.setAttribute('height', String((y1 - y0) * h));
        rect.setAttribute('fill', fill);
        rect.setAttribute('fill-opacity', '0.35');
        rect.setAttribute('rx', '2');
        rect.setAttribute('data-annotation-id', anno.id);
        rect.style.pointerEvents = 'auto';
        rect.style.cursor = 'pointer';
        const handleClick = (e: MouseEvent) => {
          // Allow drag-selection that starts/ends on a highlight: ignore the
          // trailing click when text is selected instead of opening the editor.
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
          e.stopPropagation();
          const box = rect.getBoundingClientRect();
          if (box.width > 0 || box.height > 0) {
            this.annotationClickCb?.(anno.id, {
              x: box.left,
              y: box.top,
              width: box.width,
              height: box.height,
            });
          } else {
            this.annotationClickCb?.(anno.id, { x: e.clientX, y: e.clientY, width: 0, height: 0 });
          }
        };
        rect.addEventListener('click', handleClick);
        this.rectCleanups.push(() => rect.removeEventListener('click', handleClick));
        this.highlightSvg.append(rect);
      }
    }
  }

  async goTo(anchor: Anchor): Promise<void> {
    if (anchor.type === 'pdf-rect') {
      await this.renderPage(anchor.page, 0);
    }
  }

  async next(): Promise<void> {
    if (this.currentPage < this.pageCount) {
      await this.renderPage(this.currentPage + 1, 1);
    }
  }

  async prev(): Promise<void> {
    if (this.currentPage > 1) {
      await this.renderPage(this.currentPage - 1, -1);
    }
  }

  private applyTheme(): void {
    this.canvas.style.filter = getPdfCanvasFilter(this.theme);
    const theme = getReaderThemeStyle(this.theme);
    if (theme.isDark) {
      this.pageEl.style.backgroundColor = theme.panelBg;
      this.pageEl.style.boxShadow = `0 0 0 1px ${theme.panelBorder}, 0 12px 32px -12px rgba(0, 0, 0, 0.65)`;
    } else {
      this.pageEl.style.backgroundColor = '#FFFFFF';
      this.pageEl.style.boxShadow = '';
    }
  }

  applySettings(settings: ReaderSettings): void {
    this.pageAnimation = settings.pageAnimation ?? 'flip';
    this.theme = settings.theme;
    this.applyTheme();
    const nextScale = Math.max(0.75, settings.fontSize / 14);
    if (Math.abs(nextScale - this.scale) < 0.001) return;
    this.userAdjustedScale = true;
    this.scale = nextScale;
    if (this.pdf) {
      void this.renderPage(this.currentPage, 0);
    }
  }

  renderAnnotations(annotations: PdfAnnotationInput[]): void {
    this.annotations = annotations;
    this.redrawHighlights();
  }

  onRelocate(cb: (anchor: Anchor, percentage: number, meta?: RelocateMeta) => void): void {
    this.relocateCb = cb;
  }

  onSelect(cb: (ev: ReaderSelectionEvent) => void): void {
    this.selectCb = cb;
    if (this.textLayerEl.childElementCount > 0) {
      this.selectionCleanup?.();
      this.bindSelection();
    }
  }

  onTap(cb: (zone: 'left' | 'center' | 'right') => void): void {
    this.tapCb = cb;
  }

  onAnnotationClick(cb: (id: string, rect: AnnotationScreenRect) => void): void {
    this.annotationClickCb = cb;
  }

  pulseAnnotation(id: string): void {
    this.clearAnnotationPulse();
    if (prefersReducedMotion()) return;
    const rects = Array.from(
      this.highlightSvg.querySelectorAll<SVGRectElement>('rect[data-annotation-id]'),
    ).filter((rect) => rect.getAttribute('data-annotation-id') === id);
    for (const rect of rects) {
      if (typeof rect.animate !== 'function') continue;
      try {
        const anim = rect.animate(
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
  }

  clearAnnotationPulse(): void {
    this.cancelPulseAnimations();
  }

  destroy(): void {
    this.loadGeneration++;
    this.renderGeneration++;
    this.activePageAnim?.cancel();
    this.clearHighlightListeners();
    this.cancelPulseAnimations();
    this.textLayer?.cancel();
    this.selectionCleanup?.();
    this.gestureCleanup?.();
    void this.loadingTask?.destroy();
    this.loadingTask = null;
    this.pdf = null;
    this.toc = [];
    this.annotationClickCb = null;
    this.pageEl.remove();
  }
}
