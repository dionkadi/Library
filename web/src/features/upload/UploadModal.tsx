import { useEffect, useRef, useState } from 'react';
import {
  UploadCloud,
  X,
  CheckCircle2,
  AlertCircle,
  FileText,
  Loader2,
  Ban,
  CircleSlash,
} from 'lucide-react';
import { apiClient } from '../../api/client';
import {
  createAbortError,
  executeUploadWorkflow,
  putBlobWithProgress,
  runUploadQueue,
  type UploadStage,
} from './uploadWorkflow';
import { toast } from '../../components/Toast';
export { executeUploadWorkflow } from './uploadWorkflow';

export async function hashFileInWorker(
  file: File,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw createAbortError();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../../workers/hashWorker.ts', import.meta.url), {
      type: 'module',
    });
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', handleAbort);
      worker.onmessage = null;
      worker.onerror = null;
    };

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate();
      fn();
    };

    const handleAbort = () => {
      finish(() => reject(createAbortError()));
    };

    signal?.addEventListener('abort', handleAbort, { once: true });

    worker.onmessage = (
      e: MessageEvent<{
        type?: string;
        loaded?: number;
        total?: number;
        hex?: string;
        sha256?: string;
        error?: string;
      }>,
    ) => {
      if (e.data.type === 'progress') {
        if (typeof e.data.loaded === 'number') {
          onProgress?.(e.data.loaded, e.data.total ?? file.size);
        }
        return;
      }
      const digest = e.data.sha256 ?? e.data.hex;
      if (digest) finish(() => resolve(digest));
      else finish(() => reject(new Error(e.data.error || 'hash failed')));
    };
    worker.onerror = (err) => finish(() => reject(err));
    worker.postMessage({ file });
  });
}

type UploadTaskStatus =
  | 'queued'
  | 'hashing'
  | 'uploading'
  | 'completing'
  | 'done'
  | 'error'
  | 'cancelled';

interface UploadTask {
  id: string;
  file: File;
  status: UploadTaskStatus;
  /** Weighted per-file progress 0..100 across hashing → uploading → completing. */
  progress: number;
  /** Bytes transferred in the current phase (hash read or XHR upload). */
  loaded: number;
  total: number;
  error: string | null;
  deduplicated: boolean;
  bookId: string | null;
}

const STAGE_PROGRESS = {
  hashingEnd: 25,
  uploadingStart: 25,
  uploadingEnd: 90,
  completing: 95,
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function taskPercent(task: UploadTask): number {
  if (task.total <= 0) return 0;
  return Math.min(100, Math.round((task.loaded / task.total) * 100));
}

function statusText(task: UploadTask): string {
  switch (task.status) {
    case 'queued':
      return '等待上传';
    case 'hashing':
      return task.total > 0 && task.loaded > 0
        ? `计算 SHA-256… ${taskPercent(task)}%`
        : '计算 SHA-256…';
    case 'uploading':
      return `上传中 ${taskPercent(task)}%`;
    case 'completing':
      return '提交解析…';
    case 'done':
      return task.deduplicated ? '秒传成功（书库已存在）' : '上传成功，后台解析中';
    case 'error':
      return task.error || '上传失败';
    case 'cancelled':
      return '已取消';
  }
}

function isTerminal(status: UploadTaskStatus): boolean {
  return status === 'done' || status === 'error' || status === 'cancelled';
}

/** Return a valid CSS `scaleX(<number>)` transform for a per-file upload bar. */
export function taskProgressScaleX(status: UploadTaskStatus, progress: number): string {
  const pct = isTerminal(status) ? 100 : Number.isFinite(progress) ? progress : 0;
  const clamped = Math.max(0, Math.min(100, pct)) / 100;
  return `scaleX(${clamped})`;
}

const ACCEPTED_EXTENSIONS = ['.epub', '.pdf'];

function isSupportedFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return ACCEPTED_EXTENSIONS.some((ext) => name.endsWith(ext));
}

export function UploadModal({
  onClose,
  onUploaded,
}: {
  onClose: () => void;
  onUploaded: () => void;
}) {
  const [tasks, setTasks] = useState<UploadTask[]>([]);
  const [running, setRunning] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const stopRef = useRef(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const taskSeqRef = useRef(0);
  const autoCloseTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Mark queue stopped BEFORE aborting so the current task's abort resolution
      // cannot let runUploadQueue start any remaining queued files.
      stopRef.current = true;
      if (autoCloseTimerRef.current !== null) {
        window.clearTimeout(autoCloseTimerRef.current);
        autoCloseTimerRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !running) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, running]);

  function updateTask(id: string, patch: Partial<UploadTask>) {
    if (!mountedRef.current) return;
    setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }

  async function startBatch(files: File[]) {
    if (running || files.length === 0) return;
    const valid = files.filter(isSupportedFile);
    if (valid.length < files.length) {
      toast('已忽略不支持的文件（仅支持 EPUB 与 PDF）', 'error');
    }
    if (valid.length === 0) return;

    const batch: UploadTask[] = valid.map((file) => ({
      id: `upload-${++taskSeqRef.current}`,
      file,
      status: 'queued',
      progress: 0,
      loaded: 0,
      total: file.size,
      error: null,
      deduplicated: false,
      bookId: null,
    }));

    stopRef.current = false;
    setTasks(batch);
    setRunning(true);

    let anySuccess = false;
    try {
      await runUploadQueue(
        batch,
        async (task) => {
          const controller = new AbortController();
          abortRef.current = controller;
          let stage: UploadStage = 'hashing';

          try {
            const result = await executeUploadWorkflow(
              task.file,
              {
                hashFile: (f, onHashProgress) =>
                  hashFileInWorker(f, onHashProgress, controller.signal),
                renderPdfCover: async (f, signal) => {
                  if (!f.name.toLowerCase().endsWith('.pdf')) return null;
                  const { renderPdfCover } = await import('./pdfCover');
                  return renderPdfCover(f, signal);
                },
                uploadInit: async (body) =>
                  apiClient.request('/api/books/upload-init', {
                    method: 'POST',
                    body: JSON.stringify(body),
                  }),
                putToUrl: (url, data, opts) =>
                  putBlobWithProgress(url, data, {
                    onProgress: opts?.onProgress,
                    signal: opts?.signal,
                  }),
                uploadComplete: async (fileId, filename) =>
                  apiClient.request(`/api/books/${fileId}/upload-complete`, {
                    method: 'POST',
                    body: JSON.stringify({ filename }),
                  }),
              },
              {
                signal: controller.signal,
                onStage: (nextStage) => {
                  stage = nextStage;
                  if (nextStage === 'hashing' || nextStage === 'upload_init') {
                    updateTask(task.id, { status: 'hashing' });
                  } else if (nextStage === 'uploading') {
                    updateTask(task.id, {
                      status: 'uploading',
                      progress: STAGE_PROGRESS.uploadingStart,
                      loaded: 0,
                      total: task.file.size,
                    });
                  } else if (nextStage === 'upload_cover') {
                    stage = 'upload_cover';
                  } else if (nextStage === 'completing') {
                    updateTask(task.id, {
                      status: 'completing',
                      progress: STAGE_PROGRESS.completing,
                      loaded: task.file.size,
                      total: task.file.size,
                    });
                  }
                },
                onHashProgress: (loaded, total) => {
                  const ratio = total > 0 ? Math.min(1, loaded / total) : 0;
                  updateTask(task.id, {
                    loaded,
                    total,
                    progress: ratio * STAGE_PROGRESS.hashingEnd,
                  });
                },
                onProgress: (loaded, total) => {
                  if (stage === 'upload_cover') return;
                  const ratio = total > 0 ? Math.min(1, loaded / total) : 0;
                  updateTask(task.id, {
                    loaded,
                    total,
                    progress:
                      STAGE_PROGRESS.uploadingStart +
                      ratio * (STAGE_PROGRESS.uploadingEnd - STAGE_PROGRESS.uploadingStart),
                  });
                },
              },
            );

            updateTask(task.id, {
              status: 'done',
              progress: 100,
              loaded: task.file.size,
              total: task.file.size,
              deduplicated: result.deduplicated,
              bookId: result.bookId,
              error: null,
            });
            anySuccess = true;
            if (mountedRef.current) {
              toast(
                result.deduplicated
                  ? `《${task.file.name}》秒传成功（书库中已存在相同文件）`
                  : `《${task.file.name}》上传成功，后台正在解析元数据和封面`,
                'success',
              );
              onUploaded();
            }
          } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') {
              updateTask(task.id, { status: 'cancelled', error: '已取消上传' });
            } else {
              const msg = err instanceof Error ? err.message : '上传失败';
              updateTask(task.id, { status: 'error', error: msg });
              if (mountedRef.current) {
                toast(`《${task.file.name}》${msg}`, 'error');
              }
            }
          } finally {
            if (abortRef.current === controller) abortRef.current = null;
          }
        },
        () => stopRef.current,
      );
    } finally {
      if (mountedRef.current) {
        setTasks((prev) =>
          prev.map((t) =>
            t.status === 'queued' ? { ...t, status: 'cancelled', error: '队列已停止' } : t,
          ),
        );
        setRunning(false);
        if (anySuccess && batch.length === 1 && !stopRef.current) {
          autoCloseTimerRef.current = window.setTimeout(onClose, 750);
        }
      }
    }
  }

  function handleSelectedFiles(fileList: FileList | null | undefined) {
    if (!fileList || running) return;
    const files = Array.from(fileList);
    if (files.length > 0) void startBatch(files);
  }

  function handleCancelCurrent() {
    abortRef.current?.abort();
  }

  function handleStopQueue() {
    stopRef.current = true;
    abortRef.current?.abort();
  }

  const processedCount = tasks.filter((t) => isTerminal(t.status)).length;
  const activeTask = tasks.find(
    (t) => t.status === 'hashing' || t.status === 'uploading' || t.status === 'completing',
  );
  const overallProgress =
    tasks.length === 0
      ? 0
      : Math.round(
          ((processedCount + (activeTask ? activeTask.progress / 100 : 0)) / tasks.length) * 100,
        );
  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const errorCount = tasks.filter((t) => t.status === 'error').length;
  const cancelledCount = tasks.filter((t) => t.status === 'cancelled').length;

  return (
    <div
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-[#1C1917]/45 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget && !running) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="上传电子书"
        className="modal-panel flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-stone-900/10 bg-white shadow-2xl shadow-stone-900/20"
      >
        <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-3">
          <div className="min-w-0">
            <h2 className="font-editorial text-lg font-semibold text-[#1C1917]">添加电子书</h2>
            <p className="text-xs text-stone-500">
              支持 EPUB 与 PDF，可多选排队上传，相同文件自动秒传去重
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={running}
            aria-label="关闭弹窗"
            className="pressable shrink-0 rounded-lg p-1.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 pb-5">
          <label
            onDragOver={(e) => {
              e.preventDefault();
              if (!running) setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              if (!running) handleSelectedFiles(e.dataTransfer.files);
            }}
            className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-6 text-center transition-[border-color,background-color] duration-150 ${
              running ? 'cursor-not-allowed opacity-70' : ''
            } ${
              dragOver
                ? 'border-[#A64B2A] bg-[#F7EBE5]/60'
                : 'border-stone-900/15 bg-[#FAF8F4] hover:border-[#A64B2A]/50 hover:bg-[#F7EBE5]/30'
            }`}
          >
            <div className="mb-2.5 flex h-11 w-11 items-center justify-center rounded-xl bg-white text-[#A64B2A] shadow-xs ring-1 ring-stone-900/[0.06]">
              {running ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : tasks.length > 0 && errorCount === 0 && doneCount === tasks.length ? (
                <CheckCircle2 className="h-5 w-5 text-emerald-600" />
              ) : errorCount > 0 && !running ? (
                <AlertCircle className="h-5 w-5 text-rose-600" />
              ) : (
                <UploadCloud className="h-5 w-5" />
              )}
            </div>
            <span className="text-sm font-medium text-[#1C1917]">
              {running ? '正在按顺序上传队列…' : '点击选择或拖拽电子书到这里'}
            </span>
            <span className="mt-1 inline-flex items-center gap-1 text-[11px] text-stone-500">
              <FileText className="h-3 w-3" />
              EPUB ≤ 200 MB · PDF ≤ 500 MB · 支持多选
            </span>
            <input
              data-testid="upload-file-input"
              type="file"
              multiple
              accept=".epub,.pdf,application/epub+zip,application/pdf"
              disabled={running}
              onChange={(e) => {
                const input = e.currentTarget;
                handleSelectedFiles(input.files);
                input.value = '';
              }}
              className="sr-only"
            />
          </label>

          {tasks.length > 0 && (
            <>
              <div className="mt-4 flex items-center justify-between text-[11px] text-stone-500 tabular-nums">
                <span>
                  总体进度 {overallProgress}%（{processedCount}/{tasks.length}）
                </span>
                {doneCount > 0 && <span className="text-emerald-700">成功 {doneCount}</span>}
                {errorCount > 0 && <span className="text-rose-600">失败 {errorCount}</span>}
                {cancelledCount > 0 && <span className="text-stone-500">取消 {cancelledCount}</span>}
              </div>
              <div
                className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[#F2EDE4]"
                role="progressbar"
                aria-label="总体上传进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={overallProgress}
              >
                <div
                  className={`h-full origin-left rounded-full ${
                    errorCount > 0 && !running ? 'bg-rose-500' : 'bg-[#A64B2A]'
                  }`}
                  style={{
                    transform: `scaleX(${overallProgress / 100})`,
                    transition: 'transform 200ms var(--ease-out)',
                  }}
                />
              </div>

              <ul className="mt-3 space-y-2" aria-label="上传队列">
                {tasks.map((task) => {
                  const active =
                    task.status === 'hashing' ||
                    task.status === 'uploading' ||
                    task.status === 'completing';
                  return (
                    <li
                      key={task.id}
                      data-testid="upload-task"
                      data-status={task.status}
                      className="rounded-xl border border-stone-900/[0.07] bg-[#FAF8F4] px-3 py-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-[#1C1917]" title={task.file.name}>
                            {task.file.name}
                          </p>
                          <p
                            className={`mt-0.5 text-[11px] ${
                              task.status === 'error'
                                ? 'text-rose-600'
                                : task.status === 'done'
                                  ? 'text-emerald-700'
                                  : task.status === 'cancelled'
                                    ? 'text-stone-500'
                                    : 'text-stone-500'
                            }`}
                          >
                            {statusText(task)}
                            {(task.status === 'hashing' || task.status === 'uploading') &&
                              task.total > 0 && (
                                <>
                                  {' · '}
                                  <span className="tabular-nums">
                                    {formatBytes(task.loaded)} / {formatBytes(task.total)}
                                  </span>
                                </>
                              )}
                          </p>
                        </div>
                        <span className="shrink-0 text-stone-400" aria-hidden="true">
                          {task.status === 'done' ? (
                            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                          ) : task.status === 'error' ? (
                            <AlertCircle className="h-4 w-4 text-rose-600" />
                          ) : task.status === 'cancelled' ? (
                            <CircleSlash className="h-4 w-4" />
                          ) : active ? (
                            <Loader2 className="h-4 w-4 animate-spin text-[#A64B2A]" />
                          ) : (
                            <FileText className="h-4 w-4" />
                          )}
                        </span>
                      </div>
                      <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-stone-900/[0.07]">
                        <div
                          className={`h-full origin-left rounded-full ${
                            task.status === 'error'
                              ? 'bg-rose-500'
                              : task.status === 'done'
                                ? 'bg-emerald-500'
                                : task.status === 'cancelled'
                                  ? 'bg-stone-400'
                                  : 'bg-[#A64B2A]'
                          }`}
                          style={{
                            transform: taskProgressScaleX(task.status, task.progress),
                            transition: 'transform 160ms linear',
                          }}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {running && (
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                onClick={handleCancelCurrent}
                className="pressable inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-white px-3 py-2 text-xs font-medium text-stone-700 ring-1 ring-stone-900/[0.1] hover:bg-stone-50"
              >
                <Ban className="h-3.5 w-3.5" />
                <span>取消当前</span>
              </button>
              <button
                type="button"
                onClick={handleStopQueue}
                className="pressable inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#1C1917] px-3 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#2E2925]"
              >
                <CircleSlash className="h-3.5 w-3.5" />
                <span>停止队列</span>
              </button>
            </div>
          )}

          {!running && tasks.length > 0 && (
            <button
              type="button"
              onClick={onClose}
              className="pressable mt-4 inline-flex min-h-[40px] w-full items-center justify-center rounded-xl bg-[#A64B2A] px-4 text-xs font-medium text-white hover:bg-[#8F3E21]"
            >
              完成
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
