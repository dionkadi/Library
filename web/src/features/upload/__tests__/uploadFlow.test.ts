import { describe, expect, it, vi } from 'vitest';
import { executeUploadWorkflow } from '../uploadWorkflow';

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
});
