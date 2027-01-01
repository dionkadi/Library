import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getPage, getDocument } = vi.hoisted(() => ({
  getPage: vi.fn(),
  getDocument: vi.fn(),
}));

vi.mock('pdfjs-dist', () => {
  class FakeTextLayer {
    constructor(_opts: unknown) {}
    render() {
      return Promise.resolve();
    }
    cancel() {}
  }
  return {
    getDocument,
    GlobalWorkerOptions: { workerSrc: '' },
    TextLayer: FakeTextLayer,
  };
});

vi.mock('../pdfjsSetup', () => ({
  configurePdfWorker: vi.fn(),
}));

import { PdfReaderAdapter } from '../pdfAdapter';

describe('PdfReaderAdapter.open initial anchor', () => {
  beforeEach(() => {
    getPage.mockReset();
    getDocument.mockReset();
    getDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 10, getPage }),
      destroy: vi.fn(),
    });
    getPage.mockImplementation(async (n: number) => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: 612 * scale,
        height: 792 * scale,
        scale,
      }),
      render: () => ({ promise: Promise.resolve() }),
      streamTextContent: () => ({}),
    }));
  });

  it('renders the saved pdf-rect page directly instead of page 1', async () => {
    const mount = document.createElement('div');
    document.body.append(mount);
    const adapter = new PdfReaderAdapter(mount);
    const relocate = vi.fn();
    adapter.onRelocate(relocate);

    await adapter.open('http://test.local/book.pdf', {
      type: 'pdf-rect',
      page: 7,
      rects: [],
    });

    expect(getPage).toHaveBeenCalled();
    expect(getPage.mock.calls[0][0]).toBe(7);
    expect(getPage.mock.calls.some(([n]) => n === 1)).toBe(false);
    expect(relocate).toHaveBeenCalledTimes(1);
    expect(relocate.mock.calls[0][0]).toMatchObject({ type: 'pdf-rect', page: 7 });
    expect(relocate.mock.calls[0][1]).toBeCloseTo(6 / 9);

    adapter.destroy();
    mount.remove();
  });

  it('falls back to page 1 when no anchor and clamps out-of-range page', async () => {
    const mount = document.createElement('div');
    document.body.append(mount);
    const adapter = new PdfReaderAdapter(mount);

    await adapter.open('http://test.local/book.pdf', null);
    expect(getPage.mock.calls[0][0]).toBe(1);

    getPage.mockClear();
    await adapter.open('http://test.local/book.pdf', {
      type: 'pdf-rect',
      page: 99,
      rects: [],
    });
    expect(getPage.mock.calls[0][0]).toBe(10);

    adapter.destroy();
    mount.remove();
  });
});
