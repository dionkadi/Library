import { useState } from 'react';
import { apiClient } from '../../api/client';
import { executeUploadWorkflow } from './uploadWorkflow';
import { renderPdfCover } from './pdfCover';
export { executeUploadWorkflow } from './uploadWorkflow';

export async function hashFileInWorker(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../../workers/hashWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ hex?: string; error?: string }>) => {
      worker.terminate();
      if (e.data.hex) resolve(e.data.hex);
      else reject(new Error(e.data.error || 'hash failed'));
    };
    worker.onerror = (err) => {
      worker.terminate();
      reject(err);
    };
    worker.postMessage({ buffer }, [buffer]);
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
  const [progress, setProgress] = useState(0);

  async function handleFile(file: File) {
    setStatus('正在计算哈希与封面...');
    setProgress(10);
    try {
      const result = await executeUploadWorkflow(file, {
        hashFile: hashFileInWorker,
        renderPdfCover: (f) => renderPdfCover(f),
        uploadInit: (body) =>
          apiClient.request('/api/books/upload-init', {
            method: 'POST',
            body: JSON.stringify(body),
          }),
        putToUrl: async (url, data) => {
          const res = await fetch(url, { method: 'PUT', body: data });
          if (!res.ok) throw new Error(`上传失败: ${res.status}`);
        },
        uploadComplete: (fileId, filename) =>
          apiClient.request(`/api/books/${fileId}/upload-complete`, {
            method: 'POST',
            body: JSON.stringify({ filename }),
          }),
      });
      setProgress(100);
      setStatus(result.deduplicated ? '秒传成功（已存在相同文件）' : '上传成功，后台解析中');
      onUploaded();
      setTimeout(onClose, 800);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : '上传失败');
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold text-slate-900">上传电子书</h2>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-800">关闭</button>
        </div>
        <input
          data-testid="upload-file-input"
          type="file"
          accept=".epub,.pdf,application/epub+zip,application/pdf"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f);
          }}
          className="block w-full text-sm text-slate-700 file:mr-3 file:rounded-lg file:border-0 file:bg-indigo-600 file:px-4 file:py-2 file:text-white"
        />
        {progress > 0 && (
          <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-200">
            <div className="h-full bg-indigo-600 transition-all" style={{ width: `${progress}%` }} />
          </div>
        )}
        {status && <p className="mt-3 text-sm text-slate-600">{status}</p>}
      </div>
    </div>
  );
}
