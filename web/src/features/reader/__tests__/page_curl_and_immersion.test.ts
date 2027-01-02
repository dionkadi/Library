import { describe, expect, it } from 'vitest';
import { computeCurlGeometry } from '../PageFlipOverlay';
import {
  mountPageSnapshot,
  rewriteEpubSnapshotCss,
  sanitizeSnapshotHtml,
} from '../pageSnapshotMount';
import { buildEpubStylesCss } from '../../../engine/epubStyles';
import { getReaderThemeStyle } from '../readerThemes';
import type { PageSnapshot } from '../../../engine/types';

describe('computeCurlGeometry (Apple Books / WeRead paper-peel optics)', () => {
  it('sweeps foldX monotonically from W to 0 for next-page turns with peaking arch shadow', () => {
    const start = computeCurlGeometry(1, 0, 400);
    const early = computeCurlGeometry(1, 0.2, 400);
    const mid = computeCurlGeometry(1, 0.5, 400);
    const end = computeCurlGeometry(1, 1, 400);

    expect(start.foldX).toBe(400);
    expect(start.backWidth).toBe(0);
    expect(early.foldX).toBeCloseTo(320, 4);
    expect(early.backWidth).toBeCloseTo(80, 4);
    expect(early.backLeft + early.backWidth).toBeCloseTo(early.foldX, 4);

    expect(mid.foldX).toBeCloseTo(200, 4);
    expect(mid.arch).toBeCloseTo(1, 4);
    // Compact Apple Books / WeRead cylinder keeps uncurled flat outgoing page visible on the left!
    expect(mid.backLeft).toBeGreaterThan(80);
    expect(mid.backWidth).toBeLessThanOrEqual(112);
    expect(mid.castShadowWidth).toBeGreaterThan(early.castShadowWidth);
    expect(mid.castShadowOpacity).toBeGreaterThan(0.8);

    const spreadMid = computeCurlGeometry(1, 0.5, 1280, true);
    expect(spreadMid.backWidth).toBeLessThanOrEqual(168);
    expect(spreadMid.backLeft).toBeGreaterThan(450);

    expect(end.foldX).toBe(0);
    expect(end.castShadowOpacity).toBeCloseTo(0, 4);
  });

  it('sweeps foldX monotonically from 0 to W for previous-page turns', () => {
    const start = computeCurlGeometry(-1, 0, 400);
    const mid = computeCurlGeometry(-1, 0.5, 400);
    const end = computeCurlGeometry(-1, 1, 400);

    expect(start.foldX).toBe(0);
    expect(mid.foldX).toBeCloseTo(200, 4);
    expect(mid.backWidth).toBeGreaterThan(40);
    expect(end.foldX).toBe(400);
    expect(end.castShadowOpacity).toBeCloseTo(0, 4);
  });
});

describe('pageSnapshotMount', () => {
  it('rewrites document selectors for Shadow DOM isolation and strips scripts/handlers', () => {
    const rewritten = rewriteEpubSnapshotCss(':root, html { font-size: 18px; } body p { color: #222; }');
    expect(rewritten).toContain('.epub-snap-root');
    expect(rewritten).toContain('.epub-snap-body p');

    const safe = sanitizeSnapshotHtml(
      '<p onclick="alert(1)">Hello</p><script>window.pwn=1</script>',
    );
    expect(safe).toContain('Hello');
    expect(safe).not.toContain('<script');
    expect(safe).not.toContain('onclick');
  });

  it('mounts an EPUB snapshot with mirrored bleed-through and optional pageShiftX peek', () => {
    const host = document.createElement('div');
    const snapshot: PageSnapshot = {
      kind: 'epub-dom',
      rootStyleCssText: 'width: 390px; height: 700px; overflow: hidden;',
      bodyStyleCssText: 'margin: 0;',
      styles: ['body { color: #1c1917; }'],
      bodyHtml: '<p>真实书页文字</p>',
      frameRect: { left: -390, top: 36, width: 1560, height: 700 },
      bg: '#ffffff',
      hasNextPageInChapter: true,
      hasPrevPageInChapter: true,
      viewportWidth: 390,
    };

    mountPageSnapshot(host, snapshot, { pageShiftX: -390, mirrored: true, contentOpacity: 0.14 });
    const shell = host.firstElementChild as HTMLElement;
    expect(shell).not.toBeNull();
    expect(shell.style.transform).toBe('scaleX(-1)');
    expect(shell.style.opacity).toBe('0.14');

    const root = shell.shadowRoot ?? shell;
    const frame = root.querySelector<HTMLElement>('.epub-snap-frame');
    expect(frame?.style.left).toBe('-780px');
    expect(root.textContent).toContain('真实书页文字');
  });
});

describe('editorial typography & zero-shift touch CSS', () => {
  it('generates kai font stack, sage paper theme, inter-ideograph justify, and pan-y touch lock', () => {
    const css = buildEpubStylesCss({
      flow: 'paginated',
      theme: 'sage',
      fontSize: 18,
      lineHeight: 1.8,
      fontFamily: 'kai',
      textAlign: 'justify',
      letterSpacing: 'wide',
      paragraphSpacing: 'relaxed',
      pageAnimation: 'flip',
    });

    expect(css).toContain('LXGW WenKai');
    expect(css).toContain('Kaiti SC');
    expect(css).toContain('--theme-bg-color: #e7efe4');
    expect(css).toContain('text-justify: inter-ideograph');
    expect(css).toContain('letter-spacing: 0.055em');
    expect(css).toContain('margin-bottom: 1.28em');
    expect(css).toContain('break-after: avoid');
    expect(css).toContain('touch-action: pan-y pinch-zoom');
    expect(css).toContain('overscroll-behavior-x: none');

    const sageTheme = getReaderThemeStyle('sage');
    expect(sageTheme.bg).toBe('#E7EFE4');
    expect(sageTheme.isDark).toBe(false);
  });

  it('omits horizontal touch-action lock in native slide mode so paginator drag still works', () => {
    const slideCss = buildEpubStylesCss({
      flow: 'paginated',
      theme: 'light',
      fontSize: 18,
      lineHeight: 1.8,
      pageAnimation: 'slide',
    });
    expect(slideCss).not.toContain('touch-action: pan-y pinch-zoom');
  });
});
