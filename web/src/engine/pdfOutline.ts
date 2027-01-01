import type { TocEntry } from './types';

export interface PdfOutlineItem {
  title?: string;
  dest?: unknown;
  items?: PdfOutlineItem[] | null;
}

export type PdfDestPageResolver = (dest: unknown) => number | null | undefined;

/**
 * Flatten a nested PDF.js outline into flat TOC entries.
 *
 * `resolveDest` receives each raw outline destination (a named destination
 * string or a destination array) and returns a 1-based page number (or null
 * when it cannot be resolved). Unresolvable items are skipped, but their
 * children are still emitted at their natural nesting depth.
 */
export function flattenPdfOutline(
  outline: PdfOutlineItem[] | null | undefined,
  resolveDest?: PdfDestPageResolver,
  depth = 0,
  out: TocEntry[] = [],
): TocEntry[] {
  if (!outline?.length) return out;
  for (const item of outline) {
    if (!item) continue;
    const dest = item.dest;
    let resolvedPage: number | null = null;
    if (dest !== undefined && dest !== null && resolveDest) {
      const resolved = resolveDest(dest);
      if (typeof resolved === 'number' && Number.isFinite(resolved) && resolved >= 1) {
        resolvedPage = Math.floor(resolved);
      }
    }
    if (resolvedPage !== null) {
      const label = (item.title ?? '').trim() || `第 ${resolvedPage} 页`;
      out.push({
        label,
        href: `page:${resolvedPage}`,
        depth,
        page: resolvedPage,
      });
    }
    if (Array.isArray(item.items) && item.items.length > 0) {
      flattenPdfOutline(item.items, resolveDest, depth + 1, out);
    }
  }
  return out;
}
