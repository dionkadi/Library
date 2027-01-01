import { useEffect, useState } from 'react';
import { Download, Share, Smartphone, X } from 'lucide-react';

const DISMISS_STORAGE_KEY = 'personal-library:pwa-install-dismissed-v1';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  if (typeof window.matchMedia === 'function') {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches
    );
  }
  return false;
}

export function isIosSafariBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
  return isIos && isSafari;
}

function isDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function PwaInstallBanner() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [dismissed, setDismissed] = useState<boolean>(() => isDismissed());
  const [standalone, setStandalone] = useState<boolean>(() => isStandaloneDisplayMode());
  const [iosGuide] = useState<boolean>(() => isIosSafariBrowser());
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    if (standalone || dismissed) return;
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    const onAppInstalled = () => {
      setStandalone(true);
      setDeferredPrompt(null);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onAppInstalled);
    };
  }, [standalone, dismissed]);

  if (standalone || dismissed) return null;
  if (!deferredPrompt && !iosGuide) return null;

  function dismiss() {
    setDismissed(true);
    try {
      window.localStorage.setItem(DISMISS_STORAGE_KEY, '1');
    } catch {
      // ignore storage quota errors
    }
  }

  async function handleInstall() {
    if (!deferredPrompt) return;
    setInstalling(true);
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        setStandalone(true);
      }
      setDeferredPrompt(null);
    } finally {
      setInstalling(false);
    }
  }

  return (
    <div
      data-testid="pwa-install-banner"
      className="mb-5 flex items-center justify-between gap-3 rounded-2xl border border-[#A64B2A]/20 bg-[#F7EBE5]/75 px-3.5 py-2.5 text-xs text-[#1C1917] sm:hidden"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-[#A64B2A] text-white shadow-2xs">
          {iosGuide ? <Share className="h-3.5 w-3.5" /> : <Smartphone className="h-3.5 w-3.5" />}
        </span>
        <div className="min-w-0">
          <p className="font-semibold text-[#1C1917]">安装到主屏幕，开启无地址栏沉浸阅读</p>
          <p className="mt-0.5 text-[11px] leading-snug text-stone-600">
            {iosGuide
              ? '点底部「分享」图标 →「添加到主屏幕」，即可像原生 App 一样全屏翻书'
              : '一键安装为独立应用，隐藏浏览器地址栏并支持离线秒开'}
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {deferredPrompt && (
          <button
            type="button"
            disabled={installing}
            onClick={() => void handleInstall()}
            className="pressable inline-flex min-h-[34px] items-center gap-1 rounded-xl bg-[#A64B2A] px-3 py-1.5 text-[11px] font-medium text-white hover:bg-[#8F3E21] disabled:opacity-60"
          >
            <Download className="h-3 w-3" />
            <span>安装</span>
          </button>
        )}
        <button
          type="button"
          onClick={dismiss}
          aria-label="关闭安装提示"
          className="pressable inline-flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 hover:bg-black/5 hover:text-stone-800"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
