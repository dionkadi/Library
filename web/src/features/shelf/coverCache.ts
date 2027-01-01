/**
 * In-memory Object URL cache for private book covers.
 * Keys include the cover_key so replacing a cover produces a new ?v= URL that
 * bypasses the Workbox CacheFirst entry for the old version.
 */

let cacheEpoch = 0;
const coverUrlCache = new Map<string, string>();
const coverUrlInflight = new Map<string, Promise<string>>();

export function coverCacheKey(bookId: string, coverKey: string): string {
  return `${bookId}:${coverKey}`;
}

export function coverEndpoint(bookId: string, coverKey: string): string {
  return `/api/books/${bookId}/cover?v=${encodeURIComponent(coverKey)}`;
}

export function peekCoverUrl(bookId: string, coverKey: string | null): string | null {
  if (!coverKey) return null;
  return coverUrlCache.get(`${bookId}:${coverKey}`) ?? null;
}

export async function loadCoverUrl(
  bookId: string,
  coverKey: string,
  fetcher: (url: string) => Promise<Blob>,
): Promise<string> {
  const key = `${bookId}:${coverKey}`;
  const cached = coverUrlCache.get(key);
  if (cached) return cached;
  const pending = coverUrlInflight.get(key);
  if (pending) return pending;

  const epoch = cacheEpoch;
  const task = fetcher(coverEndpoint(bookId, coverKey))
    .then((blob) => {
      if (epoch !== cacheEpoch) {
        throw new Error('cover cache cleared');
      }
      const url = URL.createObjectURL(blob);
      coverUrlCache.set(key, url);
      return url;
    })
    .finally(() => {
      if (coverUrlInflight.get(key) === task) {
        coverUrlInflight.delete(key);
      }
    });
  coverUrlInflight.set(key, task);
  return task;
}

/** Release all cached Object URLs (called on logout). */
export function clearCoverUrlCache(): void {
  cacheEpoch += 1;
  for (const url of coverUrlCache.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore environments without createObjectURL
    }
  }
  coverUrlCache.clear();
  coverUrlInflight.clear();
}
