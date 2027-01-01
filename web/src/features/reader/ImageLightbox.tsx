import { useEffect, useRef, useState } from 'react';
import { ImageOff, X } from 'lucide-react';

export interface ImageLightboxProps {
  src: string;
  alt?: string;
  onClose: () => void;
}

/** Fullscreen dark/OLED-friendly image viewer opened from EPUB inline images. */
export function ImageLightbox({ src, alt = '', onClose }: ImageLightboxProps) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [onClose]);

  return (
    <div
      data-testid="reader-image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt ? `图片预览：${alt}` : '图片预览'}
      className="fixed inset-0 z-[80] flex flex-col items-center justify-center bg-black/95 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <button
        ref={closeButtonRef}
        type="button"
        onClick={onClose}
        aria-label="关闭图片预览"
        className="pressable fixed right-3 top-3 z-10 inline-flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white/90 backdrop-blur-md hover:bg-white/20 hover:text-white"
        style={{ top: 'max(0.75rem, env(safe-area-inset-top))' }}
      >
        <X className="h-5 w-5" />
      </button>

      <div
        className="flex h-full w-full items-center justify-center overflow-auto p-4 sm:p-10"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {failed ? (
          <div
            data-testid="reader-image-lightbox-fallback"
            className="flex max-w-sm flex-col items-center gap-3 rounded-2xl border border-white/15 bg-white/5 px-6 py-8 text-center text-white/80"
          >
            <ImageOff className="h-8 w-8 opacity-70" />
            <p className="text-sm font-medium">图片加载失败</p>
            {alt && <p className="text-xs leading-relaxed text-white/60">{alt}</p>}
          </div>
        ) : (
          <img
            src={src}
            alt={alt}
            onError={() => setFailed(true)}
            className="max-h-full max-w-full select-none object-contain shadow-2xl shadow-black/60"
            draggable={false}
          />
        )}
      </div>

      {alt && !failed && (
        <p className="pointer-events-none fixed inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent px-6 pt-8 pb-4 text-center text-xs leading-relaxed text-white/75"
          style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}
        >
          {alt}
        </p>
      )}
    </div>
  );
}
