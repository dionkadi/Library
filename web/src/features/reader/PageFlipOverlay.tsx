import { useImperativeHandle, useRef, type Ref } from 'react';
import type { ReaderSettings } from '../../engine/types';

export interface PageFlipHandle {
  /** Play a crisp GPU paper-curl peel for a discrete page turn (tap / click / key). */
  playTurn: (dir: 1 | -1) => void;
  /** Drive the paper curl 1:1 with a finger drag (zero React renders per frame). */
  updateDrag: (dx: number, viewportWidth: number) => void;
  /** Smoothly hand off a finger drag either to commit the turn or snap back. */
  finishDrag: (commitDir: 1 | -1 | 0, currentDx: number, viewportWidth: number) => void;
  /** Cancel any in-flight peel immediately (e.g. rapid keyboard repeat). */
  cancel: () => void;
}

const EASE_SHEET = 'cubic-bezier(0.32, 0.72, 0, 1)';
const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

const PAPER_OPTICS: Record<
  ReaderSettings['theme'],
  {
    veil: string;
    veilSoft: string;
    curlGradient: string;
    castShadow: string;
    spineCrease: string;
    reducedVeil: string;
  }
> = {
  light: {
    veil: 'linear-gradient(90deg, rgba(255,255,255,0.18) 0%, rgba(252,250,246,0.72) 68%, rgba(248,245,238,0.92) 96%, rgba(235,230,220,0.95) 100%)',
    veilSoft: 'rgba(255,255,255,0.65)',
    // Cylindrical Lambertian shading for curled fine paper backface
    curlGradient:
      'linear-gradient(90deg, rgba(28,25,23,0.08) 0%, #EFECE5 14%, #FAF8F4 36%, #FFFFFF 52%, #F4F1EA 78%, rgba(28,25,23,0.14) 98%, rgba(28,25,23,0.2) 100%)',
    castShadow:
      'linear-gradient(90deg, rgba(28,25,23,0.16) 0%, rgba(28,25,23,0.07) 26%, rgba(28,25,23,0.02) 60%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(28,25,23,0.05) 36%, rgba(28,25,23,0.11) 50%, rgba(28,25,23,0.04) 64%, transparent 100%)',
    reducedVeil: 'rgba(255,255,255,0.45)',
  },
  sepia: {
    veil: 'linear-gradient(90deg, rgba(245,236,217,0.18) 0%, rgba(245,236,217,0.74) 68%, rgba(241,230,208,0.93) 96%, rgba(226,212,186,0.96) 100%)',
    veilSoft: 'rgba(245,236,217,0.65)',
    curlGradient:
      'linear-gradient(90deg, rgba(59,47,47,0.10) 0%, #E7D9BE 14%, #F4EAD6 38%, #FBF5E8 54%, #EBDEC5 80%, rgba(59,47,47,0.16) 98%, rgba(59,47,47,0.24) 100%)',
    castShadow:
      'linear-gradient(90deg, rgba(59,47,47,0.18) 0%, rgba(59,47,47,0.08) 28%, rgba(59,47,47,0.02) 62%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(82,60,36,0.06) 36%, rgba(82,60,36,0.13) 50%, rgba(82,60,36,0.05) 64%, transparent 100%)',
    reducedVeil: 'rgba(245,236,217,0.45)',
  },
  dark: {
    veil: 'linear-gradient(90deg, rgba(27,31,39,0.16) 0%, rgba(27,31,39,0.72) 68%, rgba(23,27,34,0.92) 96%, rgba(16,19,25,0.96) 100%)',
    veilSoft: 'rgba(27,31,39,0.65)',
    curlGradient:
      'linear-gradient(90deg, rgba(0,0,0,0.34) 0%, #191D25 16%, #262C37 42%, #313846 56%, #1D222B 82%, rgba(0,0,0,0.45) 100%)',
    castShadow:
      'linear-gradient(90deg, rgba(0,0,0,0.42) 0%, rgba(0,0,0,0.18) 32%, rgba(0,0,0,0.04) 68%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(0,0,0,0.18) 36%, rgba(0,0,0,0.36) 50%, rgba(0,0,0,0.18) 64%, transparent 100%)',
    reducedVeil: 'rgba(27,31,39,0.4)',
  },
  oled: {
    veil: 'linear-gradient(90deg, rgba(0,0,0,0.16) 0%, rgba(6,6,8,0.72) 68%, rgba(10,10,13,0.92) 96%, rgba(0,0,0,0.96) 100%)',
    veilSoft: 'rgba(0,0,0,0.65)',
    curlGradient:
      'linear-gradient(90deg, rgba(0,0,0,0.4) 0%, #0D0E12 18%, #1A1C22 44%, #242730 56%, #101116 82%, rgba(0,0,0,0.5) 100%)',
    castShadow:
      'linear-gradient(90deg, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0.22) 32%, rgba(0,0,0,0.05) 68%, transparent 100%)',
    spineCrease:
      'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.03) 44%, rgba(255,255,255,0.07) 50%, rgba(255,255,255,0.03) 56%, transparent 100%)',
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
 * Driven imperatively via WAAPI (`element.animate`) and direct `transform` updates
 * during touch drags so page turns never cause React re-renders, interrupt cleanly on
 * rapid taps, stay strictly under 300ms, and use cylindrical paper lighting instead
 * of rigid 3D cardboard rectangles or fake text lines.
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

        // Reduced motion: drop positional peel, preserve gentle opacity comprehension cue
        if (prefersReducedMotion()) {
          sheet.style.opacity = '0';
          if (reduced && typeof reduced.animate === 'function') {
            const anim = reduced.animate([{ opacity: 0.75 }, { opacity: 0 }], {
              duration: 140,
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

        const duration = spread ? 280 : 255;

        if (dir === 1) {
          // Next page: subtle translucent paper veil + curled cylinder peels right -> left
          const sheetAnim = sheet.animate(
            [
              { transform: 'translate3d(2%, 0, 0)', opacity: 0.96 },
              { transform: 'translate3d(-52%, 0, 0)', opacity: 1, offset: 0.45 },
              { transform: 'translate3d(-114%, 0, 0)', opacity: 0.85 },
            ],
            { duration, easing: EASE_SHEET },
          );

          // Curl cylinder blooms slightly mid-sweep then flattens as page settles
          const curlAnim = curl.animate(
            [
              { transform: 'scaleX(0.45)', opacity: 0.65 },
              { transform: 'scaleX(1.08)', opacity: 1, offset: 0.32 },
              { transform: 'scaleX(0.85)', opacity: 0.9, offset: 0.78 },
              { transform: 'scaleX(0.35)', opacity: 0 },
            ],
            { duration, easing: EASE_SHEET },
          );

          animsRef.current = [sheetAnim, curlAnim];

          if (spread && spine) {
            const spineAnim = spine.animate(
              [
                { opacity: 0 },
                { opacity: 0.95, offset: 0.46 },
                { opacity: 0 },
              ],
              { duration, easing: EASE_OUT },
            );
            animsRef.current.push(spineAnim);
          }

          sheetAnim.onfinish = () => hideStage();
        } else {
          // Previous page: symmetric return sweep left -> right, settling cleanly onto page
          const sheetAnim = sheet.animate(
            [
              { transform: 'translate3d(-114%, 0, 0)', opacity: 0.9 },
              { transform: 'translate3d(-18%, 0, 0)', opacity: 0.96, offset: 0.72 },
              { transform: 'translate3d(6%, 0, 0)', opacity: 0 },
            ],
            { duration, easing: EASE_SHEET },
          );

          const curlAnim = curl.animate(
            [
              { transform: 'scaleX(0.5)', opacity: 0.7 },
              { transform: 'scaleX(1.06)', opacity: 1, offset: 0.42 },
              { transform: 'scaleX(0.35)', opacity: 0 },
            ],
            { duration, easing: EASE_SHEET },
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

        // Pulling left (dx < 0): sheet peels leftward from 0px -> dx
        // Pulling right (dx > 0): previous page enters from -viewportWidth -> -viewportWidth + dx
        const tx = dx < 0 ? dx : Math.min(0, -viewportWidth + dx);
        const progress = Math.min(1, Math.abs(dx) / viewportWidth);
        const curlScale = 0.45 + Math.sin(progress * Math.PI) * 0.65;

        sheet.style.opacity = '0.96';
        sheet.style.transform = `translate3d(${tx}px, 0, 0)`;
        curl.style.opacity = String(Math.min(1, 0.55 + progress * 0.9));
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
          endTx = -viewportWidth * 1.14;
          endOpacity = 0.85;
        } else if (commitDir === -1) {
          endTx = viewportWidth * 0.06;
          endOpacity = 0;
        } else {
          // Cancelled drag: spring back to resting edge
          endTx = currentDx < 0 ? viewportWidth * 0.04 : -viewportWidth * 1.12;
          endOpacity = 0;
        }

        const anim = sheet.animate(
          [
            { transform: `translate3d(${startTx}px, 0, 0)`, opacity: 0.96 },
            { transform: `translate3d(${endTx}px, 0, 0)`, opacity: endOpacity },
          ],
          { duration: 210, easing: EASE_SHEET },
        );
        const curlAnim = curl.animate(
          [
            { transform: curl.style.transform || 'scaleX(0.9)', opacity: 0.95 },
            { transform: 'scaleX(0.3)', opacity: 0 },
          ],
          { duration: 210, easing: EASE_SHEET },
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
        {/* Subtle paper-tinted peel veil */}
        <div className="absolute inset-0" style={{ background: optics.veil }} />

        {/* Curled cylindrical paper spine + soft cast shadow riding on the moving right fold */}
        <div
          ref={curlRef}
          className="page-peel-layer absolute inset-y-0 left-full -ml-5 flex origin-left sm:-ml-8"
        >
          {/* Cylindrical paper backface highlight roll */}
          <div
            className="h-full"
            style={{
              width: 'clamp(34px, 6.5vw, 64px)',
              background: optics.curlGradient,
              boxShadow: '-10px 0 24px -10px rgba(0,0,0,0.16)',
            }}
          />
          {/* Feathered ambient shadow cast onto the newly revealed page underneath */}
          <div
            className="h-full"
            style={{
              width: 'clamp(44px, 9.5vw, 108px)',
              background: optics.castShadow,
            }}
          />
        </div>
      </div>
    </div>
  );
}
