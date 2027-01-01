import 'foliate-js/view.js';
import type { View, FoliateLocation } from 'foliate-js/view.js';
import { Overlayer } from 'foliate-js/overlayer.js';
import type { Anchor, ReaderEngine, ReaderSettings, ReaderSelectionEvent } from './types';
import { findQuoteOffsets } from './cfiFallback';
import { themeHighlightColor } from './colors';
import { rangeFromTextOffsets } from './textRange';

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

export class EpubReaderAdapter implements ReaderEngine {
  private view: View | null = null;
  private annotations: EpubAnnotationInput[] = [];
  private previousAnnotations: EpubAnnotationInput[] = [];
  private annotationsLoaded = false;
  private pendingFallbackRanges: Array<{ sectionIndex: number; id: string; range: Range; color: string }> = [];
  private currentSectionIndex = 0;
  private currentDocs = new Map<number, Document>();
  private attachedDocs = new Map<Document, () => void>();
  private settings: ReaderSettings | null = null;
  private relocateCb: ((anchor: Anchor, percentage: number) => void) | null = null;
  private selectCb: ((ev: ReaderSelectionEvent) => void) | null = null;

  constructor(private readonly mountTo: HTMLElement) {}

  async open(source: File | string, initialAnchor?: Anchor | null): Promise<void> {
    const view = document.createElement('foliate-view') as View;
    view.style.width = '100%';
    view.style.height = '100%';
    this.mountTo.replaceChildren(view);
    this.view = view;

    view.addEventListener('load', (ev: Event) => {
      const detail = (ev as CustomEvent<{ doc: Document; index: number }>).detail;
      if (!detail) return;
      this.currentSectionIndex = detail.index;
      this.currentDocs.set(detail.index, detail.doc);
      this.attachSelectionListeners(detail.doc);

      // Block scripts in EPUB documents as a second line of defense beside CSP
      try {
        const { doc } = detail;
        for (const el of Array.from(doc.querySelectorAll('script'))) {
          el.remove();
        }
      } catch {
        // best-effort script stripping
      }

      // Redraw overlays for annotations now that this document is loaded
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
      this.relocateCb(
        { type: 'epub-cfi', cfi: detail.cfi ?? '', percentage: fraction },
        fraction,
      );
    });

    view.addEventListener('create-overlay', (ev: Event) => {
      const detail = (ev as CustomEvent<{ index: number }>).detail;
      if (!detail) return;
      const { index } = detail;
      // `create-overlay` fires before paginator assigns its current view reference.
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

  private attachSelectionListeners(doc: Document) {
    if (this.attachedDocs.has(doc)) return;
    const handleSelection = () => {
      window.setTimeout(() => this.emitSelection(doc), 0);
    };
    doc.addEventListener('mouseup', handleSelection);
    doc.addEventListener('touchend', handleSelection);
    doc.addEventListener('keyup', handleSelection);
    this.attachedDocs.set(doc, () => {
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
    await this.view?.next();
  }

  async prev(): Promise<void> {
    await this.view?.prev();
  }

  applySettings(settings: ReaderSettings): void {
    this.settings = settings;
    const renderer = this.view?.renderer;
    if (!renderer) return;
    const theme = {
      light: { bg: '#ffffff', fg: '#111827' },
      sepia: { bg: '#f5ecd9', fg: '#3b2f2f' },
      dark: { bg: '#1f2937', fg: '#e5e7eb' },
      oled: { bg: '#000000', fg: '#f3f4f6' },
    }[settings.theme];
    renderer.setAttribute('flow', settings.flow);
    renderer.setStyles?.(
      `html { font-size: ${settings.fontSize}px; line-height: ${settings.lineHeight}; background: ${theme.bg}; color: ${theme.fg}; }
       body { background: ${theme.bg}; color: ${theme.fg}; }`,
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

  onRelocate(cb: (anchor: Anchor, percentage: number) => void): void {
    this.relocateCb = cb;
  }

  onSelect(cb: (ev: ReaderSelectionEvent) => void): void {
    this.selectCb = cb;
  }

  destroy(): void {
    for (const cleanup of this.attachedDocs.values()) cleanup();
    this.attachedDocs.clear();
    this.currentDocs.clear();
    this.view?.close();
    this.view?.remove();
    this.view = null;
    this.relocateCb = null;
    this.selectCb = null;
  }
}
