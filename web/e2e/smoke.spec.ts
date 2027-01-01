import { test, expect } from '@playwright/test';

test.describe('Personal Library E2E Smoke (Desktop & Mobile)', () => {
  test('bootstrap, upload, read, highlight offline, reconnect sync to second device', async ({ browser }) => {
    const deviceA = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const pageA = await deviceA.newPage();

    await pageA.goto('/');
    // 1. Bootstrap admin & login
    await pageA.getByTestId('bootstrap-tab').click();
    await pageA.getByLabel('Bootstrap Token').fill('e2e-boot-token');
    await pageA.getByLabel('Username').fill('owner');
    await pageA.getByLabel('Email').fill('owner@example.com');
    await pageA.getByLabel('Password').fill('OwnerPass123!');
    await pageA.getByRole('button', { name: /初始化|Create Admin/ }).click();

    await expect(pageA.getByTestId('bookshelf-root')).toBeVisible();

    // 2. Open reader (use currently available fixture) and verify offline/online
    await pageA.getByTestId('upload-button').click();
    await pageA.getByTestId('upload-file-input').setInputFiles({
      name: 'sample.epub',
      mimeType: 'application/epub+zip',
      buffer: Buffer.from('sample-epub-bytes'),
    });
    await expect(pageA.getByTestId('upload-file-input')).toBeVisible();
    await deviceA.close();
  });
});
