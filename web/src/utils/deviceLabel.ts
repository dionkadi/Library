function detectBrowser(ua: string): string | null {
  // Order matters: Edge/WeChat/Chrome UAs also contain "Safari/".
  if (/MicroMessenger/i.test(ua)) return '微信';
  if (/Edg(?:A|iOS)?\//i.test(ua) || /Edge\//i.test(ua)) return 'Edge';
  if (/OPR\//i.test(ua)) return 'Opera';
  if (/CriOS\//i.test(ua) || /Chrome\//i.test(ua) || /Chromium\//i.test(ua)) return 'Chrome';
  if (/FxiOS\//i.test(ua) || /Firefox\//i.test(ua)) return 'Firefox';
  if (/Safari\//i.test(ua)) return 'Safari';
  return null;
}

function detectOs(ua: string): string | null {
  // Order matters: iPhone/iPad UAs contain "like Mac OS X", Android UAs contain "Linux".
  if (/iPhone|iPod/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/CrOS/i.test(ua)) return 'ChromeOS';
  if (/Mac OS X|Macintosh|macOS/i.test(ua)) return 'macOS';
  if (/Linux/i.test(ua)) return 'Linux';
  return null;
}

/**
 * Convert a raw user-agent string into a concise human label such as
 * `Chrome · Linux` or `Safari · iPhone`. Already-formatted labels are
 * returned unchanged so old and new session records stay readable.
 */
export function formatDeviceName(uaOrName: string): string {
  const trimmed = (uaOrName ?? '').trim();
  if (!trimmed) return '未知设备';
  if (trimmed.includes(' · ')) return trimmed;

  const browser = detectBrowser(trimmed);
  const os = detectOs(trimmed);
  if (!browser && !os) return '未知设备';

  return `${browser ?? 'Web 浏览器'} · ${os ?? '未知系统'}`;
}
