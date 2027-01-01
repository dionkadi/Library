import { useEffect } from 'react';
import type { ReaderSettings } from '../../engine/types';

export interface PageFlipState {
  id: number;
  dir: 1 | -1;
}

const PAPER_TONES: Record<
  ReaderSettings['theme'],
  { front: string; back: string; edge: string; sheen: string; shadow: string }
> = {
  light: {
    front: '#FFFFFF',
    back: '#F3EFE6',
    edge: 'rgba(28, 25, 23, 0.14)',
    sheen: 'linear-gradient(90deg, rgba(28,25,23,0.06) 0%, rgba(255,255,255,0.65) 42%, rgba(28,25,23,0.09) 100%)',
    shadow: 'rgba(28, 25, 23, 0.24)',
  },
  sepia: {
    front: '#F5ECD9',
    back: '#E9DCC3',
    edge: 'rgba(59, 47, 47, 0.18)',
    sheen: 'linear-gradient(90deg, rgba(82,60,36,0.08) 0%, rgba(255,251,242,0.5) 44%, rgba(82,60,36,0.12) 100%)',
    shadow: 'rgba(59, 47, 47, 0.26)',
  },
  dark: {
    front: '#1B1F27',
    back: '#14171E',
    edge: 'rgba(255, 255, 255, 0.1)',
    sheen: 'linear-gradient(90deg, rgba(0,0,0,0.22) 0%, rgba(255,255,255,0.09) 45%, rgba(0,0,0,0.32) 100%)',
    shadow: 'rgba(0, 0, 0, 0.55)',
  },
  oled: {
    front: '#08080A',
    back: '#020203',
    edge: 'rgba(255, 255, 255, 0.12)',
    sheen: 'linear-gradient(90deg, rgba(0,0,0,0.2) 0%, rgba(255,255,255,0.08) 45%, rgba(0,0,0,0.25) 100%)',
    shadow: 'rgba(0, 0, 0, 0.7)',
  },
};

/**
 * Physical 3D turning paper leaf overlay.
 * - In 2-page spread mode: hinges directly on the center book spine (50%) and turns
 *   the full right/left leaf across 172deg showing front sheen + paper back face + cast shadow.
 * - In single-page mode (mobile / 1-column PC): hinges on the left spine and lifts
 *   the paper leaf across the viewport with dynamic under-page shadow.
 */
export function PageFlipOverlay({
  flip,
  theme,
  spread,
  onDone,
}: {
  flip: PageFlipState | null;
  theme: ReaderSettings['theme'];
  spread: boolean;
  onDone: (id: number) => void;
}) {
  useEffect(() => {
    if (!flip) return;
    const duration = spread ? 430 : 390;
    const timer = window.setTimeout(() => onDone(flip.id), duration);
    return () => window.clearTimeout(timer);
  }, [flip, spread, onDone]);

  if (!flip) return null;

  const palette = PAPER_TONES[theme];
  const isNext = flip.dir === 1;

  const leafAnimClass = spread
    ? isNext
      ? 'paper-leaf-spread-next'
      : 'paper-leaf-spread-prev'
    : isNext
      ? 'paper-leaf-single-next'
      : 'paper-leaf-single-prev';

  const shadowAnimClass = isNext ? 'paper-cast-next' : 'paper-cast-prev';

  const leafPositionStyle: React.CSSProperties = spread
    ? isNext
      ? { left: '50%', width: '50%', transformOrigin: 'left center' }
      : { left: '0%', width: '50%', transformOrigin: 'right center' }
    : { left: '0%', width: '100%', transformOrigin: 'left center' };

  return (
    <div
      key={flip.id}
      aria-hidden="true"
      className="paper-flip-stage pointer-events-none fixed inset-0 z-25 overflow-hidden"
    >
      {/* Dynamic cast shadow across the underlying newly revealed page */}
      <div
        className={`absolute inset-0 ${shadowAnimClass}`}
        style={{
          background: isNext
            ? `linear-gradient(90deg, transparent 15%, ${palette.shadow} 52%, transparent 88%)`
            : `linear-gradient(270deg, transparent 15%, ${palette.shadow} 52%, transparent 88%)`,
        }}
      />

      {/* 3D Turning Paper Leaf */}
      <div
        className={`paper-leaf absolute inset-y-0 ${leafAnimClass}`}
        style={leafPositionStyle}
      >
        {/* Front Face of the Turning Paper */}
        <div
          className="paper-leaf-face absolute inset-0"
          style={{
            backgroundColor: palette.front,
            borderRight: isNext ? `1px solid ${palette.edge}` : undefined,
            borderLeft: !isNext ? `1px solid ${palette.edge}` : undefined,
            boxShadow: isNext
              ? `-12px 0 32px -6px ${palette.shadow}, 16px 0 40px -10px ${palette.shadow}`
              : `12px 0 32px -6px ${palette.shadow}, -16px 0 40px -10px ${palette.shadow}`,
          }}
        >
          {/* Paper curl highlight sheen */}
          <div className="absolute inset-0" style={{ background: palette.sheen }} />
          {/* Subtle printed-line ghost texture so the turning leaf feels like a real page */}
          <div className="mx-auto flex h-full max-w-md flex-col justify-center gap-3.5 px-10 opacity-[0.06]">
            {Array.from({ length: 14 }).map((_, i) => (
              <div
                key={i}
                className="h-1.5 rounded-full bg-current"
                style={{ width: `${i % 5 === 4 ? 62 : 94 - (i % 3) * 5}%` }}
              />
            ))}
          </div>
        </div>

        {/* Back Face of the Turning Paper (visible once leaf crosses 90deg in 2-page spread) */}
        <div
          className="paper-leaf-back absolute inset-0"
          style={{
            backgroundColor: palette.back,
            borderLeft: isNext ? `1px solid ${palette.edge}` : undefined,
            borderRight: !isNext ? `1px solid ${palette.edge}` : undefined,
            boxShadow: `0 0 28px -8px ${palette.shadow}`,
          }}
        >
          <div
            className="absolute inset-0"
            style={{
              background:
                'linear-gradient(90deg, rgba(0,0,0,0.08) 0%, transparent 25%, transparent 75%, rgba(0,0,0,0.06) 100%)',
            }}
          />
        </div>
      </div>
    </div>
  );
}
