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
    <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-full bg-slate-900 px-4 py-2 text-xs text-white shadow-xl">
      <span>{message}</span>
      <button onClick={onJump} className="rounded bg-indigo-500 px-2 py-1">跳转</button>
      <button onClick={onDismiss} className="text-slate-400 hover:text-white">忽略</button>
    </div>
  );
}
