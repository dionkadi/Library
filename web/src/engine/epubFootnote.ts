export interface FoliateFootnoteSectionLike {
  id?: string;
  resolveHref?: (href: string) => string | null | undefined;
  createDocument?: () => Promise<Document>;
}

export interface FoliateFootnoteBookLike {
  resolveHref?: (href: string) =>
    | { index?: number; anchor?: (doc: Document) => unknown }
    | null
    | undefined;
  sections?: FoliateFootnoteSectionLike[];
}

/** Resolve a relative in-book href against another root-relative in-book path. */
export function resolveRelativeBookHref(sectionHref: string, rawHref: string): string {
  const hashIndex = rawHref.indexOf('#');
  const rawPath = hashIndex >= 0 ? rawHref.slice(0, hashIndex) : rawHref;
  const hash = hashIndex >= 0 ? rawHref.slice(hashIndex) : '';
  const basePath = (sectionHref.split('#')[0] ?? '').trim();

  if (!rawPath) return `${basePath}${hash}`;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref) || rawHref.startsWith('//')) return rawHref;

  const baseDir = basePath.includes('/') ? basePath.slice(0, basePath.lastIndexOf('/') + 1) : '';
  const combined = rawPath.startsWith('/') ? rawPath.slice(1) : `${baseDir}${rawPath}`;
  const normalized: string[] = [];
  for (const segment of combined.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      normalized.pop();
      continue;
    }
    normalized.push(segment);
  }
  return `${normalized.join('/')}${hash}`;
}

/**
 * Resolve a footnote href as written in the current XHTML section into an
 * in-book href usable with foliate's `book.resolveHref`.
 *
 * Prefers foliate's `section.resolveHref` (which already knows the section's
 * manifest path) and falls back to pure relative path resolution.
 */
export function resolveBookRelativeFootnoteHref(
  currentSection: FoliateFootnoteSectionLike | undefined,
  rawHref: string,
): string {
  if (rawHref.startsWith('#')) {
    const basePath = (currentSection?.id ?? '').split('#')[0] ?? '';
    return `${basePath}${rawHref}`;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref) || rawHref.startsWith('//')) return rawHref;
  try {
    const resolved = currentSection?.resolveHref?.(rawHref);
    if (typeof resolved === 'string' && resolved.trim()) return resolved;
  } catch {
    // fall through to pure path resolution
  }
  if (currentSection?.id) return resolveRelativeBookHref(currentSection.id, rawHref);
  return rawHref;
}
