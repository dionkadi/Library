const srcdocRegistry = new Map<string, string>();
let activeAdapters = 0;
let originalSrcDescriptor: PropertyDescriptor | undefined;

function installSrcdocBridge(): void {
  if (typeof window === 'undefined' || typeof HTMLIFrameElement === 'undefined') return;
  if (originalSrcDescriptor) return;

  const proto = HTMLIFrameElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'src');
  if (!desc || !desc.set || !desc.configurable) return;
  originalSrcDescriptor = desc;

  Object.defineProperty(proto, 'src', {
    configurable: true,
    enumerable: desc.enumerable,
    get() {
      return desc.get ? desc.get.call(this) : '';
    },
    set(value: string) {
      if (typeof value === 'string') {
        const html = srcdocRegistry.get(value);
        if (html !== undefined) {
          this.removeAttribute('src');
          this.srcdoc = html;
          return;
        }
      }
      desc.set!.call(this, value);
    },
  });
}

function uninstallSrcdocBridge(): void {
  if (!originalSrcDescriptor || typeof HTMLIFrameElement === 'undefined') return;
  Object.defineProperty(HTMLIFrameElement.prototype, 'src', originalSrcDescriptor);
  originalSrcDescriptor = undefined;
}

/**
 * Acquire the iframe `src` -> `srcdoc` bridge for an active reader instance.
 *
 * Why: Mobile browsers (iOS Safari, WKWebView, Quark, UC, WeChat, etc.) intercept
 * `iframe.src = "blob:..."` frame navigations as file downloads (`.xhtml` or `.html`)
 * regardless of MIME type. Redirecting registered chapter blob URLs to `iframe.srcdoc`
 * eliminates blob frame navigation completely while preserving `load` events,
 * `contentDocument`, `sandbox="allow-same-origin allow-scripts"`, and CFI offsets.
 */
export function acquireIframeSrcdocBridge(): () => void {
  activeAdapters += 1;
  if (activeAdapters === 1) {
    installSrcdocBridge();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeAdapters = Math.max(0, activeAdapters - 1);
    if (activeAdapters === 0) {
      srcdocRegistry.clear();
      uninstallSrcdocBridge();
    }
  };
}

export function registerIframeSrcdoc(blobUrl: string, html: string): void {
  srcdocRegistry.set(blobUrl, html);
}

export function unregisterIframeSrcdoc(blobUrl: string): void {
  srcdocRegistry.delete(blobUrl);
}
