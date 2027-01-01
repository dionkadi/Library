import { describe, it, expect } from 'vitest';
import { Sha256, sha256Hex } from '../sha256Chunked';

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function webCryptoHex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as unknown as BufferSource);
  return toHex(digest);
}

const encoder = new TextEncoder();

describe('incremental SHA-256', () => {
  it('matches NIST vectors for empty and short strings', () => {
    expect(sha256Hex(new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex(encoder.encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('matches NIST 56-byte and 64-byte block boundary vectors', () => {
    expect(
      sha256Hex(encoder.encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')),
    ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    expect(sha256Hex(encoder.encode('a'.repeat(64)))).toBe(
      'ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb',
    );
    expect(
      sha256Hex(encoder.encode('abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu')),
    ).toBe('cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1');
  });

  it('hashes 10 MB synthetic data in 4 MB chunks matching WebCrypto one-shot', async () => {
    const size = 10 * 1024 * 1024;
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      data[i] = (i * 31 + 17) & 0xff;
    }
    const hasher = new Sha256();
    const chunkSize = 4 * 1024 * 1024;
    for (let off = 0; off < size; off += chunkSize) {
      hasher.update(data.subarray(off, Math.min(off + chunkSize, size)));
    }
    const incremental = hasher.digestHex();
    expect(incremental).toBe(sha256Hex(data));
    expect(incremental).toBe(await webCryptoHex(data));
  }, 30_000);

  it('matches one-shot across arbitrary random chunk splits', () => {
    const sizes = [1, 7, 63, 65, 1000];
    const data = new Uint8Array(5000);
    for (let i = 0; i < data.length; i++) {
      data[i] = (i * 131 + 7) & 0xff;
    }
    const expected = sha256Hex(data);
    for (const chunkSize of sizes) {
      const hasher = new Sha256();
      for (let off = 0; off < data.length; off += chunkSize) {
        hasher.update(data.subarray(off, Math.min(off + chunkSize, data.length)));
      }
      expect(hasher.digestHex()).toBe(expected);
    }
  });

  it('can finalize repeatedly without mutating accumulated state', () => {
    const hasher = new Sha256();
    hasher.update(encoder.encode('ab'));
    hasher.update(encoder.encode('c'));
    const first = hasher.digestHex();
    const second = hasher.digestHex();
    expect(first).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(second).toBe(first);
  });
});
