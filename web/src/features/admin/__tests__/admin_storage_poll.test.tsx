import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminPage } from '../AdminPage';
import { apiClient, ApiError } from '../../../api/client';

describe('AdminPage storage status polling resilience', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('automatically retries transient 502 errors during maintenance polling and recovers', async () => {
    let statusCalls = 0;
    const requestSpy = vi.spyOn(apiClient, 'request').mockImplementation(async (path: string) => {
      if (path === '/api/auth/sessions') return [];
      if (path === '/api/admin/storage/maintenance') return undefined;
      if (path === '/api/admin/storage/status') {
        statusCalls += 1;
        if (statusCalls === 1) {
          return {
            storage_backend: 'local',
            archive_backend: 'rclone',
            cold_evict_after_days: 14,
            local_book_count: 1,
            cold_book_count: 0,
            restoring_book_count: 0,
            unbacked_book_count: 1,
            local_bytes: 6_000_000,
            maintenance_running: false,
            last_run_at: null,
            last_report: null,
            last_error: null,
          };
        }
        if (statusCalls === 2) {
          throw new ApiError(502, 'HTTP_ERROR', 'Request failed with status 502');
        }
        return {
          storage_backend: 'local',
          archive_backend: 'rclone',
          cold_evict_after_days: 14,
          local_book_count: 1,
          cold_book_count: 0,
          restoring_book_count: 0,
          unbacked_book_count: 0,
          local_bytes: 6_000_000,
          maintenance_running: false,
          last_run_at: Date.now(),
          last_report: {
            books_backed_up: 1,
            covers_backed_up: 1,
            db_snapshot_uploaded: true,
            books_evicted: 0,
            orphans_cleaned: 0,
            stale_chunks_cleaned: 0,
          },
          last_error: null,
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await act(async () => {
      root.render(<AdminPage />);
    });

    const triggerBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即备份与清理'),
    );
    expect(triggerBtn).toBeDefined();

    await act(async () => {
      triggerBtn!.click();
    });

    // After transient 502 on call #2, UI shows retry message instead of giving up permanently
    expect(container.textContent).toContain('自动重试刷新状态（1/4）');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    // Call #3 recovers cleanly and updates report & button label
    expect(statusCalls).toBe(3);
    expect(container.textContent).toContain('DB 快照已上传');
    expect(container.textContent).toContain('立即备份与清理');
    expect(container.textContent).not.toContain('Request failed with status 502');
    expect(requestSpy).toHaveBeenCalledWith('/api/admin/storage/maintenance', { method: 'POST' });
  });

  it('allows manual status refresh via 刷新状态 button after an error', async () => {
    let statusCalls = 0;
    vi.spyOn(apiClient, 'request').mockImplementation(async (path: string) => {
      if (path === '/api/auth/sessions') return [];
      if (path === '/api/admin/storage/status') {
        statusCalls += 1;
        if (statusCalls === 1) {
          throw new ApiError(502, 'HTTP_ERROR', 'Request failed with status 502');
        }
        return {
          storage_backend: 'local',
          archive_backend: 'rclone',
          cold_evict_after_days: 14,
          local_book_count: 2,
          cold_book_count: 1,
          restoring_book_count: 0,
          unbacked_book_count: 0,
          local_bytes: 12_000_000,
          maintenance_running: false,
          last_run_at: Date.now(),
          last_report: null,
          last_error: null,
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await act(async () => {
      root.render(<AdminPage />);
    });
    expect(container.textContent).toContain('Request failed with status 502');

    const refreshBtn = container.querySelector('button[aria-label="刷新存储状态"]') as HTMLButtonElement | null;
    expect(refreshBtn).not.toBeNull();

    await act(async () => {
      refreshBtn!.click();
    });

    expect(statusCalls).toBe(2);
    expect(container.textContent).toContain('2 本');
    expect(container.textContent).not.toContain('Request failed with status 502');
  });
});
