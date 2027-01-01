import * as pdfjsLib from 'pdfjs-dist';
import type {
  Anchor,
  ReaderEngine,
  ReaderSettings,
  ReaderSelectionEvent,
  RelocateMeta,
  TocEntry,
} from './types';
import { configurePdfWorker } from './pdfjsSetup';
import { themeHighlightColor } from './colors';

export interface PdfAnnotationInput {
  id: string;
  anchor: Anchor;
  color: string;
  quote: string;
  prefix: string;
  suffix: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export class PdfReaderAdapter implements ReaderEngine {
  private loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
  private pdf: pdfjsLib.PDFDocumentProxy | null = null;
  private pageEl: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private textLayerEl: HTMLDivElement;
  private highlightSvg: SVGSVGElement;
  private textLayer: pdfjsLib.TextLayer | null = null;
  private currentPage = 1;
  private pageCount = 0;
  private scale = 1.25;
  private annotations: PdfAnnotationInput[] = [];
  private relocateCb: ((anchor: Anchor, percentage: number, meta?: RelocateMeta) => void) | null = null;
  private selectCb: ((ev: ReaderSelectionEvent) => void) | null = null;
  private tapCb: ((zone: 'left' | 'center' | 'right') => void) | null = null;
  private renderGeneration = 0;
  private selectionCleanup: (() => void) | null = null;
  private pageClickCleanup: (() => void) | null = null;

  constructor(private readonly mountTo: HTMLElement) {
    this.pageEl = document.createElement('div');
    this.pageEl.className = 'pdf-page relative mx-auto my-14 rounded-sm bg-white shadow-xl shadow-black/10 ring-1 ring-black/[0.06]';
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

    const onClick = (e: MouseEvent) => {
      if (!this.tapCb) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
      const ratio = window.innerWidth > 0 ? e.clientX / window.innerWidth : 0.5;
      const zone: 'left' | 'center' | 'right' =
        ratio < 0.24 ? 'left' : ratio > 0.76 ? 'right' : 'center';
      this.tapCb(zone);
    };
    this.pageEl.addEventListener('click', onClick);
    this.pageClickCleanup = () => this.pageEl.removeEventListener('click', onClick);

    mountTo.replaceChildren(this.pageEl);
  }

  async open(source: File | string, initialAnchor?: Anchor | null): Promise<void> {
    configurePdfWorker();
    const params =
      typeof source === 'string'
        ? { url: source, rangeChunkSize: 131072, disableAutoFetch: true, disableStream: false }
        : { data: new Uint8Array(await source.arrayBuffer()) };
    this.loadingTask = pdfjsLib.getDocument(params);
    this.pdf = await this.loadingTask.promise;
    this.pageCount = this.pdf.numPages;
    // Start directly on the saved page so we never briefly report page 1 (0%)
    // for a book the reader had already progressed through.
    const startPage =
      initialAnchor?.type === 'pdf-rect' && initialAnchor.page >= 1
        ? Math.min(initialAnchor.page, this.pageCount)
        : 1;
    await this.renderPage(startPage);
  }

  getToc(): TocEntry[] {
    if (this.pageCount <= 0) return [];
    const step = this.pageCount > 40 ? Math.ceil(this.pageCount / 25) : 1;
    const entries: TocEntry[] = [];
    for (let p = 1; p <= this.pageCount; p += step) {
      entries.push({ label: `第 ${p} 页`, href: `page:${p}`, depth: 0, page: p });
    }
    return entries;
  }

  async goToHref(href: string): Promise<void> {
    if (href.startsWith('page:')) {
      const p = Number(href.slice(5));
      if (Number.isFinite(p) && p >= 1 && p <= this.pageCount) {
        await this.renderPage(p);
      }
    }
  }

  async goToFraction(fraction: number): Promise<void> {
    if (this.pageCount <= 0) return;
    const clamped = Math.max(0, Math.min(1, fraction));
    const targetPage = Math.max(1, Math.min(this.pageCount, Math.round(clamped * (this.pageCount - 1)) + 1));
    await this.renderPage(targetPage);
  }

  clearSelection(): void {
    window.getSelection()?.removeAllRanges();
  }

  private async renderPage(pageNumber: number): Promise<void> {
    if (!this.pdf) return;
    const generation = ++this.renderGeneration;
    const page = await this.pdf.getPage(pageNumber);
    if (generation !== this.renderGeneration) return;

    const viewport = page.getViewport({ scale: this.scale });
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

  private redrawHighlights() {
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
        this.highlightSvg.append(rect);
      }
    }
  }

  async goTo(anchor: Anchor): Promise<void> {
    if (anchor.type === 'pdf-rect') {
      await this.renderPage(anchor.page);
    }
  }

  async next(): Promise<void> {
    if (this.currentPage < this.pageCount) {
      await this.renderPage(this.currentPage + 1);
    }
  }

  async prev(): Promise<void> {
    if (this.currentPage > 1) {
      await this.renderPage(this.currentPage - 1);
    }
  }

  applySettings(settings: ReaderSettings): void {
    const nextScale = Math.max(0.75, settings.fontSize / 14);
    if (Math.abs(nextScale - this.scale) < 0.001) return;
    this.scale = nextScale;
    if (this.pdf) {
      void this.renderPage(this.currentPage);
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

  destroy(): void {
    this.renderGeneration++;
    this.textLayer?.cancel();
    this.selectionCleanup?.();
    this.pageClickCleanup?.();
    void this.loadingTask?.destroy();
    this.loadingTask = null;
    this.pdf = null;
    this.pageEl.remove();
  }
}
