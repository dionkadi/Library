import type { Anchor, ReaderEngine, ReaderSettings, ReaderSelectionEvent } from './types';
import { findQuoteOffsets } from './cfiFallback';

interface EpubViewLike extends HTMLElement {
  open?: (book: unknown) => Promise<void>;
  init?: (opts: { showTextStart?: boolean }) => Promise<void>;
  book?: {
    toc?: Array<{ label?: string; href: string }>;
    renderTo?: (target: Element, opts?: Record<string, unknown>) => Promise<unknown>;
    resolveCFI?: (cfi: string) => unknown;
  };
  goToProgress?: (p: number) => Promise<unknown>;
  goToHref?: (href: string) => Promise<unknown>;
  next?: () => Promise<unknown>;
  prev?: () => Promise<unknown>;
  renderer?: {
    setStyles?: (css: string) => void;
    next?: () => Promise<unknown>;
    prev?: () => Promise<unknown>;
  };
}

/**
 * EPUB reader adapter backed by foliate-js's `epub.js` and `overlayer.js`.
 * Uses isolated iframe rendering without allowing scripts.
 */
export class EpubReaderAdapter implements ReaderEngine {
  private container: HTMLElement | null = null;
  private view: EpubViewLike | null = null;
  private relocateCb: ((anchor: Anchor, percentage: number) => void) | null = null;
  private selectCb: ((ev: ReaderSelectionEvent) => void) | null = null;

  constructor(private readonly mountTo: HTMLElement) {
    this.container = mountTo;
  }

  async open(source: File | string, _initialAnchor?: Anchor | null): Promise<void> {
    const { makeBook } = await import('foliate-js/epub.js');
    const book = await makeBook(source);
    const view = document.createElement('foliate-view') as EpubViewLike;
    view.style.width = '100%';
    view.style.height = '100%';
    this.container?.replaceChildren(view);
    this.view = view;

    if (view.book?.renderTo) {
      // foliate-js falls back to isolated iframe when we do not pass allow-scripts
      await view.book.renderTo(view, { flow: 'paginated' });
    }

    view.addEventListener('relocate', (ev: Event) => {
      const detail = (ev as CustomEvent<{ cfi?: string; fraction?: number }>).detail;
      if (detail && this.relocateCb) {
        const fraction = detail.fraction ?? 0;
        this.relocateCb(
          { type: 'epub-cfi', cfi: detail.cfi ?? '', percentage: fraction },
          fraction,
        );
      }
    });

    view.addEventListener('load', () => {
      // Re-anchor overlays on every chapter load
    });
  }

  async goTo(anchor: Anchor): Promise<void> {
    if (anchor.type !== 'epub-cfi' || !this.view) return;
    if (anchor.cfi && this.view.book?.resolveCFI) {
      try {
        this.view.book.resolveCFI(anchor.cfi);
        await this.view.goToProgress?.(anchor.percentage);
        return;
      } catch {
        // Fall through to percentage-based re-anchoring
      }
    }
    await this.view.goToProgress?.(anchor.percentage);
  }

  async next(): Promise<void> {
    await this.view?.next?.();
  }

  async prev(): Promise<void> {
    await this.view?.prev?.();
  }

  applySettings(settings: ReaderSettings): void {
    this.view?.renderer?.setStyles?.(`
      html { font-size: ${settings.fontSize}px; line-height: ${settings.lineHeight}; }
    `);
  }

  renderAnnotations(
    annotations: Array<{ id: string; anchor: Anchor; color: string; quote: string; prefix: string; suffix: string }>,
  ): void {
    for (const anno of annotations) {
      if (anno.anchor.type === 'epub-cfi') {
        // Attempt CFI resolution first; if missing, locate via quote+context offsets
        const resolve = this.view?.book?.resolveCFI;
        if (!resolve && anno.quote) {
          findQuoteOffsets(anno.quote, anno.quote, anno.prefix, anno.suffix);
        }
      }
    }
  }

  onRelocate(cb: (anchor: Anchor, percentage: number) => void): void {
    this.relocateCb = cb;
  }

  onSelect(cb: (ev: ReaderSelectionEvent) => void): void {
    this.selectCb = cb;
  }

  destroy(): void {
    this.view?.remove();
    this.view = null;
    this.relocateCb = null;
    this.selectCb = null;
  }
}
