import 'foliate-js/view.js';
import type { View, FoliateLocation, FoliateTocItem } from 'foliate-js/view.js';
import { Overlayer } from 'foliate-js/overlayer.js';
import type {
  Anchor,
  AnnotationScreenRect,
  PageSnapshot,
  ReaderEngine,
  ReaderFootnoteEvent,
  ReaderImageClickEvent,
  ReaderSettings,
  ReaderSelectionEvent,
  ReaderSwipeEvent,
  RelocateMeta,
  SearchMatch,
  TocEntry,
} from './types';
import { findQuoteOffsets } from './cfiFallback';
import { themeHighlightColor } from './colors';
import { rangeFromTextOffsets } from './textRange';
import { convertXhtmlToHtml } from './xhtmlToHtml';
import { buildEpubStylesCss } from './epubStyles';
import {
  resolveBookRelativeFootnoteHref,
  type FoliateFootnoteBookLike,
} from './epubFootnote';
import {
  acquireIframeSrcdocBridge,
  registerIframeSrcdoc,
  unregisterIframeSrcdoc,
} from './iframeSrcdocBridge';

export { buildEpubStylesCss } from './epubStyles';

const OPS_NS = 'http://www.idpf.org/2007/ops';
const NOTEREF_TYPES = new Set(['noteref', 'biblioref', 'glossref']);
const NOTEREF_ROLES = new Set(['doc-noteref', 'doc-biblioref', 'doc-glossref']);
const FOOTNOTE_TYPES = new Set([
  'footnote',
  'endnote',
  'rearnote',
  'note',
  'biblioentry',
  'glossdef',
]);
const FOOTNOTE_ROLES = new Set([
  'doc-footnote',
  'doc-endnote',
  'doc-note',
  'doc-biblioentry',
  'doc-glossdef',
]);
const INLINE_TAGS = new Set([
  'a',
  'span',
  'sup',
  'sub',
  'em',
  'strong',
  'i',
  'b',
  'small',
  'big',
  'code',
  's',
  'u',
]);
const BLOCK_TAGS = new Set([
  'p',
  'div',
  'li',
  'blockquote',
  'tr',
  'section',
  'aside',
  'article',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'figcaption',
  'table',
]);

function getEpubTypes(el: Element): Set<string> {
  let raw = '';
  try {
    raw = el.getAttribute('epub:type') ?? '';
  } catch {
    raw = '';
  }
  if (!raw) {
    try {
      raw = el.getAttributeNS(OPS_NS, 'type') ?? '';
    } catch {
      raw = '';
    }
  }
  return new Set(raw.split(/\s+/).filter(Boolean));
}

function getAttrTokens(el: Element, name: string): Set<string> {
  const raw = el.getAttribute(name) ?? '';
  return new Set(raw.split(/\s+/).filter(Boolean));
}

function fragmentIdFromHref(href: string): string {
  const idx = href.indexOf('#');
  if (idx < 0) return '';
  const raw = href.slice(idx + 1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function decodeSafePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function findElementById(doc: Document, id: string): Element | null {
  if (!id) return null;
  try {
    const el = doc.getElementById(id);
    if (el) return el;
  } catch {
    // fall through to attribute lookup
  }
  try {
    const escaped = id.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return doc.querySelector(`[id="${escaped}"]`);
  } catch {
    return null;
  }
}

function isFootnoteishTarget(el: Element): boolean {
  const types = getEpubTypes(el);
  const roles = getAttrTokens(el, 'role');
  for (const t of types) if (FOOTNOTE_TYPES.has(t)) return true;
  for (const r of roles) if (FOOTNOTE_ROLES.has(r)) return true;
  const tag = el.tagName.toLowerCase();
  if (tag === 'aside') return true;
  const marker = `${el.id} ${el.getAttribute('class') ?? ''}`.toLowerCase();
  return /footnote|endnote|rearnote|noteref|biblioentry/.test(marker);
}

function isFootnoteReference(a: Element, doc: Document): boolean {
  const types = getEpubTypes(a);
  const roles = getAttrTokens(a, 'role');
  for (const t of types) if (NOTEREF_TYPES.has(t)) return true;
  for (const r of roles) if (NOTEREF_ROLES.has(r)) return true;
  const href = a.getAttribute('href') ?? '';
  if (!href.includes('#')) return false;
  if (!href.startsWith('#')) return false;
  const target = findElementById(doc, fragmentIdFromHref(href));
  if (!target) return false;
  if (isFootnoteishTarget(target)) return true;
  return false;
}

function isBacklink(el: Element): boolean {
  const types = getEpubTypes(el);
  if (types.has('backlink')) return true;
  const roles = getAttrTokens(el, 'role');
  return roles.has('doc-backlink');
}

/** Convert a footnote element into safe plain text with paragraph breaks. */
function elementToPlainText(root: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? '');
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') return;
    if (isBacklink(el)) return;
    if (tag === 'br') {
      parts.push('\n');
      return;
    }
    const block = BLOCK_TAGS.has(tag);
    if (block) parts.push('\n');
    for (const child of Array.from(el.childNodes)) walk(child);
    if (block) parts.push('\n');
  };
  walk(root);
  return parts
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractFootnoteElement(target: Element, doc: Document): Element {
  let el = target;
  while (INLINE_TAGS.has(el.tagName.toLowerCase())) {
    const parent = el.parentElement;
    if (!parent || parent === doc.body) break;
    el = parent;
  }
  return el;
}

function extractFootnoteContent(doc: Document, href: string): string | null {
  const id = fragmentIdFromHref(href);
  if (!id) return null;
  const target = findElementById(doc, id);
  if (!target) return null;
  return elementToPlainText(extractFootnoteElement(target, doc));
}

function buildSpineFallbackToc(
  sections?: Array<{ id: string; linear?: string }>,
): TocEntry[] {
  if (!sections?.length) return [];
  const out: TocEntry[] = [];
  sections.forEach((section, index) => {
    const href = section.id?.trim();
    if (!href) return;
    let base = href.split('/').pop() ?? href;
    base = base.replace(/\.[^./]+$/, '');
    try {
      base = decodeURIComponent(base);
    } catch {
      // keep raw
    }
    const label = base.replace(/[_]+/g, ' ').trim() || `第 ${index + 1} 节`;
    out.push({ label, href, depth: 0 });
  });
  return out;
}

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
  private imageClickCb: ((ev: ReaderImageClickEvent) => void) | null = null;
  private footnoteCb: ((ev: ReaderFootnoteEvent) => void) | null = null;
  private userInteractionCb: (() => void) | null = null;
  private searchToken = 0;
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
  private rendererTouchCleanup: (() => void) | null = null;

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
      this.attachDocListeners(detail.doc, detail.index);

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
      this.ensureRendererTouchGuard();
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
      const rawFraction = detail.fraction;
      const fraction =
        typeof rawFraction === 'number' && Number.isFinite(rawFraction)
          ? Math.max(0, Math.min(1, rawFraction))
          : 0;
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

    const primaryToc = flattenToc(view.book?.toc);
    this.toc =
      primaryToc.length > 0 ? primaryToc : buildSpineFallbackToc(bookAny?.sections);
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

  async *search(query: string, signal?: AbortSignal): AsyncGenerator<SearchMatch> {
    const view = this.view;
    const q = query.trim();
    if (!view || !q) return;
    type FoliateSearchExcerpt = { pre?: string; match?: string; post?: string };
    type FoliateSearchSubitem = { cfi?: string; excerpt?: FoliateSearchExcerpt };
    type FoliateSearchResult =
      | string
      | { progress?: number }
      | { index?: number; label?: string; subitems?: FoliateSearchSubitem[] }
      | FoliateSearchSubitem;
    const viewAny = view as unknown as {
      search?: (opts: { query: string }) => AsyncGenerator<FoliateSearchResult>;
      clearSearch?: () => void;
    };
    if (typeof viewAny.search !== 'function') return;

    const token = ++this.searchToken;
    const mapMatch = (
      sub: FoliateSearchSubitem,
      label?: string,
      fallbackId?: string,
    ): SearchMatch | null => {
      const cfi = sub.cfi ?? '';
      if (!cfi) return null;
      const ex = sub.excerpt ?? {};
      const prefix = ex.pre ?? '';
      const match = ex.match ?? '';
      const suffix = ex.post ?? '';
      return {
        id: `epub:${cfi}${fallbackId ? `:${fallbackId}` : ''}`,
        cfi,
        href: cfi,
        label,
        excerpt: `${prefix}${match}${suffix}`,
        prefix,
        match,
        suffix,
      };
    };

    try {
      for await (const result of viewAny.search({ query: q })) {
        if (signal?.aborted || token !== this.searchToken) break;
        if (result === 'done') return;
        if (!result || typeof result !== 'object') continue;
        const group = result as {
          label?: string;
          subitems?: FoliateSearchSubitem[];
          cfi?: string;
          excerpt?: FoliateSearchExcerpt;
        };
        if (Array.isArray(group.subitems)) {
          let subIndex = 0;
          for (const sub of group.subitems) {
            if (signal?.aborted || token !== this.searchToken) break;
            const match = mapMatch(sub, group.label, String(subIndex));
            subIndex += 1;
            if (match) yield match;
          }
          // Do not pull the next section out of foliate's search generator
          // once this search has been aborted or superseded.
          if (signal?.aborted || token !== this.searchToken) break;
        } else if (typeof group.cfi === 'string') {
          const match = mapMatch(group as FoliateSearchSubitem, group.label);
          if (match) yield match;
          if (signal?.aborted || token !== this.searchToken) break;
        }
      }
    } finally {
      // Only clear the view's search highlights if this invocation is still
      // the active search (a newer search clears on its own start).
      if (signal?.aborted && token === this.searchToken) {
        try {
          viewAny.clearSearch?.();
        } catch {
          // ignore
        }
      }
    }
  }

  clearSearch(): void {
    this.searchToken += 1;
    try {
      const viewAny = this.view as unknown as { clearSearch?: () => void } | null;
      viewAny?.clearSearch?.();
    } catch {
      // ignore
    }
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

  private async resolveFootnoteContentAsync(
    doc: Document,
    href: string,
    sectionIndex: number,
  ): Promise<string> {
    // Same-document fragment links never need cross-section resolution.
    if (href.startsWith('#')) {
      return extractFootnoteContent(doc, href) ?? '';
    }

    const view = this.view as unknown as { book?: FoliateFootnoteBookLike } | null;
    const book = view?.book;
    const sections = book?.sections;
    const currentSection =
      sections?.[sectionIndex] ?? sections?.[this.currentSectionIndex];
    const bookRelativeHref = resolveBookRelativeFootnoteHref(currentSection, href);
    const fragment = fragmentIdFromHref(href) || fragmentIdFromHref(bookRelativeHref);

    try {
      const resolved = book?.resolveHref?.(bookRelativeHref);
      let targetIndex =
        typeof resolved?.index === 'number' && resolved.index >= 0 ? resolved.index : -1;
      const resolvedSection =
        targetIndex >= 0 ? sections?.[targetIndex] : undefined;
      if (
        (targetIndex < 0 || !resolvedSection || typeof resolvedSection.createDocument !== 'function') &&
        sections?.length
      ) {
        // `book.resolveHref` matches manifest hrefs exactly; if it still misses
        // (e.g. percent-encoding differences), match the resolved path directly
        // against the spine section ids.
        const wantedPath = decodeSafePath(bookRelativeHref.split('#')[0] ?? '');
        targetIndex = sections.findIndex(
          (section) =>
            Boolean(section.id) &&
            decodeSafePath((section.id ?? '').split('#')[0] ?? '') === wantedPath,
        );
      }

      if (targetIndex >= 0) {
        const section = sections?.[targetIndex];
        if (section && typeof section.createDocument === 'function') {
          const otherDoc = await section.createDocument();
          let target: Element | null = null;
          if (fragment) {
            target = findElementById(otherDoc, fragment);
          }
          if (!target && resolved && resolved.index === targetIndex && resolved.anchor) {
            const anchored = resolved.anchor(otherDoc);
            if (anchored) {
              const node = anchored as Node;
              if (node.nodeType === 1) {
                target = node as Element;
              } else if (node.nodeType === 3) {
                target = node.parentElement;
              } else if (node.nodeType === 11) {
                target = (node as DocumentFragment).firstElementChild;
              } else if ((anchored as Range).commonAncestorContainer) {
                const common = (anchored as Range).commonAncestorContainer;
                target = common.nodeType === 1 ? (common as Element) : common.parentElement;
              }
            }
          }
          if (target) {
            return elementToPlainText(extractFootnoteElement(target, otherDoc));
          }
        }
      }
    } catch {
      // fall through to same-document lookup below
    }
    return extractFootnoteContent(doc, href) ?? '';
  }

  private attachDocListeners(doc: Document, sectionIndex: number) {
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
      if (target?.closest?.('a, button, input, summary, details, video, audio')) {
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
      const viewportY = e.clientY + (frameRect?.top ?? 0);
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      const xRatio = viewportX / vw;
      const yRatio = viewportY / vh;
      const isMobile = vw < 768;
      let zone: 'left' | 'center' | 'right';
      if (isMobile) {
        // Ergonomic single-handed mobile zones: center box toggles chrome,
        // left band turns back, right band + lower/upper thumb comfort bands turn forward.
        if (xRatio < 0.3) {
          zone = 'left';
        } else if (xRatio > 0.7 || yRatio > 0.76 || yRatio < 0.24) {
          zone = 'right';
        } else {
          zone = 'center';
        }
      } else {
        zone = xRatio < 0.26 ? 'left' : xRatio > 0.74 ? 'right' : 'center';
      }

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

    // Capture-phase click interception for footnote pop-ups and image lightbox.
    // Runs before foliate's own link navigation handler so footnote anchors do
    // not navigate away, and before our bubble tap handler so image taps never
    // trigger a page turn.
    const handleClickCapture = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as Element | null;
      if (!target || typeof target.closest !== 'function') return;
      const sel = doc.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
      if (pointerDownPos) {
        const dx = Math.abs(e.clientX - pointerDownPos.x);
        const dy = Math.abs(e.clientY - pointerDownPos.y);
        if (dx > 8 || dy > 8) return;
      }

      const anchorEl = target.closest('a[href]');
      if (anchorEl && this.footnoteCb && isFootnoteReference(anchorEl, doc)) {
        const href = anchorEl.getAttribute('href') ?? '';
        if (href) {
          e.preventDefault();
          e.stopPropagation();
          this.cancelPendingTaps();
          this.suppressAnnotationTapUntil = Date.now() + 300;
          const label =
            (anchorEl.textContent ?? '').replace(/\s+/g, ' ').trim() || '注释';
          const content = extractFootnoteContent(doc, href);
          if (content !== null) {
            this.footnoteCb({ label, href, content });
          } else {
            void this.resolveFootnoteContentAsync(doc, href, sectionIndex)
              .then((resolved) => {
                this.footnoteCb?.({ label, href, content: resolved });
              })
              .catch(() => {
                this.footnoteCb?.({ label, href, content: '' });
              });
          }
          return;
        }
      }

      const img = target.closest('img') as HTMLImageElement | null;
      if (img && this.imageClickCb) {
        const rawSrc = img.currentSrc || img.getAttribute('src') || '';
        if (rawSrc) {
          let src = rawSrc;
          try {
            src = new URL(rawSrc, doc.baseURI).href;
          } catch {
            // keep raw src (e.g. data:/blob: URLs)
          }
          const rect = img.getBoundingClientRect();
          const frameRect = (doc.defaultView?.frameElement as HTMLElement | null)?.getBoundingClientRect();
          e.preventDefault();
          e.stopPropagation();
          this.cancelPendingTaps();
          this.suppressAnnotationTapUntil = Date.now() + 300;
          this.imageClickCb({
            src,
            alt: img.getAttribute('alt') ?? img.alt ?? '',
            rect: {
              x: rect.left + (frameRect?.left ?? 0),
              y: rect.top + (frameRect?.top ?? 0),
              width: rect.width,
              height: rect.height,
            },
          });
          return;
        }
      }
    };

    // Forward keyboard shortcuts when focus is inside the EPUB iframe
    const handleKeyDown = (e: KeyboardEvent) => {
      this.userInteractionCb?.();
      this.keyDownCb?.(e);
    };

    // Smooth finger-coupled horizontal swipe inside EPUB iframe.
    // Runs in capture phase and stops propagation to foliate-paginator's native
    // touch-scroll listeners whenever we are not in 'slide' or 'scrolled' mode,
    // guaranteeing the underlying page stays 100% stationary during paper-curl drags.
    const shouldLockPaginatorTouch = () =>
      this.settings?.flow !== 'scrolled' && (this.settings?.pageAnimation ?? 'flip') !== 'slide';

    const handleTouchStart = (e: TouchEvent) => {
      this.userInteractionCb?.();
      if (shouldLockPaginatorTouch()) {
        e.stopImmediatePropagation();
      }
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
      const frameRect = (doc.defaultView?.frameElement as HTMLElement | null)?.getBoundingClientRect();
      const vw = window.innerWidth || 390;
      const mappedX = t.clientX + (frameRect?.left ?? 0);
      // Real browser touches in a scrolled foliate iframe report iframe-local clientX
      // (`mappedX ∈ [0, vw]`); viewport-relative synthetic touches fall back to `t.clientX`.
      const viewportStartX = mappedX >= 0 && mappedX <= vw ? mappedX : t.clientX;
      // Leave 16px system edge-back gesture guard on phones so we don't fight OS navigation
      if (vw < 768 && (viewportStartX < 16 || viewportStartX > vw - 16)) {
        touchState = null;
        return;
      }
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
      const lockPaginator = shouldLockPaginatorTouch();
      if (lockPaginator) {
        e.stopImmediatePropagation();
      }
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
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          touchState.locked = true;
        } else if (Math.abs(dy) > 14) {
          touchState = null;
          return;
        }
      }

      if (touchState.locked) {
        e.preventDefault();
        this.swipeCb({
          phase: 'move',
          dx,
          vx: touchState.vx,
          viewportWidth: window.innerWidth || 390,
        });
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      const lockPaginator = shouldLockPaginatorTouch();
      if (lockPaginator) {
        e.stopImmediatePropagation();
      }
      const state = touchState;
      touchState = null;
      if (!state || !state.locked || !this.swipeCb) {
        // Because capture stopImmediatePropagation prevents the bubble touchend
        // selection listener from firing, preserve touch text selection explicitly.
        if (lockPaginator) handleSelection();
        return;
      }
      const anim = this.settings?.pageAnimation ?? 'flip';
      if (anim === 'slide') return;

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

    const handleTouchCancel = (e: TouchEvent) => {
      if (shouldLockPaginatorTouch()) {
        e.stopImmediatePropagation();
      }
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
    doc.addEventListener('click', handleClickCapture, true);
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
      doc.removeEventListener('click', handleClickCapture, true);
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
    const rawFraction = this.view.lastLocation?.fraction;
    const fraction =
      typeof rawFraction === 'number' && Number.isFinite(rawFraction)
        ? Math.max(0, Math.min(1, rawFraction))
        : 0;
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
          ? '560px'
          : settings.pageWidth === 'wide'
            ? '780px'
            : '660px'
        : settings.pageWidth === 'narrow'
          ? '500px'
          : settings.pageWidth === 'wide'
            ? '680px'
            : '580px';

    setAttrIfChanged('flow', settings.flow);
    setAttrIfChanged('max-column-count', maxCols);
    setAttrIfChanged('max-inline-size', widthPx);
    setAttrIfChanged('max-block-size', '920px');
    // Golden book page gutters: 12% gap on 390px phone yields ~23px breathing margins
    // (Apple Books / WeRead proportion); 9% on 2-page spread keeps text clear of spine.
    setAttrIfChanged('gap', isNarrowMobile ? '12%' : colSetting === 1 ? '10%' : '9%');
    // Generous vertical book margins with clean ~18px clearance from running folio
    setAttrIfChanged(
      'margin',
      settings.flow === 'scrolled' ? '72px' : isNarrowMobile ? '46px' : '66px',
    );

    this.ensureRendererTouchGuard();

    // Setting `--theme-bg-color` on `:root` tells foliate-paginator's `#replaceBackground`
    // to paint the full-bleed viewport gutter in `theme.bg`, eliminating white sidebars.
    renderer.setStyles?.(buildEpubStylesCss(settings));
  }

  /**
   * Intercept foliate-paginator's own host-level touch handlers (for touches starting
   * in the page margins outside the chapter iframe) so non-slide modes never shift
   * `#container.scrollLeft` horizontally during a swipe gesture.
   */
  private ensureRendererTouchGuard() {
    if (this.rendererTouchCleanup) return;
    const renderer = this.view?.renderer as HTMLElement | undefined;
    if (!renderer || typeof renderer.addEventListener !== 'function') return;

    let hostTouch: {
      startX: number;
      startY: number;
      lastX: number;
      lastT: number;
      vx: number;
      locked: boolean;
    } | null = null;

    const shouldLock = () =>
      this.settings?.flow !== 'scrolled' && (this.settings?.pageAnimation ?? 'flip') !== 'slide';

    const onStart = (e: TouchEvent) => {
      this.userInteractionCb?.();
      if (!shouldLock()) return;
      e.stopImmediatePropagation();
      if (!this.swipeCb || e.touches.length !== 1 || (window.visualViewport?.scale ?? 1) > 1.05) {
        hostTouch = null;
        return;
      }
      const t = e.touches[0];
      const vw = window.innerWidth || 390;
      if (vw < 768 && (t.clientX < 16 || t.clientX > vw - 16)) {
        hostTouch = null;
        return;
      }
      hostTouch = {
        startX: t.screenX,
        startY: t.screenY,
        lastX: t.screenX,
        lastT: e.timeStamp || Date.now(),
        vx: 0,
        locked: false,
      };
    };

    const onMove = (e: TouchEvent) => {
      if (!shouldLock()) return;
      e.stopImmediatePropagation();
      if (!hostTouch || !this.swipeCb) return;
      if (e.touches.length !== 1 || (window.visualViewport?.scale ?? 1) > 1.05) {
        if (hostTouch.locked) {
          this.swipeCb({ phase: 'cancel', dx: 0, vx: 0, viewportWidth: window.innerWidth || 390 });
        }
        hostTouch = null;
        return;
      }
      const t = e.touches[0];
      const dx = t.screenX - hostTouch.startX;
      const dy = t.screenY - hostTouch.startY;
      const now = e.timeStamp || Date.now();
      const dt = Math.max(1, now - hostTouch.lastT);
      hostTouch.vx = (t.screenX - hostTouch.lastX) / dt;
      hostTouch.lastX = t.screenX;
      hostTouch.lastT = now;

      if (!hostTouch.locked) {
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          hostTouch.locked = true;
        } else if (Math.abs(dy) > 14) {
          hostTouch = null;
          return;
        }
      }
      if (hostTouch.locked) {
        e.preventDefault();
        this.swipeCb({
          phase: 'move',
          dx,
          vx: hostTouch.vx,
          viewportWidth: window.innerWidth || 390,
        });
      }
    };

    const onEnd = (e: TouchEvent) => {
      if (!shouldLock()) return;
      e.stopImmediatePropagation();
      const state = hostTouch;
      hostTouch = null;
      if (!state || !state.locked || !this.swipeCb) return;
      const t = e.changedTouches[0];
      const dx = (t?.screenX ?? state.lastX) - state.startX;
      const vw = window.innerWidth || 390;
      const commitByDist = Math.abs(dx) > vw * 0.18;
      const commitByVel = Math.abs(state.vx) > 0.32 && Math.abs(dx) > 24;
      const commitDir: 1 | -1 | 0 = commitByDist || commitByVel ? (dx < 0 ? 1 : -1) : 0;
      this.swipeCb({ phase: 'end', dx, vx: state.vx, viewportWidth: vw, commitDir });
    };

    const onCancel = (e: TouchEvent) => {
      if (!shouldLock()) return;
      e.stopImmediatePropagation();
      if (hostTouch?.locked) {
        this.swipeCb?.({ phase: 'cancel', dx: 0, vx: 0, viewportWidth: window.innerWidth || 390 });
      }
      hostTouch = null;
    };

    renderer.addEventListener('touchstart', onStart, { capture: true, passive: true });
    renderer.addEventListener('touchmove', onMove, { capture: true, passive: false });
    renderer.addEventListener('touchend', onEnd, { capture: true });
    renderer.addEventListener('touchcancel', onCancel, { capture: true });

    this.rendererTouchCleanup = () => {
      renderer.removeEventListener('touchstart', onStart, true);
      renderer.removeEventListener('touchmove', onMove, true);
      renderer.removeEventListener('touchend', onEnd, true);
      renderer.removeEventListener('touchcancel', onCancel, true);
    };
  }

  capturePageSnapshot(): PageSnapshot | null {
    const view = this.view;
    if (!view || this.settings?.flow === 'scrolled') return null;
    const contents = view.renderer?.getContents?.();
    const active = contents?.[0];
    const doc = active?.doc ?? this.currentDocs.get(this.currentSectionIndex);
    if (!doc || !doc.documentElement || !doc.body) return null;

    const frame = doc.defaultView?.frameElement as HTMLElement | null;
    if (!frame) return null;
    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const styles: string[] = [];
    for (const sheet of Array.from(doc.styleSheets)) {
      try {
        const rules = sheet.cssRules;
        if (rules) {
          let cssText = '';
          for (let i = 0; i < rules.length; i++) {
            cssText += `${rules[i].cssText}\n`;
          }
          if (cssText) styles.push(cssText);
        }
      } catch {
        // Fallback to inline <style> tags if cssRules access is restricted
      }
    }
    if (styles.length === 0) {
      for (const styleEl of Array.from(doc.querySelectorAll('style'))) {
        if (styleEl.textContent) styles.push(styleEl.textContent);
      }
    }

    const vw = typeof window !== 'undefined' ? window.innerWidth || rect.width : rect.width;
    const bg =
      doc.defaultView?.getComputedStyle(doc.documentElement).backgroundColor || '#ffffff';

    return {
      kind: 'epub-dom',
      rootStyleCssText: doc.documentElement.style.cssText,
      bodyStyleCssText: doc.body.style.cssText,
      styles,
      bodyHtml: doc.body.innerHTML,
      frameRect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
      bg,
      hasNextPageInChapter: rect.right > vw + 12,
      hasPrevPageInChapter: rect.left < -12,
      viewportWidth: vw,
    };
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

  onImageClick(cb: (ev: ReaderImageClickEvent) => void): void {
    this.imageClickCb = cb;
  }

  onFootnote(cb: (ev: ReaderFootnoteEvent) => void): void {
    this.footnoteCb = cb;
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
    this.searchToken += 1;
    this.activePageAnim?.cancel();
    this.cancelPulse();
    this.cancelPendingTaps();
    this.annotationIdByKey.clear();
    this.annotationElements.clear();
    this.rendererTouchCleanup?.();
    this.rendererTouchCleanup = null;
    for (const cleanup of this.attachedDocs.values()) cleanup();
    this.attachedDocs.clear();
    this.currentDocs.clear();
    this.toc = [];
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
    this.imageClickCb = null;
    this.footnoteCb = null;
    this.userInteractionCb = null;
    this.tapCb = null;
    this.keyDownCb = null;
    this.swipeCb = null;
    this.wheelTurnCb = null;
  }
}
