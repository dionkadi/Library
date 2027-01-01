import { describe, expect, it } from 'vitest';
import { flattenPdfOutline, type PdfOutlineItem } from '../pdfOutline';
import { buildEpubStylesCss } from '../epubStyles';
import {
  resolveBookRelativeFootnoteHref,
  resolveRelativeBookHref,
} from '../epubFootnote';
import type { ReaderSettings } from '../types';

const baseSettings: ReaderSettings = {
  flow: 'paginated',
  theme: 'light',
  fontSize: 18,
  lineHeight: 1.75,
  fontFamily: 'serif',
  pageWidth: 'medium',
  columns: 'auto',
  pageAnimation: 'flip',
  keepAwake: false,
};

describe('flattenPdfOutline', () => {
  it('flattens nested outline items preserving order and depth', () => {
    const outline: PdfOutlineItem[] = [
      {
        title: 'Chapter 1',
        dest: 'ch1',
        items: [
          { title: 'Section 1.1', dest: ['page-ref-2', { name: 'XYZ' }] },
          {
            title: 'Section 1.2',
            dest: 'sec12',
            items: [{ title: 'Subsection 1.2.1', dest: ['page-ref-3'] }],
          },
        ],
      },
      { title: 'Chapter 2', dest: 'ch2' },
    ];

    const resolve = (dest: unknown): number | null => {
      if (dest === 'ch1') return 1;
      if (dest === 'ch2') return 6;
      if (dest === 'sec12') return 3;
      if (Array.isArray(dest)) {
        const ref = dest[0];
        if (ref === 'page-ref-2') return 2;
        if (ref === 'page-ref-3') return 4;
      }
      return null;
    };

    expect(flattenPdfOutline(outline, resolve)).toEqual([
      { label: 'Chapter 1', href: 'page:1', depth: 0, page: 1 },
      { label: 'Section 1.1', href: 'page:2', depth: 1, page: 2 },
      { label: 'Section 1.2', href: 'page:3', depth: 1, page: 3 },
      { label: 'Subsection 1.2.1', href: 'page:4', depth: 2, page: 4 },
      { label: 'Chapter 2', href: 'page:6', depth: 0, page: 6 },
    ]);
  });

  it('handles string destinations resolved via getDestination and arrays via getPageIndex', () => {
    const destinations: Record<string, unknown> = {
      intro: ['ref-intro'],
    };
    const pageIndexes: Record<string, number> = { 'ref-intro': 0, 'ref-two': 4 };
    const resolve = (dest: unknown): number | null => {
      const resolved = typeof dest === 'string' ? destinations[dest] : dest;
      if (!Array.isArray(resolved)) return null;
      const ref = resolved[0];
      if (typeof ref !== 'string') return null;
      const index = pageIndexes[ref];
      return typeof index === 'number' ? index + 1 : null;
    };
    const outline: PdfOutlineItem[] = [
      { title: 'Intro', dest: 'intro' },
      { title: 'Two', dest: ['ref-two'] },
    ];
    const flat = flattenPdfOutline(outline, resolve);
    expect(flat.map((e) => e.page)).toEqual([1, 5]);
  });

  it('skips unresolvable entries while preserving children at the correct depth', () => {
    const outline: PdfOutlineItem[] = [
      {
        title: 'Unresolved parent',
        dest: 'missing',
        items: [
          { title: 'Resolved child', dest: 'ok' },
          { title: 'Unresolved child', dest: 'missing-2' },
          { title: '   ', dest: 'ok' },
        ],
      },
      { title: 'No dest' },
    ];
    const flat = flattenPdfOutline(outline, (dest) => (dest === 'ok' ? 7 : null));
    expect(flat).toEqual([
      { label: 'Resolved child', href: 'page:7', depth: 1, page: 7 },
      { label: '第 7 页', href: 'page:7', depth: 1, page: 7 },
    ]);
  });

  it('returns an empty list for null/empty outlines', () => {
    expect(flattenPdfOutline(null, () => 1)).toEqual([]);
    expect(flattenPdfOutline(undefined)).toEqual([]);
    expect(flattenPdfOutline([])).toEqual([]);
  });
});

describe('buildEpubStylesCss', () => {
  it('enables automatic hyphenation and defaults paragraph alignment to justify', () => {
    const css = buildEpubStylesCss(baseSettings);
    expect(css).toContain('hyphens: auto');
    expect(css).toContain('text-align: justify');
    expect(css).not.toContain('text-align: left');
    expect(css).toContain('font-size: 18px');
    expect(css).toContain('line-height: 1.75');
  });

  it('supports selectable left alignment while preserving typography, font, and theme tokens', () => {
    const settings: ReaderSettings = {
      ...baseSettings,
      theme: 'dark',
      fontSize: 20,
      lineHeight: 2.0,
      fontFamily: 'sans',
      textAlign: 'left',
    };
    const css = buildEpubStylesCss(settings);
    expect(css).toContain('hyphens: auto');
    expect(css).toContain('text-align: left');
    expect(css).not.toContain('text-align: justify');
    expect(css).toContain('font-size: 20px');
    expect(css).toContain('line-height: 2');
    expect(css).toContain('--theme-bg-color: #1b1f27');
    expect(css).toContain('background: #1b1f27');
    expect(css).toContain('color: #e2e6ed');
    expect(css).toContain('PingFang SC');
  });

  it('honors explicit justify alignment', () => {
    const css = buildEpubStylesCss({ ...baseSettings, textAlign: 'justify' });
    expect(css).toContain('text-align: justify');
    expect(css).not.toContain('text-align: left');
  });
});

describe('EPUB footnote href resolution', () => {
  it('resolves relative hrefs against the current root-relative section path', () => {
    expect(resolveRelativeBookHref('OEBPS/text/chapter1.xhtml', 'notes.xhtml#fn1')).toBe(
      'OEBPS/text/notes.xhtml#fn1',
    );
    expect(resolveRelativeBookHref('OEBPS/text/chapter1.xhtml', '../notes/notes.xhtml#fn2')).toBe(
      'OEBPS/notes/notes.xhtml#fn2',
    );
    expect(resolveRelativeBookHref('OEBPS/text/chapter1.xhtml', './notes.xhtml#fn3')).toBe(
      'OEBPS/text/notes.xhtml#fn3',
    );
    expect(resolveRelativeBookHref('OEBPS/text/chapter1.xhtml', '#fn4')).toBe(
      'OEBPS/text/chapter1.xhtml#fn4',
    );
    expect(resolveRelativeBookHref('chapter1.xhtml', '../notes.xhtml#fn5')).toBe('notes.xhtml#fn5');
  });

  it('prefers section.resolveHref and yields a root-relative href accepted by book.resolveHref', () => {
    const section = {
      id: 'OEBPS/text/chapter1.xhtml',
      resolveHref: (href: string) =>
        resolveRelativeBookHref('OEBPS/text/chapter1.xhtml', href),
    };
    const resolved = resolveBookRelativeFootnoteHref(section, '../notes/notes.xhtml#fn1');
    expect(resolved).toBe('OEBPS/notes/notes.xhtml#fn1');

    const manifest = new Map<string, number>([
      ['OEBPS/text/chapter1.xhtml', 0],
      ['OEBPS/notes/notes.xhtml', 3],
    ]);
    const fakeBook = {
      resolveHref: (bookHref: string) => {
        const path = bookHref.split('#')[0];
        const index = manifest.get(path);
        if (index === undefined) return null;
        return { index };
      },
    };
    const target = fakeBook.resolveHref(resolved);
    expect(target).not.toBeNull();
    expect(target?.index).toBe(3);
  });

  it('falls back to relative path resolution when section.resolveHref is absent or fails', () => {
    expect(
      resolveBookRelativeFootnoteHref(
        { id: 'OEBPS/text/chapter1.xhtml' },
        '../notes/notes.xhtml#fn1',
      ),
    ).toBe('OEBPS/notes/notes.xhtml#fn1');
    expect(
      resolveBookRelativeFootnoteHref(
        {
          id: 'OEBPS/text/chapter1.xhtml',
          resolveHref: () => {
            throw new Error('boom');
          },
        },
        'notes.xhtml#fn1',
      ),
    ).toBe('OEBPS/text/notes.xhtml#fn1');
    expect(
      resolveBookRelativeFootnoteHref(
        { id: 'OEBPS/text/chapter1.xhtml' },
        '#same-doc',
      ),
    ).toBe('OEBPS/text/chapter1.xhtml#same-doc');
  });
});
