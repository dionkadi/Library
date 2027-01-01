import { useImperativeHandle, useRef, type Ref } from 'react';
import type { ReaderSettings } from '../../engine/types';

export interface PageFlipHandle {
  /** Play a graceful GPU paper-curl peel for a discrete page turn (tap / click / key). */
  playTurn: (dir: 1 | -1) => void;
  /** Drive the paper curl 1:1 with a finger drag (zero React renders per frame). */
  updateDrag: (dx: number, viewportWidth: number) => void;
  /** Smoothly hand off a finger drag either to commit the turn or snap back. */
  finishDrag: (commitDir: 1 | -1 | 0, currentDx: number, viewportWidth: number) => void;
  /** Cancel any in-flight peel immediately (e.g. rapid keyboard repeat). */
  cancel: () => void;
}

// easeOutQuad (easings.co): starts immediately with zero ease-in lag, then sweeps at an
// unhurried, readable paper-turning tempo instead of snapping past midpoint in 60ms.
const EASE_PAPER = 'cubic-bezier(0.25, 0.46, 0.45, 0.94)';
const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

const PAPER_OPTICS: Record<
  ReaderSettings['theme'],
  {
    veil: string;
    curlGradient: string;
    castShadow: string;
    spineCrease: string;
    reducedVeil: string;
  }
> = {
  light: {
    veil: 'linear-gradient(90deg, rgba(255,255,255,0.48) 0%, rgba(252,250,246,0.84) 64%, rgba(248,244,236,0.95) 94%, rgba(232,226,214,0.97) 100%)',
    curlGradient:
      'linear-gradient(90deg, rgba(28,25,23,0.11) 0%, #EAE5DC 13%, #F7F4ED 36%, #FFFFFF 52%, #F0ECE3 78%, rgba(28,25,23,0.16) 97%, rgba(28,25,23,0.24) 100%)',
    castShadow:
      'linear-gradient(90deg, rgba(28,25,23,0.20) 0%, rgba(28,25,23,0.09) 28%, rgba(28,25,23,0.025) 62%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(28,25,23,0.06) 35%, rgba(28,25,23,0.13) 50%, rgba(28,25,23,0.05) 65%, transparent 100%)',
    reducedVeil: 'rgba(255,255,255,0.45)',
  },
  sepia: {
    veil: 'linear-gradient(90deg, rgba(245,236,217,0.5) 0%, rgba(245,236,217,0.86) 64%, rgba(239,227,203,0.95) 94%, rgba(220,205,176,0.97) 100%)',
    curlGradient:
      'linear-gradient(90deg, rgba(59,47,47,0.13) 0%, #E1D1B3 13%, #F2E6CE 38%, #FCF6EA 54%, #E8D8BC 80%, rgba(59,47,47,0.18) 97%, rgba(59,47,47,0.26) 100%)',
    castShadow:
      'linear-gradient(90deg, rgba(59,47,47,0.22) 0%, rgba(59,47,47,0.10) 28%, rgba(59,47,47,0.025) 62%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(82,60,36,0.07) 35%, rgba(82,60,36,0.15) 50%, rgba(82,60,36,0.06) 65%, transparent 100%)',
    reducedVeil: 'rgba(245,236,217,0.45)',
  },
  dark: {
    veil: 'linear-gradient(90deg, rgba(27,31,39,0.46) 0%, rgba(27,31,39,0.84) 64%, rgba(22,26,33,0.95) 94%, rgba(14,17,22,0.98) 100%)',
    curlGradient:
      'linear-gradient(90deg, rgba(0,0,0,0.38) 0%, #171B23 15%, #272D39 42%, #353D4D 56%, #1D222C 82%, rgba(0,0,0,0.48) 100%)',
    castShadow:
      'linear-gradient(90deg, rgba(0,0,0,0.48) 0%, rgba(0,0,0,0.22) 32%, rgba(0,0,0,0.05) 68%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(0,0,0,0.22) 35%, rgba(0,0,0,0.42) 50%, rgba(0,0,0,0.22) 65%, transparent 100%)',
    reducedVeil: 'rgba(27,31,39,0.4)',
  },
  oled: {
    veil: 'linear-gradient(90deg, rgba(0,0,0,0.46) 0%, rgba(6,6,8,0.84) 64%, rgba(10,10,13,0.95) 94%, rgba(0,0,0,0.98) 100%)',
    curlGradient:
      'linear-gradient(90deg, rgba(0,0,0,0.45) 0%, #0D0E12 18%, #1C1F26 44%, #282C36 56%, #111318 82%, rgba(0,0,0,0.55) 100%)',
    castShadow:
      'linear-gradient(90deg, rgba(0,0,0,0.6) 0%, rgba(0,0,0,0.26) 32%, rgba(0,0,0,0.06) 68%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.03) 42%, rgba(255,255,255,0.08) 50%, rgba(255,255,255,0.03) 58%, transparent 100%)',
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
 * Refined GPU-composited optical paper-peel overlay.
 *
 * Uses unhurried physical paper pacing (480ms single-page / 560ms spread, easeOutQuad)
 * driven imperatively via WAAPI and direct transform updates during touch drags.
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
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const curlRef = useRef<HTMLDivElement | null>(null);
  const spineRef = useRef<HTMLDivElement | null>(null);
  const reducedRef = useRef<HTMLDivElement | null>(null);
  const animsRef = useRef<Animation[]>([]);

  const optics = PAPER_OPTICS[theme];

  function clearAnims() {
    for (const a of animsRef.current) {
      try {
        a.cancel();
      } catch {
        // already finished
      }
    }
    animsRef.current = [];
  }

  function hideStage() {
    if (stageRef.current) {
      stageRef.current.style.visibility = 'hidden';
      stageRef.current.dataset.active = 'false';
    }
    if (sheetRef.current) {
      sheetRef.current.style.transform = '';
      sheetRef.current.style.opacity = '0';
    }
    if (curlRef.current) {
      curlRef.current.style.transform = '';
    }
    if (spineRef.current) {
      spineRef.current.style.opacity = '0';
    }
    if (reducedRef.current) {
      reducedRef.current.style.opacity = '0';
    }
  }

  useImperativeHandle(
    ref,
    () => ({
      cancel() {
        clearAnims();
        hideStage();
      },

      playTurn(dir: 1 | -1) {
        clearAnims();
        const stage = stageRef.current;
        const sheet = sheetRef.current;
        const curl = curlRef.current;
        const spine = spineRef.current;
        const reduced = reducedRef.current;
        if (!stage || !sheet || !curl) return;

        stage.style.visibility = 'visible';
        stage.dataset.active = 'true';
        stage.dataset.dir = String(dir);

        if (prefersReducedMotion()) {
          sheet.style.opacity = '0';
          if (reduced && typeof reduced.animate === 'function') {
            const anim = reduced.animate([{ opacity: 0.72 }, { opacity: 0 }], {
              duration: 180,
              easing: EASE_OUT,
            });
            animsRef.current = [anim];
            anim.onfinish = () => hideStage();
          } else {
            hideStage();
          }
          return;
        }

        if (typeof sheet.animate !== 'function') {
          hideStage();
          return;
        }

        const duration = spread ? 560 : 480;

        if (dir === 1) {
          // Next page: graceful paper-peel sweep right -> left with cylindrical fold
          const sheetAnim = sheet.animate(
            [
              { transform: 'translate3d(0%, 0, 0)', opacity: 0.96 },
              { transform: 'translate3d(-44%, 0, 0)', opacity: 1, offset: 0.45 },
              { transform: 'translate3d(-96%, 0, 0)', opacity: 0.94, offset: 0.86 },
              { transform: 'translate3d(-118%, 0, 0)', opacity: 0 },
            ],
            { duration, easing: EASE_PAPER },
          );

          const curlAnim = curl.animate(
            [
              { transform: 'scaleX(0.42)', opacity: 0.65 },
              { transform: 'scaleX(1.12)', opacity: 1, offset: 0.34 },
              { transform: 'scaleX(0.92)', opacity: 0.95, offset: 0.76 },
              { transform: 'scaleX(0.35)', opacity: 0 },
            ],
            { duration, easing: EASE_PAPER },
          );

          animsRef.current = [sheetAnim, curlAnim];

          if (spread && spine) {
            const spineAnim = spine.animate(
              [
                { opacity: 0 },
                { opacity: 0.95, offset: 0.48 },
                { opacity: 0 },
              ],
              { duration, easing: EASE_OUT },
            );
            animsRef.current.push(spineAnim);
          }

          sheetAnim.onfinish = () => hideStage();
        } else {
          // Previous page: symmetric return glide left -> right
          const sheetAnim = sheet.animate(
            [
              { transform: 'translate3d(-118%, 0, 0)', opacity: 0.88 },
              { transform: 'translate3d(-32%, 0, 0)', opacity: 0.98, offset: 0.62 },
              { transform: 'translate3d(4%, 0, 0)', opacity: 0 },
            ],
            { duration, easing: EASE_PAPER },
          );

          const curlAnim = curl.animate(
            [
              { transform: 'scaleX(0.48)', opacity: 0.7 },
              { transform: 'scaleX(1.1)', opacity: 1, offset: 0.42 },
              { transform: 'scaleX(0.35)', opacity: 0 },
            ],
            { duration, easing: EASE_PAPER },
          );

          animsRef.current = [sheetAnim, curlAnim];

          if (spread && spine) {
            const spineAnim = spine.animate(
              [
                { opacity: 0 },
                { opacity: 0.95, offset: 0.52 },
                { opacity: 0 },
              ],
              { duration, easing: EASE_OUT },
            );
            animsRef.current.push(spineAnim);
          }

          sheetAnim.onfinish = () => hideStage();
        }
      },

      updateDrag(dx: number, viewportWidth: number) {
        if (prefersReducedMotion()) return;
        const stage = stageRef.current;
        const sheet = sheetRef.current;
        const curl = curlRef.current;
        if (!stage || !sheet || !curl || viewportWidth <= 0) return;

        clearAnims();
        stage.style.visibility = 'visible';
        stage.dataset.active = 'true';

        const tx = dx < 0 ? dx : Math.min(0, -viewportWidth + dx);
        const progress = Math.min(1, Math.abs(dx) / viewportWidth);
        const curlScale = 0.48 + Math.sin(progress * Math.PI) * 0.68;

        sheet.style.opacity = '0.96';
        sheet.style.transform = `translate3d(${tx}px, 0, 0)`;
        curl.style.opacity = String(Math.min(1, 0.6 + progress * 0.9));
        curl.style.transform = `scaleX(${curlScale.toFixed(3)})`;
      },

      finishDrag(commitDir: 1 | -1 | 0, currentDx: number, viewportWidth: number) {
        const stage = stageRef.current;
        const sheet = sheetRef.current;
        const curl = curlRef.current;
        if (!stage || !sheet || !curl || viewportWidth <= 0 || prefersReducedMotion()) {
          hideStage();
          return;
        }
        clearAnims();
        if (typeof sheet.animate !== 'function') {
          hideStage();
          return;
        }

        const startTx = currentDx < 0 ? currentDx : Math.min(0, -viewportWidth + currentDx);
        let endTx = 0;
        let endOpacity = 0;

        if (commitDir === 1) {
          endTx = -viewportWidth * 1.18;
          endOpacity = 0;
        } else if (commitDir === -1) {
          endTx = viewportWidth * 0.04;
          endOpacity = 0;
        } else {
          endTx = currentDx < 0 ? viewportWidth * 0.04 : -viewportWidth * 1.16;
          endOpacity = 0;
        }

        const anim = sheet.animate(
          [
            { transform: `translate3d(${startTx}px, 0, 0)`, opacity: 0.96 },
            { transform: `translate3d(${endTx}px, 0, 0)`, opacity: endOpacity },
          ],
          { duration: 340, easing: EASE_PAPER },
        );
        const curlAnim = curl.animate(
          [
            { transform: curl.style.transform || 'scaleX(0.92)', opacity: 0.95 },
            { transform: 'scaleX(0.32)', opacity: 0 },
          ],
          { duration: 340, easing: EASE_PAPER },
        );
        animsRef.current = [anim, curlAnim];
        anim.onfinish = () => hideStage();
      },
    }),
    [spread],
  );

  return (
    <div
      ref={stageRef}
      data-testid="page-flip-overlay"
      data-active="false"
      aria-hidden="true"
      className="page-peel-stage pointer-events-none fixed inset-0 z-25 overflow-hidden"
      style={{ visibility: 'hidden' }}
    >
      {/* Reduced-motion gentle opacity cross-settle layer */}
      <div
        ref={reducedRef}
        className="page-peel-layer absolute inset-0"
        style={{ backgroundColor: optics.reducedVeil, opacity: 0 }}
      />

      {/* Open-book center spine shadow response (2-page spread only) */}
      {spread && (
        <div
          ref={spineRef}
          className="page-peel-layer absolute inset-y-0 left-1/2 w-16 -translate-x-1/2"
          style={{ background: optics.spineCrease, opacity: 0 }}
        />
      )}

      {/* Translucent Peeling Paper Sheet + Cylindrical Curled Edge + Cast Shadow */}
      <div
        ref={sheetRef}
        className="page-peel-layer absolute inset-y-0 left-0 w-full"
        style={{ opacity: 0 }}
      >
        <div className="absolute inset-0" style={{ background: optics.veil }} />

        <div
          ref={curlRef}
          className="page-peel-layer absolute inset-y-0 left-full -ml-6 flex origin-left sm:-ml-10"
        >
          <div
            className="h-full"
            style={{
              width: 'clamp(42px, 8vw, 78px)',
              background: optics.curlGradient,
              boxShadow: '-12px 0 28px -10px rgba(0,0,0,0.18)',
            }}
          />
          <div
            className="h-full"
            style={{
              width: 'clamp(56px, 12vw, 130px)',
              background: optics.castShadow,
            }}
          />
        </div>
      </div>
    </div>
  );
}
