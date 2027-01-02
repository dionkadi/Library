import { ApiError, apiClient } from '../../api/client';
import { opfsCache } from '../../sync/opfs';

const DIRECT_FETCH_TIMEOUT_MS = 10_000;
const PDF_PROBE_TIMEOUT_MS = 5_000;
const RESTORE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_RETRY_AFTER_MS = 2_000;

export type SignedUrlResult =
  | { status: 'ready'; url: string; expiresAtMs?: number }
  | { status: 'restoring'; retryAfterMs: number };

export interface LoadBookSourceOptions {
  onStatus?: (status: 'loading' | 'restoring') => void;
  signal?: AbortSignal;
}

export interface BookLoaderDeps {
  getCached: (bookId: string, format: 'epub' | 'pdf') => Promise<File | null>;
  putCached: (bookId: string, format: 'epub' | 'pdf', blob: Blob, pinned: boolean) => Promise<void>;
  getSignedUrl?: (bookId: string) => Promise<{ url: string }>;
  requestSignedUrl?: (
    bookId: string,
    poll: boolean,
    signal?: AbortSignal,
  ) => Promise<SignedUrlResult>;
  fetchDirect: (url: string, init?: RequestInit) => Promise<Response>;
  fetchProxyBlob: (bookId: string) => Promise<Blob>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type FileUrlResponse =
  | { url: string; expires_at_ms?: number }
  | { status: 'restoring'; retry_after_ms?: number };

class RestoreTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestoreTimeoutError';
  }
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name: unknown }).name === 'AbortError'
  );
}

function isRestoreFatalError(err: unknown): boolean {
  if (isAbortError(err)) return true;
  if (err instanceof RestoreTimeoutError) return true;
  return err instanceof ApiError && err.code === 'RESTORE_FAILED';
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function linkAbortSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { signal?: AbortSignal; cleanup: () => void } {
  if (typeof AbortController === 'undefined') {
    return { signal: undefined, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      globalThis.clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}

async function defaultRequestSignedUrl(
  bookId: string,
  poll: boolean,
  signal?: AbortSignal,
): Promise<SignedUrlResult> {
  const path = poll
    ? `/api/books/${bookId}/file-url?poll=1`
    : `/api/books/${bookId}/file-url`;
  const data = await apiClient.request<FileUrlResponse>(path, { signal });
  if ('status' in data && data.status === 'restoring') {
    return {
      status: 'restoring',
      retryAfterMs:
        typeof data.retry_after_ms === 'number' && data.retry_after_ms > 0
          ? data.retry_after_ms
          : DEFAULT_RETRY_AFTER_MS,
    };
  }
  if ('url' in data && typeof data.url === 'string') {
    return {
      status: 'ready',
      url: data.url,
      expiresAtMs: data.expires_at_ms,
    };
  }
  throw new Error('无效的书籍下载响应');
}

const defaultDeps: BookLoaderDeps = {
  getCached: (bookId, format) => opfsCache.get(bookId, format),
  putCached: (bookId, format, blob, pinned) => opfsCache.put(bookId, format, blob, pinned),
  requestSignedUrl: defaultRequestSignedUrl,
  fetchDirect: (url, init) => fetch(url, init),
  fetchProxyBlob: (bookId) => apiClient.fetchBlob(`/api/books/${bookId}/file`),
  sleep: defaultSleep,
};

async function resolveSignedUrlWithRestore(
  bookId: string,
  deps: Pick<BookLoaderDeps, 'getSignedUrl' | 'requestSignedUrl' | 'sleep'>,
  options?: LoadBookSourceOptions,
): Promise<string> {
  const signal = options?.signal;
  const sleep = deps.sleep ?? defaultSleep;
  const deadline = Date.now() + RESTORE_TIMEOUT_MS;
  let poll = false;

  while (true) {
    if (signal?.aborted) {
      throw createAbortError();
    }

    let res: SignedUrlResult;
    if (deps.requestSignedUrl) {
      res = signal
        ? await deps.requestSignedUrl(bookId, poll, signal)
        : await deps.requestSignedUrl(bookId, poll);
    } else if (deps.getSignedUrl) {
      const signed = await deps.getSignedUrl(bookId);
      res = { status: 'ready', url: signed.url };
    } else {
      res = await defaultRequestSignedUrl(bookId, poll, signal);
    }

    if (signal?.aborted) {
      throw createAbortError();
    }

    if (res.status === 'ready') {
      return res.url;
    }

    options?.onStatus?.('restoring');
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new RestoreTimeoutError('从 Google Drive 取回电子书超时，请稍后重试');
    }
    const waitMs = Math.min(Math.max(1, res.retryAfterMs), remaining);
    await sleep(waitMs, signal);
    poll = true;
  }
}

/**
 * Download a book blob with resilient mobile fallback:
 * 1. Resolve direct URL (polling `/file-url?poll=1` when restoring from cold storage).
 * 2. Try direct presigned URL (zero VPS egress when R2 is reachable).
 * 3. On Safari `Load failed`, CORS block, carrier TLS reset, or timeout,
 *    transparently fall back to the same-origin authenticated `/api/books/{id}/file` stream.
 * 4. Never swallow `RESTORE_FAILED`, restore timeout, or `AbortError`.
 */
export async function downloadBookBlobWithFallback(
  bookId: string,
  deps: Pick<
    BookLoaderDeps,
    'getSignedUrl' | 'requestSignedUrl' | 'fetchDirect' | 'fetchProxyBlob' | 'sleep'
  > = defaultDeps,
  options?: LoadBookSourceOptions,
): Promise<Blob> {
  const signal = options?.signal;
  let signedUrl: string | null = null;
  try {
    signedUrl = await resolveSignedUrlWithRestore(bookId, deps, options);
  } catch (err) {
    if (isRestoreFatalError(err)) throw err;
    // Non-restore errors on /file-url fall through to same-origin authenticated stream
  }

  if (signedUrl !== null) {
    const linked = linkAbortSignal(signal, DIRECT_FETCH_TIMEOUT_MS);
    try {
      const res = await deps.fetchDirect(signedUrl, { signal: linked.signal });
      if (res.ok) {
        return await res.blob();
      }
    } catch (err) {
      if (isAbortError(err) && signal?.aborted) throw err;
      // Direct R2/local fetch failed (e.g. iOS Safari "Load failed" or blocked r2.cloudflarestorage.com)
    } finally {
      linked.cleanup();
    }
  }

  if (signal?.aborted) {
    throw createAbortError();
  }
  const blob = await deps.fetchProxyBlob(bookId);
  if (signal?.aborted) {
    throw createAbortError();
  }
  return blob;
}

/**
 * Resolve a File (for EPUB or cached PDF) or streaming URL (for uncached PDF).
 * Never fails just because local OPFS/Cache write is blocked (e.g. iOS Private Mode).
 */
export async function loadBookSource(
  bookId: string,
  format: 'epub' | 'pdf',
  deps: BookLoaderDeps = defaultDeps,
  options?: LoadBookSourceOptions,
): Promise<File | string> {
  const cached = await deps.getCached(bookId, format);
  if (cached) return cached;

  const signal = options?.signal;
  if (signal?.aborted) {
    throw createAbortError();
  }

  if (format === 'epub') {
    const blob = await downloadBookBlobWithFallback(bookId, deps, options);
    await deps.putCached(bookId, format, blob, false).catch(() => {});
    return new File([blob], `${bookId}.epub`, { type: 'application/epub+zip' });
  }

  // For PDF: resolve direct URL (handling cold-tier restore polling) and probe with Range;
  // if blocked on mobile, download via same-origin streaming endpoint into a File so PDF.js works reliably.
  let signedUrl: string | null = null;
  try {
    signedUrl = await resolveSignedUrlWithRestore(bookId, deps, options);
  } catch (err) {
    if (isRestoreFatalError(err)) throw err;
    // Non-restore errors on /file-url fall through to same-origin authenticated stream
  }

  if (signedUrl !== null) {
    const linked = linkAbortSignal(signal, PDF_PROBE_TIMEOUT_MS);
    try {
      const probe = await deps.fetchDirect(signedUrl, {
        headers: { Range: 'bytes=0-0' },
        signal: linked.signal,
      });
      if (probe.ok) {
        // Direct R2/local works on this device; return URL so PDF.js uses 128KB Range streaming
        void probe.body?.cancel?.();
        return signedUrl;
      }
    } catch (err) {
      if (isAbortError(err) && signal?.aborted) throw err;
      // Fall through to same-origin authenticated stream
    } finally {
      linked.cleanup();
    }
  }

  if (signal?.aborted) {
    throw createAbortError();
  }
  const blob = await deps.fetchProxyBlob(bookId);
  if (signal?.aborted) {
    throw createAbortError();
  }
  await deps.putCached(bookId, format, blob, false).catch(() => {});
  return new File([blob], `${bookId}.pdf`, { type: 'application/pdf' });
}
