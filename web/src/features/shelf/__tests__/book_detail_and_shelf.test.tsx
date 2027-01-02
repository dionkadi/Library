import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../../../api/client';
import { localDb, type LocalUserBook } from '../../../sync/db';
import { BookDetailModal } from '../BookDetailModal';
import { BookCover } from '../BookshelfPage';

vi.mock('../../../components/Toast', () => ({
  toast: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeBook(overrides: Partial<LocalUserBook> = {}): LocalUserBook {
  return {
    id: 'ub-1',
    book_id: 'b1',
    title: '三体',
    custom_title: null,
    authors_json: '["刘慈欣"]',
    format: 'epub',
    parse_status: 'ready',
    cover_key: null,
    page_count: 320,
    shelf_status: 'reading',
    progress_anchor_json: null,
    progress_percent: 0.42,
    total_read_seconds: 900,
    last_device_id: null,
    last_read_at: null,
    sync_version: 3,
    updated_at: 1_700_000_000_000,
    deleted_at: null,
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButtonByText(root: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(root.querySelectorAll('button')).find(
    (el) => el.textContent?.replace(/\s+/g, '') === text,
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

describe('BookDetailModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await localDb.delete();
    await localDb.open();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders book details and PATCHes shelf_status, updating local Dexie and triggering sync', async () => {
    const book = makeBook();
    await localDb.userBooks.put(book);
    const requestSpy = vi
      .spyOn(apiClient, 'request')
      .mockImplementation(async () => undefined as never);
    const onSync = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <BookDetailModal book={book} onClose={onClose} onSync={onSync} isAdmin={false} />,
      );
    });

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(container.textContent).toContain('三体');
    expect(container.textContent).toContain('刘慈欣');
    expect(container.textContent).toContain('epub');
    // Initial shelf status is reflected via aria-pressed.
    const readingButton = findButtonByText(container, '在读');
    expect(readingButton.getAttribute('aria-pressed')).toBe('true');

    const finishedButton = findButtonByText(container, '已读');
    await act(async () => {
      finishedButton.click();
    });
    await flush();

    expect(requestSpy).toHaveBeenCalledWith('/api/books/b1', {
      method: 'PATCH',
      body: JSON.stringify({ shelf_status: 'finished' }),
    });
    expect((await localDb.userBooks.get('b1'))?.shelf_status).toBe('finished');
    expect(onSync).toHaveBeenCalledTimes(1);
    expect(findButtonByText(container, '已读').getAttribute('aria-pressed')).toBe('true');

    // Escape closes the modal.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('saves custom_title through PATCH /api/books/{id} and persists it locally', async () => {
    const book = makeBook();
    await localDb.userBooks.put(book);
    const requestSpy = vi
      .spyOn(apiClient, 'request')
      .mockImplementation(async () => undefined as never);
    const onSync = vi.fn();

    await act(async () => {
      root.render(
        <BookDetailModal book={book} onClose={vi.fn()} onSync={onSync} isAdmin={false} />,
      );
    });

    const input = container.querySelector<HTMLInputElement>('[data-testid="custom-title-input"]');
    expect(input).not.toBeNull();
    await act(async () => {
      typeInto(input!, '我的三体收藏');
    });
    const form = input!.closest('form');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(requestSpy).toHaveBeenCalledWith('/api/books/b1', {
      method: 'PATCH',
      body: JSON.stringify({ custom_title: '我的三体收藏' }),
    });
    expect((await localDb.userBooks.get('b1'))?.custom_title).toBe('我的三体收藏');
    expect(onSync).toHaveBeenCalledTimes(1);
  });

  it('lets admins edit shared title and authors using backend field names', async () => {
    const book = makeBook();
    await localDb.userBooks.put(book);
    const requestSpy = vi
      .spyOn(apiClient, 'request')
      .mockImplementation(async () => undefined as never);
    const onSync = vi.fn();

    await act(async () => {
      root.render(
        <BookDetailModal book={book} onClose={vi.fn()} onSync={onSync} isAdmin />,
      );
    });

    const titleInput = container.querySelector<HTMLInputElement>(
      '[data-testid="shared-title-input"]',
    );
    const authorsInput = container.querySelector<HTMLInputElement>(
      '[data-testid="shared-authors-input"]',
    );
    expect(titleInput).not.toBeNull();
    expect(authorsInput).not.toBeNull();

    await act(async () => {
      typeInto(titleInput!, '三体：典藏版');
      typeInto(authorsInput!, '刘慈欣, 译者甲');
    });
    const form = titleInput!.closest('form');
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(requestSpy).toHaveBeenCalledWith('/api/books/b1', {
      method: 'PATCH',
      body: JSON.stringify({
        shared_title: '三体：典藏版',
        shared_authors_json: '["刘慈欣","译者甲"]',
      }),
    });
    const stored = await localDb.userBooks.get('b1');
    expect(stored?.title).toBe('三体：典藏版');
    expect(stored?.authors_json).toBe('["刘慈欣","译者甲"]');
    expect(onSync).toHaveBeenCalledTimes(1);
  });

  it('hides shared metadata controls for non-admin users', async () => {
    const book = makeBook();
    await act(async () => {
      root.render(
        <BookDetailModal book={book} onClose={vi.fn()} isAdmin={false} />,
      );
    });
    expect(container.querySelector('[data-testid="shared-title-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="custom-title-input"]')).not.toBeNull();
  });
});

describe('BookCover cold-tier badge', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('shows overlay cloud badge for uncached cold ready books and omits it when compact or cached', async () => {
    const coldBook = makeBook({ storage_tier: 'cold', parse_status: 'ready' });

    await act(async () => {
      root.render(<BookCover book={coldBook} isCached={false} />);
    });
    expect(container.querySelector('[data-testid="cold-tier-badge"]')).not.toBeNull();

    await act(async () => {
      root.render(<BookCover book={coldBook} isCached={false} compact />);
    });
    expect(container.querySelector('[data-testid="cold-tier-badge"]')).toBeNull();

    await act(async () => {
      root.render(<BookCover book={coldBook} isCached />);
    });
    expect(container.querySelector('[data-testid="cold-tier-badge"]')).toBeNull();
  });
});
