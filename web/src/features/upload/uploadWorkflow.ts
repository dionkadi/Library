export interface UploadDeps {
  hashFile: (file: File) => Promise<string>;
  renderPdfCover: (file: File) => Promise<Blob | null>;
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
  putToUrl: (url: string, data: Blob) => Promise<void>;
  uploadComplete: (fileId: string, filename: string) => Promise<{ book_id: string }>;
}

export async function executeUploadWorkflow(
  file: File,
  deps: UploadDeps,
): Promise<{ bookId: string; deduplicated: boolean }> {
  const ext = file.name.toLowerCase().endsWith('.pdf') ? 'pdf' : 'epub';
  const [sha256, coverBlob] = await Promise.all([
    deps.hashFile(file),
    ext === 'pdf' ? deps.renderPdfCover(file) : Promise.resolve(null),
  ]);

  const init = await deps.uploadInit({
    sha256,
    format: ext,
    size_bytes: file.size,
    filename: file.name,
    has_client_cover: coverBlob !== null,
  });

  if (init.deduplicated && init.book_id) {
    return { bookId: init.book_id, deduplicated: true };
  }

  if (!init.book_upload) throw new Error('Missing book upload URL');
  await deps.putToUrl(init.book_upload.url, file);
  if (coverBlob && init.cover_upload) {
    await deps.putToUrl(init.cover_upload.url, coverBlob);
  }

  const done = await deps.uploadComplete(init.file_id, file.name);
  return { bookId: done.book_id, deduplicated: false };
}
