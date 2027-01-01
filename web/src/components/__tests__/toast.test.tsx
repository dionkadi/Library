import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toaster, toast } from '../Toast';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Toast exit lifecycle', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    // Flush any remaining toasts before unmounting so global toast state is clean.
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it('marks a toast exiting before removing it after the ~180ms exit transition', async () => {
    await act(async () => {
      root.render(<Toaster />);
    });

    await act(async () => {
      toast('hello', 'success', 1000);
    });

    expect(container.textContent).toContain('hello');
    expect(container.querySelector('[data-exiting="true"]')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    const exiting = container.querySelector('[data-exiting="true"]');
    expect(exiting).not.toBeNull();
    expect(exiting?.textContent).toContain('hello');

    await act(async () => {
      vi.advanceTimersByTime(179);
    });
    expect(container.querySelector('[data-exiting="true"]')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(container.textContent).not.toContain('hello');
  });

  it('handles multiple toasts and manual dismissal without disturbing siblings', async () => {
    await act(async () => {
      root.render(<Toaster />);
      toast('first', 'default', 5000);
      toast('second', 'success', 5000);
    });

    expect(container.textContent).toContain('first');
    expect(container.textContent).toContain('second');

    const closeButtons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="关闭提示"]');
    await act(async () => {
      closeButtons[0].click();
    });

    expect(container.querySelectorAll('[data-exiting="true"]').length).toBe(1);
    expect(container.textContent).toContain('first');
    expect(container.textContent).toContain('second');

    await act(async () => {
      vi.advanceTimersByTime(180);
    });

    expect(container.textContent).not.toContain('first');
    expect(container.textContent).toContain('second');
  });
});
