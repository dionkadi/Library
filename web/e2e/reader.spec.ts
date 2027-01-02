import { test, expect, type Page } from '@playwright/test';
import { buildSampleEpub } from './epubFixture';

const BOOK_TITLE = '纸页与光影 E2E 测试书';

async function inspectFoliateIframe(page: Page) {
  return page.evaluate(() => {
    const view = document.querySelector('foliate-view') as
      | (HTMLElement & {
          renderer?: {
            getContents?: () => Array<{ doc?: Document; index?: number }>;
          };
        })
      | null;
    const contents = view?.renderer?.getContents?.() ?? [];
    const doc = contents[0]?.doc ?? null;
    const iframe = (doc?.defaultView?.frameElement as HTMLIFrameElement | null) ?? null;
    return {
      hasView: Boolean(view),
      hasDoc: Boolean(doc),
      hasIframe: Boolean(iframe),
      srcAttr: iframe?.getAttribute('src') ?? null,
      hasSrcdoc: iframe?.hasAttribute('srcdoc') ?? false,
      srcdocLen: iframe?.srcdoc?.length ?? 0,
      bodyText: doc?.body?.innerText?.trim() ?? '',
      scrollWidth: doc?.documentElement?.scrollWidth ?? 0,
    };
  });
}

async function getProgressPct(page: Page): Promise<number> {
  const txt = (await page.locator('footer span.tabular-nums').first().innerText()).trim();
  return Number.parseInt(txt.replace('%', ''), 10);
}

async function dispatchIframeSwipe(page: Page, fromX: number, toX: number) {
  return page.evaluate(
    ({ startX, endX }) => {
      const view = document.querySelector('foliate-view') as
        | (HTMLElement & { renderer?: { getContents?: () => Array<{ doc?: Document }> } })
        | null;
      const doc = view?.renderer?.getContents?.()[0]?.doc;
      const win = doc?.defaultView;
      if (!doc || !win || typeof win.Touch === 'undefined') {
        return { supported: false, dragActive: false, maxFrameDriftPx: 0 };
      }

      const frame = win.frameElement as HTMLElement | null;
      const initialFrameLeft = frame?.getBoundingClientRect().left ?? 0;
      let maxFrameDriftPx = 0;

      const target = doc.body;
      const makeTouch = (x: number, y: number) =>
        new win.Touch({
          identifier: 1,
          target,
          clientX: x,
          clientY: y,
          screenX: x,
          screenY: y,
          pageX: x,
          pageY: y,
        });

      const t0 = makeTouch(startX, 420);
      target.dispatchEvent(
        new win.TouchEvent('touchstart', {
          touches: [t0],
          targetTouches: [t0],
          changedTouches: [t0],
          bubbles: true,
          cancelable: true,
        }),
      );

      let dragActive = false;
      const steps = 5;
      for (let i = 1; i <= steps; i++) {
        const x = startX + ((endX - startX) * i) / steps;
        const tm = makeTouch(x, 421);
        target.dispatchEvent(
          new win.TouchEvent('touchmove', {
            touches: [tm],
            targetTouches: [tm],
            changedTouches: [tm],
            bubbles: true,
            cancelable: true,
          }),
        );
        const currentLeft = frame?.getBoundingClientRect().left ?? initialFrameLeft;
        maxFrameDriftPx = Math.max(maxFrameDriftPx, Math.abs(currentLeft - initialFrameLeft));
        if (i === 3) {
          const overlay = document.querySelector('[data-testid="page-flip-overlay"]');
          dragActive = overlay?.getAttribute('data-active') === 'true';
        }
      }

      const te = makeTouch(endX, 421);
      target.dispatchEvent(
        new win.TouchEvent('touchend', {
          touches: [],
          targetTouches: [],
          changedTouches: [te],
          bubbles: true,
          cancelable: true,
        }),
      );

      return { supported: true, dragActive, maxFrameDriftPx };
    },
    { startX: fromX, endX: toX },
  );
}

async function ensureBootstrappedAndUploaded(page: Page) {
  await page.goto('/');
  await page.waitForSelector('[data-testid="login-tab"], [data-testid="bookshelf-root"]');

  const isShelf = await page.getByTestId('bookshelf-root').isVisible().catch(() => false);
  if (!isShelf) {
    await page.getByTestId('login-tab').click();
    await page.getByLabel('用户名').fill('owner');
    await page.getByLabel('密码').fill('OwnerPass123!');
    await page.locator('form button[type="submit"]').click();

    const loggedIn = await page
      .getByTestId('bookshelf-root')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true)
      .catch(() => false);

    if (!loggedIn) {
      await page.getByTestId('bootstrap-tab').click();
      await page.getByLabel('Bootstrap 初始化令牌').fill('e2e-boot-token');
      await page.getByLabel('用户名').fill('owner');
      await page.getByLabel('邮箱').fill('owner@example.com');
      await page.getByLabel('密码').fill('OwnerPass123!');
      await page.locator('form button[type="submit"]').click();
      await expect(page.getByTestId('bookshelf-root')).toBeVisible({ timeout: 10_000 });
    }
  }

  await page.waitForTimeout(400);
  const existing = page.getByRole('link', { name: new RegExp(BOOK_TITLE) });
  if (!(await existing.isVisible().catch(() => false))) {
    await page.getByTestId('upload-button').click();
    await page.getByTestId('upload-file-input').setInputFiles({
      name: 'paper-light-e2e.epub',
      mimeType: 'application/epub+zip',
      buffer: buildSampleEpub(BOOK_TITLE),
    });

    await expect(page.getByRole('link', { name: new RegExp(BOOK_TITLE) })).toBeVisible({
      timeout: 15_000,
    });
  }
}

test.describe.serial('Personal Library Reader E2E (Desktop & Mobile)', () => {
  test('Desktop: renders EPUB via srcdoc with zero downloads/CSP errors, verifies unhurried paper-flip, keyboard shortcuts & wheel', async ({
    page,
  }) => {
    const downloads: string[] = [];
    const pageErrors: string[] = [];
    page.on('download', (dl) => downloads.push(dl.suggestedFilename()));
    page.on('pageerror', (err) => pageErrors.push(`${err.message}\n${err.stack ?? ''}`));

    await page.addInitScript(() => {
      (window as unknown as { __cspViolations: string[] }).__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
          `${e.violatedDirective}:${e.blockedURI}`,
        );
      });
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await ensureBootstrappedAndUploaded(page);

    await page.getByRole('link', { name: new RegExp(BOOK_TITLE) }).click();
    await expect(page.getByTestId('reader-canvas')).toBeVisible();

    await expect
      .poll(async () => (await inspectFoliateIframe(page)).bodyText, { timeout: 15_000 })
      .toContain('第一章：纸页与光影');
    await expect(page.getByText('正在打开电子书…')).toBeHidden({ timeout: 10_000 });

    const frameInfo = await inspectFoliateIframe(page);
    expect(frameInfo.hasSrcdoc).toBe(true);
    expect(frameInfo.srcdocLen).toBeGreaterThan(200);
    expect(frameInfo.srcAttr).toBeNull();
    expect(downloads).toEqual([]);

    // Focus INSIDE the EPUB iframe window (same as foliate-paginator.focusView())
    // to prove iframe keyboard forwarding works without disturbing multi-column scroll
    await page.evaluate(() => {
      const view = document.querySelector('foliate-view') as
        | (HTMLElement & { renderer?: { focusView?: () => void } })
        | null;
      view?.renderer?.focusView?.();
    });

    const pct0 = await getProgressPct(page);

    // Keyboard turns are high-frequency: they apply instantly without the paper-peel overlay.
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(260);
    expect(await page.getByTestId('page-flip-overlay').getAttribute('data-active')).toBe('false');

    // Verify strict progress advance
    await page.waitForTimeout(200);
    const pct1 = await getProgressPct(page);
    expect(pct1).toBeGreaterThan(pct0);

    // 'j' advances strictly forward, 'k' returns strictly backward
    await page.keyboard.press('j');
    await page.waitForTimeout(680);
    const pct2 = await getProgressPct(page);
    expect(pct2).toBeGreaterThan(pct1);

    await page.keyboard.press('k');
    await page.waitForTimeout(680);
    const pct3 = await getProgressPct(page);
    expect(pct3).toBeLessThan(pct2);

    // 't' toggles TOC drawer; Escape closes
    await page.keyboard.press('t');
    await expect(page.getByTestId('reader-toc-drawer')).toBeVisible();
    await expect(page.getByTestId('reader-toc-drawer')).toContainText('第一章：纸页与光影');
    await expect(page.getByTestId('reader-toc-drawer')).toContainText('第二章：跨设备书房');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('reader-toc-drawer')).toBeHidden();

    // 's' opens desktop settings popover; '+'/'-' adjust font size; Escape closes
    await page.keyboard.press('s');
    const settingsPanel = page.getByTestId('reader-settings-panel');
    await expect(settingsPanel).toBeVisible();
    await page.keyboard.press('+');
    await expect(settingsPanel).toContainText('19');
    await page.keyboard.press('-');
    await expect(settingsPanel).toContainText('18');
    await page.keyboard.press('Escape');
    await expect(settingsPanel).toBeHidden();

    // 'n' toggles notes drawer; Escape closes
    await page.keyboard.press('n');
    await expect(page.getByTestId('reader-notes-drawer')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('reader-notes-drawer')).toBeHidden();

    // 'f' toggles floating header chrome
    await page.keyboard.press('f');
    await expect(page.getByTestId('reader-header')).toHaveAttribute('data-visible', 'false');
    await page.keyboard.press('f');
    await expect(page.getByTestId('reader-header')).toHaveAttribute('data-visible', 'true');

    // Mouse wheel down inside EPUB iframe strictly advances page
    await page.evaluate(() => {
      const view = document.querySelector('foliate-view') as
        | (HTMLElement & { renderer?: { getContents?: () => Array<{ doc?: Document }> } })
        | null;
      const doc = view?.renderer?.getContents?.()[0]?.doc;
      doc?.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(680);
    const pctAfterWheel = await getProgressPct(page);
    expect(pctAfterWheel).toBeGreaterThan(pct3);

    // Jump to Chapter 2 via TOC -> still uses srcdoc and zero downloads
    await page.keyboard.press('t');
    await page.getByTestId('reader-toc-drawer').getByRole('button', { name: /第二章/ }).click();
    await expect
      .poll(async () => (await inspectFoliateIframe(page)).bodyText, { timeout: 10_000 })
      .toContain('第二章：跨设备书房');

    const ch2Frame = await inspectFoliateIframe(page);
    expect(ch2Frame.hasSrcdoc).toBe(true);
    expect(ch2Frame.srcAttr).toBeNull();

    const cspViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations: string[] }).__cspViolations,
    );
    expect(cspViolations).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(downloads).toEqual([]);
  });

  test('Mobile (390x844 touch): zero xhtml/html downloads, unhurried curl, tap zones, live bidirectional touch swipe & bottom sheet', async ({
    browser,
  }) => {
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      acceptDownloads: true,
    });
    const page = await mobileContext.newPage();
    const downloads: string[] = [];
    const pageErrors: string[] = [];
    page.on('download', (dl) => downloads.push(dl.suggestedFilename()));
    page.on('pageerror', (err) => pageErrors.push(`${err.message}\n${err.stack ?? ''}`));

    try {
      await ensureBootstrappedAndUploaded(page);

      await page.getByRole('link', { name: new RegExp(BOOK_TITLE) }).click();
      await expect(page.getByTestId('reader-canvas')).toBeVisible();

      await expect
        .poll(async () => (await inspectFoliateIframe(page)).bodyText, { timeout: 15_000 })
        .toContain('第一章：纸页与光影');

      const frameInfo = await inspectFoliateIframe(page);
      expect(frameInfo.hasSrcdoc).toBe(true);
      expect(frameInfo.srcAttr).toBeNull();
      expect(downloads).toEqual([]);

      // Mobile bottom sheet settings panel opens cleanly on narrow viewport
      await page.getByRole('button', { name: '排版与主题设置' }).click();
      await expect(page.getByTestId('reader-settings-sheet')).toBeVisible();
      await page.getByTestId('reader-settings-sheet').getByRole('button', { name: '关闭设置' }).click();
      await expect(page.getByTestId('reader-settings-sheet')).toBeHidden();

      // Center tap toggles header chrome
      await page.mouse.click(195, 420);
      await expect(page.getByTestId('reader-header')).toHaveAttribute('data-visible', 'false');
      await page.mouse.click(195, 420);
      await expect(page.getByTestId('reader-header')).toHaveAttribute('data-visible', 'true');

      const pctStart = await getProgressPct(page);

      // Right-zone tap turns page forward & animation is still active at 240ms
      await page.mouse.click(355, 420);
      await page.waitForTimeout(240);
      expect(await page.getByTestId('page-flip-overlay').getAttribute('data-active')).toBe('true');
      await page.waitForTimeout(380);
      const pctAfterRightTap = await getProgressPct(page);
      expect(pctAfterRightTap).toBeGreaterThan(pctStart);

      // Horizontal touch swipe right -> left drives live drag overlay without shifting
      // the underlying paginator page, then advances strictly forward
      const forwardSwipe = await dispatchIframeSwipe(page, 340, 60);
      expect(forwardSwipe.supported).toBe(true);
      expect(forwardSwipe.dragActive).toBe(true);
      expect(forwardSwipe.maxFrameDriftPx).toBeLessThan(1);
      await page.waitForTimeout(480);
      const pctAfterSwipeNext = await getProgressPct(page);
      expect(pctAfterSwipeNext).toBeGreaterThan(pctAfterRightTap);

      // Reverse touch swipe left -> right returns strictly backward with zero page drift
      const backwardSwipe = await dispatchIframeSwipe(page, 60, 340);
      expect(backwardSwipe.dragActive).toBe(true);
      expect(backwardSwipe.maxFrameDriftPx).toBeLessThan(1);
      await page.waitForTimeout(480);
      const pctAfterSwipePrev = await getProgressPct(page);
      expect(pctAfterSwipePrev).toBeLessThan(pctAfterSwipeNext);

      // Left-zone tap returns strictly backward again
      await page.mouse.click(35, 420);
      await page.waitForTimeout(600);
      const pctAfterLeftTap = await getProgressPct(page);
      expect(pctAfterLeftTap).toBeLessThan(pctAfterSwipePrev);

      expect(pageErrors).toEqual([]);
      expect(downloads).toEqual([]);
    } finally {
      await mobileContext.close();
    }
  });
});
