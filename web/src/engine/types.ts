export type Anchor =
  | { type: 'epub-cfi'; cfi: string; percentage: number }
  | { type: 'pdf-rect'; page: number; rects: [number, number, number, number][] };

export interface ReaderSettings {
  flow: 'paginated' | 'scrolled';
  theme: 'light' | 'sepia' | 'sage' | 'dark' | 'oled';
  fontSize: number;
  lineHeight: number;
  fontFamily?: 'serif' | 'kai' | 'sans' | 'publisher';
  pageWidth?: 'narrow' | 'medium' | 'wide';
  columns?: 'auto' | 1 | 2;
  pageAnimation?: 'flip' | 'slide' | 'fade' | 'none';
  keepAwake?: boolean;
  textAlign?: 'justify' | 'left';
  letterSpacing?: 'tight' | 'normal' | 'wide';
  paragraphSpacing?: 'compact' | 'comfortable' | 'relaxed';
  /** Software dimming multiplier (0.4 = dimmest night veil, 1.0 = full brightness). */
  brightness?: number;
}

export type PageSnapshot =
  | {
      kind: 'epub-dom';
      rootStyleCssText: string;
      bodyStyleCssText: string;
      styles: string[];
      bodyHtml: string;
      frameRect: { left: number; top: number; width: number; height: number };
      bg: string;
      hasNextPageInChapter: boolean;
      hasPrevPageInChapter: boolean;
      viewportWidth: number;
    }
  | {
      kind: 'pdf-canvas';
      canvas: HTMLCanvasElement;
      rect: { left: number; top: number; width: number; height: number };
      filter: string;
      bg: string;
    };

export interface TocEntry {
  label: string;
  href: string;
  depth: number;
  page?: number;
}

export interface RelocateMeta {
  chapterLabel?: string;
  chapterHref?: string;
  page?: number;
  pageCount?: number;
  columnCount?: number;
}

export interface ReaderSelectionEvent {
  quote: string;
  prefix: string;
  suffix: string;
  anchor: Anchor;
  screenRect: { x: number; y: number; width: number; height: number };
}

export interface AnnotationScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SearchMatch {
  id: string;
  excerpt: string;
  prefix?: string;
  match?: string;
  suffix?: string;
  cfi?: string;
  href?: string;
  page?: number;
  label?: string;
}

export interface ReaderImageClickEvent {
  src: string;
  alt: string;
  rect: AnnotationScreenRect;
}

export interface ReaderFootnoteEvent {
  label: string;
  href: string;
  content: string;
}

export interface ReaderAction {
  id: string;
  label: string;
  icon: string;
  placement: 'selection-popover' | 'side-panel';
  onTrigger: (ctx: { bookId: string; quote: string; anchor: Anchor }) => void;
}

export interface ReaderSwipeEvent {
  phase: 'move' | 'end' | 'cancel';
  dx: number;
  vx: number;
  viewportWidth: number;
  commitDir?: 1 | -1 | 0;
}

export interface ReaderEngine {
  open(source: File | string, initialAnchor?: Anchor | null): Promise<void>;
  goTo(anchor: Anchor): Promise<void>;
  goToHref?(href: string): Promise<void>;
  goToFraction?(fraction: number): Promise<void>;
  goToPage?(page: number): Promise<void>;
  getToc?(): TocEntry[];
  search?(query: string, signal?: AbortSignal): AsyncGenerator<SearchMatch>;
  clearSearch?(): void;
  next(): Promise<void>;
  prev(): Promise<void>;
  applySettings(settings: ReaderSettings): void;
  renderAnnotations(
    annotations: Array<{ id: string; anchor: Anchor; color: string; quote: string; prefix: string; suffix: string }>,
  ): void;
  onRelocate(cb: (anchor: Anchor, percentage: number, meta?: RelocateMeta) => void): void;
  onSelect(cb: (ev: ReaderSelectionEvent) => void): void;
  onAnnotationClick?(cb: (id: string, rect: AnnotationScreenRect) => void): void;
  onImageClick?(cb: (ev: ReaderImageClickEvent) => void): void;
  onFootnote?(cb: (ev: ReaderFootnoteEvent) => void): void;
  onUserInteraction?(cb: () => void): void;
  pulseAnnotation?(id: string): void;
  clearAnnotationPulse?(): void;
  onTap?(cb: (zone: 'left' | 'center' | 'right') => void): void;
  onKeyDown?(cb: (ev: KeyboardEvent) => void): void;
  onSwipe?(cb: (ev: ReaderSwipeEvent) => void): void;
  onWheelTurn?(cb: (dir: 1 | -1) => void): void;
  capturePageSnapshot?(): PageSnapshot | null;
  clearSelection?(): void;
  destroy(): void;
}
