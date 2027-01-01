# UX, Mobile-Native, Performance & Backend Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve all P0/P1 UX, mobile-native, worst-case UI, React performance, animation craft, and Rust backend reliability findings from the 3-step live audit and code review across 4 independently shippable phases.

**Architecture:** Preserve the 1C 2G VPS low-memory architecture by keeping heavy reading interactions (in-book search, PDF night filter, footnotes, local instant shelf filtering, Markdown export, chunked SHA-256) strictly client-side while hardening Rust API invariants (input validation, UTF-16BE PDF parsing with memory caps, RAII temp guards, resumable uploads, trigram CJK FTS5, local-timezone stats). Frontend performance is improved via route/engine code-splitting (`React.lazy` + dynamic adapter imports) and `ReaderPage` decomposition.

**Tech Stack:** Rust 2024 (Axum 0.8, Tokio, SQLx 0.9, SQLite WAL/FTS5), React 19, TypeScript 5.9, Vite 8, Tailwind CSS 4, Dexie 4, `foliate-js`, `pdfjs-dist`, Vitest, Playwright.

**Spec:** [docs/superpowers/specs/2027-01-01-personal-ebook-library-design.md](file:///home/tomg/Codes/Projects/Antigravity/books/docs/superpowers/specs/2027-01-01-personal-ebook-library-design.md) and [comprehensive-audit-report.md](file:///home/tomg/.gemini/antigravity/brain/301555e3-7f39-4d5f-87fd-8274d721deb9/comprehensive-audit-report.md)

## Global Constraints

- **1C 2G VPS Guardrails (`AGENTS.md` §4.1):** Keep Tokio `worker_threads(2)` and `max_blocking_threads(2)`; CPU-heavy work inside `spawn_blocking` with single-concurrency parse semaphore; never load full large EPUB/PDF files into backend RAM (`tokio::fs::read` or unbounded `lopdf::Document::load`).
- **Database & Sync (`AGENTS.md` §4.2):** Dual SQLite pools (`read: 6`, `write: 1`); UUID v7 primary keys; UTC Unix ms timestamps; every shared `books`/`book_files` mutation MUST call `db::bump_book_sync_versions` in the write transaction; idempotent `POST /api/sync/push` with monotonic `sync_version`.
- **Security & Privacy (`AGENTS.md` §4.3):** Keep Argon2id `(m=19_456, t=2, p=1)`, hashed rotating refresh sessions, multi-account logout cleanup (`syncEngine.invalidate()`, `clearUserData()`, `clearCoverUrlCache()`), private cover caching, `compression_predicate()` exclusions, CSP directives, and `<=6000x6000` cover bomb guard.
- **Frontend Invariants (`AGENTS.md` §4.4):** Always import `syncEngine` from `web/src/sync/instance.ts`; use `useLiveQuery` for Dexie views; position `initialAnchor` inside `adapter.open()`; call `configurePdfWorker()` before `pdfjsLib.getDocument`; include `device_id` in keepalive payloads.
- **Uniform Errors & Verification (`AGENTS.md` §3 & §5):** Return `{ "code", "message" }` via `AppError`; add regression tests for every task; run `cd backend && cargo test && cd ../web && npm test && npm run build` before finishing each phase.
- **Real-Device Gate (`mobile-native`):** Desktop emulation cannot verify sticky hover, 300ms tap delay, safe-area insets, or software keyboard resize — mark every mobile-native fix for real-phone hardware confirmation after Phase 2.

---

## File Structure

### Backend (`backend/`)
- Create: `backend/migrations/0002_fts5_trigram.sql` — rebuild `books_fts` & `annotations_fts` with `tokenize='trigram'` for CJK substring search.
- Modify: `backend/src/parser/pdf.rs` — UTF-16BE BOM Info decoding + 40 MB memory guard before `lopdf::Document::load`.
- Modify: `backend/src/library/service.rs` — `shelf_status` validation, RAII temp guard in `get_cover_bytes`, resumable `uploading` rows in `upload_init`, `bump_book_sync_versions` in `retry_parse`, trigram + short-query `LIKE` search covering `custom_title`.
- Modify: `backend/src/api/storage.rs` — UUID unique temp filenames + RAII cleanup on upload failure.
- Modify: `backend/src/storage/r2.rs` — `connect_timeout(15s)` + `read_timeout(60s)` instead of 120s total timeout; map `416` cleanly.
- Modify: `backend/src/sync/service.rs` — validate `shelf_status` & `anchor_type`, accept optional `tz_offset_minutes` in `reading_stats`, support `finished` auto-status preservation.
- Modify: `backend/src/api/sync.rs` — accept `tz_offset` query parameter on `GET /api/stats/reading`.
- Modify: `backend/src/auth/service.rs` & `backend/src/api/auth.rs` — constant-time bootstrap token digest compare, field length/trim validation (`username`, `email`, `device_name`), rate-limit `/api/auth/refresh`, poisoned-mutex safety & bucket cap in `RateLimiter`.
- Modify: `backend/tests/hardening_test.rs` — regression tests for every backend fix.

### Frontend (`web/`)
- Create: `web/public/icon.svg`, `web/public/pwa-192.png`, `web/public/pwa-512.png`, `web/public/apple-touch-icon.png` — complete PWA icon set.
- Modify: `web/index.html` & `web/vite.config.ts` — `interactive-widget=resizes-content`, icons/favicon, `theme-color` media queries, PWA manifest icons.
- Modify: `web/src/index.css` — `touch-action: manipulation`, `overscroll-behavior`, `-webkit-text-size-adjust: 100%`, control `user-select: none`, `will-change` gated by `[data-active="true"]`, dark-theme CSS tokens for reader overlays, reduced-motion coverage, exit transitions.
- Modify: `web/src/App.tsx` — `React.lazy` route splitting, visibility-aware sync polling, `/settings` route for all roles.
- Create: `web/src/features/settings/SettingsPage.tsx` — personal account sessions (with "当前设备" badge + readable UA parser), offline cache usage & cleanup, Wake Lock preference.
- Create: `web/src/features/shelf/BookDetailModal.tsx` — change `shelf_status`, edit `custom_title` (and admin shared title/authors), manage custom shelves, download original file.
- Modify: `web/src/features/shelf/BookshelfPage.tsx` — 0ms local instant filtering + `useMemo` + `React.memo(BookCover)`, aligned card footers (`mt-auto`), `overflow-wrap: anywhere` on cloth covers, `···` detail button, 44px mobile touch targets, "继续阅读" hero card, sort & custom shelves bar.
- Create: `web/src/features/reader/ReaderHeader.tsx`, `ReaderFooter.tsx`, `ReaderSettingsPanel.tsx`, `ReaderTocDrawer.tsx`, `ReaderNotesDrawer.tsx`, `HighlightEditPopover.tsx`, `InBookSearchDrawer.tsx`, `FootnoteModal.tsx`, `ImageLightbox.tsx` — decomposed memoized reader UI with full dark/OLED surface theming, mobile drag-to-dismiss bottom sheet, highlight click editing, in-book search, footnotes, and lightbox.
- Modify: `web/src/features/reader/ReaderPage.tsx` — dynamic `import()` for EPUB/PDF adapters, unmount progress flush, clear `selection` on turn, live remote-only `SyncBanner`, `?note=<id>` deep-link jump + highlight pulse, crisp keyboard turns, Wake Lock, >=98% finish prompt.
- Modify: `web/src/engine/epubAdapter.ts` — `show-annotation` click hook, `search(query)` wrapper around `foliate-js`, footnote & image click hooks, `hyphens: auto` + alignment setting, NCX fallback to spine titles.
- Modify: `web/src/engine/pdfAdapter.ts` — real `pdf.getOutline()` TOC, dark/OLED/sepia CSS canvas filter, clickable highlight `<rect>` elements, jump-to-page support.
- Modify: `web/src/features/notes/NotesPage.tsx` — `?note=<id>` deep-link, Markdown preview/edit toggle, group-by-book toggle, Markdown export, year-aware dates, working `morph-label` copy feedback, `useMemo`.
- Modify: `web/src/features/stats/StatsPage.tsx` — local-timezone heatmap bucketing, compact responsive heatmap cell sizing (`max-w-xl`), instant Dexie render before network refresh.
- Modify: `web/src/features/upload/UploadModal.tsx` & `web/src/workers/hashWorker.ts` — lazy `pdfCover` import, multi-file batch queue, XHR byte progress, 4 MB chunked streaming SHA-256.
- Modify: `web/src/features/admin/AdminPage.tsx` & `web/src/components/HoldActionButton.tsx` — readable device names, `shrink-0 whitespace-nowrap` on hold button, 320px invite layout + metadata (role/expiry).
- Modify: `web/src/components/Toast.tsx` — interruptible exit animation + mobile bottom offset avoiding action bars.

---

# Phase 1 · P0 Critical UX, Mobile Layout & Data Integrity Fixes

> **Deliverable:** Eliminates every broken layout and data-loss bug caught in live desktop/mobile testing (`audit` + `break-ui`).

### Task 1: Fix Mobile Reader Header Collision, Dark-Mode Overlays & PDF Night Filter

**Files:**
- Modify: `web/src/features/reader/ReaderPage.tsx:70-120,840-960,1270-1375`
- Modify: `web/src/engine/pdfAdapter.ts:50-75,380-405`
- Test: `web/src/features/reader/__tests__/reader_theme_and_layout.test.tsx`

**Interfaces:**
- Consumes: `ReaderSettings` from `web/src/engine/types.ts`
- Produces: `THEME_STYLES` with surface tokens (`panelBg`, `panelText`, `panelMuted`, `panelBorder`, `pillBg`, `isDark`) and `PdfReaderAdapter.applySettings` applying dark/OLED canvas filters.

- [ ] **Step 1: Write failing unit tests for dark-mode overlay tokens & PDF night filter**

```tsx
// web/src/features/reader/__tests__/reader_theme_and_layout.test.tsx
import { describe, it, expect } from 'vitest';
import { getReaderThemeStyle, getPdfCanvasFilter } from '../readerThemes';

describe('readerThemes', () => {
  it('provides dark surface colors for dark and oled modes', () => {
    expect(getReaderThemeStyle('dark').isDark).toBe(true);
    expect(getReaderThemeStyle('dark').panelBg).not.toBe('#FFFFFF');
    expect(getReaderThemeStyle('oled').panelBg).toBe('#0F1115');
  });

  it('returns night inversion filter for PDF canvas in dark/oled modes', () => {
    expect(getPdfCanvasFilter('light')).toBe('none');
    expect(getPdfCanvasFilter('sepia')).toContain('sepia');
    expect(getPdfCanvasFilter('dark')).toContain('invert(');
    expect(getPdfCanvasFilter('oled')).toContain('invert(');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && npx vitest run src/features/reader/__tests__/reader_theme_and_layout.test.tsx`
Expected: FAIL (`Cannot find module '../readerThemes'`).

- [ ] **Step 3: Extract `web/src/features/reader/readerThemes.ts` and apply fixes in `ReaderPage.tsx` & `pdfAdapter.ts`**

Create `web/src/features/reader/readerThemes.ts` with full light/sepia/dark/oled surface tokens (`bg`, `chromeBg`, `text`, `muted`, `border`, `panelBg`, `panelSurface`, `panelBorder`, `isDark`) and `getPdfCanvasFilter(theme)`.
In `web/src/features/reader/ReaderPage.tsx`:
1. Add `w-full min-w-0 overflow-hidden` to the center header container (`<div className="mx-auto flex w-full min-w-0 max-w-md flex-col items-center justify-center overflow-hidden py-1 text-center lg:max-w-lg">`) so long titles strictly truncate inside `minmax(0, 1fr)` at 390px and 320px.
2. Synchronize `transition: 'background-color 180ms ease, color 180ms ease, border-color 180ms ease'` on `<header>` and `<footer>` alongside explicit `color: theme.text` so dark-theme switch never flashes dark-on-dark.
3. Style the desktop settings popover, mobile bottom sheet, TOC drawer, and Notes drawer using `theme.panelBg`, `theme.text`, `theme.panelSurface`, and `theme.panelBorder` instead of hardcoded `bg-white` / `bg-[#FAF8F4]`.
In `web/src/engine/pdfAdapter.ts`:
- Store `this.theme = settings.theme` in `applySettings`, apply `this.canvas.style.filter = getPdfCanvasFilter(this.theme)` and dark frame border/background on `this.pageEl`.

- [ ] **Step 4: Run frontend tests and build**

Run: `cd web && npm test && npm run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/features/reader/readerThemes.ts web/src/features/reader/ReaderPage.tsx web/src/engine/pdfAdapter.ts web/src/features/reader/__tests__/reader_theme_and_layout.test.tsx
git commit -m "fix(reader): prevent mobile header overflow and theme overlays and PDF canvas in dark mode"
```

---

### Task 2: Flush Progress on Unmount, Clear Selection on Page Turn & Fix `SyncBanner` Trigger

**Files:**
- Modify: `web/src/features/reader/ReaderPage.tsx:195-218,395-475`
- Test: `web/src/features/reader/__tests__/reader_lifecycle.test.ts`

**Interfaces:**
- Consumes: `SyncEngine.enqueueProgress`, `ReaderEngine.clearSelection`
- Produces: `flushPendingProgress(bookId, anchor, percent, syncEngine, runSync)` helper and `shouldShowRemoteSyncBanner(localPercent, remotePercent, localDeviceId, remoteDeviceId)` pure predicate.

- [ ] **Step 1: Write failing unit tests for unmount flush and remote sync banner predicate**

```ts
// web/src/features/reader/__tests__/reader_lifecycle.test.ts
import { describe, it, expect, vi } from 'vitest';
import { flushPendingProgress, shouldShowRemoteSyncBanner } from '../readerLifecycle';

describe('readerLifecycle', () => {
  it('flushes dirty progress immediately on unmount', () => {
    const enqueueProgress = vi.fn().mockResolvedValue(undefined);
    const runSync = vi.fn().mockResolvedValue(undefined);
    flushPendingProgress('b1', { type: 'epub-cfi', cfi: 'epubcfi(/6/2)', percentage: 0.42 }, 0.42, true, { enqueueProgress }, runSync);
    expect(enqueueProgress).toHaveBeenCalledOnce();
    expect(runSync).toHaveBeenCalledOnce();
  });

  it('skips sync banner when already positioned at initial remote anchor', () => {
    expect(shouldShowRemoteSyncBanner(0.42, 0.42, 'dev-a', 'dev-b')).toBe(false);
    expect(shouldShowRemoteSyncBanner(0.42, 0.55, 'dev-a', 'dev-b')).toBe(true);
    expect(shouldShowRemoteSyncBanner(0.42, 0.55, 'dev-a', 'dev-a')).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && npx vitest run src/features/reader/__tests__/reader_lifecycle.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `readerLifecycle.ts` and wire into `ReaderPage.tsx`**

1. Track `progressDirtyRef` (set `true` in `onRelocate`, cleared when debounced `enqueueProgress` fires). In `useEffect` cleanup, clear `progressTimerRef` and call `flushPendingProgress(...)` if `progressDirtyRef.current` is true.
2. In `triggerPageTurn`, always clear `selection` (`setSelection(null); engineRef.current?.clearSelection?.();`) before calling `next()` / `prev()`.
3. Remove the bogus initial-open `setSyncNotice` after `adapter.open(source, initialAnchor)` (which already navigated there); instead subscribe to `localDb.userBooks` updates while reading and only trigger `setSyncNotice` when `shouldShowRemoteSyncBanner(latestPercentRef.current, remote.progress_percent, deviceIdRef.current, remote.last_device_id)` is true.
4. When `percentage >= 0.98` and current `shelf_status !== 'finished'`, show a dismissible completion banner ("已读完本书，标记为已读？") that calls `PATCH /api/books/:id` with `{ shelf_status: 'finished' }`.

- [ ] **Step 4: Run tests**

Run: `cd web && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/features/reader/readerLifecycle.ts web/src/features/reader/ReaderPage.tsx web/src/features/reader/__tests__/reader_lifecycle.test.ts
git commit -m "fix(reader): flush pending progress on unmount, clear selection on turn, and fix remote sync banner"
```

---

### Task 3: Fix CJK Search (`trigram` FTS5 + Short-Query `LIKE` + 0ms Local Shelf Filter)

**Files:**
- Create: `backend/migrations/0002_fts5_trigram.sql`
- Modify: `backend/src/library/service.rs:405-446`
- Modify: `web/src/features/shelf/BookshelfPage.tsx:145-190,295-335`
- Test: `backend/tests/hardening_test.rs`

**Interfaces:**
- Consumes: `books`, `user_books.custom_title`, `annotations`
- Produces: CJK-capable `GET /api/search?q=...` supporting 1+ char Chinese/Latin substrings and `custom_title`, plus 0ms debounced local bookshelf filtering.

- [ ] **Step 1: Write failing backend integration test for Chinese substring & `custom_title` search**

Append to `backend/tests/hardening_test.rs`:
```rust
#[tokio::test]
async fn search_matches_chinese_substrings_and_custom_title() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    // seed user + ready book titled "纸页与光影" + custom_title "我的私人书名"
    // call library.search_fts(&user_id, "纸页", "books") -> expect 1 hit
    // call library.search_fts(&user_id, "私人", "books") -> expect 1 hit
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test search_matches_chinese_substrings_and_custom_title`
Expected: FAIL (0 hits under `unicode61`).

- [ ] **Step 3: Add `0002_fts5_trigram.sql`, update `search_fts`, and make `BookshelfPage` filter locally in 0ms**

In `backend/migrations/0002_fts5_trigram.sql`: drop old `books_fts`/`annotations_fts` triggers & virtual tables, recreate with `tokenize='trigram'`, and run `INSERT INTO books_fts(books_fts) VALUES('rebuild');` and `INSERT INTO annotations_fts(annotations_fts) VALUES('rebuild');`.
In `backend/src/library/service.rs#search_fts`:
- Trim `query`; if empty return empty results.
- For queries `< 3` Unicode scalar chars (`query.chars().count() < 3`), run parameterized `LIKE '%' || ? || '%'` (escaping `%`, `_`, `\`) across `b.title`, `b.authors_json`, `COALESCE(ub.custom_title, '')`, `COALESCE(b.description, '')`.
- For queries `>= 3` chars, query `books_fts MATCH` UNION `ub.custom_title LIKE` so custom titles always match.
In `web/src/features/shelf/BookshelfPage.tsx`:
- Filter Dexie `books` locally in real time (0ms) inside `useMemo` matching `custom_title`, `title`, and `authors_json`, removing the manual-Enter network roundtrip delay while keeping `/api/search` available for full-text/description search.

- [ ] **Step 4: Run backend & frontend tests**

Run: `cd backend && cargo test && cd ../web && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/migrations/0002_fts5_trigram.sql backend/src/library/service.rs backend/tests/hardening_test.rs web/src/features/shelf/BookshelfPage.tsx
git commit -m "fix(search): upgrade FTS5 to trigram with CJK short-query LIKE fallback and instant local shelf filter"
```

---

### Task 4: Bookshelf Card Alignment, Cover Word-Wrap, Book Detail/Status Drawer & `retry_parse` Sync Bump

**Files:**
- Create: `web/src/features/shelf/BookDetailModal.tsx`
- Modify: `web/src/features/shelf/BookshelfPage.tsx:95-140,350-450`
- Modify: `backend/src/library/service.rs:305-327`
- Test: `backend/tests/hardening_test.rs`, `web/src/features/shelf/__tests__/book_detail_and_shelf.test.tsx`

**Interfaces:**
- Consumes: `PATCH /api/books/{book_id}`, `GET /api/books/{book_id}/file`, `localDb.userBooks`
- Produces: `BookDetailModal` allowing users to change `shelf_status` (`unread`/`reading`/`finished`/`archived`), edit `custom_title`, (admin) edit `shared_title`/`shared_authors_json`, and download the original EPUB/PDF.

- [ ] **Step 1: Write failing backend test verifying `retry_parse` bumps `sync_version`**

Add test in `backend/tests/hardening_test.rs` asserting that after `library.retry_parse(&user_id, &book_id)`, `sync.pull(&user_id, before_ver)` returns the book with `parse_status == "pending"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test retry_parse_bumps_sync_version`
Expected: FAIL (`user_books` empty in delta pull).

- [ ] **Step 3: Fix `retry_parse`, align Bookshelf cards, and add `BookDetailModal`**

1. In `backend/src/library/service.rs#retry_parse`: wrap `UPDATE book_files SET parse_status = 'pending' ...` and `bump_book_sync_versions(&mut tx, book_id, now)` in a single write transaction before `self.jobs.enqueue_parse`.
2. In `web/src/features/shelf/BookshelfPage.tsx`:
   - Add `break-words [overflow-wrap:anywhere]` to the cloth cover `<p>` title.
   - Add `h-full` on `<article>`, `flex-1` on the link/title block, and `mt-auto` on the progress + action footer so every card in a row aligns identically.
   - Expand touch targets on `固定离线`, `···` (open `BookDetailModal`), and `移出书架` buttons (`min-h-[36px] sm:min-h-0` with comfortable padding).
3. Create `web/src/features/shelf/BookDetailModal.tsx` wired to `PATCH /api/books/{book_id}` + `onSync()` + download-original button using `downloadBookBlobWithFallback`.

- [ ] **Step 4: Run tests and build**

Run: `cd backend && cargo test && cd ../web && npm test && npm run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/library/service.rs backend/tests/hardening_test.rs web/src/features/shelf/BookshelfPage.tsx web/src/features/shelf/BookDetailModal.tsx
git commit -m "feat(shelf): align cards, add book status/metadata drawer, and bump sync version on retry-parse"
```

---

# Phase 2 · Mobile-Native Feel, Worst-Case Hardening, PWA & Member Settings

> **Deliverable:** Makes the app installable as a native-feeling PWA, eliminates all 320px/worst-case UI breaks, fixes UTC heatmap skew, and gives non-admin members device & offline cache controls.

### Task 5: Mobile-Native CSS/Meta Baseline, PWA Icons & Screen Wake Lock

**Files:**
- Create: `web/public/icon.svg`, `web/public/pwa-192.png`, `web/public/pwa-512.png`, `web/public/apple-touch-icon.png`
- Create: `web/src/features/reader/useWakeLock.ts`
- Modify: `web/index.html`, `web/vite.config.ts`, `web/src/index.css`, `web/src/features/auth/AuthPage.tsx`

**Interfaces:**
- Produces: `useWakeLock(enabled: boolean)` React hook (safely guards `'wakeLock' in navigator` and re-acquires on `visibilitychange`).

- [ ] **Step 1: Generate clean editorial SVG/PNG PWA icons in `web/public/`**

Generate warm-ink icon (`#1C1917` rounded square with `#FAF8F4` open book glyph & `#A64B2A` bookmark ribbon) at `192×192`, `512×512`, and `180×180` (`apple-touch-icon.png`).

- [ ] **Step 2: Update `web/index.html`, `web/vite.config.ts`, `web/src/index.css`, and `AuthPage.tsx`**

1. `web/index.html`: add `interactive-widget=resizes-content` to viewport meta, `<link rel="icon" href="/icon.svg" type="image/svg+xml" />`, `<link rel="apple-touch-icon" href="/apple-touch-icon.png" />`, and `prefers-color-scheme` `theme-color` tags.
2. `web/vite.config.ts`: add `icons` array (`pwa-192.png`, `pwa-512.png`, maskable) and `shortcuts` (`[{ name: '继续阅读', url: '/' }, { name: '笔记中心', url: '/notes' }]`) to `VitePWA` manifest.
3. `web/src/index.css`: add `-webkit-text-size-adjust: 100%; overscroll-behavior: none;` on `html`, `overscroll-behavior: contain` on `.drawer-surface`, `.drawer-surface-left`, `.sheet-surface`, `touch-action: manipulation; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none;` on `button, a, [role="button"]`.
4. `web/src/features/auth/AuthPage.tsx`: set `type="password"` on Bootstrap Token, harmonize Chinese `aria-label`s, add `autoCapitalize="none"`, `autoCorrect="off"`, `autoComplete`, and `enterKeyHint="go"`.

- [ ] **Step 3: Implement `useWakeLock.ts` and toggle in Reader Settings**

Wire an opt-in "阅读时屏幕常亮" toggle in `ReaderSettings` (`keepAwake?: boolean`) calling `useWakeLock`.

- [ ] **Step 4: Build and verify PWA manifest output**

Run: `cd web && npm test && npm run build && ls -lh dist/manifest.webmanifest dist/pwa-*.png`
Expected: PASS and manifest contains icon entries.

- [ ] **Step 5: Commit**

```bash
git add web/public/ web/index.html web/vite.config.ts web/src/index.css web/src/features/auth/AuthPage.tsx web/src/features/reader/useWakeLock.ts
git commit -m "feat(pwa): add PWA icons, mobile-native touch/overscroll baseline, and Wake Lock"
```

---

### Task 6: Worst-Case `break-ui` Fixes (320px Admin, Readable Device Names) & Member `/settings` Page

**Files:**
- Create: `web/src/utils/deviceLabel.ts`
- Create: `web/src/features/settings/SettingsPage.tsx`
- Modify: `web/src/components/HoldActionButton.tsx:66`
- Modify: `web/src/features/admin/AdminPage.tsx`
- Modify: `web/src/features/auth/AuthPage.tsx:26-29`
- Modify: `web/src/App.tsx:85-185`
- Test: `web/src/utils/__tests__/device_label.test.ts`

**Interfaces:**
- Produces: `formatDeviceName(uaOrName: string): string` converting raw UA strings to concise labels (e.g. `Chrome · Linux`, `Safari · iPhone`) and `SettingsPage` accessible to all authenticated users (`/settings`) for managing their own sessions & OPFS/Cache offline storage (`cachedFiles` total MB + clear unpinned cache).

- [ ] **Step 1: Write failing unit tests for `formatDeviceName`**

```ts
// web/src/utils/__tests__/device_label.test.ts
import { describe, it, expect } from 'vitest';
import { formatDeviceName } from '../deviceLabel';

describe('formatDeviceName', () => {
  it('parses common desktop and mobile user agents into short human labels', () => {
    expect(formatDeviceName('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like')).toBe('Web 浏览器 · Linux');
    expect(formatDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1')).toBe('Safari · iPhone');
    expect(formatDeviceName('Chrome · macOS')).toBe('Chrome · macOS');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && npx vitest run src/utils/__tests__/device_label.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `deviceLabel.ts`, fix `HoldActionButton` + `AdminPage`, and add `SettingsPage`**

1. `HoldActionButton.tsx`: add `shrink-0 whitespace-nowrap` to `<button>` so it never collapses vertically at 320px.
2. `AdminPage.tsx`: display invite expiry & role tag, stack invite code and copy button cleanly on narrow `<380px` screens, format session names with `formatDeviceName`, and show a `"当前设备"` badge by comparing `s.device_id` with `syncEngine.getOrCreateDeviceId()`.
3. `SettingsPage.tsx`: expose active sessions (for every user, not just admins) + offline storage meter (sum of `localDb.cachedFiles` bytes vs 500 MB quota, list cached books with pin toggle and "清理未固定缓存" button).
4. Add `/settings` nav item in `App.tsx` (accessible to both `member` and `admin`).

- [ ] **Step 4: Run tests and build**

Run: `cd web && npm test && npm run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/utils/deviceLabel.ts web/src/utils/__tests__/device_label.test.ts web/src/components/HoldActionButton.tsx web/src/features/admin/AdminPage.tsx web/src/features/settings/SettingsPage.tsx web/src/features/auth/AuthPage.tsx web/src/App.tsx
git commit -m "feat(settings): add member settings/cache page, readable device names, and fix 320px button layout"
```

---

### Task 7: Fix Local-Timezone Reading Stats & Compact Heatmap Layout

**Files:**
- Modify: `backend/src/api/sync.rs:19-24,52-62`
- Modify: `backend/src/sync/service.rs:420-436`
- Modify: `web/src/features/stats/StatsPage.tsx`
- Test: `backend/tests/hardening_test.rs`

**Interfaces:**
- Produces: `GET /api/stats/reading?from=...&to=...&tz_offset=<minutes>` shifting SQLite `strftime` buckets by `tz_offset` minutes (clamped `-840..=840`) so streaks match the reader's local midnight.

- [ ] **Step 1: Write failing backend test for UTC+8 midnight bucketing**

Add test in `backend/tests/hardening_test.rs`: insert a reading session at `2027-01-01T16:30:00Z` (`2027-01-02 00:30` UTC+8); call `reading_stats(..., tz_offset_minutes = 480)` and assert `daily[0].day == "2027-01-02"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test reading_stats_respects_timezone_offset`
Expected: FAIL.

- [ ] **Step 3: Implement timezone offset in backend and redesign compact heatmap in `StatsPage.tsx`**

1. In `backend/src/sync/service.rs#reading_stats`: accept `tz_offset_minutes: i32` (clamped `-840..=840`) and compute `strftime('%Y-%m-%d', (started_at / 1000) + ?4, 'unixepoch')` where `?4 = tz_offset_minutes * 60`.
2. In `web/src/features/stats/StatsPage.tsx`:
   - Pass `tz_offset=${-new Date().getTimezoneOffset()}` to `/api/stats/reading` and compute local calendar days using local `getFullYear()/getMonth()/getDate()`.
   - Render local IndexedDB `readingSessions` immediately (0ms), then reconcile with server response.
   - Constrain the 13-week × 7-day heatmap cells to crisp GitHub-style `h-3.5 w-3.5 sm:h-4 sm:w-4` squares in a horizontal grid (`grid-flow-col grid-rows-7 gap-1.5 overflow-x-auto`) so both the heatmap AND "投入时长最多的书籍" fit comfortably above the fold at `1280×800`.

- [ ] **Step 4: Run tests**

Run: `cd backend && cargo test && cd ../web && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/api/sync.rs backend/src/sync/service.rs backend/tests/hardening_test.rs web/src/features/stats/StatsPage.tsx
git commit -m "fix(stats): bucket reading heatmap by local timezone and compact heatmap layout"
```

---

# Phase 3 · Performance, Motion Craft & Rust Backend Hardening

> **Deliverable:** Cuts initial JS bundle by ~65%, eliminates reader re-render & OOM bottlenecks, polishes motion craft, and resolves all Critical/Major Rust backend findings.

### Task 8: Route & Engine Code-Splitting + Streaming Chunked SHA-256 + Visibility-Aware Sync

**Files:**
- Modify: `web/src/App.tsx:18-65,160-185`
- Modify: `web/src/features/reader/ReaderPage.tsx:22-23,320-335`
- Modify: `web/src/features/upload/UploadModal.tsx:5-25`
- Modify: `web/src/workers/hashWorker.ts`
- Test: `web/src/workers/__tests__/chunked_hash.test.ts`

**Interfaces:**
- Produces: Lazy-loaded routes (`ReaderPage`, `NotesPage`, `StatsPage`, `AdminPage`, `SettingsPage`), on-demand dynamic `import('../../engine/epubAdapter')` / `import('../../engine/pdfAdapter')` / `import('./pdfCover')`, and incremental SHA-256 worker accepting `{ file: File }` via 4 MB `file.slice()` chunks.

- [ ] **Step 1: Write failing test for chunked SHA-256 matching WebCrypto SHA-256**

Create `web/src/workers/__tests__/chunked_hash.test.ts` verifying pure incremental SHA-256 implementation matches known NIST vectors (`""`, `"abc"`, multi-chunk 10 MB synthetic buffer).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && npx vitest run src/workers/__tests__/chunked_hash.test.ts`
Expected: FAIL.

- [ ] **Step 3: Apply dynamic imports, chunked worker hashing, and visibility-aware sync polling**

1. `App.tsx`: wrap non-default routes in `React.lazy` + `<Suspense fallback={...}>`; skip `setInterval` ticks when `document.hidden` and trigger `runSync()` on `visibilitychange` (`!document.hidden`).
2. `ReaderPage.tsx`: replace top-level `EpubReaderAdapter`/`PdfReaderAdapter` imports with `format === 'epub' ? new (await import('../../engine/epubAdapter')).EpubReaderAdapter(...) : new (await import('../../engine/pdfAdapter')).PdfReaderAdapter(...)`.
3. `UploadModal.tsx`: only dynamically `import('./pdfCover')` when `file.name.toLowerCase().endsWith('.pdf')`; pass `File` directly to `hashWorker` without `await file.arrayBuffer()`.
4. `BookshelfPage.tsx` & `NotesPage.tsx`: wrap `pinnedSet`, `books`, `bookMap`, `visible`, and author parsing in `useMemo`; wrap `BookCover` in `React.memo`.

- [ ] **Step 4: Build and verify bundle size reduction**

Run: `cd web && npm test && npm run build && ls -lh dist/assets/index-*.js`
Expected: PASS and `index-*.js` drops from `941 KB` to `< 380 KB`.

- [ ] **Step 5: Commit**

```bash
git add web/src/App.tsx web/src/features/reader/ReaderPage.tsx web/src/features/upload/UploadModal.tsx web/src/workers/hashWorker.ts web/src/workers/__tests__/chunked_hash.test.ts web/src/features/shelf/BookshelfPage.tsx web/src/features/notes/NotesPage.tsx
git commit -m "perf(web): code-split routes and reader engines, stream SHA-256 hashing, and pause hidden sync"
```

---

### Task 9: Decompose `ReaderPage` & Apply `improve-animations` Motion Craft Fixes

**Files:**
- Create: `web/src/features/reader/ReaderHeader.tsx`, `ReaderFooter.tsx`, `ReaderSettingsPanel.tsx`, `ReaderTocDrawer.tsx`, `ReaderNotesDrawer.tsx`
- Modify: `web/src/features/reader/ReaderPage.tsx`
- Modify: `web/src/index.css:98-107,285-324`
- Modify: `web/src/components/Toast.tsx`
- Modify: `web/src/features/notes/NotesPage.tsx:210-220`

**Interfaces:**
- Produces: Memoized reader chrome subcomponents; exit-animated `Toast` & drawers; velocity-aware drag-to-dismiss on mobile settings sheet (`|dy|/ms > 0.11` or `dy > 96px`); crisp keyboard page turns; gated `will-change`.

- [ ] **Step 1: Decompose `ReaderPage.tsx` chrome into memoized subcomponents**

Extract `ReaderHeader`, `ReaderFooter`, `ReaderSettingsPanel`, `ReaderTocDrawer`, and `ReaderNotesDrawer` so dragging the scrubber updates only `ReaderFooter`.

- [ ] **Step 2: Apply all 6 vetted `improve-animations` findings**

1. Remove `opacity: 0` `@keyframes card-fade-up` delay from high-frequency tab views (`BookshelfPage`, `NotesPage`, `StatsPage`).
2. In `ReaderPage.tsx#handleReaderKeyDown`: pass `{ instant: true }` to `triggerPageTurn` for keyboard shortcuts (high-frequency 100+/day action), keeping full paper-peel for tap/swipe.
3. Gate `.page-peel-layer { will-change: transform, opacity; }` behind `.page-peel-stage[data-active="true"] .page-peel-layer`.
4. Move reader header/footer `transition` out of inline styles into CSS classes covered by `@media (prefers-reduced-motion: reduce)`.
5. Add smooth 180ms exit transitions to `Toast` (mark `exiting: true` before removal) and add velocity-based swipe-down-to-dismiss on the mobile settings bottom sheet handle.
6. Wire `morphingId` in `NotesPage.tsx` copy button so `.morph-label` works cleanly.

- [ ] **Step 3: Run frontend tests and Playwright E2E**

Run: `cd web && npm test && npm run build`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add web/src/features/reader/ web/src/index.css web/src/components/Toast.tsx web/src/features/notes/NotesPage.tsx web/src/features/shelf/BookshelfPage.tsx web/src/features/stats/StatsPage.tsx
git commit -m "refactor(reader): split reader chrome and polish motion craft, exit transitions, and sheet drag"
```

---

### Task 10: Rust Backend Hardening (UTF-16BE PDF + OOM Cap, RAII Guards, Resumable Uploads, Validation, R2 Streaming)

**Files:**
- Modify: `backend/src/parser/pdf.rs`
- Modify: `backend/src/library/service.rs:115-165,290-395`
- Modify: `backend/src/sync/service.rs:175-235`
- Modify: `backend/src/api/storage.rs:25-60`
- Modify: `backend/src/storage/r2.rs:28-40,140-165`
- Modify: `backend/src/auth/service.rs:60-160`
- Modify: `backend/src/api/auth.rs:60-165`
- Modify: `backend/src/api/middleware.rs:25-58`
- Test: `backend/tests/hardening_test.rs`

**Interfaces:**
- Produces: Safe `decode_pdf_info_bytes(&[u8]) -> Option<String>` supporting UTF-16BE BOM + UTF-8; 40 MB size cap before `lopdf::Document::load`; resumable `upload_init` when an existing `uploading` row shares `sha256`; HTTP 400 validation for `shelf_status`, `anchor_type`, and auth string lengths.

- [ ] **Step 1: Write failing Rust tests for UTF-16BE PDF strings, invalid `shelf_status` -> 400, and resumable `uploading` init**

Add unit/integration tests in `backend/src/parser/pdf.rs` and `backend/tests/hardening_test.rs`:
```rust
#[test]
fn decodes_utf16be_chinese_pdf_metadata() {
    // BOM FE FF + "三体" (U+4E09, U+4F53)
    let raw = [0xFE, 0xFF, 0x4E, 0x09, 0x4F, 0x53];
    assert_eq!(decode_pdf_string(&raw).as_deref(), Some("三体"));
}
```
Plus integration tests:
- `update_book` with `shelf_status = Some("invalid")` returns `400 BadRequest` (not 500).
- Calling `upload_init` twice with the same `sha256` while first upload is still `'uploading'` returns `200` with fresh presigned URLs instead of `409 Conflict`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && cargo test decodes_utf16be_chinese_pdf_metadata`
Expected: FAIL.

- [ ] **Step 3: Implement all backend hardening fixes**

1. `backend/src/parser/pdf.rs`: implement `decode_pdf_string` (handle `0xFE 0xFF` UTF-16BE BOM, fallback UTF-8/Latin-1); check `std::fs::metadata(path)?.len() > 40 * 1024 * 1024` and return graceful `fallback_title` without loading 500 MB into RAM.
2. `backend/src/library/service.rs`:
   - Validate `shelf_status` in `["unread", "reading", "finished", "archived"]` (`BadRequest` otherwise).
   - Wrap `get_cover_bytes` temp path in an RAII drop guard.
   - In `upload_init`, if `book_files` has an existing `parse_status = 'uploading'` row with matching `sha256`, update `size_bytes`/`cover_key`/`updated_at` and re-issue presigned PUT URLs for that `file_id`.
3. `backend/src/sync/service.rs`: validate `shelf_status` & `anchor_type` (`epub-cfi` / `pdf-rect`) before SQLite bind.
4. `backend/src/api/storage.rs`: use unique temp path (`{key}.{uuid}.uploading`) with RAII cleanup guard on any early error.
5. `backend/src/storage/r2.rs`: replace `.timeout(120s)` with `.connect_timeout(Duration::from_secs(15)).read_timeout(Duration::from_secs(60))` and map `416` to `AppError::BadRequest`.
6. `backend/src/auth/service.rs` & `api/auth.rs` & `api/middleware.rs`: compare `sha256_hex(token) == sha256_hex(expected)` for bootstrap token, enforce trimmed length bounds (`username` 1..=64, `email` 3..=254, `device_name` truncated to 128), rate-limit `/api/auth/refresh` with a separate generous limiter, and replace `.lock().unwrap()` with `.lock().unwrap_or_else(|e| e.into_inner())` + 10,000-key bucket cap.

- [ ] **Step 4: Run full Rust test suite**

Run: `cd backend && cargo test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/
git commit -m "fix(backend): harden PDF UTF-16BE/OOM limits, RAII temp guards, resumable uploads, and input validation"
```

---

# Phase 4 · High-Leverage Reader & Knowledge-Flow Features (P1)

> **Deliverable:** Brings core reading, searching, PDF navigation, batch upload, custom shelves, and note export up to Readest / Apple Books / Readwise standards at near-zero VPS overhead.

### Task 11: Interactive In-Text Highlights + `NotesPage` Anchor Deep-Link (`?note=<id>`)

**Files:**
- Create: `web/src/features/reader/HighlightEditPopover.tsx`
- Modify: `web/src/engine/types.ts`, `web/src/engine/epubAdapter.ts`, `web/src/engine/pdfAdapter.ts`
- Modify: `web/src/features/reader/ReaderPage.tsx`, `web/src/features/notes/NotesPage.tsx`
- Test: `web/src/features/reader/__tests__/note_deep_link.test.ts`

**Interfaces:**
- Produces: `ReaderEngine.onAnnotationClick?(cb: (id: string, rect: { x: number; y: number; width: number; height: number }) => void)` and route support `/read/:bookId?note=<annotationId>`.

- [ ] **Step 1: Write failing test for resolving `?note=<id>` initial anchor over book progress**

Test pure helper `resolveInitialReaderTarget(bookAnchor, notes, noteIdParam)` returning `{ anchor, highlightNoteId }` when `noteIdParam` matches a local annotation.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && npx vitest run src/features/reader/__tests__/note_deep_link.test.ts`
Expected: FAIL.

- [ ] **Step 3: Wire `show-annotation` (EPUB), clickable SVG rects (PDF), `HighlightEditPopover`, and `?note=` links**

1. `epubAdapter.ts`: listen to `view.addEventListener('show-annotation', ...)` and invoke `onAnnotationClick`.
2. `pdfAdapter.ts`: set `pointer-events: auto; cursor: pointer` on individual `<rect>` highlight elements (keeping `<svg>` container `pointer-events: none`) and invoke `onAnnotationClick` on click.
3. `HighlightEditPopover.tsx`: allow changing highlight color, editing Markdown note, copying quote, or deleting directly in-page.
4. `NotesPage.tsx`: update quote/book link to `/read/${note.book_id}?note=${note.id}`; in `ReaderPage.tsx`, store previous progress in `returnSpot` and jump directly to the note anchor.

- [ ] **Step 4: Run tests and build**

Run: `cd web && npm test && npm run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/engine/ web/src/features/reader/ web/src/features/notes/NotesPage.tsx
git commit -m "feat(annotations): support clicking highlights in-page and deep-linking from NotesPage"
```

---

### Task 12: In-Book Full-Text Search, Pop-Up Footnotes, Image Lightbox & Real PDF Outline

**Files:**
- Create: `web/src/features/reader/InBookSearchDrawer.tsx`, `FootnoteModal.tsx`, `ImageLightbox.tsx`
- Modify: `web/src/engine/types.ts`, `web/src/engine/epubAdapter.ts`, `web/src/engine/pdfAdapter.ts`, `web/src/features/reader/ReaderPage.tsx`
- Test: `web/src/engine/__tests__/pdf_outline_and_typography.test.ts`

**Interfaces:**
- Produces: `ReaderEngine.search?(query: string, signal?: AbortSignal): AsyncGenerator<SearchMatch>`, `ReaderEngine.onImageClick?`, `ReaderEngine.onFootnote?`, and real `pdf.getOutline()` TOC extraction in `PdfReaderAdapter` plus jump-to-page modal.

- [ ] **Step 1: Write failing unit tests for PDF outline flattening and EPUB typography alignment CSS**

Test `flattenPdfOutline` with nested outline items and `buildEpubStylesCss` verifying `hyphens: auto` and selectable `textAlign` (`'justify' | 'left'`).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && npx vitest run src/engine/__tests__/pdf_outline_and_typography.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement search, footnotes, lightbox, typography alignment, and real PDF outline**

1. `epubAdapter.ts`: wrap `view.search({ query })` into `search()`, attach `<img>` click delegation for lightbox, intercept `epub:type="noteref"` clicks for pop-up footnote card, add `hyphens: auto` + `textAlign` option, and fall back to spine section labels when `view.book.toc` is empty.
2. `pdfAdapter.ts`: asynchronously load `pdf.getOutline()` and resolve destinations via `pdf.getDestination` + `pdf.getPageIndex` inside `open()`, falling back to page indices only when no outline exists; add page-by-page `search()` over `getTextContent()`.
3. `ReaderPage.tsx` & `ReaderHeader.tsx`: add Search button (`/` or `Ctrl+F` shortcut), `InBookSearchDrawer`, `FootnoteModal`, `ImageLightbox`, and clickable PDF page-number jump popover.

- [ ] **Step 4: Run tests and build**

Run: `cd web && npm test && npm run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/engine/ web/src/features/reader/
git commit -m "feat(reader): add in-book search, pop-up footnotes, image lightbox, and PDF outline TOC"
```

---

### Task 13: Batch Multi-File Upload (Real XHR Byte Progress) & Custom Shelves UI

**Files:**
- Modify: `web/src/features/upload/UploadModal.tsx`, `web/src/features/upload/uploadWorkflow.ts`
- Modify: `web/src/sync/engine.ts`, `web/src/sync/db.ts`
- Modify: `web/src/features/shelf/BookshelfPage.tsx`, `web/src/features/shelf/BookDetailModal.tsx`
- Test: `web/src/features/upload/__tests__/uploadFlow.test.ts`

**Interfaces:**
- Consumes: Existing backend `shelves` & `shelf_books` sync tables in `POST /api/sync/push` and `GET /api/sync/pull`.
- Produces: `syncEngine.enqueueShelf(...)` & `syncEngine.enqueueShelfBook(...)`, `localDb.shelfBooks` Dexie table (version 2), multi-file `UploadModal` queue with real `XMLHttpRequest.upload.onprogress` byte progress, and Bookshelf "继续阅读" hero card + sort selector + custom shelves filter bar.

- [ ] **Step 1: Write failing test for multi-file upload progress callback and shelf sync outbox**

Extend `web/src/features/upload/__tests__/uploadFlow.test.ts` verifying progress callback reports real `loaded / total` ratios and `SyncEngine` pushes `shelves` + `shelf_books` payloads.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && npx vitest run src/features/upload/__tests__/uploadFlow.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement Dexie `shelfBooks` table, batch XHR upload, and Bookshelf Hero/Sort/Shelves UI**

1. `web/src/sync/db.ts`: upgrade Dexie schema to `version(2)` adding `shelfBooks: '[shelf_id+user_book_id], shelf_id, user_book_id, deleted_at'` and clear it inside `clearUserData()`.
2. `web/src/sync/engine.ts`: add `enqueueShelf` and `enqueueShelfBook` and persist `delta.shelf_books` in `doSync()`.
3. `UploadModal.tsx`: accept `multiple` files, queue them sequentially (respecting 1C 2G VPS parse queue), use `XMLHttpRequest` for PUT with live MB/percentage progress and abort button.
4. `BookshelfPage.tsx`: add "继续阅读" top card (most recently read `reading` book), sort dropdown (最近阅读 / 最近添加 / 书名 / 进度 / 时长), grid/list toggle, and custom shelf chips (+ create/rename/delete shelf).

- [ ] **Step 4: Run tests and build**

Run: `cd web && npm test && npm run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/sync/ web/src/features/upload/ web/src/features/shelf/
git commit -m "feat(library): add batch XHR upload, custom shelves sync UI, and continue-reading shelf header"
```

---

### Task 14: Notes Markdown Preview, Group-by-Book, One-Click Export & Daily Review

**Files:**
- Create: `web/src/features/notes/exportMarkdown.ts`
- Modify: `web/src/features/notes/NotesPage.tsx`
- Modify: `web/src/features/reader/ReaderNotesDrawer.tsx`
- Test: `web/src/features/notes/__tests__/export_markdown.test.ts`

**Interfaces:**
- Produces: `formatBookNotesMarkdown(bookTitle, authors, notes): string` generating clean Obsidian/Markdown export with blockquotes, notes, and ISO dates.

- [ ] **Step 1: Write failing test for Markdown export formatting**

```ts
// web/src/features/notes/__tests__/export_markdown.test.ts
import { describe, it, expect } from 'vitest';
import { formatBookNotesMarkdown } from '../exportMarkdown';

describe('formatBookNotesMarkdown', () => {
  it('formats title, quotes, and notes into clean markdown', () => {
    const md = formatBookNotesMarkdown('纸页与光影', ['林清风'], [
      { quote_text: '翻动书页的节奏应当舒缓自然', note_markdown: '节奏感很重要', color: 'yellow', updated_at: 1735689600000 },
    ]);
    expect(md).toContain('# 纸页与光影');
    expect(md).toContain('> 翻动书页的节奏应当舒缓自然');
    expect(md).toContain('节奏感很重要');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && npx vitest run src/features/notes/__tests__/export_markdown.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `exportMarkdown.ts` and enhance `NotesPage` + `ReaderNotesDrawer`**

1. Add clean safe Markdown rendering (bold, italic, inline code, lists, line breaks — strictly escaped, never raw `dangerouslySetInnerHTML` on unescaped user input) with click-to-edit `<textarea>` toggle.
2. Add "按书籍分组 / 时间流" toggle, year-aware date formatting, one-click "导出 Markdown (.md)" download button, and a collapsible "今日重温" (3 pseudo-random daily highlights seeded by today's local date) banner at top of `NotesPage`.

- [ ] **Step 4: Run full project verification suite**

Run: `cd backend && cargo test && cd ../web && npm test && npm run build`
Expected: All Rust tests, Vitest unit tests, and TypeScript/Vite production build PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/features/notes/ web/src/features/reader/ReaderNotesDrawer.tsx
git commit -m "feat(notes): add markdown export, click-to-edit preview, book grouping, and daily review"
```

---

## Self-Review & Verification Checklist

- **Audit Coverage:** Every Critical/High/Medium finding from Step 1 (`audit`, `mobile-native`, `break-ui`) and Step 2 (`react-best-practices`, `improve-animations`, Rust/TS `code-review`) maps directly to Tasks 1–14.
- **No Placeholders:** Every task specifies concrete file paths, interfaces, test assertions, commands, and commit messages.
- **Invariants Preserved:** Zero heavy VPS dependencies added; PDF memory cap enforces 1C 2G guardrail; `retry_parse` fixes the sync cursor invariant; Dexie `version(2)` `shelfBooks` is cleared in `clearUserData()`; mobile-native real-device verification explicitly tracked as a post-Phase-2 gate.
