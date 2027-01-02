import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiClient } from '../../../api/client';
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

  it('polls with ?poll=1 on 202 restoring response and reports restoring status until ready', async () => {
    const statuses: string[] = [];
    const epubBlob = new Blob(['restored-epub'], { type: 'application/epub+zip' });
    const requestSignedUrl = vi
      .fn()
      .mockResolvedValueOnce({ status: 'restoring' as const, retryAfterMs: 1 })
      .mockResolvedValueOnce({ status: 'restoring' as const, retryAfterMs: 1 })
      .mockResolvedValueOnce({ status: 'ready' as const, url: '/api/storage/direct/tok' });

    const source = await loadBookSource(
      'book-cold',
      'epub',
      {
        getCached: vi.fn().mockResolvedValue(null),
        putCached: vi.fn().mockResolvedValue(undefined),
        requestSignedUrl,
        fetchDirect: vi.fn().mockResolvedValue(new Response(epubBlob, { status: 200 })),
        fetchProxyBlob: vi.fn(),
        sleep: async () => {},
      },
      { onStatus: (s) => statuses.push(s) },
    );

    expect(requestSignedUrl).toHaveBeenNthCalledWith(1, 'book-cold', false);
    expect(requestSignedUrl).toHaveBeenNthCalledWith(2, 'book-cold', true);
    expect(requestSignedUrl).toHaveBeenNthCalledWith(3, 'book-cold', true);
    expect(statuses).toContain('restoring');
    expect(source).toBeInstanceOf(File);
  });

  it('surfaces RESTORE_FAILED error immediately when poll returns 503 without falling back', async () => {
    const fetchProxyBlob = vi.fn();
    const fetchDirect = vi.fn();
    const requestSignedUrl = vi
      .fn()
      .mockResolvedValueOnce({ status: 'restoring' as const, retryAfterMs: 1 })
      .mockRejectedValueOnce(new ApiError(503, 'RESTORE_FAILED', 'Google Drive 取回失败'));

    await expect(
      loadBookSource('book-fail', 'epub', {
        getCached: vi.fn().mockResolvedValue(null),
        putCached: vi.fn(),
        requestSignedUrl,
        fetchDirect,
        fetchProxyBlob,
        sleep: async () => {},
      }),
    ).rejects.toMatchObject({ status: 503, code: 'RESTORE_FAILED' });

    expect(fetchDirect).not.toHaveBeenCalled();
    expect(fetchProxyBlob).not.toHaveBeenCalled();
  });

  it('surfaces RESTORE_FAILED error immediately for PDF without falling back to proxy stream', async () => {
    const fetchProxyBlob = vi.fn();
    const fetchDirect = vi.fn();
    const requestSignedUrl = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(503, 'RESTORE_FAILED', 'Google Drive 取回失败'));

    await expect(
      loadBookSource('book-pdf-fail', 'pdf', {
        getCached: vi.fn().mockResolvedValue(null),
        putCached: vi.fn(),
        requestSignedUrl,
        fetchDirect,
        fetchProxyBlob,
        sleep: async () => {},
      }),
    ).rejects.toMatchObject({ status: 503, code: 'RESTORE_FAILED' });

    expect(fetchDirect).not.toHaveBeenCalled();
    expect(fetchProxyBlob).not.toHaveBeenCalled();
  });

  it('aborts restore polling promptly when signal is aborted', async () => {
    const controller = new AbortController();
    const requestSignedUrl = vi.fn().mockImplementation(async () => {
      controller.abort();
      return { status: 'restoring' as const, retryAfterMs: 5000 };
    });

    await expect(
      loadBookSource(
        'book-abort',
        'epub',
        {
          getCached: vi.fn().mockResolvedValue(null),
          putCached: vi.fn(),
          requestSignedUrl,
          fetchDirect: vi.fn(),
          fetchProxyBlob: vi.fn(),
        },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('aborts during sleep between restore polls when signal aborts', async () => {
    const controller = new AbortController();
    const requestSignedUrl = vi.fn().mockImplementation(async () => {
      setTimeout(() => controller.abort(), 5);
      return { status: 'restoring' as const, retryAfterMs: 10_000 };
    });

    await expect(
      loadBookSource(
        'book-abort-sleep',
        'epub',
        {
          getCached: vi.fn().mockResolvedValue(null),
          putCached: vi.fn(),
          requestSignedUrl,
          fetchDirect: vi.fn(),
          fetchProxyBlob: vi.fn(),
        },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestSignedUrl).toHaveBeenCalledTimes(1);
  });

  it('returns cached File immediately without calling requestSignedUrl', async () => {
    const cachedFile = new File(['cached'], 'book-cached.epub', { type: 'application/epub+zip' });
    const requestSignedUrl = vi.fn();

    const source = await loadBookSource('book-cached', 'epub', {
      getCached: vi.fn().mockResolvedValue(cachedFile),
      putCached: vi.fn(),
      requestSignedUrl,
      fetchDirect: vi.fn(),
      fetchProxyBlob: vi.fn(),
    });

    expect(source).toBe(cachedFile);
    expect(requestSignedUrl).not.toHaveBeenCalled();
  });
});

describe('apiClient 202 Accepted handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns undefined for empty 202 Accepted responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 202 }));
    const result = await apiClient.request<void>('/api/admin/storage/maintenance', {
      method: 'POST',
    });
    expect(result).toBeUndefined();
  });

  it('parses JSON body for 202 restoring responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'restoring', retry_after_ms: 2000 }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const result = await apiClient.request<{ status: string; retry_after_ms: number }>(
      '/api/books/b-1/file-url',
    );
    expect(result).toEqual({ status: 'restoring', retry_after_ms: 2000 });
  });

  it('rejects 202 restoring response in apiFetchBlob and does not poison OPFS cache', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ status: 'restoring', retry_after_ms: 2000 }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    await expect(apiClient.fetchBlob('/api/books/b-cold/file')).rejects.toMatchObject({
      status: 202,
      code: 'RESTORING',
      message: '书籍正在从 Google Drive 取回，请稍后重试',
    });

    const putCached = vi.fn().mockResolvedValue(undefined);
    await expect(
      loadBookSource('b-cold', 'epub', {
        getCached: vi.fn().mockResolvedValue(null),
        putCached,
        getSignedUrl: vi.fn().mockRejectedValue(new Error('transient file-url failure')),
        fetchDirect: vi.fn(),
        fetchProxyBlob: (id) => apiClient.fetchBlob(`/api/books/${id}/file`),
      }),
    ).rejects.toMatchObject({ status: 202, code: 'RESTORING' });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(putCached).not.toHaveBeenCalled();
  });
});
