import { describe, it, expect, vi } from 'vitest';
import {
  flushPendingProgress,
  resolveReadingShelfStatus,
  shouldShowRemoteSyncBanner,
} from '../readerLifecycle';

describe('readerLifecycle', () => {
  it('flushes dirty progress and waits for enqueue before running sync', async () => {
    let resolveEnqueue!: () => void;
    const enqueueDeferred = new Promise<void>((resolve) => {
      resolveEnqueue = resolve;
    });
    const order: string[] = [];
    const enqueueProgress = vi.fn((_input: unknown) => {
      order.push('enqueue');
      return enqueueDeferred;
    });
    const runSync = vi.fn(async () => {
      order.push('sync');
    });

    const flushPromise = flushPendingProgress(
      'b1',
      { type: 'epub-cfi', cfi: 'epubcfi(/6/2)', percentage: 0.42 },
      0.42,
      true,
      { enqueueProgress },
      runSync,
    );

    expect(enqueueProgress).toHaveBeenCalledOnce();
    expect(enqueueProgress.mock.calls[0][0]).toMatchObject({
      book_id: 'b1',
      progress_percent: 0.42,
      shelf_status: 'reading',
    });
    expect(runSync).not.toHaveBeenCalled();
    expect(order).toEqual(['enqueue']);

    resolveEnqueue();
    await flushPromise;

    expect(runSync).toHaveBeenCalledOnce();
    expect(order).toEqual(['enqueue', 'sync']);
  });

  it('forwards an explicit shelfStatus in the flush payload and promotes unread to reading', async () => {
    const enqueueProgress = vi.fn().mockResolvedValue(undefined);
    const runSync = vi.fn().mockResolvedValue(undefined);
    await flushPendingProgress(
      'b1',
      { type: 'epub-cfi', cfi: 'epubcfi(/6/2)', percentage: 0.99 },
      0.99,
      true,
      { enqueueProgress },
      runSync,
      'finished',
    );
    expect(enqueueProgress).toHaveBeenCalledWith(
      expect.objectContaining({ shelf_status: 'finished' }),
    );
    expect(runSync).toHaveBeenCalledOnce();

    enqueueProgress.mockClear();
    await flushPendingProgress(
      'b1',
      { type: 'epub-cfi', cfi: 'epubcfi(/6/2)', percentage: 0.15 },
      0.15,
      true,
      { enqueueProgress },
      runSync,
      'unread',
    );
    expect(enqueueProgress).toHaveBeenCalledWith(
      expect.objectContaining({ shelf_status: 'reading' }),
    );
  });

  it('resolveReadingShelfStatus promotes unread/nullish to reading while preserving finished/archived', () => {
    expect(resolveReadingShelfStatus('unread')).toBe('reading');
    expect(resolveReadingShelfStatus(null)).toBe('reading');
    expect(resolveReadingShelfStatus(undefined)).toBe('reading');
    expect(resolveReadingShelfStatus('reading')).toBe('reading');
    expect(resolveReadingShelfStatus('finished')).toBe('finished');
    expect(resolveReadingShelfStatus('archived')).toBe('archived');
  });

  it('does nothing when progress is not dirty', async () => {
    const enqueueProgress = vi.fn().mockResolvedValue(undefined);
    const runSync = vi.fn().mockResolvedValue(undefined);
    await flushPendingProgress(
      'b1',
      { type: 'epub-cfi', cfi: 'epubcfi(/6/2)', percentage: 0.42 },
      0.42,
      false,
      { enqueueProgress },
      runSync,
    );
    expect(enqueueProgress).not.toHaveBeenCalled();
    expect(runSync).not.toHaveBeenCalled();
  });

  it('swallows sync failures during unmount cleanup', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const enqueueProgress = vi.fn().mockResolvedValue(undefined);
    const runSync = vi.fn().mockRejectedValue(new Error('offline'));
    await expect(
      flushPendingProgress(
        'b1',
        { type: 'epub-cfi', cfi: 'epubcfi(/6/2)', percentage: 0.42 },
        0.42,
        true,
        { enqueueProgress },
        runSync,
      ),
    ).resolves.toBeUndefined();
    expect(runSync).toHaveBeenCalledOnce();

    const failingEnqueue = vi.fn().mockRejectedValue(new Error('dexie'));
    await expect(
      flushPendingProgress(
        'b1',
        { type: 'epub-cfi', cfi: 'epubcfi(/6/2)', percentage: 0.42 },
        0.42,
        true,
        { enqueueProgress: failingEnqueue },
        vi.fn().mockResolvedValue(undefined),
      ),
    ).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('skips sync banner when already positioned at initial remote anchor', () => {
    expect(shouldShowRemoteSyncBanner(0.42, 0.42, 'dev-a', 'dev-b')).toBe(false);
    expect(shouldShowRemoteSyncBanner(0.42, 0.55, 'dev-a', 'dev-b')).toBe(true);
    expect(shouldShowRemoteSyncBanner(0.42, 0.55, 'dev-a', 'dev-a')).toBe(false);
    expect(shouldShowRemoteSyncBanner(0.42, 0.55, '', 'dev-b')).toBe(false);
  });
});
