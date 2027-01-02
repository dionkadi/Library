# AGENTS.md

Guidelines and invariants for engineers and coding agents working in the **Personal E-Book Library** repository.

## 1. Project Overview & Roadmap

Self-hosted, invite-only multi-user personal e-book library engineered for a **1 vCPU / 2 GB RAM / 30 GB SSD VPS** paired with **host `cloudflared` (Cloudflare Tunnel + CDN)**, **local disk hot storage + 20 MiB chunked upload**, and **container-managed `rclone` encrypted Google Drive backup & 14-day cold-tier archive**.

- **Sub-project 1 (Implemented):** Invite-only auth, global SHA-256 deduplicated book ingestion (`Storage` trait: `LocalDiskStorage` default with chunked upload + `R2Storage` retained as optional backend), container-managed `rclone` encrypted Google Drive backup (`ArchiveBackend` / `RcloneArchive`), 14-day cold-tier eviction & on-demand `202 Accepted` restore, streaming EPUB/PDF parsing, responsive offline-first PWA reader (`foliate-js` + `PDF.js` + Dexie IndexedDB + OPFS LRU), cross-device monotonic delta sync (progress, highlights, notes, reading sessions), and single-container Docker deployment behind host `cloudflared`.
- **Sub-project 2 (Planned — AI Reading Companion):** Selection explain/translate, chapter summaries, book RAG via `SQLite FTS5 + sqlite-vec`. Reserved hooks: `book_files.text_indexed_at` and `web/src/engine/actionRegistry.ts`.
- **Sub-project 3 (Planned — Knowledge Base & Ecosystem):** Sync/export highlights & notes to Obsidian/Notion/Markdown, optional OPDS and Tauri v2 shell. Reserved hook: `annotations.external_ref_json`.

Read the design specs and deployment guide before major changes:
- [docs/superpowers/specs/2027-01-01-personal-ebook-library-design.md](docs/superpowers/specs/2027-01-01-personal-ebook-library-design.md)
- [docs/superpowers/specs/2027-01-02-local-storage-chunked-upload-cold-tier-design.md](docs/superpowers/specs/2027-01-02-local-storage-chunked-upload-cold-tier-design.md)
- [docs/deployment-and-backup.md](docs/deployment-and-backup.md)

---

## 2. Repository Structure

```text
books/
├── backend/                     # Rust 2024 backend (Axum 0.8 + Tokio + SQLx 0.9 + SQLite)
│   ├── migrations/              # SQLx versioned SQL migrations (embedded via sqlx::migrate!)
│   ├── src/
│   │   ├── api/                 # Axum routers, middleware (CSP/rate-limit/compression), local chunked storage endpoints, rust-embed SPA
│   │   ├── auth/                # Bootstrap, invitations, Argon2id, JWT + rotating refresh sessions
│   │   ├── db/                  # Dual SQLite pools (read/write), PRAGMAs, bump_book_sync_versions
│   │   ├── jobs/                # SQLite job queue, single-concurrency parse worker, daily backup/eviction maintenance, orphan & stale-chunk GC
│   │   ├── library/             # Upload state machine, SHA-256 dedup, cold-book on-demand restore coordinator, shelf CRUD, FTS5 search
│   │   ├── parser/              # Streaming EPUB/PDF parser + <=6000x6000 bomb-protected WebP scaling
│   │   ├── storage/             # async Storage trait (LocalDiskStorage default + R2Storage optional) & ArchiveBackend (RcloneArchive)
│   │   └── sync/                # Monotonic delta push/pull + reading_sessions stats
│   └── tests/                   # Integration & hardening tests (in-memory SQLite + temp LocalDisk + mock ArchiveBackend)
├── web/                         # React 19 + TypeScript + Vite 8 + Tailwind 4 + PWA
│   ├── public/                  # PWA icons (icon.svg, pwa-192/512.png, apple-touch-icon.png)
│   ├── src/
│   │   ├── api/                 # Fetch client with auto refresh + authenticated blob fetch
│   │   ├── engine/              # ReaderEngine interface, foliate-js EPUB, PDF.js Range PDF, search/outline/CFI fallback
│   │   ├── sync/                # Dexie IndexedDB (v2 incl. shelfBooks), OPFS/Cache LRU, singleton SyncEngine, 60s timer
│   │   ├── workers/             # Web Worker 4 MB chunked SHA-256 hashing
│   │   └── features/            # auth, shelf (+ coverCache/BookDetailModal/cold badge), upload (+ chunked upload/batch XHR/pdfCover), reader (+ restoring polling), notes, stats, settings, admin (+ storage/backup card)
│   └── e2e/                     # Playwright E2E regression suite
├── deploy/                      # Dockerfile (with rclone), single-service docker-compose.yml (127.0.0.1:6789), docker-compose.build.yml, .env.example
└── docs/                        # Specs, implementation plans, deployment & backup guide
```

---

## 3. Build, Test & Local Development Commands

> **Toolchain note:** Use `cargo` for Rust and `npm` (not `pnpm`) for `web/`.

```bash
# 1. Frontend unit tests & production build (must build web/dist BEFORE cargo build --release due to rust-embed)
cd web && npm ci && npm test && npm run build

# 2. Backend unit & integration tests (uses in-memory SQLite & temp LocalDisk; no rclone/R2/network needed)
cd backend && cargo test

# 3. Local development (two terminals)
# Terminal A — Rust backend with LocalDisk storage (defaults: BIND_ADDR=0.0.0.0:8080, STORAGE_BACKEND=local, ARCHIVE_BACKEND=none):
cd backend && \
  JWT_SECRET="dev-jwt-secret-at-least-thirty-two-bytes-long" \
  BOOTSTRAP_TOKEN="dev-bootstrap" \
  COOKIE_SECURE="false" \
  STORAGE_BACKEND="local" \
  cargo run

# Terminal B — Vite dev server (proxies /api -> http://127.0.0.1:8080):
cd web && npm run dev
```

Always run `cd web && npm test && npm run build && cd ../backend && cargo test` before committing changes.

---

## 4. Non-Negotiable Architectural & Security Invariants

Do **not** break these invariants when adding features or fixing bugs:

### 4.1 1C 2G VPS Resource Guardrails
- **Tokio runtime (`backend/src/main.rs`):** Keep `worker_threads(2)` and `max_blocking_threads(2)`.
- **CPU-heavy & external transfer work:** Run Argon2id hashing, EPUB/PDF parsing, gzip DB snapshot compression (`flate2`), and cover decoding/resizing inside `tokio::task::spawn_blocking`. Keep the background parse worker strictly single-concurrency (`JobRunner`'s `Semaphore::new(1)`), and keep all `rclone` subprocess calls strictly single-concurrency (`RcloneArchive`'s `Semaphore::new(1)` with explicit timeouts and `--bwlimit`).
- **Streaming I/O & PDF RAM cap:** Never load full large EPUB/PDF files into RAM (`tokio::fs::read` or unbounded `lopdf::Document::load`, capped at `40 MB` in `backend/src/parser/pdf.rs`). Use `ReaderStream` for local downloads and RAII temp file guards (`TempFileGuard` / `TempUploadGuard`) for parsing, cover reads, DB snapshots, cold-book restores, and chunked/direct uploads.
- **No on-VPS Rust compilation:** Keep `deploy/docker-compose.yml` image-only (`ghcr.io/...`) with a single `library` container bound to `127.0.0.1:${HOST_PORT:-6789}:6789` (for host `cloudflared`), and keep `build:` isolated in `deploy/docker-compose.build.yml`. Images are built in GitHub Actions CI.
- **Image & UID alignment:** Keep `deploy/Dockerfile` builder and runtime on matching Debian releases (`debian:trixie-slim`) to avoid glibc mismatches, include `rclone` in the runtime image, and run `library` as `user: "1000:1000"` so `/data/library.db`, `/data/objects`, and `/data/rclone/rclone.conf` (OAuth token refreshes) remain writable by UID 1000.

### 4.2 Database, Sync & Cold-Tier Safety Invariants
- **Dual SQLite pools (`backend/src/db/mod.rs`):** `read` pool (6 read-only connections) and `write` pool (`max_connections(1)`), with `WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`, `cache_size=-16000`, `mmap_size=134217728`. Never store binary file or image BLOBs in SQLite; generate consistent backups only via `VACUUM INTO` (never raw `cp` of WAL files).
- **IDs & timestamps:** Primary keys are UUID v7 strings; timestamps are UTC Unix milliseconds (`i64`).
- **Sync cursor propagation:** Any backend mutation that updates shared `books` or `book_files` state (parse completion/failure, admin metadata edit, cold-tier eviction or restore) **must** call `db::bump_book_sync_versions` inside the write transaction so every owning user's next `GET /api/sync/pull` picks up the update.
- **Idempotency & monotonic cursor:** `POST /api/sync/push` must keep annotations and `reading_sessions` idempotent by UUID v7 (e.g. `INSERT OR IGNORE` before incrementing `user_books.total_read_seconds`), refresh `book_files.last_accessed_at` for active reading progress/sessions, and assign a single monotonic `sync_version` from `sync_counters`.
- **Zero-data-loss cold-tier eviction:**
  - Never evict a book with `backed_up_at IS NULL`.
  - Before setting `storage_tier = 'cold'` and deleting the local file, **always** verify remote backup existence and exact byte size via `archive.stat_file("books/{storage_key}")`, and **always** re-check `last_accessed_at` inside the SQLite write transaction.
  - **Never delete `cover_key`** during cold eviction; covers remain on local disk.
  - **Never use `rclone sync`** for archive uploads (only `copyto` / `moveto` to `trash/YYYY-MM-DD/` on 30-day orphan GC), so evicted cold books are never deleted from Google Drive.
- **Crash recovery & Singleflight restore:** `JobRunner::spawn_background` must call `reset_stale_running()` on boot to resume interrupted jobs and reset any stale `storage_tier = 'restoring'` rows back to `'cold'`. Concurrent cold-book restore requests must deduplicate via `in_flight_restores` / `InFlightRestoreGuard` inside `LibraryService::ensure_local_or_restore` (`backend/src/library/service.rs`, Singleflight per `file_id`) and update `restore_error` on failure so `?poll=1` returns `503 RESTORE_FAILED` rather than looping forever.

### 4.3 Security, Privacy & Compression Invariants
- **Argon2id:** Keep OWASP-compliant 1C2G-safe parameters (`m=19_456 KiB, t=2, p=1`).
- **Refresh sessions:** Refresh tokens are stored hashed (SHA-256) in `sessions`, sent via `HttpOnly; SameSite=Lax` cookie, rotated on every refresh, and immediately revoked on replay detection.
- **Local chunked upload verification:** Local direct/chunked upload tokens must be HMAC-SHA256 verified with expiry, enforce chunk index & size bounds (`UPLOAD_CHUNK_BYTES` clamped to 1–90 MiB to stay under Cloudflare's 100 MB request cap), and verify exact byte size + SHA-256 in `upload-complete` before atomic rename.
- **Multi-account logout hygiene:** Logout (`web/src/App.tsx`) must call `syncEngine.invalidate()`, `await clearUserData()` (including `shelfBooks` and `cachedFiles`), `await clearOfflineCache()`, and `clearCoverUrlCache()` so switching accounts on a shared device never leaks books, notes, covers, offline files, or pending outbox mutations—and never lets an in-flight pull repopulate cleared tables.
- **Private covers & compression:** Covers are served authenticated via `/api/books/{book_id}/cover?v={cover_key}` with `Cache-Control: private, max-age=31536000, immutable`. `compression_predicate()` must exclude `NotForContentType::IMAGES`, `application/epub+zip`, `application/pdf`, and `206 Partial Content`.
- **Headers & CSP (`backend/src/api/middleware.rs`):** Preserve `X-Robots-Tag: noindex, nofollow`, `/robots.txt` (`Disallow: /`), and CSP directives including `worker-src 'self' blob:` and `font-src 'self' blob: data:`. Keep EPUB script stripping active.
- **Cover bomb guard (`backend/src/parser/cover.rs`):** Always validate dimensions (`<= 6000x6000`) via `into_dimensions()` before decoding cover images.

### 4.4 Frontend Reader & Offline-First Invariants
- **Singleton sync & unified device ID:** Always import `syncEngine` from `web/src/sync/instance.ts` and obtain `device_id` via `syncEngine.getOrCreateDeviceId()` (never invent separate `SyncEngine` instances or `localStorage` device IDs).
- **Reactive local views:** Use `useLiveQuery` from `dexie-react-hooks` for Dexie-backed pages (`BookshelfPage`, `NotesPage`) so background sync updates appear immediately.
- **Reader initialization & cold restore:** Both `EpubReaderAdapter` and `PdfReaderAdapter` position directly to `initialAnchor` inside `open(source, initialAnchor)`—do not call `goTo(initialAnchor)` redundantly afterward, and never let PDF open briefly report page 1 (`0%`) for progressed books. `loadBookSource` must check OPFS offline cache first and handle `202 Accepted` cold-restore polling (`?poll=1`) cleanly with `AbortSignal`.
- **PDF.js worker:** Always call `configurePdfWorker()` before `pdfjsLib.getDocument(...)`.
- **Keepalive progress:** `pagehide` progress payloads must always include `device_id` (use `buildKeepaliveProgressPayload`).

---

## 5. Testing & Code Style Expectations

- Write or update a regression test for every bug fix or new behavior:
  - Backend: add integration tests in `backend/tests/` (see `hardening_test.rs` for patterns using `DbPools::connect_in_memory()` and `tempfile::tempdir()`).
  - Frontend: add Vitest unit tests under `web/src/**/__tests__/`.
- Keep error responses uniform: `{ "code": "ERROR_CODE", "message": "..." }` via `AppError`.
- Preserve `book_files.text_indexed_at`, `annotations.external_ref_json`, and `readerActionRegistry` extension hooks cleanly for Sub-projects 2 and 3.
