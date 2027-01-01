import { ArrowRight, Sparkles, X } from 'lucide-react';

export function SyncBanner({
  message,
  onJump,
  onDismiss,
}: {
  message: string;
  onJump: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="toast-pill fixed bottom-16 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2.5 rounded-full border border-white/10 bg-[#1C1917]/95 py-2 pl-3.5 pr-2 text-xs text-[#FAF8F4] shadow-xl shadow-black/25 backdrop-blur-md">
      <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#E6B89C]" />
      <span className="whitespace-nowrap">{message}</span>
      <button
        type="button"
        onClick={onJump}
        className="pressable inline-flex items-center gap-1 rounded-full bg-[#A64B2A] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#8F3E21]"
      >
        <span>跳转</span>
        <ArrowRight className="h-3 w-3" />
      </button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="忽略进度提示"
        className="pressable rounded-full p-1 text-stone-400 hover:bg-white/10 hover:text-white"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
