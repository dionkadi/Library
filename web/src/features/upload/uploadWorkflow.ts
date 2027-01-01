export interface UploadProgressOptions {
  onProgress?: (loaded: number, total: number) => void;
  signal?: AbortSignal;
}

export interface UploadDeps {
  hashFile: (file: File, onProgress?: (loaded: number, total: number) => void) => Promise<string>;
  renderPdfCover: (file: File, signal?: AbortSignal) => Promise<Blob | null>;
  uploadInit: (body: {
    sha256: string;
    format: 'epub' | 'pdf';
    size_bytes: number;
    filename: string;
    has_client_cover: boolean;
  }) => Promise<{
    deduplicated: boolean;
    file_id: string;
    book_id?: string;
    book_upload?: { url: string };
    cover_upload?: { url: string };
  }>;
  putToUrl: (url: string, data: Blob, options?: UploadProgressOptions) => Promise<void>;
  uploadComplete: (fileId: string, filename: string) => Promise<{ book_id: string }>;
}

export type UploadStage =
  | 'hashing'
  | 'upload_init'
  | 'uploading'
  | 'upload_cover'
  | 'completing';

export interface UploadHooks {
  onStage?: (stage: UploadStage) => void;
  onProgress?: (loaded: number, total: number) => void;
  onHashProgress?: (loaded: number, total: number) => void;
  signal?: AbortSignal;
}

export function createAbortError(): Error {
  const err = new Error('上传已取消');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

export async function executeUploadWorkflow(
  file: File,
  deps: UploadDeps,
  hooks: UploadHooks = {},
): Promise<{ bookId: string; deduplicated: boolean }> {
  const ext = file.name.toLowerCase().endsWith('.pdf') ? 'pdf' : 'epub';
  const { signal } = hooks;
  throwIfAborted(signal);

  hooks.onStage?.('hashing');
  const [sha256, coverBlob] = await Promise.all([
    deps.hashFile(file, hooks.onHashProgress),
    ext === 'pdf' ? deps.renderPdfCover(file, signal) : Promise.resolve(null),
  ]);
  throwIfAborted(signal);

  hooks.onStage?.('upload_init');
  const init = await deps.uploadInit({
    sha256,
    format: ext,
    size_bytes: file.size,
    filename: file.name,
    has_client_cover: coverBlob !== null,
  });
  throwIfAborted(signal);

  if (init.deduplicated && init.book_id) {
    return { bookId: init.book_id, deduplicated: true };
  }

  if (!init.book_upload) throw new Error('Missing book upload URL');
  const uploadOptions: UploadProgressOptions | undefined =
    hooks.onProgress || hooks.signal
      ? { onProgress: hooks.onProgress, signal: hooks.signal }
      : undefined;

  hooks.onStage?.('uploading');
  if (uploadOptions) {
    await deps.putToUrl(init.book_upload.url, file, uploadOptions);
  } else {
    await deps.putToUrl(init.book_upload.url, file);
  }

  if (coverBlob && init.cover_upload) {
    hooks.onStage?.('upload_cover');
    if (uploadOptions) {
      await deps.putToUrl(init.cover_upload.url, coverBlob, uploadOptions);
    } else {
      await deps.putToUrl(init.cover_upload.url, coverBlob);
    }
  }
  throwIfAborted(signal);

  hooks.onStage?.('completing');
  const done = await deps.uploadComplete(init.file_id, file.name);
  return { bookId: done.book_id, deduplicated: false };
}

/** Minimal XMLHttpRequest surface used by the presigned PUT uploader. */
export interface UploadXhr {
  open(method: string, url: string): void;
  setRequestHeader?(name: string, value: string): void;
  send(body?: Blob | null): void;
  abort(): void;
  timeout?: number;
  upload: { onprogress: ((event: ProgressEvent) => void) | null };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  ontimeout?: (() => void) | null;
  status: number;
}

/** Generous per-file PUT timeout (10 min) so a stalled presigned PUT cannot hang the queue. */
export const UPLOAD_XHR_TIMEOUT_MS = 10 * 60 * 1000;

export interface PutWithProgressOptions extends UploadProgressOptions {
  xhrFactory?: () => UploadXhr;
}

/**
 * PUT a blob to a presigned URL while reporting real byte progress via
 * `XMLHttpRequest.upload.onprogress`, and support aborting via AbortSignal.
 */
export function putBlobWithProgress(
  url: string,
  data: Blob,
  options: PutWithProgressOptions = {},
): Promise<void> {
  const { onProgress, signal, xhrFactory } = options;
  if (signal?.aborted) return Promise.reject(createAbortError());

  return new Promise<void>((resolve, reject) => {
    const xhr = xhrFactory
      ? xhrFactory()
      : (new XMLHttpRequest() as unknown as UploadXhr);

    let settled = false;
    let lastLoaded = -1;
    let lastTotal = -1;

    function cleanup() {
      signal?.removeEventListener('abort', handleAbort);
      xhr.upload.onprogress = null;
      xhr.onload = null;
      xhr.onerror = null;
      xhr.onabort = null;
      xhr.ontimeout = null;
    }

    function finish(fn: () => void) {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    }

    function report(loaded: number, total: number) {
      if (settled) return;
      if (loaded === lastLoaded && total === lastTotal) return;
      lastLoaded = loaded;
      lastTotal = total;
      onProgress?.(loaded, total);
    }

    function handleAbort() {
      try {
        xhr.abort();
      } catch {
        // XHR may already be finished.
      }
      finish(() => reject(createAbortError()));
    }

    xhr.upload.onprogress = (event: ProgressEvent) => {
      const total = event.total > 0 ? event.total : data.size;
      const loaded = event.total > 0 ? Math.min(event.loaded, event.total) : event.loaded;
      report(loaded, total);
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        report(data.size, data.size);
        finish(resolve);
      } else {
        finish(() => reject(new Error(`上传失败 (${xhr.status})`)));
      }
    };
    xhr.onerror = () => finish(() => reject(new Error('上传失败：网络错误')));
    xhr.onabort = () => finish(() => reject(createAbortError()));
    xhr.ontimeout = () =>
      finish(() => reject(new Error('上传超时，请检查网络连接后重试')));

    signal?.addEventListener('abort', handleAbort, { once: true });

    try {
      xhr.timeout = UPLOAD_XHR_TIMEOUT_MS;
      xhr.open('PUT', url);
      xhr.send(data);
    } catch (err) {
      finish(() => reject(err instanceof Error ? err : new Error('上传失败')));
    }
  });
}

export interface UploadQueueResult {
  completed: number;
  stopped: boolean;
}

/**
 * Process upload tasks strictly one after another so a 1C/2G server parse
 * queue is never flooded with concurrent large uploads.
 */
export async function runUploadQueue<T>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<UploadQueueResult> {
  let completed = 0;
  for (let i = 0; i < items.length; i++) {
    if (shouldStop()) return { completed, stopped: true };
    await worker(items[i], i);
    completed += 1;
  }
  return { completed, stopped: shouldStop() };
}
