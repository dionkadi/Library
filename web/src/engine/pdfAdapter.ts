import * as pdfjsLib from 'pdfjs-dist';
import type { Anchor, ReaderEngine, ReaderSettings, ReaderSelectionEvent } from './types';

export class PdfReaderAdapter implements ReaderEngine {
  private loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
  private pdf: pdfjsLib.PDFDocumentProxy | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private currentPage = 1;
  private pageCount = 0;
  private scale = 1.25;
  private relocateCb: ((anchor: Anchor, percentage: number) => void) | null = null;
  private selectCb: ((ev: ReaderSelectionEvent) => void) | null = null;

  constructor(private readonly mountTo: HTMLElement) {
    this.canvas = document.createElement('canvas');
    this.canvas.style.maxWidth = '100%';
    this.canvas.style.display = 'block';
    this.canvas.style.margin = '0 auto';
    mountTo.replaceChildren(this.canvas);
  }

  async open(source: File | string): Promise<void> {
    const params =
      typeof source === 'string'
        ? { url: source, rangeChunkSize: 131072, disableAutoFetch: true, disableStream: false }
        : { data: new Uint8Array(await source.arrayBuffer()) };
    this.loadingTask = pdfjsLib.getDocument(params);
    this.pdf = await this.loadingTask.promise;
    this.pageCount = this.pdf.numPages;
    await this.renderPage(1);
  }

  private async renderPage(pageNumber: number): Promise<void> {
    if (!this.pdf || !this.canvas) return;
    const page = await this.pdf.getPage(pageNumber);
    const viewport = page.getViewport({ scale: this.scale });
    this.canvas.width = viewport.width;
    this.canvas.height = viewport.height;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    await page.render({ canvas: this.canvas, canvasContext: ctx, viewport }).promise;
    this.currentPage = pageNumber;
    const pct = this.pageCount > 1 ? (pageNumber - 1) / (this.pageCount - 1) : 1;
    this.relocateCb?.({ type: 'pdf-rect', page: pageNumber, rects: [] }, pct);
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
    this.scale = Math.max(0.75, settings.fontSize / 14);
  }

  renderAnnotations(): void {
    // Overlay rects rendered on top of canvas
  }

  onRelocate(cb: (anchor: Anchor, percentage: number) => void): void {
    this.relocateCb = cb;
  }

  onSelect(cb: (ev: ReaderSelectionEvent) => void): void {
    this.selectCb = cb;
  }

  destroy(): void {
    void this.loadingTask?.destroy();
    this.loadingTask = null;
    this.pdf = null;
    this.canvas?.remove();
    this.canvas = null;
  }
}
