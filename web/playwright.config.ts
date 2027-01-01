import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const port = process.env.E2E_PORT || '18089';
const baseURL = process.env.E2E_BASE_URL || `http://127.0.0.1:${port}`;

/**
 * Fallback discovery for locally cached Playwright browser binaries when the local
 * cache holds an adjacent revision (CI or fresh `npx playwright install` uses defaults).
 */
function findCachedBrowser(prefix: string, relativeBin: string): string | undefined {
  const cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (!fs.existsSync(cacheDir)) return undefined;
  const dirs = fs
    .readdirSync(cacheDir)
    .filter((d) => d.startsWith(prefix))
    .sort()
    .reverse();
  for (const dir of dirs) {
    const candidate = path.join(cacheDir, dir, relativeBin);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const chromiumExecutable =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  findCachedBrowser(
    'chromium_headless_shell-',
    path.join('chrome-headless-shell-linux64', 'chrome-headless-shell'),
  ) ||
  findCachedBrowser('chromium-', path.join('chrome-linux64', 'chrome'));

const firefoxExecutable =
  process.env.PLAYWRIGHT_FIREFOX_EXECUTABLE_PATH ||
  findCachedBrowser('firefox-', path.join('firefox', 'firefox'));

export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  retries: 0,
  workers: 1,
  use: {
    baseURL,
    headless: true,
    acceptDownloads: true,
  },
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: 'node e2e/startBackend.mjs',
        url: `${baseURL}/robots.txt`,
        reuseExistingServer: false,
        timeout: 20_000,
      },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: chromiumExecutable ? { executablePath: chromiumExecutable } : undefined,
      },
    },
    ...(process.env.PLAYWRIGHT_INCLUDE_FIREFOX
      ? [
          {
            name: 'firefox',
            use: {
              ...devices['Desktop Firefox'],
              launchOptions: firefoxExecutable ? { executablePath: firefoxExecutable } : undefined,
            },
          },
        ]
      : []),
  ],
});
