import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWakeLock } from '../useWakeLock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({ enabled }: { enabled: boolean }) {
  useWakeLock(enabled);
  return null;
}

describe('useWakeLock', () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalWakeLock: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalWakeLock = Object.getOwnPropertyDescriptor(navigator, 'wakeLock');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    if (originalWakeLock) {
      Object.defineProperty(navigator, 'wakeLock', originalWakeLock);
    } else {
      delete (navigator as unknown as Record<string, unknown>).wakeLock;
    }
    vi.restoreAllMocks();
  });

  function installWakeLockMock() {
    const sentinel = {
      released: false,
      release: vi.fn(async () => {
        sentinel.released = true;
      }),
      addEventListener: vi.fn(),
    };
    const request = vi.fn(async () => sentinel);
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });
    return { sentinel, request };
  }

  it('does not request a wake lock when disabled', async () => {
    const { request } = installWakeLockMock();
    await act(async () => {
      root.render(<Harness enabled={false} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('requests a screen wake lock when enabled', async () => {
    const { request } = installWakeLockMock();
    await act(async () => {
      root.render(<Harness enabled={true} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledWith('screen');
  });

  it('does not throw on browsers without the wakeLock API', async () => {
    delete (navigator as unknown as Record<string, unknown>).wakeLock;
    await act(async () => {
      root.render(<Harness enabled={true} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect((navigator as Navigator & { wakeLock?: unknown }).wakeLock).toBeUndefined();
  });

  it('releases the wake lock on unmount', async () => {
    const { sentinel, request } = installWakeLockMock();
    await act(async () => {
      root.render(<Harness enabled={true} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => {
      root.unmount();
    });
    expect(sentinel.release).toHaveBeenCalledTimes(1);

    // Prevent afterEach from unmounting an already unmounted root
    root = createRoot(document.createElement('div'));
  });

  it('releases the wake lock when disabled', async () => {
    const { sentinel, request } = installWakeLockMock();
    await act(async () => {
      root.render(<Harness enabled={true} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(<Harness enabled={false} />);
    });
    expect(sentinel.release).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent requests triggered by repeated visibility changes', async () => {
    let resolveRequest!: (value: {
      released: boolean;
      release: ReturnType<typeof vi.fn>;
      addEventListener: ReturnType<typeof vi.fn>;
    }) => void;
    const request = vi.fn(
      () =>
        new Promise<{
          released: boolean;
          release: ReturnType<typeof vi.fn>;
          addEventListener: ReturnType<typeof vi.fn>;
        }>((resolve) => {
          resolveRequest = resolve;
        }),
    );
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });

    await act(async () => {
      root.render(<Harness enabled={true} />);
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);

    const sentinel = {
      released: false,
      release: vi.fn(async () => {
        sentinel.released = true;
      }),
      addEventListener: vi.fn(),
    };
    await act(async () => {
      resolveRequest(sentinel);
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    expect(sentinel.release).toHaveBeenCalledTimes(1);
    root = createRoot(document.createElement('div'));
  });

  it('releases a lock resolved after the hook was disabled', async () => {
    let resolveRequest!: (value: {
      released: boolean;
      release: ReturnType<typeof vi.fn>;
      addEventListener: ReturnType<typeof vi.fn>;
    }) => void;
    const request = vi.fn(
      () =>
        new Promise<{
          released: boolean;
          release: ReturnType<typeof vi.fn>;
          addEventListener: ReturnType<typeof vi.fn>;
        }>((resolve) => {
          resolveRequest = resolve;
        }),
    );
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });

    await act(async () => {
      root.render(<Harness enabled={true} />);
    });
    await act(async () => {
      root.render(<Harness enabled={false} />);
    });
    const sentinel = {
      released: false,
      release: vi.fn(async () => {
        sentinel.released = true;
      }),
      addEventListener: vi.fn(),
    };
    await act(async () => {
      resolveRequest(sentinel);
      await Promise.resolve();
    });
    expect(sentinel.release).toHaveBeenCalledTimes(1);
  });

  it('re-acquires the wake lock when the document becomes visible again', async () => {
    const { request } = installWakeLockMock();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    await act(async () => {
      root.render(<Harness enabled={true} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).not.toHaveBeenCalled();

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledWith('screen');
  });
});
