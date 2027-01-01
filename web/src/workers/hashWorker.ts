import { Sha256 } from './sha256Chunked';

const CHUNK_SIZE = 4 * 1024 * 1024;

interface HashRequest {
  file?: File;
  buffer?: ArrayBuffer;
}

self.onmessage = async (event: MessageEvent<HashRequest>) => {
  const { file, buffer } = event.data ?? {};
  try {
    const hasher = new Sha256();
    if (file) {
      const total = file.size;
      for (let offset = 0; offset < total; offset += CHUNK_SIZE) {
        const end = Math.min(offset + CHUNK_SIZE, total);
        const chunk = await file.slice(offset, end).arrayBuffer();
        hasher.update(new Uint8Array(chunk));
        self.postMessage({ type: 'progress', loaded: end, total });
      }
    } else if (buffer) {
      hasher.update(new Uint8Array(buffer));
    } else {
      throw new Error('missing file or buffer');
    }
    const sha256 = hasher.digestHex();
    // `hex` kept for backwards compatibility with older callers.
    self.postMessage({ sha256, hex: sha256 });
  } catch (err) {
    self.postMessage({ error: err instanceof Error ? err.message : 'hash failed' });
  }
};
