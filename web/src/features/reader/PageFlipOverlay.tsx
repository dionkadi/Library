import { useImperativeHandle, useRef, type Ref } from 'react';
import type { PageSnapshot, ReaderSettings } from '../../engine/types';
import { mountPageSnapshot } from './pageSnapshotMount';

export interface PageFlipHandle {
  /**
   * Play a physical Apple Books / WeRead-style page curl using the real
   * outgoing page snapshot (opaque front + mirrored bleed-through paper back
   * + dynamic cast shadow revealing the real incoming page underneath).
   */
  playTurn: (dir: 1 | -1, snapshot?: PageSnapshot | null) => void;
  /**
   * Drive the page curl 1:1 with a live finger drag (zero React renders per frame).
   * Pass the outgoing snapshot on the first move so real page content curls under
   * the user's thumb.
   */
  updateDrag: (dx: number, viewportWidth: number, snapshot?: PageSnapshot | null) => void;
  /**
   * Hand off a live drag with release velocity (`vx` px/ms) to either finish
   * turning or spring smoothly back to rest without jumping.
   */
  finishDrag: (
    commitDir: 1 | -1 | 0,
    currentDx: number,
    viewportWidth: number,
    vx?: number,
  ) => void;
  /** Cancel any in-flight curl immediately (e.g. rapid keyboard repeat). */
  cancel: () => void;
}

/**
 * Pure geometry solver for realistic cylindrical paper-peel optics.
 *
 * When a sheet of width `W` has its right edge pulled to `edgeX` (`-W <= edgeX <= W`),
 * the fold crease lies at `foldX = (W + edgeX) / 2` and the folded-back reverse side
 * spans `[edgeX, foldX]` (width `W - foldX`, capped visually to realistic arch width
 * once the tip sweeps past the left viewport edge).
 */
export function computeCurlGeometry(
  dir: 1 | -1,
  progress: number,
  viewportWidth: number,
  spread = false,
): {
  /** Crease / fold line x-coordinate in viewport pixels. */
  foldX: number;
  /** Outer curled paper-back tip x-coordinate. */
  backLeft: number;
  /** Width of the visible curled paper-back strip. */
  backWidth: number;
  /** Width of the shadow cast onto the revealed incoming page. */
  castShadowWidth: number;
  /** Opacity of the cast shadow (breathes naturally with arch height). */
  castShadowOpacity: number;
  /** Width of the soft drop-shadow falling from the outer paper edge onto the flat front. */
  edgeShadowWidth: number;
  /** Opacity of the outer edge drop-shadow. */
  edgeShadowOpacity: number;
  /** Normalized arch elevation 0..1 (peaks mid-turn). */
  arch: number;
} {
  const W = Math.max(1, viewportWidth);
  const p = Math.max(0, Math.min(1, progress));
  const arch = Math.sin(p * Math.PI);

  // Compact, taut physical cylinder radius (Apple Books / WeRead proportions):
  // leaves the uncurled flat outgoing page visibly anchored on the left AND the
  // incoming page cleanly revealed on the right throughout the entire mid-turn.
  const maxCylinder = spread ? Math.min(W * 0.145, 168) : Math.min(W * 0.25, 112);

  if (dir === 1) {
    // Next page (right -> left): edgeX sweeps W -> -W so foldX sweeps W -> 0.
    const edgeX = W * (1 - 2 * p);
    const foldX = (W + edgeX) * 0.5;
    const rawBackW = Math.max(0, foldX - edgeX);
    // Breathe smoothly near the end of the turn so the paper roll tucks naturally off-edge
    const exitTaper = p > 0.82 ? Math.max(0.18, 1 - ((p - 0.82) / 0.18) * 0.72) : 1;
    const backWidth = Math.min(rawBackW, maxCylinder * exitTaper);
    const backLeft = foldX - backWidth;
    const castShadowWidth = Math.max(22, Math.min(W * 0.22, 148)) * (0.25 + 0.75 * arch);
    const castShadowOpacity = Math.min(1, 0.28 + 0.72 * arch) * (1 - Math.pow(p, 5));
    const edgeShadowWidth = Math.max(14, Math.min(W * 0.11, 58)) * (0.3 + 0.7 * arch);
    const edgeShadowOpacity = Math.min(1, arch * 1.25) * (1 - Math.pow(p, 4));
    return {
      foldX,
      backLeft,
      backWidth,
      castShadowWidth,
      castShadowOpacity,
      edgeShadowWidth,
      edgeShadowOpacity,
      arch,
    };
  }

  // Previous page (left -> right): foldX sweeps 0 -> W as the previous sheet lays flat
  const foldX = W * p;
  const backWidth = Math.min(foldX, maxCylinder * 0.92) * (0.32 + 0.68 * Math.sin(Math.min(1, p * 1.12) * Math.PI));
  const backLeft = Math.max(0, foldX - backWidth);
  const castShadowWidth = Math.max(20, Math.min(W * 0.2, 132)) * (0.25 + 0.75 * arch);
  const castShadowOpacity = Math.min(1, 0.24 + 0.76 * arch) * (1 - Math.pow(p, 5));
  const edgeShadowWidth = Math.max(12, Math.min(W * 0.09, 46)) * (0.28 + 0.72 * arch);
  const edgeShadowOpacity = Math.min(1, arch * 1.15) * (1 - Math.pow(p, 4));
  return {
    foldX,
    backLeft,
    backWidth,
    castShadowWidth,
    castShadowOpacity,
    edgeShadowWidth,
    edgeShadowOpacity,
    arch,
  };
}

// Smooth cubic ease-out: immediate liftoff with unhurried physical settle
function easeOutCubic(t: number): number {
  const u = 1 - Math.max(0, Math.min(1, t));
  return 1 - u * u * u;
}

// Gentle S-curve with fast start for tap-initiated curls (Apple Books feel)
function easePaperPeel(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  // Blend easeOutQuad and easeOutCubic so the curl accelerates immediately and lands softly
  const quad = 1 - (1 - x) * (1 - x);
  const cubic = easeOutCubic(x);
  return quad * 0.45 + cubic * 0.55;
}

const PAPER_OPTICS: Record<
  ReaderSettings['theme'],
  {
    paperBg: string;
    backPaperBg: string;
    backInkOpacity: number;
    frontCreaseShade: string;
    curlCylinderLight: string;
    backEdgeRim: string;
    castShadow: string;
    edgeDropShadow: string;
    spineCrease: string;
    reducedVeil: string;
  }
> = {
  light: {
    paperBg: '#FCFAF6',
    backPaperBg: '#F2EDE3',
    backInkOpacity: 0.11,
    frontCreaseShade:
      'linear-gradient(90deg, transparent 0%, rgba(32,29,26,0.03) 50%, rgba(32,29,26,0.12) 100%)',
    curlCylinderLight:
      'linear-gradient(90deg, rgba(255,253,249,0.55) 0%, rgba(220,213,200,0.34) 4%, rgba(242,237,228,0.18) 24%, rgba(255,255,255,0.68) 58%, rgba(255,253,249,0.36) 76%, rgba(32,29,26,0.14) 94%, rgba(32,29,26,0.24) 100%)',
    backEdgeRim: 'inset 1px 0 0 rgba(255,255,255,0.45)',
    castShadow:
      'linear-gradient(90deg, rgba(32,29,26,0.32) 0%, rgba(32,29,26,0.16) 20%, rgba(32,29,26,0.06) 48%, rgba(32,29,26,0.015) 78%, transparent 100%)',
    edgeDropShadow:
      'linear-gradient(270deg, rgba(32,29,26,0.24) 0%, rgba(32,29,26,0.10) 32%, rgba(32,29,26,0.025) 68%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(32,29,26,0.07) 35%, rgba(32,29,26,0.17) 50%, rgba(32,29,26,0.06) 65%, transparent 100%)',
    reducedVeil: 'rgba(252,250,246,0.45)',
  },
  sepia: {
    paperBg: '#F4ECD8',
    backPaperBg: '#E9DFC6',
    backInkOpacity: 0.11,
    frontCreaseShade:
      'linear-gradient(90deg, transparent 0%, rgba(54,43,34,0.04) 50%, rgba(54,43,34,0.14) 100%)',
    curlCylinderLight:
      'linear-gradient(90deg, rgba(255,250,240,0.52) 0%, rgba(206,188,156,0.36) 4%, rgba(235,221,196,0.20) 24%, rgba(255,251,242,0.68) 58%, rgba(246,236,216,0.34) 76%, rgba(54,43,34,0.16) 94%, rgba(54,43,34,0.27) 100%)',
    backEdgeRim: 'inset 1px 0 0 rgba(255,250,240,0.40)',
    castShadow:
      'linear-gradient(90deg, rgba(54,43,34,0.34) 0%, rgba(54,43,34,0.17) 22%, rgba(54,43,34,0.065) 50%, rgba(54,43,34,0.016) 80%, transparent 100%)',
    edgeDropShadow:
      'linear-gradient(270deg, rgba(54,43,34,0.26) 0%, rgba(54,43,34,0.11) 34%, rgba(54,43,34,0.025) 70%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(82,60,36,0.09) 35%, rgba(82,60,36,0.19) 50%, rgba(82,60,36,0.07) 65%, transparent 100%)',
    reducedVeil: 'rgba(244,236,216,0.45)',
  },
  sage: {
    paperBg: '#E7EFE4',
    backPaperBg: '#DCE6D8',
    backInkOpacity: 0.105,
    frontCreaseShade:
      'linear-gradient(90deg, transparent 0%, rgba(35,48,39,0.04) 50%, rgba(35,48,39,0.13) 100%)',
    curlCylinderLight:
      'linear-gradient(90deg, rgba(246,251,244,0.50) 0%, rgba(182,198,177,0.34) 4%, rgba(218,229,214,0.20) 24%, rgba(248,253,246,0.66) 58%, rgba(232,241,229,0.34) 76%, rgba(35,48,39,0.15) 94%, rgba(35,48,39,0.25) 100%)',
    backEdgeRim: 'inset 1px 0 0 rgba(246,251,244,0.38)',
    castShadow:
      'linear-gradient(90deg, rgba(35,48,39,0.32) 0%, rgba(35,48,39,0.16) 22%, rgba(35,48,39,0.06) 50%, rgba(35,48,39,0.015) 80%, transparent 100%)',
    edgeDropShadow:
      'linear-gradient(270deg, rgba(35,48,39,0.24) 0%, rgba(35,48,39,0.10) 34%, rgba(35,48,39,0.025) 70%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(35,48,39,0.08) 35%, rgba(35,48,39,0.17) 50%, rgba(35,48,39,0.06) 65%, transparent 100%)',
    reducedVeil: 'rgba(231,239,228,0.45)',
  },
  dark: {
    paperBg: '#1B1F27',
    backPaperBg: '#222833',
    backInkOpacity: 0.1,
    frontCreaseShade:
      'linear-gradient(90deg, transparent 0%, rgba(0,0,0,0.12) 50%, rgba(0,0,0,0.34) 100%)',
    curlCylinderLight:
      'linear-gradient(90deg, rgba(255,255,255,0.04) 0%, rgba(0,0,0,0.30) 5%, rgba(255,255,255,0.02) 24%, rgba(255,255,255,0.14) 58%, rgba(255,255,255,0.05) 76%, rgba(0,0,0,0.34) 94%, rgba(0,0,0,0.52) 100%)',
    backEdgeRim: 'inset 1px 0 0 rgba(255,255,255,0.06)',
    castShadow:
      'linear-gradient(90deg, rgba(0,0,0,0.68) 0%, rgba(0,0,0,0.38) 24%, rgba(0,0,0,0.14) 52%, rgba(0,0,0,0.035) 82%, transparent 100%)',
    edgeDropShadow:
      'linear-gradient(270deg, rgba(0,0,0,0.56) 0%, rgba(0,0,0,0.24) 36%, rgba(0,0,0,0.05) 72%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(0,0,0,0.26) 35%, rgba(0,0,0,0.48) 50%, rgba(0,0,0,0.24) 65%, transparent 100%)',
    reducedVeil: 'rgba(27,31,39,0.4)',
  },
  oled: {
    paperBg: '#000000',
    backPaperBg: '#0E1117',
    backInkOpacity: 0.095,
    frontCreaseShade:
      'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.015) 55%, rgba(255,255,255,0.055) 100%)',
    curlCylinderLight:
      'linear-gradient(90deg, rgba(255,255,255,0.03) 0%, rgba(0,0,0,0.42) 5%, rgba(255,255,255,0.02) 26%, rgba(255,255,255,0.13) 58%, rgba(255,255,255,0.04) 78%, rgba(0,0,0,0.60) 100%)',
    backEdgeRim: 'inset 1px 0 0 rgba(255,255,255,0.05)',
    castShadow:
      'linear-gradient(90deg, rgba(0,0,0,0.84) 0%, rgba(0,0,0,0.46) 28%, rgba(0,0,0,0.14) 60%, transparent 100%)',
    edgeDropShadow:
      'linear-gradient(270deg, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.28) 40%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.03) 42%, rgba(255,255,255,0.09) 50%, rgba(255,255,255,0.03) 58%, transparent 100%)',
    reducedVeil: 'rgba(0,0,0,0.4)',
  },
};

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Apple Books / WeRead-inspired physical 3D page-curl engine.
 *
 * Mounts a synchronous visual clone of the real outgoing page (via Shadow DOM for
 * EPUB and cloned Canvas for PDF) so the actual book text peels away under the user's
 * finger, with horizontally mirrored page-back bleed-through, cylindrical specular
 * shading, dynamic arch shadows, and live same-chapter next-page peeking during drag.
 */
export function PageFlipOverlay({
  ref,
  theme,
  spread,
}: {
  ref?: Ref<PageFlipHandle>;
  theme: ReaderSettings['theme'];
  spread: boolean;
}) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const underPeekRef = useRef<HTMLDivElement | null>(null);
  const underPeekContentRef = useRef<HTMLDivElement | null>(null);
  const frontClipRef = useRef<HTMLDivElement | null>(null);
  const frontContentRef = useRef<HTMLDivElement | null>(null);
  const frontCreaseRef = useRef<HTMLDivElement | null>(null);
  const edgeShadowRef = useRef<HTMLDivElement | null>(null);
  const backClipRef = useRef<HTMLDivElement | null>(null);
  const backContentRef = useRef<HTMLDivElement | null>(null);
  const backSheenRef = useRef<HTMLDivElement | null>(null);
  const castShadowRef = useRef<HTMLDivElement | null>(null);
  const spineRef = useRef<HTMLDivElement | null>(null);
  const reducedRef = useRef<HTMLDivElement | null>(null);

  const rafRef = useRef<number | null>(null);
  const reducedAnimRef = useRef<Animation | null>(null);
  const dragSnapshotMountedRef = useRef(false);
  const dragUnderDirRef = useRef<1 | -1 | 0>(0);
  const currentSnapshotRef = useRef<PageSnapshot | null>(null);

  const optics = PAPER_OPTICS[theme];

  function stopMotion() {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (reducedAnimRef.current) {
      try {
        reducedAnimRef.current.cancel();
      } catch {
        // already finished
      }
      reducedAnimRef.current = null;
    }
  }

  function hideStage() {
    dragSnapshotMountedRef.current = false;
    dragUnderDirRef.current = 0;
    currentSnapshotRef.current = null;
    if (stageRef.current) {
      stageRef.current.style.visibility = 'hidden';
      stageRef.current.dataset.active = 'false';
      stageRef.current.dataset.hasSnapshot = 'false';
    }
    if (underPeekRef.current) {
      underPeekRef.current.style.display = 'none';
    }
    underPeekContentRef.current?.replaceChildren();
    frontContentRef.current?.replaceChildren();
    backContentRef.current?.replaceChildren();
    if (frontClipRef.current) {
      frontClipRef.current.style.clipPath = '';
      frontClipRef.current.style.opacity = '0';
    }
    if (backClipRef.current) {
      backClipRef.current.style.opacity = '0';
      backClipRef.current.style.width = '0px';
    }
    if (castShadowRef.current) {
      castShadowRef.current.style.opacity = '0';
    }
    if (edgeShadowRef.current) {
      edgeShadowRef.current.style.opacity = '0';
    }
    if (spineRef.current) {
      spineRef.current.style.opacity = '0';
    }
    if (reducedRef.current) {
      reducedRef.current.style.opacity = '0';
    }
  }

  function mountSnapshotLayers(snapshot: PageSnapshot | null) {
    currentSnapshotRef.current = snapshot;
    const frontHost = frontContentRef.current;
    const backHost = backContentRef.current;
    if (!frontHost || !backHost) return;
    mountPageSnapshot(frontHost, snapshot, { contentOpacity: 1 });
    mountPageSnapshot(backHost, snapshot, {
      mirrored: true,
      contentOpacity: optics.backInkOpacity,
    });
    if (stageRef.current) {
      stageRef.current.dataset.hasSnapshot = snapshot ? 'true' : 'false';
    }
  }

  function ensureUnderPeek(dir: 1 | -1, showUnder: boolean) {
    const underWrap = underPeekRef.current;
    const underHost = underPeekContentRef.current;
    if (!underWrap || !underHost) return;
    if (!showUnder) {
      underWrap.style.display = 'none';
      dragUnderDirRef.current = 0;
      return;
    }
    underWrap.style.display = 'block';
    if (dragUnderDirRef.current === dir) return;
    dragUnderDirRef.current = dir;
    const snap = currentSnapshotRef.current;
    if (snap && snap.kind === 'epub-dom') {
      if (dir === 1 && snap.hasNextPageInChapter) {
        mountPageSnapshot(underHost, snap, { pageShiftX: -snap.viewportWidth });
        return;
      }
      if (dir === -1 && snap.hasPrevPageInChapter) {
        mountPageSnapshot(underHost, snap, { pageShiftX: snap.viewportWidth });
        return;
      }
    }
    // Cross-chapter or PDF: clean warm/dark paper surface until commit reveals real page
    underHost.replaceChildren();
  }

  /** Imperatively apply one frame of curl geometry at `progress` (0..1). */
  function renderCurlFrame(dir: 1 | -1, progress: number, viewportWidth: number) {
    const W = Math.max(1, viewportWidth);
    const geom = computeCurlGeometry(dir, progress, W, spread);

    const frontClip = frontClipRef.current;
    const frontCrease = frontCreaseRef.current;
    const backClip = backClipRef.current;
    const edgeShadow = edgeShadowRef.current;
    const castShadow = castShadowRef.current;
    const spine = spineRef.current;

    if (frontClip) {
      frontClip.style.opacity = '1';
      if (dir === 1) {
        // Outgoing page stays anchored on [0 .. foldX]; right of foldX reveals incoming page
        const clipRight = Math.max(0, W - geom.foldX);
        frontClip.style.clipPath = `inset(0px ${clipRight.toFixed(2)}px 0px 0px)`;
      } else {
        // Previous page unfolds from left [0 .. foldX]; outgoing page stays on [foldX .. W]
        const clipLeft = Math.max(0, geom.foldX);
        frontClip.style.clipPath = `inset(0px 0px 0px ${clipLeft.toFixed(2)}px)`;
      }
    }

    if (frontCrease) {
      const creaseW = Math.max(14, Math.min(36, W * 0.08));
      frontCrease.style.width = `${creaseW.toFixed(1)}px`;
      frontCrease.style.opacity = String((0.2 + 0.8 * geom.arch).toFixed(3));
      if (dir === 1) {
        frontCrease.style.transform = `translate3d(${(geom.foldX - creaseW).toFixed(2)}px, 0, 0)`;
      } else {
        frontCrease.style.transform = `translate3d(${geom.foldX.toFixed(2)}px, 0, 0) scaleX(-1)`;
      }
    }

    if (backClip) {
      if (geom.backWidth > 1) {
        backClip.style.opacity = '1';
        backClip.style.transform = `translate3d(${geom.backLeft.toFixed(2)}px, 0, 0)`;
        backClip.style.width = `${geom.backWidth.toFixed(2)}px`;
        if (backContentRef.current && dir === 1) {
          // Lock mirrored page-back text strictly to the crease u = foldX even when backWidth caps
          const creaseOffset = geom.backWidth - (W - geom.foldX);
          backContentRef.current.style.transform = `translate3d(${creaseOffset.toFixed(2)}px, 0, 0)`;
        } else if (backContentRef.current) {
          backContentRef.current.style.transform = 'translate3d(0px, 0, 0)';
        }
      } else {
        backClip.style.opacity = '0';
        backClip.style.width = '0px';
      }
    }

    if (edgeShadow) {
      if (geom.backWidth > 2 && geom.edgeShadowOpacity > 0.01) {
        edgeShadow.style.opacity = geom.edgeShadowOpacity.toFixed(3);
        edgeShadow.style.width = `${geom.edgeShadowWidth.toFixed(1)}px`;
        edgeShadow.style.transform = `translate3d(${(geom.backLeft - geom.edgeShadowWidth).toFixed(2)}px, 0, 0)`;
      } else {
        edgeShadow.style.opacity = '0';
      }
    }

    if (castShadow) {
      if (geom.castShadowOpacity > 0.01) {
        castShadow.style.opacity = geom.castShadowOpacity.toFixed(3);
        castShadow.style.width = `${geom.castShadowWidth.toFixed(1)}px`;
        castShadow.style.transform = `translate3d(${geom.foldX.toFixed(2)}px, 0, 0)`;
      } else {
        castShadow.style.opacity = '0';
      }
    }

    if (spread && spine) {
      spine.style.opacity = (geom.arch * 0.92).toFixed(3);
    }
  }

  function animateProgress(
    dir: 1 | -1,
    fromP: number,
    toP: number,
    durationMs: number,
    viewportWidth: number,
    easingFn: (t: number) => number,
    onDone: () => void,
  ) {
    stopMotion();
    const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dur = Math.max(80, durationMs);

    const step = (now: number) => {
      const elapsed = Math.max(0, now - start);
      const t = Math.min(1, elapsed / dur);
      const eased = easingFn(t);
      const p = fromP + (toP - fromP) * eased;
      renderCurlFrame(dir, p, viewportWidth);
      if (t < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        rafRef.current = null;
        onDone();
      }
    };

    renderCurlFrame(dir, fromP, viewportWidth);
    rafRef.current = requestAnimationFrame(step);
  }

  useImperativeHandle(
    ref,
    () => ({
      cancel() {
        stopMotion();
        hideStage();
      },

      playTurn(dir: 1 | -1, snapshot: PageSnapshot | null = null) {
        stopMotion();
        const stage = stageRef.current;
        const reduced = reducedRef.current;
        if (!stage) return;

        const vw = typeof window !== 'undefined' ? window.innerWidth || 390 : 390;
        stage.style.visibility = 'visible';
        stage.dataset.active = 'true';
        stage.dataset.dir = String(dir);

        if (prefersReducedMotion()) {
          if (frontClipRef.current) frontClipRef.current.style.opacity = '0';
          if (reduced && typeof reduced.animate === 'function') {
            const anim = reduced.animate([{ opacity: 0.72 }, { opacity: 0 }], {
              duration: 180,
              easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
            });
            reducedAnimRef.current = anim;
            anim.onfinish = () => hideStage();
          } else {
            hideStage();
          }
          return;
        }

        // Hide under-peek because the real incoming page is already rendering underneath
        ensureUnderPeek(dir, false);
        mountSnapshotLayers(snapshot);

        const duration = spread ? 490 : 430;
        animateProgress(dir, 0.02, 1, duration, vw, easePaperPeel, () => hideStage());
      },

      updateDrag(dx: number, viewportWidth: number, snapshot?: PageSnapshot | null) {
        if (prefersReducedMotion()) return;
        const stage = stageRef.current;
        if (!stage || viewportWidth <= 0) return;

        stopMotion();
        stage.style.visibility = 'visible';
        stage.dataset.active = 'true';

        if (!dragSnapshotMountedRef.current) {
          dragSnapshotMountedRef.current = true;
          mountSnapshotLayers(snapshot ?? null);
        }

        const dir: 1 | -1 = dx <= 0 ? 1 : -1;
        stage.dataset.dir = String(dir);
        // Show real same-chapter adjacent page underneath while dragging before commit
        ensureUnderPeek(dir, true);

        // Map finger travel smoothly onto curl progress: dragging across 85% of viewport
        // completes a full fold, with subtle natural resistance near the edges
        const rawProgress = Math.abs(dx) / (viewportWidth * 0.85);
        const progress = Math.max(0.01, Math.min(0.96, rawProgress));
        renderCurlFrame(dir, progress, viewportWidth);
      },

      finishDrag(
        commitDir: 1 | -1 | 0,
        currentDx: number,
        viewportWidth: number,
        vx = 0,
      ) {
        if (viewportWidth <= 0 || prefersReducedMotion()) {
          hideStage();
          return;
        }

        const dragDir: 1 | -1 = currentDx <= 0 ? 1 : -1;
        const startP = Math.max(0.01, Math.min(0.96, Math.abs(currentDx) / (viewportWidth * 0.85)));

        if (commitDir !== 0) {
          // On commit, hide under-peek so the real committed page underneath shows cleanly
          // (keeps same-chapter EPUB peek seamlessly aligned if snapshot already matched)
          ensureUnderPeek(commitDir, false);
          const remaining = Math.max(0.05, 1 - startP);
          // Inherit finger velocity: faster flicks finish crisper (180..320ms)
          const speedBoost = Math.min(140, Math.abs(vx) * 140);
          const duration = Math.max(170, Math.round(remaining * 360 - speedBoost));
          animateProgress(commitDir, startP, 1, duration, viewportWidth, easeOutCubic, () =>
            hideStage(),
          );
        } else {
          // Cancelled drag: spring smoothly back to flat outgoing page (progress -> 0)
          const duration = Math.max(150, Math.round(startP * 280));
          animateProgress(dragDir, startP, 0, duration, viewportWidth, easeOutCubic, () =>
            hideStage(),
          );
        }
      },
    }),
    [spread, optics.backInkOpacity],
  );

  return (
    <div
      ref={stageRef}
      data-testid="page-flip-overlay"
      data-active="false"
      data-has-snapshot="false"
      aria-hidden="true"
      className="page-peel-stage pointer-events-none fixed inset-0 z-35 overflow-hidden"
      style={{ visibility: 'hidden' }}
    >
      {/* Reduced-motion gentle opacity cross-settle layer */}
      <div
        ref={reducedRef}
        className="page-peel-layer absolute inset-0"
        style={{ backgroundColor: optics.reducedVeil, opacity: 0 }}
      />

      {/* Live Drag Under-Peek Layer (reveals adjacent chapter page while finger drags) */}
      <div
        ref={underPeekRef}
        className="absolute inset-0 overflow-hidden"
        style={{ display: 'none', backgroundColor: optics.paperBg }}
      >
        <div ref={underPeekContentRef} className="absolute inset-0" />
      </div>

      {/* Open-book center spine shadow response (2-page spread only) */}
      {spread && (
        <div
          ref={spineRef}
          className="page-peel-layer absolute inset-y-0 left-1/2 z-10 w-16 -translate-x-1/2"
          style={{ background: optics.spineCrease, opacity: 0 }}
        />
      )}

      {/* Layer 1: Real Opaque Outgoing Page Front (clipped dynamically along foldX) */}
      <div
        ref={frontClipRef}
        className="page-peel-layer absolute inset-0 overflow-hidden"
        style={{ backgroundColor: optics.paperBg, opacity: 0 }}
      >
        <div ref={frontContentRef} className="absolute inset-0" />
        {/* Concave paper lift shading approaching the fold crease */}
        <div
          ref={frontCreaseRef}
          className="page-peel-layer absolute inset-y-0 left-0"
          style={{ background: optics.frontCreaseShade, opacity: 0 }}
        />
      </div>

      {/* Layer 2: Soft Drop Shadow from Outer Paper Edge onto Flat Front */}
      <div
        ref={edgeShadowRef}
        className="page-peel-layer absolute inset-y-0 left-0"
        style={{ background: optics.edgeDropShadow, opacity: 0 }}
      />

      {/* Layer 3: Real Curled Paper-Back Strip (horizontally mirrored bleed-through + cylindrical specular sheen) */}
      <div
        ref={backClipRef}
        className="page-peel-layer absolute inset-y-0 left-0 overflow-hidden"
        style={{
          backgroundColor: optics.backPaperBg,
          opacity: 0,
          width: 0,
          boxShadow: optics.backEdgeRim,
        }}
      >
        {/* Mirrored real outgoing page content */}
        <div ref={backContentRef} className="absolute inset-0" />
        {/* Cylindrical paper specular lighting gradient */}
        <div
          ref={backSheenRef}
          className="absolute inset-0"
          style={{ background: optics.curlCylinderLight }}
        />
      </div>

      {/* Layer 4: Dynamic Arch Shadow Cast onto the Revealed Incoming Page */}
      <div
        ref={castShadowRef}
        className="page-peel-layer absolute inset-y-0 left-0"
        style={{ background: optics.castShadow, opacity: 0 }}
      />
    </div>
  );
}
