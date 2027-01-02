import {
  memo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Minus, Moon, Plus, Sun, X } from 'lucide-react';
import type { ReaderSettings } from '../../engine/types';
import { EPUB_FONT_STACKS } from '../../engine/epubStyles';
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
  const theme = THEME_STYLES[settings.theme] ?? THEME_STYLES.light;
  const activePillStyle = {
    backgroundColor: theme.pillBg,
    color: theme.text,
    boxShadow: theme.isDark
      ? '0 1px 2px rgba(0,0,0,0.35)'
      : '0 1px 3px rgba(32,29,26,0.08)',
  };
  const groupCardStyle = {
    backgroundColor: theme.panelSurface,
    borderColor: theme.panelBorder,
  };

  const brightnessPct = Math.round((settings.brightness ?? 1) * 100);
  const brightnessFill = Math.max(0, Math.min(1, (brightnessPct - 40) / 60));

  return (
    <div className="space-y-3 sm:space-y-2.5">
      {/* 1. Hero Brightness / Soft-Light Dimmer Bar (Apple Books / WeRead top access) */}
      <div
        className="flex items-center gap-2.5 rounded-2xl border px-3.5 py-2.5 sm:py-2"
        style={groupCardStyle}
      >
        <Moon
          className="h-4 w-4 shrink-0 opacity-65"
          strokeWidth={1.75}
          style={{ color: theme.muted }}
          aria-hidden="true"
        />
        <div className="relative flex h-5 flex-1 items-center">
          <div className="pointer-events-none h-[3px] w-full overflow-hidden rounded-full bg-current/15">
            <div
              className="h-full origin-left rounded-full bg-[#A64B2A]"
              style={{ transform: `scaleX(${Math.max(0.02, brightnessFill)})` }}
            />
          </div>
          <input
            type="range"
            aria-label="屏幕暗度调节"
            min={40}
            max={100}
            step={5}
            value={brightnessPct}
            onChange={(e) =>
              onUpdate({ brightness: Math.max(0.4, Math.min(1, Number(e.target.value) / 100)) })
            }
            className="reader-scrubber absolute inset-0 h-full w-full"
          />
        </div>
        <Sun
          className="h-4 w-4 shrink-0 opacity-80"
          strokeWidth={1.75}
          style={{ color: theme.muted }}
          aria-hidden="true"
        />
        <span
          className="tabular-nums w-9 text-right text-[11px] font-medium"
          style={{ color: theme.muted }}
        >
          {brightnessPct}%
        </span>
      </div>

      {/* 2. Paper & Ink Swatches with Live "Aa" Specimen */}
      <div className="grid grid-cols-5 gap-2" role="radiogroup" aria-label="阅读纸色主题">
        {(Object.keys(THEME_STYLES) as ReaderSettings['theme'][]).map((key) => {
          const t = THEME_STYLES[key];
          const active = settings.theme === key;
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onUpdate({ theme: key })}
              className="pressable flex flex-col items-center gap-1 rounded-xl py-0.5 text-[11px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A64B2A]"
            >
              <span
                className="font-editorial flex h-10 w-full items-center justify-center rounded-xl text-[15px] font-medium sm:h-9"
                style={{
                  backgroundColor: t.swatch,
                  color: t.text,
                  border: active ? '2px solid #A64B2A' : `1px solid ${theme.panelBorder}`,
                }}
              >
                Aa
              </span>
              <span
                className={active ? 'font-semibold' : 'font-normal'}
                style={{ color: active ? theme.text : theme.muted }}
              >
                {t.label}
              </span>
            </button>
          );
        })}
      </div>

      {/* 3. Typography & Layout Card */}
      <div className="space-y-2.5 rounded-2xl border p-3 sm:space-y-2 sm:p-2.5" style={groupCardStyle}>
        {/* Font Size / PDF Scale (Apple Books twin pill buttons) */}
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs font-medium" style={{ color: theme.muted }}>
            {bookFormat === 'pdf' ? '页面缩放' : '字号'}
          </span>
          <div className="flex flex-1 items-center justify-end gap-1.5">
            <button
              type="button"
              aria-label="减小字号"
              onClick={() => onUpdate({ fontSize: Math.max(13, settings.fontSize - 1) })}
              className="pressable flex h-9 min-w-[52px] items-center justify-center gap-0.5 rounded-xl border px-3 text-xs font-semibold sm:h-8"
              style={{
                borderColor: theme.panelBorder,
                backgroundColor: theme.pillBg,
                color: theme.text,
              }}
            >
              <span className="text-[11px]">A</span>
              <Minus className="h-3 w-3" strokeWidth={2} />
            </button>
            <span
              className="tabular-nums w-9 text-center text-xs font-semibold"
              style={{ color: theme.text }}
            >
              {settings.fontSize}
            </span>
            <button
              type="button"
              aria-label="增大字号"
              onClick={() => onUpdate({ fontSize: Math.min(28, settings.fontSize + 1) })}
              className="pressable flex h-9 min-w-[52px] items-center justify-center gap-0.5 rounded-xl border px-3 text-xs font-semibold sm:h-8"
              style={{
                borderColor: theme.panelBorder,
                backgroundColor: theme.pillBg,
                color: theme.text,
              }}
            >
              <span className="text-[13px]">A</span>
              <Plus className="h-3 w-3" strokeWidth={2} />
            </button>
          </div>
        </div>

        {bookFormat === 'epub' && (
          <>
            {/* Font Family (4 book-grade stacks with live glyph preview) */}
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-xs font-medium" style={{ color: theme.muted }}>
                字体
              </span>
              <div
                className="grid flex-1 grid-cols-4 gap-1 rounded-xl p-0.5 text-[11px]"
                style={{ backgroundColor: theme.isDark ? 'rgba(0,0,0,0.22)' : 'rgba(32,29,26,0.05)' }}
              >
                {(
                  [
                    { id: 'serif', label: '宋体', family: EPUB_FONT_STACKS.serif },
                    { id: 'kai', label: '楷体', family: EPUB_FONT_STACKS.kai },
                    { id: 'sans', label: '黑体', family: EPUB_FONT_STACKS.sans },
                    { id: 'publisher', label: '原书', family: undefined },
                  ] as const
                ).map((f) => {
                  const selected = (settings.fontFamily ?? 'serif') === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => onUpdate({ fontFamily: f.id })}
                      className="pressable rounded-lg py-1.5 font-medium sm:py-1"
                      style={{
                        ...(selected ? activePillStyle : { color: theme.muted }),
                        fontFamily: f.family,
                      }}
                    >
                      {f.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Line Height */}
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-xs font-medium" style={{ color: theme.muted }}>
                行距
              </span>
              <div
                className="grid flex-1 grid-cols-3 gap-1 rounded-xl p-0.5 text-[11px]"
                style={{ backgroundColor: theme.isDark ? 'rgba(0,0,0,0.22)' : 'rgba(32,29,26,0.05)' }}
              >
                {(
                  [
                    { value: 1.55, label: '紧凑' },
                    { value: 1.8, label: '舒适' },
                    { value: 2.05, label: '宽松' },
                  ] as const
                ).map((lh) => {
                  const selected = Math.abs(settings.lineHeight - lh.value) < 0.12;
                  return (
                    <button
                      key={lh.value}
                      type="button"
                      onClick={() => onUpdate({ lineHeight: lh.value })}
                      className="pressable rounded-lg py-1.5 font-medium sm:py-1"
                      style={selected ? activePillStyle : { color: theme.muted }}
                    >
                      {lh.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Letter Spacing */}
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-xs font-medium" style={{ color: theme.muted }}>
                字距
              </span>
              <div
                className="grid flex-1 grid-cols-3 gap-1 rounded-xl p-0.5 text-[11px]"
                style={{ backgroundColor: theme.isDark ? 'rgba(0,0,0,0.22)' : 'rgba(32,29,26,0.05)' }}
              >
                {(
                  [
                    { id: 'tight', label: '紧凑' },
                    { id: 'normal', label: '适中' },
                    { id: 'wide', label: '舒展' },
                  ] as const
                ).map((ls) => {
                  const selected = (settings.letterSpacing ?? 'normal') === ls.id;
                  return (
                    <button
                      key={ls.id}
                      type="button"
                      onClick={() => onUpdate({ letterSpacing: ls.id })}
                      className="pressable rounded-lg py-1.5 font-medium sm:py-1"
                      style={selected ? activePillStyle : { color: theme.muted }}
                    >
                      {ls.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Paragraph Spacing */}
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-xs font-medium" style={{ color: theme.muted }}>
                段距
              </span>
              <div
                className="grid flex-1 grid-cols-3 gap-1 rounded-xl p-0.5 text-[11px]"
                style={{ backgroundColor: theme.isDark ? 'rgba(0,0,0,0.22)' : 'rgba(32,29,26,0.05)' }}
              >
                {(
                  [
                    { id: 'compact', label: '紧凑' },
                    { id: 'comfortable', label: '适中' },
                    { id: 'relaxed', label: '宽松' },
                  ] as const
                ).map((ps) => {
                  const selected = (settings.paragraphSpacing ?? 'comfortable') === ps.id;
                  return (
                    <button
                      key={ps.id}
                      type="button"
                      onClick={() => onUpdate({ paragraphSpacing: ps.id })}
                      className="pressable rounded-lg py-1.5 font-medium sm:py-1"
                      style={selected ? activePillStyle : { color: theme.muted }}
                    >
                      {ps.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Text Alignment */}
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-xs font-medium" style={{ color: theme.muted }}>
                段落对齐
              </span>
              <div
                className="grid flex-1 grid-cols-2 gap-1 rounded-xl p-0.5 text-[11px]"
                style={{ backgroundColor: theme.isDark ? 'rgba(0,0,0,0.22)' : 'rgba(32,29,26,0.05)' }}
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
                      className="pressable rounded-lg py-1.5 font-medium sm:py-1"
                      style={selected ? activePillStyle : { color: theme.muted }}
                    >
                      {a.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Desktop Columns & Page Measure */}
            <div className="hidden items-center justify-between gap-2 sm:flex">
              <span className="shrink-0 text-xs font-medium" style={{ color: theme.muted }}>
                版面栏数
              </span>
              <div
                className="grid flex-1 grid-cols-3 gap-1 rounded-xl p-0.5 text-[11px]"
                style={{ backgroundColor: theme.isDark ? 'rgba(0,0,0,0.22)' : 'rgba(32,29,26,0.05)' }}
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
                      className="pressable rounded-lg py-1 font-medium"
                      style={selected ? activePillStyle : { color: theme.muted }}
                    >
                      {c.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="hidden items-center justify-between gap-2 sm:flex">
              <span className="shrink-0 text-xs font-medium" style={{ color: theme.muted }}>
                版心宽度
              </span>
              <div
                className="grid flex-1 grid-cols-3 gap-1 rounded-xl p-0.5 text-[11px]"
                style={{ backgroundColor: theme.isDark ? 'rgba(0,0,0,0.22)' : 'rgba(32,29,26,0.05)' }}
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
                      className="pressable rounded-lg py-1 font-medium"
                      style={selected ? activePillStyle : { color: theme.muted }}
                    >
                      {w.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>

      {/* 4. Motion & Reading Flow Card */}
      <div className="space-y-2.5 rounded-2xl border p-3 sm:space-y-2 sm:p-2.5" style={groupCardStyle}>
        {bookFormat === 'epub' && (
          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0 text-xs font-medium" style={{ color: theme.muted }}>
              翻页方式
            </span>
            <div
              className="grid flex-1 grid-cols-2 gap-1 rounded-xl p-0.5 text-[11px]"
              style={{ backgroundColor: theme.isDark ? 'rgba(0,0,0,0.22)' : 'rgba(32,29,26,0.05)' }}
            >
              {(['paginated', 'scrolled'] as const).map((flow) => {
                const selected = settings.flow === flow;
                return (
                  <button
                    key={flow}
                    type="button"
                    onClick={() => onUpdate({ flow })}
                    className="pressable rounded-lg py-1.5 font-medium sm:py-1"
                    style={selected ? activePillStyle : { color: theme.muted }}
                  >
                    {flow === 'paginated' ? '分页' : '滚动'}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Page-Turn Animation Selector */}
        <div className="flex items-center justify-between gap-2">
          <span className="shrink-0 text-xs font-medium" style={{ color: theme.muted }}>
            翻页动画
          </span>
          <div
            className="grid flex-1 grid-cols-4 gap-1 rounded-xl p-0.5 text-[11px]"
            style={{ backgroundColor: theme.isDark ? 'rgba(0,0,0,0.22)' : 'rgba(32,29,26,0.05)' }}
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
                  className="pressable rounded-lg py-1.5 font-medium sm:py-1"
                  style={selected ? activePillStyle : { color: theme.muted }}
                >
                  {anim.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Keep Screen Awake Toggle */}
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium" style={{ color: theme.muted }}>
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
              backgroundColor: settings.keepAwake ? '#A64B2A' : theme.pillBg,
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
      </div>
    </div>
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
  const theme = THEME_STYLES[settings.theme] ?? THEME_STYLES.light;

  return (
    <div
      data-testid="reader-settings-panel"
      className="popover-surface absolute right-0 top-12 z-40 hidden max-h-[calc(100vh-72px)] w-[352px] overflow-y-auto rounded-2xl border p-3.5 shadow-2xl shadow-black/20 sm:block"
      style={{
        transformOrigin: 'top right',
        backgroundColor: theme.panelBg,
        color: theme.text,
        borderColor: theme.panelBorder,
      }}
    >
      <div className="mb-2.5 flex items-center justify-between">
        <span className="text-xs font-semibold tracking-wide" style={{ color: theme.text }}>
          阅读排版与主题
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭设置"
          className="pressable rounded-lg p-1 opacity-70 hover:opacity-100"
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
  const theme = THEME_STYLES[settings.theme] ?? THEME_STYLES.light;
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
      className="modal-backdrop fixed inset-0 z-40 flex items-end bg-black/35 backdrop-blur-[2px] sm:hidden"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-testid="reader-settings-sheet"
        data-dragging={drag.dragging ? 'true' : 'false'}
        className="sheet-surface max-h-[84dvh] w-full overflow-y-auto rounded-t-3xl border-t px-4 pt-3 shadow-2xl"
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
          className="mx-auto -mt-2 mb-1.5 flex h-7 w-16 cursor-grab touch-none select-none items-center justify-center active:cursor-grabbing"
        >
          <div
            className="h-1 w-10 rounded-full"
            style={{ backgroundColor: theme.muted, opacity: 0.45 }}
          />
        </div>
        <div className="mb-3 flex items-center justify-between px-0.5">
          <span className="text-sm font-semibold" style={{ color: theme.text }}>
            阅读排版与主题
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设置"
            className="pressable inline-flex h-9 w-9 items-center justify-center rounded-xl opacity-75 hover:opacity-100"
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
