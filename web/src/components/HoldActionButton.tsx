import { useRef, useState, type ReactNode } from 'react';

/**
 * Deliberate hold-to-confirm destructive action button using Emil Kowalski's
 * asymmetric clip-path fill (900ms linear fill on press, snappy 180ms ease-out release).
 */
export function HoldActionButton({
  label,
  holdingLabel,
  onConfirm,
  icon,
  className = '',
  durationMs = 900,
}: {
  label: string;
  holdingLabel?: string;
  onConfirm: () => void | Promise<void>;
  icon?: ReactNode;
  className?: string;
  durationMs?: number;
}) {
  const [holding, setHolding] = useState(false);
  const timerRef = useRef<number | null>(null);
  const firedRef = useRef(false);

  function startHold() {
    if (holding) return;
    firedRef.current = false;
    setHolding(true);
    timerRef.current = window.setTimeout(() => {
      firedRef.current = true;
      setHolding(false);
      void onConfirm();
    }, durationMs);
  }

  function cancelHold() {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setHolding(false);
  }

  return (
    <button
      type="button"
      data-holding={holding}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        startHold();
      }}
      onPointerUp={cancelHold}
      onPointerCancel={cancelHold}
      onPointerLeave={() => {
        if (!firedRef.current) cancelHold();
      }}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) {
          e.preventDefault();
          startHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          cancelHold();
        }
      }}
      title="长按确认"
      className={`hold-confirm-btn pressable relative inline-flex min-h-[40px] shrink-0 select-none items-center justify-center overflow-hidden whitespace-nowrap rounded-lg border border-rose-200/80 bg-rose-50/60 px-3 py-1.5 text-xs font-medium text-rose-700 sm:min-h-0 sm:px-2.5 sm:py-1 ${className}`}
    >
      <span
        aria-hidden="true"
        className="hold-confirm-overlay pointer-events-none absolute inset-0 flex items-center justify-center gap-1 bg-rose-600 text-white"
      >
        {icon}
        <span>{holdingLabel ?? label}</span>
      </span>
      <span className="inline-flex items-center gap-1">
        {icon}
        <span>{label}</span>
      </span>
    </button>
  );
}
