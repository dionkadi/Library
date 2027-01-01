import {
  memo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Minus, Moon, Plus, Sun, X } from 'lucide-react';
import type { ReaderSettings } from '../../engine/types';
import { THEME_STYLES } from './readerThemes';

/**
 * Velocity/distance threshold for dismissing the mobile settings sheet.
 * Downward drag only; small jitter is ignored.
 */
export function shouldDismissSheet(dy: number, dt: number): boolean {
  if (dy <= 0) return false;
  if (dy > 96) return true;
  if (dy < 12) return false;
  const ms = Math.max(1, dt);
  return dy / ms > 0.11;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

interface SettingsBodyProps {
  settings: ReaderSettings;
  bookFormat: 'epub' | 'pdf';
  onUpdate: (patch: Partial<ReaderSettings>) => void;
}

const ReaderSettingsBody = memo(function ReaderSettingsBody({
  settings,
  bookFormat,
  onUpdate,
}: SettingsBodyProps) {
  const theme = THEME_STYLES[settings.theme];
  const activePillStyle = { backgroundColor: theme.pillBg, color: theme.text };

  return (
    <>
      {/* Themes */}
      <div className="mb-4 grid grid-cols-4 gap-2">
        {(Object.keys(THEME_STYLES) as ReaderSettings['theme'][]).map((key) => {
          const t = THEME_STYLES[key];
          const active = settings.theme === key;
          return (
            <button
              key={key}
              type="button"
              onClick={() => onUpdate({ theme: key })}
              className={`pressable flex flex-col items-center gap-1 rounded-xl border p-1.5 text-[11px] ${
                active ? 'ring-2 ring-[#A64B2A]' : ''
              }`}
              style={{
                borderColor: theme.panelBorder,
                backgroundColor: active ? theme.panelSurface : 'transparent',
              }}
            >
              <span
                className="h-7 w-full rounded-lg border sm:h-6"
                style={{ backgroundColor: t.swatch, borderColor: theme.panelBorder }}
              />
              <span style={{ color: theme.text }}>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* Font Family (EPUB) */}
      {bookFormat === 'epub' && (
        <div className="mb-3 flex items-center justify-between">
          <span className="text-xs" style={{ color: theme.muted }}>
            字体
          </span>
          <div
            className="grid grid-cols-3 gap-1 rounded-lg p-0.5 text-[11px]"
            style={{ backgroundColor: theme.panelSurface }}
          >
            {(
              [
                { id: 'serif', label: '衬线' },
                { id: 'sans', label: '黑体' },
                { id: 'publisher', label: '原书' },
              ] as const
            ).map((f) => {
              const selected = (settings.fontFamily ?? 'serif') === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => onUpdate({ fontFamily: f.id })}
                  className={`pressable rounded-md px-2.5 py-1.5 font-medium sm:py-1 ${
                    selected ? 'shadow-2xs' : ''
                  }`}
                  style={selected ? activePillStyle : { color: theme.muted }}
                >
                  {f.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Font Size / PDF Scale */}
      <div className="mb-3 flex items-center justify-between">
        <span className="text-xs" style={{ color: theme.muted }}>
          {bookFormat === 'pdf' ? '页面缩放' : '字号'}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="减小字号"
            onClick={() => onUpdate({ fontSize: Math.max(12, settings.fontSize - 1) })}
            className="pressable flex h-8 w-8 items-center justify-center rounded-lg border sm:h-7 sm:w-7"
            style={{
              borderColor: theme.panelBorder,
              backgroundColor: theme.panelSurface,
              color: theme.text,
            }}
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <span className="tabular-nums w-9 text-center text-xs font-medium">
            {settings.fontSize}
          </span>
          <button
            type="button"
            aria-label="增大字号"
            onClick={() => onUpdate({ fontSize: Math.min(28, settings.fontSize + 1) })}
            className="pressable flex h-8 w-8 items-center justify-center rounded-lg border sm:h-7 sm:w-7"
            style={{
              borderColor: theme.panelBorder,
              backgroundColor: theme.panelSurface,
              color: theme.text,
            }}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {bookFormat === 'epub' && (
        <>
          <div className="mb-3 flex items-center justify-between">
            <span className="text-xs" style={{ color: theme.muted }}>
              行距
            </span>
            <div className="flex items-center gap-1.5">
              {[1.5, 1.75, 2.0].map((lh) => {
                const selected = Math.abs(settings.lineHeight - lh) < 0.05;
                return (
                  <button
                    key={lh}
                    type="button"
                    onClick={() => onUpdate({ lineHeight: lh })}
                    className={`pressable rounded-lg px-2.5 py-1.5 text-[11px] font-medium tabular-nums sm:px-2 sm:py-1 ${
                      selected ? 'shadow-2xs' : ''
                    }`}
                    style={
                      selected
                        ? activePillStyle
                        : { backgroundColor: theme.panelSurface, color: theme.muted }
                    }
                  >
                    {lh.toFixed(lh === 1.75 ? 2 : 1)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mb-3 hidden items-center justify-between sm:flex">
            <span className="text-xs" style={{ color: theme.muted }}>
              版面栏数
            </span>
            <div
              className="grid grid-cols-3 gap-1 rounded-lg p-0.5 text-[11px]"
              style={{ backgroundColor: theme.panelSurface }}
            >
              {(
                [
                  { id: 'auto', label: '自动' },
                  { id: 1, label: '单页' },
                  { id: 2, label: '双页' },
                ] as const
              ).map((c) => {
                const selected = (settings.columns ?? 'auto') === c.id;
                return (
                  <button
                    key={String(c.id)}
                    type="button"
                    onClick={() => onUpdate({ columns: c.id })}
                    className={`pressable rounded-md px-2.5 py-1 font-medium ${
                      selected ? 'shadow-2xs' : ''
                    }`}
                    style={selected ? activePillStyle : { color: theme.muted }}
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mb-3 hidden items-center justify-between sm:flex">
            <span className="text-xs" style={{ color: theme.muted }}>
              版心宽度
            </span>
            <div
              className="grid grid-cols-3 gap-1 rounded-lg p-0.5 text-[11px]"
              style={{ backgroundColor: theme.panelSurface }}
            >
              {(
                [
                  { id: 'narrow', label: '窄栏' },
                  { id: 'medium', label: '适中' },
                  { id: 'wide', label: '宽栏' },
                ] as const
              ).map((w) => {
                const selected = (settings.pageWidth ?? 'medium') === w.id;
                return (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => onUpdate({ pageWidth: w.id })}
                    className={`pressable rounded-md px-2.5 py-1 font-medium ${
                      selected ? 'shadow-2xs' : ''
                    }`}
                    style={selected ? activePillStyle : { color: theme.muted }}
                  >
                    {w.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mb-3 flex items-center justify-between">
            <span className="text-xs" style={{ color: theme.muted }}>
              段落对齐
            </span>
            <div
              className="grid grid-cols-2 gap-1 rounded-lg p-0.5 text-[11px]"
              style={{ backgroundColor: theme.panelSurface }}
            >
              {(
                [
                  { id: 'justify', label: '两端对齐' },
                  { id: 'left', label: '左对齐' },
                ] as const
              ).map((a) => {
                const selected = (settings.textAlign ?? 'justify') === a.id;
                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => onUpdate({ textAlign: a.id })}
                    className={`pressable rounded-md px-2.5 py-1.5 font-medium sm:py-1 ${
                      selected ? 'shadow-2xs' : ''
                    }`}
                    style={selected ? activePillStyle : { color: theme.muted }}
                  >
                    {a.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mb-3 flex items-center justify-between">
            <span className="text-xs" style={{ color: theme.muted }}>
              翻页方式
            </span>
            <div
              className="grid grid-cols-2 gap-1 rounded-lg p-0.5 text-[11px]"
              style={{ backgroundColor: theme.panelSurface }}
            >
              {(['paginated', 'scrolled'] as const).map((flow) => {
                const selected = settings.flow === flow;
                return (
                  <button
                    key={flow}
                    type="button"
                    onClick={() => onUpdate({ flow })}
                    className={`pressable rounded-md px-2.5 py-1.5 font-medium sm:py-1 ${
                      selected ? 'shadow-2xs' : ''
                    }`}
                    style={selected ? activePillStyle : { color: theme.muted }}
                  >
                    {flow === 'paginated' ? '分页' : '滚动'}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}

      {/* Page-Turn Animation Selector (EPUB & PDF) */}
      <div className="flex items-center justify-between gap-2">
        <span className="shrink-0 text-xs" style={{ color: theme.muted }}>
          翻页动画
        </span>
        <div
          className="grid grid-cols-4 gap-1 rounded-lg p-0.5 text-[11px]"
          style={{ backgroundColor: theme.panelSurface }}
        >
          {(
            [
              { id: 'flip', label: '仿真' },
              { id: 'slide', label: '滑动' },
              { id: 'fade', label: '淡入' },
              { id: 'none', label: '无' },
            ] as const
          ).map((anim) => {
            const selected = (settings.pageAnimation ?? 'flip') === anim.id;
            return (
              <button
                key={anim.id}
                type="button"
                onClick={() => onUpdate({ pageAnimation: anim.id })}
                className={`pressable rounded-md px-2 py-1.5 font-medium sm:py-1 ${
                  selected ? 'shadow-2xs' : ''
                }`}
                style={selected ? activePillStyle : { color: theme.muted }}
              >
                {anim.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Night Dimmer / Soft-Light Brightness Slider */}
      <div className="mt-3 flex items-center justify-between gap-3">
        <span className="shrink-0 text-xs" style={{ color: theme.muted }}>
          夜间柔光
        </span>
        <div className="flex flex-1 items-center gap-2">
          <Moon className="h-3.5 w-3.5 shrink-0 opacity-60" style={{ color: theme.muted }} />
          <input
            type="range"
            aria-label="屏幕暗度调节"
            min={40}
            max={100}
            step={5}
            value={Math.round((settings.brightness ?? 1) * 100)}
            onChange={(e) =>
              onUpdate({ brightness: Math.max(0.4, Math.min(1, Number(e.target.value) / 100)) })
            }
            className="reader-scrubber h-4 flex-1"
          />
          <Sun className="h-3.5 w-3.5 shrink-0 opacity-75" style={{ color: theme.muted }} />
          <span className="tabular-nums w-8 text-right text-[11px] font-medium" style={{ color: theme.muted }}>
            {Math.round((settings.brightness ?? 1) * 100)}%
          </span>
        </div>
      </div>

      {/* Keep Screen Awake Toggle */}
      <div className="mt-3 flex items-center justify-between">
        <span className="text-xs" style={{ color: theme.muted }}>
          阅读时屏幕常亮
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={Boolean(settings.keepAwake)}
          aria-label="阅读时屏幕常亮"
          onClick={() => onUpdate({ keepAwake: !settings.keepAwake })}
          className="pressable relative h-6 w-11 rounded-full border"
          style={{
            backgroundColor: settings.keepAwake ? '#A64B2A' : theme.panelSurface,
            borderColor: settings.keepAwake ? '#A64B2A' : theme.panelBorder,
          }}
        >
          <span
            className="reader-switch-knob absolute top-0.5 h-[18px] w-[18px] rounded-full bg-white shadow-sm"
            style={{
              left: settings.keepAwake ? 'calc(100% - 20px)' : '2px',
            }}
          />
        </button>
      </div>
    </>
  );
});

interface SettingsPanelProps {
  settings: ReaderSettings;
  bookFormat: 'epub' | 'pdf';
  onUpdate: (patch: Partial<ReaderSettings>) => void;
  onClose: () => void;
}

/** Desktop origin-aware typography & animation popover. */
export const ReaderSettingsPanel = memo(function ReaderSettingsPanel({
  settings,
  bookFormat,
  onUpdate,
  onClose,
}: SettingsPanelProps) {
  const theme = THEME_STYLES[settings.theme];

  return (
    <div
      data-testid="reader-settings-panel"
      className="popover-surface absolute right-0 top-11 z-40 hidden w-80 rounded-2xl border p-4 shadow-2xl shadow-black/20 sm:block"
      style={{
        transformOrigin: 'top right',
        backgroundColor: theme.panelBg,
        color: theme.text,
        borderColor: theme.panelBorder,
      }}
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="text-xs font-semibold" style={{ color: theme.text }}>
          阅读排版与动效
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭设置"
          className="pressable rounded p-0.5 opacity-70 hover:opacity-100"
          style={{ color: theme.muted }}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <ReaderSettingsBody settings={settings} bookFormat={bookFormat} onUpdate={onUpdate} />
    </div>
  );
});

/** Mobile bottom sheet with velocity-aware swipe-down-to-dismiss on its handle. */
export const ReaderSettingsSheet = memo(function ReaderSettingsSheet({
  settings,
  bookFormat,
  onUpdate,
  onClose,
}: SettingsPanelProps) {
  const theme = THEME_STYLES[settings.theme];
  const dragRef = useRef<{ pointerId: number; startY: number; startTime: number } | null>(null);
  const [drag, setDrag] = useState<{ dy: number; dragging: boolean }>({ dy: 0, dragging: false });

  function handlePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    dragRef.current = { pointerId: e.pointerId, startY: e.clientY, startTime: nowMs() };
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // pointer capture may be unavailable in some environments
    }
    setDrag({ dy: 0, dragging: true });
  }

  function handlePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dy = Math.max(0, e.clientY - d.startY);
    setDrag({ dy, dragging: true });
  }

  function finishPointer(e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // ignore release failures
    }
    if (cancelled) {
      setDrag({ dy: 0, dragging: false });
      return;
    }
    const dy = Math.max(0, e.clientY - d.startY);
    const dt = nowMs() - d.startTime;
    if (shouldDismissSheet(dy, dt)) {
      onClose();
      return;
    }
    setDrag({ dy: 0, dragging: false });
  }

  const dy = drag.dy;

  return (
    <div
      className="modal-backdrop fixed inset-0 z-40 flex items-end bg-black/35 backdrop-blur-[1px] sm:hidden"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-testid="reader-settings-sheet"
        data-dragging={drag.dragging ? 'true' : 'false'}
        className="sheet-surface max-h-[82dvh] w-full overflow-y-auto rounded-t-3xl border-t px-5 pt-3 shadow-2xl"
        style={{
          paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))',
          backgroundColor: theme.panelBg,
          color: theme.text,
          borderColor: theme.panelBorder,
          transform: dy > 0 ? `translateY(${dy}px)` : undefined,
          opacity: dy > 0 ? Math.max(0.55, 1 - dy / 480) : 1,
        }}
      >
        <div
          data-testid="reader-settings-sheet-handle"
          aria-hidden="true"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(e) => finishPointer(e, false)}
          onPointerCancel={(e) => finishPointer(e, true)}
          className="mx-auto -mt-2 mb-2 flex h-7 w-16 cursor-grab touch-none select-none items-center justify-center active:cursor-grabbing"
        >
          <div
            className="h-1 w-10 rounded-full"
            style={{ backgroundColor: theme.muted, opacity: 0.5 }}
          />
        </div>
        <div className="mb-4 flex items-center justify-between">
          <span className="text-sm font-semibold" style={{ color: theme.text }}>
            阅读排版与动效
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设置"
            className="pressable rounded-lg p-1 opacity-70 hover:opacity-100"
            style={{ color: theme.muted }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <ReaderSettingsBody settings={settings} bookFormat={bookFormat} onUpdate={onUpdate} />
      </div>
    </div>
  );
});
