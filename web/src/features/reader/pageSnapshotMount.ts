import type { PageSnapshot } from '../../engine/types';

/**
 * Rewrite document-level selectors (`:root`, `html`, `body`) in captured EPUB
 * CSS so they apply identically inside an isolated Shadow DOM snapshot container.
 */
export function rewriteEpubSnapshotCss(css: string): string {
  return css
    .replace(/(^|[},\s])(?::root|html)(?=[\s,{:.#[>+~]|$)/gi, '$1.epub-snap-root')
    .replace(/(^|[},\s])body(?=[\s,{:.#[>+~]|$)/gi, '$1.epub-snap-body');
}

/**
 * Defensively strip scripts and inline event handlers from cloned EPUB markup
 * before mounting into the inert visual snapshot layer.
 */
export function sanitizeSnapshotHtml(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

/**
 * Mount a synchronous, pixel-accurate visual clone of the current reader page
 * into `host`. Uses Shadow DOM for EPUB (Retina vector sharpness + zero CSS leak)
 * and direct canvas drawing for PDF.
 *
 * `pageShiftX` optionally shifts the EPUB frame horizontally (e.g. `-viewportWidth`)
 * to peek the adjacent page already laid out in the same chapter without mutating
 * `foliate-view`.
 */
export function mountPageSnapshot(
  host: HTMLElement,
  snapshot: PageSnapshot | null,
  opts: {
    pageShiftX?: number;
    mirrored?: boolean;
    contentOpacity?: number;
  } = {},
): void {
  const { pageShiftX = 0, mirrored = false, contentOpacity = 1 } = opts;
  host.replaceChildren();
  if (!snapshot) return;

  if (snapshot.kind === 'pdf-canvas') {
    const clone = document.createElement('canvas');
    clone.width = snapshot.canvas.width;
    clone.height = snapshot.canvas.height;
    const ctx = clone.getContext('2d');
    if (ctx) {
      ctx.drawImage(snapshot.canvas, 0, 0);
    }
    clone.style.position = 'absolute';
    clone.style.left = `${snapshot.rect.left + pageShiftX}px`;
    clone.style.top = `${snapshot.rect.top}px`;
    clone.style.width = `${snapshot.rect.width}px`;
    clone.style.height = `${snapshot.rect.height}px`;
    clone.style.filter = snapshot.filter;
    clone.style.opacity = String(contentOpacity);
    clone.style.pointerEvents = 'none';
    if (mirrored) {
      // Mirror across viewport width so curled-back text aligns seamlessly with the fold
      const vw = typeof window !== 'undefined' ? window.innerWidth : snapshot.rect.width;
      const mirrorWrap = document.createElement('div');
      mirrorWrap.style.position = 'absolute';
      mirrorWrap.style.inset = '0';
      mirrorWrap.style.width = `${vw}px`;
      mirrorWrap.style.height = '100%';
      mirrorWrap.style.transform = 'scaleX(-1)';
      mirrorWrap.style.transformOrigin = 'center center';
      mirrorWrap.append(clone);
      host.append(mirrorWrap);
    } else {
      host.append(clone);
    }
    return;
  }

  // EPUB Shadow DOM snapshot: synchronous 0-frame render with exact column layout
  const shell = document.createElement('div');
  shell.style.position = 'absolute';
  shell.style.inset = '0';
  shell.style.width = `${snapshot.viewportWidth}px`;
  shell.style.height = '100%';
  shell.style.overflow = 'hidden';
  shell.style.pointerEvents = 'none';
  if (mirrored) {
    shell.style.transform = 'scaleX(-1)';
    shell.style.transformOrigin = 'center center';
    // Subtle optical paper-fiber diffusion so ink bleeding through the reverse side feels tactile
    shell.style.filter = 'blur(0.35px)';
  }
  if (contentOpacity < 1) {
    shell.style.opacity = String(contentOpacity);
  }

  const shadow =
    typeof shell.attachShadow === 'function' ? shell.attachShadow({ mode: 'open' }) : null;
  const target: Node = shadow ?? shell;

  const baseStyle = document.createElement('style');
  baseStyle.textContent = `
    .epub-snap-frame {
      position: absolute;
      box-sizing: border-box;
      overflow: visible;
      pointer-events: none;
      user-select: none;
    }
    .epub-snap-root {
      overflow: visible !important;
    }
  `;
  target.appendChild(baseStyle);

  for (const css of snapshot.styles) {
    if (!css.trim()) continue;
    const styleEl = document.createElement('style');
    styleEl.textContent = rewriteEpubSnapshotCss(css);
    target.appendChild(styleEl);
  }

  const frame = document.createElement('div');
  frame.className = 'epub-snap-frame';
  frame.style.left = `${snapshot.frameRect.left + pageShiftX}px`;
  frame.style.top = `${snapshot.frameRect.top}px`;
  frame.style.width = `${snapshot.frameRect.width}px`;
  frame.style.height = `${snapshot.frameRect.height}px`;

  const rootEl = document.createElement('div');
  rootEl.className = 'epub-snap-root';
  rootEl.style.cssText = snapshot.rootStyleCssText;
  // Regular divs clip multi-column overflow if `overflow: hidden` stays active;
  // keep columns visible so frameRect.left lands on the exact active column.
  rootEl.style.setProperty('overflow', 'visible', 'important');
  rootEl.style.setProperty('background', 'transparent', 'important');

  const bodyEl = document.createElement('div');
  bodyEl.className = 'epub-snap-body';
  bodyEl.style.cssText = snapshot.bodyStyleCssText;
  bodyEl.style.setProperty('background', 'transparent', 'important');
  bodyEl.innerHTML = sanitizeSnapshotHtml(snapshot.bodyHtml);

  rootEl.appendChild(bodyEl);
  frame.appendChild(rootEl);
  target.appendChild(frame);
  host.appendChild(shell);
}
