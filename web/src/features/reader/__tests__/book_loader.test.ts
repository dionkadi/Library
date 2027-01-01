import { describe, expect, it, vi } from 'vitest';
import { loadBookSource } from '../bookLoader';

describe('loadBookSource mobile fallback', () => {
  it('falls back to same-origin /api/books/{id}/file when direct R2 fetch throws Safari Load failed', async () => {
    const proxyBlob = new Blob(['epub-data'], { type: 'application/epub+zip' });
    const putCached = vi.fn().mockRejectedValue(new Error('iOS private mode OPFS denied'));

    const source = await loadBookSource('book-1', 'epub', {
      getCached: vi.fn().mockResolvedValue(null),
      putCached,
      getSignedUrl: vi.fn().mockResolvedValue({ url: 'https://abc.r2.cloudflarestorage.com/book.epub' }),
      fetchDirect: vi.fn().mockRejectedValue(new TypeError('Load failed')),
      fetchProxyBlob: vi.fn().mockResolvedValue(proxyBlob),
    });

    expect(source).toBeInstanceOf(File);
    expect((source as File).name).toBe('book-1.epub');
    // Even if OPFS caching threw, opening the book must still succeed
    expect(putCached).toHaveBeenCalledTimes(1);
  });

  it('returns cached File immediately without hitting network', async () => {
    const cachedFile = new File(['cached'], 'book-2.epub', { type: 'application/epub+zip' });
    const getSignedUrl = vi.fn();

    const source = await loadBookSource('book-2', 'epub', {
      getCached: vi.fn().mockResolvedValue(cachedFile),
      putCached: vi.fn(),
      getSignedUrl,
      fetchDirect: vi.fn(),
      fetchProxyBlob: vi.fn(),
    });

    expect(source).toBe(cachedFile);
    expect(getSignedUrl).not.toHaveBeenCalled();
  });

  it('falls back to same-origin /api/books/{id}/file for PDF when direct R2 Range probe fails', async () => {
    const proxyBlob = new Blob(['%PDF-1.7'], { type: 'application/pdf' });
    const fetchDirect = vi.fn().mockRejectedValue(new TypeError('Load failed'));

    const source = await loadBookSource('book-3', 'pdf', {
      getCached: vi.fn().mockResolvedValue(null),
      putCached: vi.fn().mockResolvedValue(undefined),
      getSignedUrl: vi.fn().mockResolvedValue({ url: 'https://abc.r2.cloudflarestorage.com/book.pdf' }),
      fetchDirect,
      fetchProxyBlob: vi.fn().mockResolvedValue(proxyBlob),
    });

    expect(fetchDirect).toHaveBeenCalledWith(
      'https://abc.r2.cloudflarestorage.com/book.pdf',
      expect.objectContaining({ headers: { Range: 'bytes=0-0' } }),
    );
    expect(source).toBeInstanceOf(File);
    expect((source as File).name).toBe('book-3.pdf');
  });
});
