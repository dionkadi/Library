import { test, expect } from '@playwright/test';
import { buildSampleEpub } from './epubFixture';

const SYNC_BOOK_TITLE = '跨设备同步验证测试书';

test.describe('Personal Library Multi-Device Sync Smoke', () => {
  test('Device A uploads EPUB & logs in; Device B syncs shelf and opens book via same-origin fallback without downloads', async ({
    browser,
  }) => {
    const deviceA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageA = await deviceA.newPage();

    try {
      await pageA.goto('/');
      await pageA.waitForSelector('[data-testid="login-tab"], [data-testid="bookshelf-root"]');

      if (!(await pageA.getByTestId('bookshelf-root').isVisible().catch(() => false))) {
        await pageA.getByTestId('login-tab').click();
        await pageA.getByLabel('Username').fill('owner');
        await pageA.getByLabel('Password').fill('OwnerPass123!');
        await pageA.locator('form button[type="submit"]').click();

        const loggedIn = await pageA
          .getByTestId('bookshelf-root')
          .waitFor({ state: 'visible', timeout: 3000 })
          .then(() => true)
          .catch(() => false);

        if (!loggedIn) {
          await pageA.getByTestId('bootstrap-tab').click();
          await pageA.getByLabel('Bootstrap Token').fill('e2e-boot-token');
          await pageA.getByLabel('Username').fill('owner');
          await pageA.getByLabel('Email').fill('owner@example.com');
          await pageA.getByLabel('Password').fill('OwnerPass123!');
          await pageA.locator('form button[type="submit"]').click();
          await expect(pageA.getByTestId('bookshelf-root')).toBeVisible({ timeout: 10_000 });
        }
      }

      // Upload book on Device A if not already present
      await pageA.waitForTimeout(300);
      if (!(await pageA.getByRole('link', { name: new RegExp(SYNC_BOOK_TITLE) }).isVisible().catch(() => false))) {
        await pageA.getByTestId('upload-button').click();
        await pageA.getByTestId('upload-file-input').setInputFiles({
          name: 'sync-smoke.epub',
          mimeType: 'application/epub+zip',
          buffer: buildSampleEpub(SYNC_BOOK_TITLE),
        });
        await expect(pageA.getByRole('link', { name: new RegExp(SYNC_BOOK_TITLE) })).toBeVisible({
          timeout: 15_000,
        });
      }
    } finally {
      await deviceA.close();
    }

    // Device B (fresh mobile browser context) logs in, sees synced book, and opens it cleanly
    // even when direct signed file-url fetch fails (forcing same-origin /api/books/{id}/file fallback)
    const deviceB = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      acceptDownloads: true,
    });
    const pageB = await deviceB.newPage();
    const downloads: string[] = [];
    pageB.on('download', (dl) => downloads.push(dl.suggestedFilename()));

    // Simulate mobile carrier blocking direct R2/storage URL so fallback stream is exercised end-to-end
    await pageB.route('**/api/local-storage/**', (route) => route.abort('failed'));

    try {
      await pageB.goto('/');
      await pageB.getByTestId('login-tab').click();
      await pageB.getByLabel('Username').fill('owner');
      await pageB.getByLabel('Password').fill('OwnerPass123!');
      await pageB.locator('form button[type="submit"]').click();
      await expect(pageB.getByTestId('bookshelf-root')).toBeVisible({ timeout: 10_000 });

      const syncedBookLink = pageB.getByRole('link', { name: new RegExp(SYNC_BOOK_TITLE) });
      await expect(syncedBookLink).toBeVisible({ timeout: 10_000 });

      await syncedBookLink.click();
      await expect(pageB.getByTestId('reader-canvas')).toBeVisible();

      await expect
        .poll(
          () =>
            pageB.evaluate(() => {
              const view = document.querySelector('foliate-view') as
                | (HTMLElement & { renderer?: { getContents?: () => Array<{ doc?: Document }> } })
                | null;
              return view?.renderer?.getContents?.()[0]?.doc?.body?.innerText ?? '';
            }),
          { timeout: 15_000 },
        )
        .toContain('第一章：纸页与光影');

      expect(downloads).toEqual([]);
    } finally {
      await deviceB.close();
    }
  });
});
