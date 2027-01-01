import { apiClient } from '../../api/client';
import { opfsCache } from '../../sync/opfs';

const DIRECT_FETCH_TIMEOUT_MS = 10_000;

export interface BookLoaderDeps {
  getCached: (bookId: string, format: 'epub' | 'pdf') => Promise<File | null>;
  putCached: (bookId: string, format: 'epub' | 'pdf', blob: Blob, pinned: boolean) => Promise<void>;
  getSignedUrl: (bookId: string) => Promise<{ url: string }>;
  fetchDirect: (url: string, init?: RequestInit) => Promise<Response>;
  fetchProxyBlob: (bookId: string) => Promise<Blob>;
}

const defaultDeps: BookLoaderDeps = {
  getCached: (bookId, format) => opfsCache.get(bookId, format),
  putCached: (bookId, format, blob, pinned) => opfsCache.put(bookId, format, blob, pinned),
  getSignedUrl: (bookId) => apiClient.request<{ url: string }>(`/api/books/${bookId}/file-url`),
  fetchDirect: (url, init) => fetch(url, init),
  fetchProxyBlob: (bookId) => apiClient.fetchBlob(`/api/books/${bookId}/file`),
};

/**
 * Download a book blob with resilient mobile fallback:
 * 1. Try direct presigned URL (zero VPS egress when R2 is reachable).
 * 2. On Safari `Load failed`, CORS block, carrier TLS reset, or timeout,
 *    transparently fall back to the same-origin authenticated `/api/books/{id}/file` stream.
 */
export async function downloadBookBlobWithFallback(
  bookId: string,
  deps: Pick<BookLoaderDeps, 'getSignedUrl' | 'fetchDirect' | 'fetchProxyBlob'> = defaultDeps,
): Promise<Blob> {
  try {
    const signed = await deps.getSignedUrl(bookId);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller
      ? window.setTimeout(() => controller.abort(), DIRECT_FETCH_TIMEOUT_MS)
      : null;
    try {
      const res = await deps.fetchDirect(signed.url, { signal: controller?.signal });
      if (res.ok) {
        return await res.blob();
      }
    } finally {
      if (timer !== null) window.clearTimeout(timer);
    }
  } catch {
    // Direct R2 fetch failed (e.g. iOS Safari "Load failed" or blocked r2.cloudflarestorage.com)
  }

  return await deps.fetchProxyBlob(bookId);
}

/**
 * Resolve a File (for EPUB or cached PDF) or streaming URL (for uncached PDF).
 * Never fails just because local OPFS/Cache write is blocked (e.g. iOS Private Mode).
 */
export async function loadBookSource(
  bookId: string,
  format: 'epub' | 'pdf',
  deps: BookLoaderDeps = defaultDeps,
): Promise<File | string> {
  const cached = await deps.getCached(bookId, format);
  if (cached) return cached;

  if (format === 'epub') {
    const blob = await downloadBookBlobWithFallback(bookId, deps);
    await deps.putCached(bookId, format, blob, false).catch(() => {});
    return new File([blob], `${bookId}.epub`, { type: 'application/epub+zip' });
  }

  // For PDF: probe direct R2 URL with a lightweight HEAD/Range; if blocked on mobile,
  // download via same-origin streaming endpoint into a File so PDF.js works reliably.
  try {
    const signed = await deps.getSignedUrl(bookId);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller
      ? window.setTimeout(() => controller.abort(), 5_000)
      : null;
    try {
      const probe = await deps.fetchDirect(signed.url, {
        headers: { Range: 'bytes=0-0' },
        signal: controller?.signal,
      });
      if (probe.ok) {
        // Direct R2 works on this device; return URL so PDF.js uses 128KB Range streaming
        void probe.body?.cancel?.();
        return signed.url;
      }
    } finally {
      if (timer !== null) window.clearTimeout(timer);
    }
  } catch {
    // Fall through to same-origin authenticated stream
  }

  const blob = await deps.fetchProxyBlob(bookId);
  await deps.putCached(bookId, format, blob, false).catch(() => {});
  return new File([blob], `${bookId}.pdf`, { type: 'application/pdf' });
}
