import { memo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { ReaderThemeStyle } from './readerThemes';

export interface ReaderFooterProps {
  chromeVisible: boolean;
  theme: ReaderThemeStyle;
  progressPct: number;
  onScrubStart: () => void;
  onScrubCommit: (fraction: number) => void;
  onPrev: () => void;
  onNext: () => void;
}

export const ReaderFooter = memo(function ReaderFooter({
  chromeVisible,
  theme,
  progressPct,
  onScrubStart,
  onScrubCommit,
  onPrev,
  onNext,
}: ReaderFooterProps) {
  // Per-pixel scrub state lives entirely inside the footer so dragging never rerenders ReaderPage.
  const [scrubValue, setScrubValue] = useState<number | null>(null);
  const clampedProgress = Math.max(0, Math.min(1, progressPct));
  const activeFraction = scrubValue !== null ? scrubValue / 1000 : clampedProgress;
  const pctDisplay = Math.round(activeFraction * 100);

  function commitScrub(el: HTMLInputElement) {
    const v = Number(el.value);
    setScrubValue(null);
    onScrubCommit(v / 1000);
  }

  return (
    <footer
      className="reader-chrome fixed inset-x-0 bottom-0 z-30 px-2.5 pt-2 backdrop-blur-xl sm:px-6"
      style={{
        backgroundColor: theme.chromeBg,
        color: theme.text,
        borderTop: `1px solid ${theme.border}`,
        transform: chromeVisible ? 'translateY(0)' : 'translateY(100%)',
        paddingBottom: 'max(0.6rem, env(safe-area-inset-bottom))',
      }}
    >
      <div className="mx-auto flex max-w-2xl items-center gap-2 sm:gap-3">
        <button
          type="button"
          onClick={onPrev}
          aria-label="上一页"
          className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-xl px-2 py-1 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
        >
          <ChevronLeft className="h-[18px] w-[18px] sm:h-4 sm:w-4" strokeWidth={1.75} />
          <span className="hidden sm:inline">上一页</span>
        </button>

        <div className="relative flex flex-1 items-center">
          {chromeVisible && scrubValue !== null && (
            <div className="popover-surface pointer-events-none absolute -top-10 left-1/2 -translate-x-1/2 rounded-full bg-[#1C1917] px-3 py-1 text-[11px] font-medium text-[#FAF8F4] shadow-md tabular-nums">
              跳至 {pctDisplay}%
            </div>
          )}
          <div className="relative flex h-6 w-full items-center">
            <div className="pointer-events-none h-[3px] w-full overflow-hidden rounded-full bg-current/15">
              <div
                className="reader-progress-fill h-full origin-left rounded-full bg-[#A64B2A]"
                data-dragging={scrubValue !== null ? 'true' : 'false'}
                style={{
                  transform: `scaleX(${Math.max(0.005, activeFraction)})`,
                }}
              />
            </div>
            <input
              type="range"
              aria-label="阅读进度拖动条"
              min={0}
              max={1000}
              value={Math.round(activeFraction * 1000)}
              onPointerDown={onScrubStart}
              onChange={(e) => setScrubValue(Number(e.target.value))}
              onPointerUp={(e) => commitScrub(e.currentTarget)}
              onTouchEnd={(e) => commitScrub(e.currentTarget)}
              onPointerCancel={() => setScrubValue(null)}
              onBlur={() => setScrubValue(null)}
              onKeyUp={(e) => commitScrub(e.currentTarget)}
              className="reader-scrubber absolute inset-0 h-full w-full"
            />
          </div>
        </div>

        <span className="tabular-nums w-9 text-right text-[11px] font-medium opacity-75">
          {pctDisplay}%
        </span>

        <button
          type="button"
          onClick={onNext}
          aria-label="下一页"
          className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-xl px-2 py-1 text-xs font-medium opacity-85 hover:opacity-100 sm:min-h-0 sm:min-w-0 sm:px-2.5"
        >
          <span className="hidden sm:inline">下一页</span>
          <ChevronRight className="h-[18px] w-[18px] sm:h-4 sm:w-4" strokeWidth={1.75} />
        </button>
      </div>
    </footer>
  );
});
