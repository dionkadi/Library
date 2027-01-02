import { describe, expect, it, vi } from 'vitest';
import {
  UPLOAD_XHR_TIMEOUT_MS,
  executeUploadWorkflow,
  putBlobWithProgress,
  runUploadQueue,
  type UploadXhr,
} from '../uploadWorkflow';
import { taskProgressScaleX } from '../UploadModal';

describe('executeUploadWorkflow', () => {
  it('skips PUT when backend reports SHA-256 deduplication', async () => {
    const initFn = vi.fn().mockResolvedValue({
      deduplicated: true,
      file_id: 'f1',
      book_id: 'b1',
    });
    const putFn = vi.fn();
    const completeFn = vi.fn();

    const file = new File(['hello'], 'book.epub', { type: 'application/epub+zip' });
    const res = await executeUploadWorkflow(file, {
      hashFile: async () => 'a'.repeat(64),
      renderPdfCover: async () => null,
      uploadInit: initFn,
      putToUrl: putFn,
      uploadComplete: completeFn,
    });

    expect(res).toEqual({ bookId: 'b1', deduplicated: true });
    expect(putFn).not.toHaveBeenCalled();
    expect(completeFn).not.toHaveBeenCalled();
  });

  it('uploads both PDF file and client-rendered WebP cover before upload-complete', async () => {
    const initFn = vi.fn().mockResolvedValue({
      deduplicated: false,
      file_id: 'f2',
      book_upload: { url: 'https://r2.test/book' },
      cover_upload: { url: 'https://r2.test/cover' },
    });
    const putFn = vi.fn().mockResolvedValue(undefined);
    const completeFn = vi.fn().mockResolvedValue({ book_id: 'b2' });
    const coverBlob = new Blob(['webp'], { type: 'image/webp' });

    const file = new File(['%PDF-1.4'], 'paper.pdf', { type: 'application/pdf' });
    const res = await executeUploadWorkflow(file, {
      hashFile: async () => 'b'.repeat(64),
      renderPdfCover: async () => coverBlob,
      uploadInit: initFn,
      putToUrl: putFn,
      uploadComplete: completeFn,
    });

    expect(res).toEqual({ bookId: 'b2', deduplicated: false });
    expect(putFn).toHaveBeenCalledWith('https://r2.test/book', file);
    expect(putFn).toHaveBeenCalledWith('https://r2.test/cover', coverBlob);
    expect(completeFn).toHaveBeenCalledWith('f2', 'paper.pdf');
  });

  it('uploads chunks sequentially with cumulative progress when upload_mode is chunked', async () => {
    const fileBytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const file = new File([fileBytes], 'big.pdf', { type: 'application/pdf' });
    const calls: Array<{ url: string; size: number }> = [];
    const progressLog: Array<[number, number]> = [];

    const initFn = vi.fn().mockResolvedValue({
      deduplicated: false,
      file_id: 'f-chunk',
      upload_mode: 'chunked',
      chunk_size_bytes: 4,
      total_chunks: 3,
      book_upload: { url: '/api/storage/direct/tok123' },
    });
    const putFn = vi.fn(
      async (url: string, blob: Blob, opts?: { onProgress?: (l: number, t: number) => void }) => {
        calls.push({ url, size: blob.size });
        opts?.onProgress?.(blob.size, blob.size);
      },
    );
    const completeFn = vi.fn().mockResolvedValue({ book_id: 'b-chunk' });

    const res = await executeUploadWorkflow(
      file,
      {
        hashFile: async () => 'c'.repeat(64),
        renderPdfCover: async () => null,
        uploadInit: initFn,
        putToUrl: putFn,
        uploadComplete: completeFn,
      },
      {
        onProgress: (l, t) => progressLog.push([l, t]),
      },
    );

    expect(res).toEqual({ bookId: 'b-chunk', deduplicated: false });
    expect(calls).toEqual([
      { url: '/api/storage/direct/tok123?chunk_index=0&total_chunks=3', size: 4 },
      { url: '/api/storage/direct/tok123?chunk_index=1&total_chunks=3', size: 4 },
      { url: '/api/storage/direct/tok123?chunk_index=2&total_chunks=3', size: 2 },
    ]);
    expect(progressLog).toEqual([
      [4, 10],
      [8, 10],
      [10, 10],
    ]);
  });

  it('appends chunk query params with & when upload URL already has a query string', async () => {
    const file = new File([new Uint8Array(6)], 'q.epub', { type: 'application/epub+zip' });
    const urls: string[] = [];

    await executeUploadWorkflow(file, {
      hashFile: async () => 'e'.repeat(64),
      renderPdfCover: async () => null,
      uploadInit: vi.fn().mockResolvedValue({
        deduplicated: false,
        file_id: 'f-q',
        upload_mode: 'chunked',
        chunk_size_bytes: 4,
        total_chunks: 2,
        book_upload: { url: '/api/storage/direct/tok?v=1' },
      }),
      putToUrl: vi.fn(async (url: string) => {
        urls.push(url);
      }),
      uploadComplete: vi.fn().mockResolvedValue({ book_id: 'b-q' }),
    });

    expect(urls).toEqual([
      '/api/storage/direct/tok?v=1&chunk_index=0&total_chunks=2',
      '/api/storage/direct/tok?v=1&chunk_index=1&total_chunks=2',
    ]);
  });

  it('retries transient chunk upload errors up to 2 times', async () => {
    const file = new File([new Uint8Array(10)], 'retry.epub', { type: 'application/epub+zip' });
    let chunk1Attempts = 0;
    const putFn = vi.fn(async (url: string) => {
      if (url.includes('chunk_index=1')) {
        chunk1Attempts += 1;
        if (chunk1Attempts < 3) throw new Error('上传失败：网络错误');
      }
    });

    await executeUploadWorkflow(
      file,
      {
        hashFile: async () => 'd'.repeat(64),
        renderPdfCover: async () => null,
        uploadInit: vi.fn().mockResolvedValue({
          deduplicated: false,
          file_id: 'f-retry',
          upload_mode: 'chunked',
          chunk_size_bytes: 4,
          total_chunks: 3,
          book_upload: { url: '/api/storage/direct/tok' },
        }),
        putToUrl: putFn,
        uploadComplete: vi.fn().mockResolvedValue({ book_id: 'b-retry' }),
      },
      { chunkRetryDelayMs: 0 },
    );

    expect(chunk1Attempts).toBe(3);
  });

  it('does not retry 4xx client errors during chunked upload', async () => {
    const file = new File([new Uint8Array(8)], 'client-err.epub', { type: 'application/epub+zip' });
    let chunk0Attempts = 0;
    let chunk1Attempts = 0;
    const putFn = vi.fn(async (url: string) => {
      if (url.includes('chunk_index=0')) {
        chunk0Attempts += 1;
        return;
      }
      chunk1Attempts += 1;
      const err = new Error('上传失败 (413)') as Error & { status?: number };
      err.status = 413;
      throw err;
    });

    await expect(
      executeUploadWorkflow(
        file,
        {
          hashFile: async () => 'f'.repeat(64),
          renderPdfCover: async () => null,
          uploadInit: vi.fn().mockResolvedValue({
            deduplicated: false,
            file_id: 'f-413',
            upload_mode: 'chunked',
            chunk_size_bytes: 4,
            total_chunks: 2,
            book_upload: { url: '/api/storage/direct/tok' },
          }),
          putToUrl: putFn,
          uploadComplete: vi.fn(),
        },
        { chunkRetryDelayMs: 0 },
      ),
    ).rejects.toThrow('上传失败 (413)');

    expect(chunk0Attempts).toBe(1);
    expect(chunk1Attempts).toBe(1);
  });

  it('retries 5xx server errors up to 2 times and fails after exhausting retries', async () => {
    const file = new File([new Uint8Array(8)], 'server-err.epub', { type: 'application/epub+zip' });
    let chunk0Attempts = 0;
    const putFn = vi.fn(async () => {
      chunk0Attempts += 1;
      const err = new Error('上传失败 (503)') as Error & { status?: number };
      err.status = 503;
      throw err;
    });

    await expect(
      executeUploadWorkflow(
        file,
        {
          hashFile: async () => '0'.repeat(64),
          renderPdfCover: async () => null,
          uploadInit: vi.fn().mockResolvedValue({
            deduplicated: false,
            file_id: 'f-503',
            upload_mode: 'chunked',
            chunk_size_bytes: 4,
            total_chunks: 2,
            book_upload: { url: '/api/storage/direct/tok' },
          }),
          putToUrl: putFn,
          uploadComplete: vi.fn(),
        },
        { chunkRetryDelayMs: 0 },
      ),
    ).rejects.toThrow('上传失败 (503)');

    expect(chunk0Attempts).toBe(3);
  });

  it('stops chunked upload immediately when AbortSignal fires', async () => {
    const file = new File([new Uint8Array(12)], 'abort.epub', { type: 'application/epub+zip' });
    const controller = new AbortController();
    const urls: string[] = [];

    const putFn = vi.fn(async (url: string) => {
      urls.push(url);
      if (url.includes('chunk_index=0')) {
        controller.abort();
      }
    });

    await expect(
      executeUploadWorkflow(
        file,
        {
          hashFile: async () => '1'.repeat(64),
          renderPdfCover: async () => null,
          uploadInit: vi.fn().mockResolvedValue({
            deduplicated: false,
            file_id: 'f-abort',
            upload_mode: 'chunked',
            chunk_size_bytes: 4,
            total_chunks: 3,
            book_upload: { url: '/api/storage/direct/tok' },
          }),
          putToUrl: putFn,
          uploadComplete: vi.fn(),
        },
        { signal: controller.signal, chunkRetryDelayMs: 0 },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(urls).toEqual(['/api/storage/direct/tok?chunk_index=0&total_chunks=3']);
  });

  it('cancels retry backoff immediately when AbortSignal fires during wait', async () => {
    const file = new File([new Uint8Array(8)], 'abort-backoff.epub', { type: 'application/epub+zip' });
    const controller = new AbortController();
    let attempts = 0;

    const putFn = vi.fn(async () => {
      attempts += 1;
      setTimeout(() => controller.abort(), 10);
      throw new Error('上传失败：网络错误');
    });

    await expect(
      executeUploadWorkflow(
        file,
        {
          hashFile: async () => '2'.repeat(64),
          renderPdfCover: async () => null,
          uploadInit: vi.fn().mockResolvedValue({
            deduplicated: false,
            file_id: 'f-abort-wait',
            upload_mode: 'chunked',
            chunk_size_bytes: 4,
            total_chunks: 2,
            book_upload: { url: '/api/storage/direct/tok' },
          }),
          putToUrl: putFn,
          uploadComplete: vi.fn(),
        },
        { signal: controller.signal, chunkRetryDelayMs: 5000 },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(attempts).toBe(1);
  });
});

interface FakeXhr {
  upload: { onprogress: ((event: ProgressEvent) => void) | null };
  status: number;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  ontimeout: (() => void) | null;
  timeout?: number;
  open: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  setRequestHeader: ReturnType<typeof vi.fn>;
}

function makeFakeXhr(): FakeXhr {
  return {
    upload: { onprogress: null },
    status: 0,
    onload: null,
    onerror: null,
    onabort: null,
    ontimeout: null,
    open: vi.fn(),
    send: vi.fn(),
    abort: vi.fn(),
    setRequestHeader: vi.fn(),
  };
}

function emitProgress(xhr: FakeXhr, loaded: number, total: number) {
  xhr.upload.onprogress?.({
    lengthComputable: true,
    loaded,
    total,
  } as ProgressEvent);
}

describe('putBlobWithProgress', () => {
  it('reports real loaded/total byte ratios from XHR upload progress events', async () => {
    const xhr = makeFakeXhr();
    const ratios: Array<[number, number]> = [];
    const data = new Blob([new Uint8Array(100)]);

    const promise = putBlobWithProgress('https://r2.test/put', data, {
      onProgress: (loaded, total) => ratios.push([loaded, total]),
      xhrFactory: () => xhr as unknown as UploadXhr,
    });

    expect(xhr.open).toHaveBeenCalledWith('PUT', 'https://r2.test/put');
    expect(xhr.send).toHaveBeenCalledWith(data);

    emitProgress(xhr, 25, 100);
    emitProgress(xhr, 60, 100);
    emitProgress(xhr, 100, 100);
    xhr.status = 200;
    xhr.onload?.();

    await promise;
    expect(ratios).toEqual([
      [25, 100],
      [60, 100],
      [100, 100],
    ]);
  });

  it('aborts an in-flight XHR PUT and rejects with AbortError when cancelled', async () => {
    const xhr = makeFakeXhr();
    const controller = new AbortController();
    const data = new Blob(['payload']);

    const promise = putBlobWithProgress('https://r2.test/put', data, {
      signal: controller.signal,
      xhrFactory: () => xhr as unknown as UploadXhr,
    });

    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(xhr.abort).toHaveBeenCalledTimes(1);
  });


  it('sets a generous XHR timeout and reports a clear timeout error', async () => {
    const xhr = makeFakeXhr();
    const promise = putBlobWithProgress('https://r2.test/put', new Blob(['x']), {
      xhrFactory: () => xhr as unknown as UploadXhr,
    });

    expect(xhr.timeout).toBe(UPLOAD_XHR_TIMEOUT_MS);
    xhr.ontimeout?.();
    await expect(promise).rejects.toThrow('上传超时，请检查网络连接后重试');
  });

  it('rejects on non-2xx XHR responses with status attached', async () => {
    const xhr = makeFakeXhr();
    const promise = putBlobWithProgress('https://r2.test/put', new Blob(['x']), {
      xhrFactory: () => xhr as unknown as UploadXhr,
    });

    xhr.status = 403;
    xhr.onload?.();
    await expect(promise).rejects.toMatchObject({
      message: '上传失败 (403)',
      status: 403,
    });
  });
});

describe('executeUploadWorkflow hooks', () => {
  it('threads stage and byte progress callbacks through the upload workflow', async () => {
    const progress: Array<[number, number]> = [];
    const stages: string[] = [];
    const putFn = vi.fn(
      async (url: string, data: Blob, opts?: { onProgress?: (l: number, t: number) => void }) => {
        if (url === 'https://r2.test/book') {
          opts?.onProgress?.(3, data.size);
          opts?.onProgress?.(data.size, data.size);
        }
      },
    );
    const file = new File(['abc123'], 'paper.pdf', { type: 'application/pdf' });

    const result = await executeUploadWorkflow(
      file,
      {
        hashFile: async () => 'c'.repeat(64),
        renderPdfCover: async () => new Blob(['webp'], { type: 'image/webp' }),
        uploadInit: async () => ({
          deduplicated: false,
          file_id: 'f9',
          book_upload: { url: 'https://r2.test/book' },
          cover_upload: { url: 'https://r2.test/cover' },
        }),
        putToUrl: putFn,
        uploadComplete: async () => ({ book_id: 'b9' }),
      },
      {
        onStage: (stage) => stages.push(stage),
        onProgress: (loaded, total) => progress.push([loaded, total]),
      },
    );

    expect(result).toEqual({ bookId: 'b9', deduplicated: false });
    expect(stages).toEqual(['hashing', 'upload_init', 'uploading', 'upload_cover', 'completing']);
    expect(progress).toEqual([
      [3, 6],
      [6, 6],
    ]);
    expect(putFn).toHaveBeenCalledWith('https://r2.test/book', file, expect.any(Object));
  });

  it('rejects with AbortError before hashing when the signal is already aborted', async () => {
    const hashFile = vi.fn();
    const controller = new AbortController();
    controller.abort();
    const file = new File(['hello'], 'book.epub', { type: 'application/epub+zip' });

    await expect(
      executeUploadWorkflow(
        file,
        {
          hashFile,
          renderPdfCover: async () => null,
          uploadInit: vi.fn(),
          putToUrl: vi.fn(),
          uploadComplete: vi.fn(),
        },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(hashFile).not.toHaveBeenCalled();
  });
});

describe('runUploadQueue', () => {
  it('processes multiple files strictly sequentially', async () => {
    const order: number[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const run = runUploadQueue([1, 2, 3], async (item) => {
      order.push(item);
      if (item === 1) await firstGate;
    });

    await Promise.resolve();
    expect(order).toEqual([1]);

    releaseFirst();
    const result = await run;
    expect(order).toEqual([1, 2, 3]);
    expect(result).toEqual({ completed: 3, stopped: false });
  });

  it('stops after the current file when stopped', async () => {
    const visited: number[] = [];
    let stop = false;
    const result = await runUploadQueue(
      [1, 2, 3],
      async (item) => {
        visited.push(item);
        stop = true;
      },
      () => stop,
    );
    expect(visited).toEqual([1]);
    expect(result).toEqual({ completed: 1, stopped: true });
  });

  it('handles deduplicated and uploaded files in queue order with final transitions', async () => {
    const events: string[] = [];
    const files = [
      new File(['dup'], 'dup.epub', { type: 'application/epub+zip' }),
      new File(['new'], 'fresh.epub', { type: 'application/epub+zip' }),
    ];

    await runUploadQueue(files, async (file) => {
      const result = await executeUploadWorkflow(file, {
        hashFile: async () => (file.name === 'dup.epub' ? 'a'.repeat(64) : 'b'.repeat(64)),
        renderPdfCover: async () => null,
        uploadInit: async () =>
          file.name === 'dup.epub'
            ? { deduplicated: true, file_id: 'f-dup', book_id: 'b-dup' }
            : {
                deduplicated: false,
                file_id: 'f-new',
                book_upload: { url: 'https://r2.test/new' },
              },
        putToUrl: vi.fn().mockResolvedValue(undefined),
        uploadComplete: async () => ({ book_id: 'b-new' }),
      });
      events.push(`${file.name}:${result.deduplicated ? 'dedup' : 'uploaded'}:${result.bookId}`);
    });

    expect(events).toEqual(['dup.epub:dedup:b-dup', 'fresh.epub:uploaded:b-new']);
  });

  it('does not start remaining files when stop flips while the current task is being aborted', async () => {
    const visited: string[] = [];
    let stop = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();

    const run = runUploadQueue(
      ['a', 'b', 'c'],
      async (item) => {
        visited.push(item);
        if (item === 'a') {
          controller.signal.addEventListener('abort', () => release(), { once: true });
          await gate;
        }
      },
      () => stop,
    );

    // Simulates UploadModal unmount cleanup: stopRef first, then abort current task.
    stop = true;
    controller.abort();
    const result = await run;

    expect(visited).toEqual(['a']);
    expect(result).toEqual({ completed: 1, stopped: true });
  });

  it('taskProgressScaleX emits valid CSS scaleX(<number>) without division syntax', () => {
    expect(taskProgressScaleX('uploading', 45)).toBe('scaleX(0.45)');
    expect(taskProgressScaleX('hashing', 0)).toBe('scaleX(0)');
    expect(taskProgressScaleX('done', 10)).toBe('scaleX(1)');
    expect(taskProgressScaleX('error', 20)).toBe('scaleX(1)');
    expect(taskProgressScaleX('cancelled', 50)).toBe('scaleX(1)');
    expect(taskProgressScaleX('uploading', 150)).toBe('scaleX(1)');
    expect(taskProgressScaleX('uploading', -10)).toBe('scaleX(0)');
    expect(taskProgressScaleX('uploading', 45)).not.toContain('/');
  });
});
