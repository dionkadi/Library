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
        await pageA.getByLabel('用户名').fill('owner');
        await pageA.getByLabel('密码').fill('OwnerPass123!');
        await pageA.locator('form button[type="submit"]').click();

        const loggedIn = await pageA
          .getByTestId('bookshelf-root')
          .waitFor({ state: 'visible', timeout: 3000 })
          .then(() => true)
          .catch(() => false);

        if (!loggedIn) {
          await pageA.getByTestId('bootstrap-tab').click();
          await pageA.getByLabel('Bootstrap 初始化令牌').fill('e2e-boot-token');
          await pageA.getByLabel('用户名').fill('owner');
          await pageA.getByLabel('邮箱').fill('owner@example.com');
          await pageA.getByLabel('密码').fill('OwnerPass123!');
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
      await pageB.getByLabel('用户名').fill('owner');
      await pageB.getByLabel('密码').fill('OwnerPass123!');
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

      // Turning a page and immediately returning to the bookshelf must promote
      // the book from 'unread' to 'reading', persist progress on unmount, and
      // surface the Continue Reading hero card (including after reload).
      await pageB.keyboard.press('ArrowRight');
      await pageB.waitForTimeout(250);
      await pageB.getByRole('link', { name: '返回书架' }).click();
      await expect(pageB.getByTestId('bookshelf-root')).toBeVisible({ timeout: 10_000 });
      await expect(pageB.getByTestId('continue-reading-hero')).toBeVisible({ timeout: 10_000 });
      await expect(pageB.getByTestId('continue-reading-hero')).toContainText(SYNC_BOOK_TITLE);

      await pageB.reload();
      await expect(pageB.getByTestId('continue-reading-hero')).toBeVisible({ timeout: 10_000 });
      await expect(pageB.getByTestId('continue-reading-hero')).toContainText(SYNC_BOOK_TITLE);
    } finally {
      await deviceB.close();
    }
  });
});
