import * as pdfjsLib from 'pdfjs-dist';
import { configurePdfWorker } from '../../engine/pdfjsSetup';

export async function renderPdfCover(file: File, signal?: AbortSignal): Promise<Blob | null> {
  if (signal?.aborted) return null;
  let loadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;
  const onAbort = () => {
    try {
      void loadingTask?.destroy();
    } catch {
      // PDF worker may already be destroyed.
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    configurePdfWorker();
    const data = await file.arrayBuffer();
    if (signal?.aborted) return null;
    loadingTask = pdfjsLib.getDocument({ data });
    const pdf = await loadingTask.promise;
    if (signal?.aborted) {
      await loadingTask.destroy();
      return null;
    }
    const page = await pdf.getPage(1);
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = 400 / baseViewport.width;
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      await loadingTask.destroy();
      return null;
    }
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;
    if (signal?.aborted) {
      await loadingTask.destroy();
      return null;
    }
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.82));
    await loadingTask.destroy();
    return signal?.aborted ? null : blob;
  } catch {
    return null;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
