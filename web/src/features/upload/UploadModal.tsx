import { useEffect, useState } from 'react';
import { UploadCloud, X, CheckCircle2, AlertCircle, FileText, Loader2 } from 'lucide-react';
import { apiClient } from '../../api/client';
import { executeUploadWorkflow } from './uploadWorkflow';
import { toast } from '../../components/Toast';
export { executeUploadWorkflow } from './uploadWorkflow';

export async function hashFileInWorker(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../../workers/hashWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (
      e: MessageEvent<{ type?: string; loaded?: number; total?: number; hex?: string; sha256?: string; error?: string }>,
    ) => {
      if (e.data.type === 'progress') return;
      worker.terminate();
      const digest = e.data.sha256 ?? e.data.hex;
      if (digest) resolve(digest);
      else reject(new Error(e.data.error || 'hash failed'));
    };
    worker.onerror = (err) => {
      worker.terminate();
      reject(err);
    };
    worker.postMessage({ file });
  });
}

export function UploadModal({
  onClose,
  onUploaded,
}: {
  onClose: () => void;
  onUploaded: () => void;
}) {
  const [status, setStatus] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'working' | 'done' | 'error'>('idle');
  const [progress, setProgress] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && state !== 'working') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, state]);

  async function handleFile(file: File) {
    setFileName(file.name);
    setState('working');
    setStatus('正在计算 SHA-256 哈希与封面…');
    setProgress(20);
    try {
      const result = await executeUploadWorkflow(file, {
        hashFile: hashFileInWorker,
        renderPdfCover: async (f) => {
          if (!f.name.toLowerCase().endsWith('.pdf')) return null;
          const { renderPdfCover } = await import('./pdfCover');
          return renderPdfCover(f);
        },
        uploadInit: async (body) => {
          setProgress(45);
          setStatus('正在校验书库去重与获取直传通道…');
          return apiClient.request('/api/books/upload-init', {
            method: 'POST',
            body: JSON.stringify(body),
          });
        },
        putToUrl: async (url, data) => {
          setProgress(72);
          setStatus('正在直传至云端存储…');
          const res = await fetch(url, { method: 'PUT', body: data });
          if (!res.ok) throw new Error(`上传失败 (${res.status})`);
        },
        uploadComplete: async (fileId, filename) => {
          setProgress(92);
          setStatus('正在提交并启动异步解析…');
          return apiClient.request(`/api/books/${fileId}/upload-complete`, {
            method: 'POST',
            body: JSON.stringify({ filename }),
          });
        },
      });
      setProgress(100);
      setState('done');
      const msg = result.deduplicated
        ? '秒传成功（书库中已存在相同文件）'
        : '上传成功，后台正在解析元数据和封面';
      setStatus(msg);
      toast(msg, 'success');
      onUploaded();
      window.setTimeout(onClose, 750);
    } catch (err) {
      setState('error');
      const msg = err instanceof Error ? err.message : '上传失败';
      setStatus(msg);
      toast(msg, 'error');
    }
  }

  return (
    <div
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-[#1C1917]/45 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget && state !== 'working') onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="上传电子书"
        className="modal-panel w-full max-w-md rounded-2xl border border-stone-900/10 bg-white p-6 shadow-2xl shadow-stone-900/20"
      >
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="font-editorial text-lg font-semibold text-[#1C1917]">添加电子书</h2>
            <p className="text-xs text-stone-500">支持 EPUB 与 PDF，相同文件自动秒传去重</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={state === 'working'}
            aria-label="关闭弹窗"
            className="pressable rounded-lg p-1.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <label
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const f = e.dataTransfer.files?.[0];
            if (f && state !== 'working') void handleFile(f);
          }}
          className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-8 text-center transition-[border-color,background-color] duration-150 ${
            dragOver
              ? 'border-[#A64B2A] bg-[#F7EBE5]/60'
              : 'border-stone-900/15 bg-[#FAF8F4] hover:border-[#A64B2A]/50 hover:bg-[#F7EBE5]/30'
          }`}
        >
          <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-white text-[#A64B2A] shadow-xs ring-1 ring-stone-900/[0.06]">
            {state === 'working' ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : state === 'done' ? (
              <CheckCircle2 className="h-5 w-5 text-emerald-600" />
            ) : state === 'error' ? (
              <AlertCircle className="h-5 w-5 text-rose-600" />
            ) : (
              <UploadCloud className="h-5 w-5" />
            )}
          </div>
          <span className="text-sm font-medium text-[#1C1917]">
            {fileName ? fileName : '点击选择或拖拽电子书到这里'}
          </span>
          <span className="mt-1 inline-flex items-center gap-1 text-[11px] text-stone-500">
            <FileText className="h-3 w-3" />
            EPUB ≤ 200 MB · PDF ≤ 500 MB
          </span>
          <input
            data-testid="upload-file-input"
            type="file"
            accept=".epub,.pdf,application/epub+zip,application/pdf"
            disabled={state === 'working'}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f);
            }}
            className="sr-only"
          />
        </label>

        {progress > 0 && (
          <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-[#F2EDE4]">
            <div
              className={`h-full origin-left rounded-full ${
                state === 'error'
                  ? 'bg-rose-500'
                  : state === 'done'
                    ? 'bg-emerald-500'
                    : 'bg-[#A64B2A]'
              }`}
              style={{
                transform: `scaleX(${progress / 100})`,
                transition: 'transform 260ms var(--ease-out)',
              }}
            />
          </div>
        )}

        {status && (
          <p
            className={`mt-3 text-xs ${
              state === 'error'
                ? 'text-rose-600'
                : state === 'done'
                  ? 'font-medium text-emerald-700'
                  : 'text-stone-600'
            }`}
          >
            {status}
          </p>
        )}
      </div>
    </div>
  );
}
