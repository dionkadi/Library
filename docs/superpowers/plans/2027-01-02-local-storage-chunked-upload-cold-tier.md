# VPS Local Storage, Chunked Upload & Google Drive Cold-Tier Archive Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove Cloudflare R2 from default production deployment (while preserving `R2Storage` code), add local chunked uploads to bypass Cloudflare Tunnel's 100 MB request cap, and implement daily encrypted Google Drive backups via container-managed `rclone` with 14-day verified cold eviction and `202 Accepted` on-demand restore.

**Architecture:** The Rust Axum backend (`STORAGE_BACKEND=local`) handles chunked uploads directly into fixed-offset `.part` files with SHA-256 verification and relative `/api/storage/direct/{token}` URLs. A new `ArchiveBackend` trait (`RcloneArchive` in production, `MockArchive` in tests) lets `JobRunner` run daily incremental uploads + SQLite `VACUUM INTO` gzip snapshots + remote-verified 14-day cold eviction (keeping WebP covers local) + remote trash GC under a single-concurrency `Semaphore(1)`. Opening a cold book triggers singleflight background restoration and returns `202 Accepted` so the PWA reader polls cleanly without hitting Cloudflare's 100 s gateway timeout.

**Tech Stack:** Rust 2024 (Axum 0.8, Tokio, SQLx 0.9, SQLite WAL, `flate2`, `rclone` CLI), React 19 + TypeScript + Vite 8 + Dexie 4 + Vitest, Docker Compose (`debian:trixie-slim`).

**Spec:** [docs/superpowers/specs/2027-01-02-local-storage-chunked-upload-cold-tier-design.md](../specs/2027-01-02-local-storage-chunked-upload-cold-tier-design.md)

## Global Constraints

- **1C 2G VPS limits:** Keep `worker_threads(2)`, `max_blocking_threads(2)`, parse `Semaphore::new(1)`, and `rclone` `Semaphore::new(1)` (acquired per file). Never buffer full EPUB/PDF files in RAM.
- **Keep R2 intact:** Never delete `backend/src/storage/r2.rs` or break `STORAGE_BACKEND=r2`; R2 keeps `upload_mode: "direct"`.
- **Zero data-loss rule:** Never run `rclone sync` over the evicting local directory. Never evict a book unless `backed_up_at IS NOT NULL`, remote `stat_file` matches `size_bytes`, and `last_accessed_at` re-check inside the write transaction still qualifies. Never evict `cover_key`.
- **Remote layout compatibility:** Preserve `{remote}:books/{storage_key}`, `{remote}:books/{cover_key}`, `{remote}:db/library-YYYYMMDD-HHMMSS.db.gz`, and `{remote}:trash/YYYY-MM-DD/{storage_key}`.
- **Sync cursor invariant:** Any `storage_tier` transition (`local -> cold`, `restoring -> local`) must call `db::bump_book_sync_versions` inside the write transaction.
- **Deploy target:** Single `library` container in `deploy/docker-compose.yml` mapped to `127.0.0.1:${HOST_PORT:-6789}:6789` for host `cloudflared`; `user: "1000:1000"`; `rclone.conf` writable at `/data/rclone/rclone.conf`.
- **Toolchain:** Use `cargo` for Rust and `npm` for `web/`. Run `cd backend && cargo test && cd ../web && npm test && npm run build` before completion.

---

## File Map

| File | Responsibility |
|---|---|
| `backend/Cargo.toml` | Add `flate2 = "1"` for streaming gzip compression of SQLite snapshots |
| `backend/migrations/0004_storage_tier_and_archive.sql` | Add `storage_tier`, `backed_up_at`, `cover_backed_up_at`, `last_accessed_at`, `restore_error` to `book_files` + backfill + index |
| `backend/src/error.rs` | Add `AppError::ServiceUnavailable` (`503`, code `RESTORE_FAILED`) |
| `backend/src/config.rs` | Add `upload_chunk_bytes`, optional `public_base_url`, `ArchiveBackendConfig`, `backup_interval_hours`, `cold_evict_after_days` |
| `backend/src/sync/service.rs` | Include `storage_tier` in `SyncUserBookRow`; refresh `book_files.last_accessed_at` on `push()` progress & reading sessions |
| `backend/src/storage/mod.rs` | Extend `Storage` trait for chunked upload & finalization; export `pub mod archive` |
| `backend/src/storage/local.rs` | Relative URL support when `public_base_url` is `None`; chunked put tokens, `.part`/`.part.meta` finalize + SHA-256 verification, stale chunk cleanup |
| `backend/src/storage/r2.rs` | Implement `finalize_upload` via `head` size check (preserve `direct` mode) |
| `backend/src/storage/archive.rs` | New `ArchiveBackend` trait, `RcloneArchive` CLI adapter with `Semaphore(1)`, remote path helpers |
| `backend/src/api/storage.rs` | Support `?chunk_index=<i>&total_chunks=<N>` fixed-offset streaming writes + `.part.meta` atomic update |
| `backend/src/jobs/mod.rs` | Daily maintenance (`run_maintenance`), SQLite `VACUUM INTO` + gzip snapshot, 14-day cold eviction, remote trash GC, `restoring -> cold` boot recovery, pre-parse restore |
| `backend/src/library/service.rs` | Chunked `upload_init`/`upload_complete`, `RestoreCoordinator` singleflight, `202` cold restore flow, throttled `last_accessed_at`, self-healing missing local files, admin status |
| `backend/src/api/library.rs` | `202 Accepted` + `?poll=1` on `/file-url` and `/file`; admin `GET /api/admin/storage/status` and `POST /api/admin/storage/maintenance` |
| `backend/src/main.rs` | Wire `build_archive`, `local_storage`, maintenance config into `JobRunner` and `LibraryService` |
| `backend/tests/storage_test.rs` | Chunked upload, retry, missing chunk, SHA-256 mismatch, relative URL, stale chunk GC tests |
| `backend/tests/cold_tier_test.rs` | New integration test suite for backup, snapshot, 14-day eviction, double-verify guard, singleflight `202` restore, boot recovery, orphan trash, admin endpoints |
| `web/src/sync/db.ts` | Add `storage_tier?: 'local' | 'restoring' | 'cold'` to `LocalUserBook` |
| `web/src/features/upload/uploadWorkflow.ts` | Sequential chunked upload, 2x per-chunk retry, cumulative progress, AbortSignal |
| `web/src/features/reader/bookLoader.ts` | `202 Accepted` `?poll=1` restore loop, `onStatus('restoring')`, `AbortSignal`, `RESTORE_FAILED` error |
| `web/src/features/reader/ReaderPage.tsx` | Pass `onStatus` & `AbortSignal` to `loadBookSource`, display restoring copy & retry button |
| `web/src/features/shelf/BookshelfPage.tsx` | Cloud archive badge on cold books not cached in OPFS |
| `web/src/features/admin/AdminPage.tsx` | "存储与备份" status & manual maintenance trigger card |
| `deploy/Dockerfile`, `deploy/docker-compose.yml`, `deploy/.env.example`, `deploy/litestream.yml` | Add `rclone` to runtime image, single `library` service bound to `127.0.0.1:6789`, remove `cloudflared` & `litestream` |
| `docs/deployment-and-backup.md`, `AGENTS.md` | Document local + Google Drive deployment, host `rclone`/`cloudflared` migration steps, and updated invariants |

---

### Task 1: Database Migration, Error Code, Config Extensions & Sync Activity Tracking

**Files:**
- Modify: `backend/Cargo.toml`
- Create: `backend/migrations/0004_storage_tier_and_archive.sql`
- Modify: `backend/src/error.rs`
- Modify: `backend/src/config.rs`
- Modify: `backend/src/sync/service.rs`
- Test: `backend/tests/db_test.rs`, `backend/tests/sync_test.rs`

**Interfaces:**
- Produces:
  - Migration `0004_storage_tier_and_archive.sql` adding `storage_tier`, `backed_up_at`, `cover_backed_up_at`, `last_accessed_at`, `restore_error` to `book_files`.
  - `AppError::ServiceUnavailable(String)` mapping to `(StatusCode::SERVICE_UNAVAILABLE, "RESTORE_FAILED", m)`.
  - `ArchiveBackendConfig::{None, Rclone { remote, config_path, bwlimit }}` and `Config` fields `upload_chunk_bytes: u64`, `archive: ArchiveBackendConfig`, `backup_interval_hours: u64`, `cold_evict_after_days: u64`; `StorageBackendConfig::Local { root_dir, public_base_url: Option<String>, hmac_secret }`.
  - `SyncUserBookRow.storage_tier: String` and automatic `book_files.last_accessed_at` refresh inside `SyncService::push`.

- [ ] **Step 1: Write failing tests for migration columns and `sync/push` refreshing `last_accessed_at`**

Add a test in `backend/tests/sync_test.rs`:
```rust
#[tokio::test]
async fn sync_push_refreshes_book_file_last_accessed_at_and_pull_returns_storage_tier() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let auth = AuthService::new(
        pools.clone(),
        "jwt-secret-key-with-at-least-32-chars".into(),
        Some("boot".into()),
    );
    let user = auth
        .bootstrap_admin("boot", "reader", "r@e.com", "Password123!")
        .await
        .unwrap();

    // Seed a book_file with old last_accessed_at = 1000
    sqlx::query(
        "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, storage_tier, last_accessed_at, created_at, updated_at)
         VALUES ('f1', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'epub', 100, 'books/aa/a.epub', 'ready', 'local', 1000, 1000, 1000)",
    )
    .execute(&pools.write)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at)
         VALUES ('b1', 'f1', 'Test Book', 'embedded', 1000, 1000)",
    )
    .execute(&pools.write)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at)
         VALUES ('ub1', ?1, 'b1', 1, 1000, 1000)",
    )
    .bind(&user.id)
    .execute(&pools.write)
    .await
    .unwrap();

    let sync = SyncService::new(pools.clone());
    sync.push(
        &user.id,
        SyncPushPayload {
            progress: vec![ProgressMutation {
                book_id: "b1".into(),
                shelf_status: Some("reading".into()),
                progress_anchor_json: r#"{"type":"epub-cfi","cfi":"epubcfi(/6/2)"}"#.into(),
                progress_percent: 0.25,
                device_id: "dev-1".into(),
                last_read_at: 50_000,
            }],
            annotations: vec![],
            shelves: vec![],
            shelf_books: vec![],
            reading_sessions: vec![],
        },
    )
    .await
    .unwrap();

    let last_accessed: i64 =
        sqlx::query_scalar("SELECT last_accessed_at FROM book_files WHERE id = 'f1'")
            .fetch_one(&pools.read)
            .await
            .unwrap();
    assert!(last_accessed > 1000, "expected last_accessed_at to be refreshed");

    let pulled = sync.pull(&user.id, 0).await.unwrap();
    assert_eq!(pulled.user_books.len(), 1);
    assert_eq!(pulled.user_books[0].storage_tier, "local");
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test --test sync_test sync_push_refreshes_book_file_last_accessed_at_and_pull_returns_storage_tier`
Expected: FAIL (missing `storage_tier` field on `SyncUserBookRow` / missing columns in schema).

- [ ] **Step 3: Add `flate2`, migration `0004`, `AppError::ServiceUnavailable`, `Config` fields, and `SyncService` updates**

1. In `backend/Cargo.toml`, add under `[dependencies]`:
```toml
flate2 = "1"
```

2. Create `backend/migrations/0004_storage_tier_and_archive.sql`:
```sql
ALTER TABLE book_files ADD COLUMN storage_tier TEXT NOT NULL DEFAULT 'local'
    CHECK (storage_tier IN ('local', 'restoring', 'cold'));
ALTER TABLE book_files ADD COLUMN backed_up_at INTEGER;
ALTER TABLE book_files ADD COLUMN cover_backed_up_at INTEGER;
ALTER TABLE book_files ADD COLUMN last_accessed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE book_files ADD COLUMN restore_error TEXT;

UPDATE book_files
SET last_accessed_at = COALESCE(
    (
        SELECT MAX(ub.last_read_at)
        FROM books b
        JOIN user_books ub ON ub.book_id = b.id
        WHERE b.file_id = book_files.id AND ub.last_read_at IS NOT NULL
    ),
    updated_at
)
WHERE last_accessed_at = 0;

CREATE INDEX idx_book_files_tier_access
    ON book_files(storage_tier, backed_up_at, last_accessed_at);
```

3. In `backend/src/error.rs`, add variant to `AppError`:
```rust
    #[error("{0}")]
    ServiceUnavailable(String),
```
and map it in `IntoResponse`:
```rust
            Self::ServiceUnavailable(m) => {
                (StatusCode::SERVICE_UNAVAILABLE, "RESTORE_FAILED", m)
            }
```

4. In `backend/src/config.rs`, update `StorageBackendConfig::Local.public_base_url` to `Option<String>` (filter empty strings to `None`), add `ArchiveBackendConfig`:
```rust
#[derive(Debug, Clone)]
pub enum ArchiveBackendConfig {
    None,
    Rclone {
        remote: String,
        config_path: String,
        bwlimit: String,
    },
}
```
and add to `Config`:
```rust
    pub upload_chunk_bytes: u64,
    pub archive: ArchiveBackendConfig,
    pub backup_interval_hours: u64,
    pub cold_evict_after_days: u64,
```
with parsing in `Config::from_env()`:
```rust
        let upload_chunk_bytes = env::var("UPLOAD_CHUNK_BYTES")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(20 * 1024 * 1024)
            .clamp(1024 * 1024, 90 * 1024 * 1024);

        let archive_kind = env::var("ARCHIVE_BACKEND").unwrap_or_else(|_| "none".into());
        let archive = match archive_kind.as_str() {
            "rclone" => ArchiveBackendConfig::Rclone {
                remote: env::var("ARCHIVE_RCLONE_REMOTE")
                    .unwrap_or_else(|_| "gdrive-crypt".into()),
                config_path: env::var("ARCHIVE_RCLONE_CONFIG")
                    .unwrap_or_else(|_| "/data/rclone/rclone.conf".into()),
                bwlimit: env::var("ARCHIVE_BWLIMIT").unwrap_or_else(|_| "10M".into()),
            },
            _ => ArchiveBackendConfig::None,
        };

        let backup_interval_hours = env::var("BACKUP_INTERVAL_HOURS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(24)
            .max(1);

        let cold_evict_after_days = env::var("COLD_EVICT_AFTER_DAYS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(14);
```
and for `StorageBackendConfig::Local`:
```rust
            _ => StorageBackendConfig::Local {
                root_dir: env::var("LOCAL_STORAGE_DIR").unwrap_or_else(|_| "./data/objects".into()),
                public_base_url: env::var("PUBLIC_BASE_URL")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                hmac_secret: env::var("LOCAL_STORAGE_SECRET").unwrap_or_else(|_| jwt_secret.clone()),
            },
```
(Update `backend/src/storage/mod.rs` and `backend/src/storage/local.rs` constructor call sites temporarily or pass `Option<String>` cleanly in Task 1 so `cargo test` compiles cleanly! Specifically, update `LocalDiskStorage::new(root_dir, public_base_url: Option<String>, hmac_secret)` or add `Option<String>` handling and update `build_storage` + existing tests.)

5. In `backend/src/sync/service.rs`:
- Add `pub storage_tier: String` to `SyncUserBookRow` and select `bf.storage_tier` in `pull()`.
- Inside `push()`:
  - After updating `user_books` for each `p in payload.progress`, if `res.rows_affected() > 0`, refresh `book_files.last_accessed_at`:
```rust
            if res.rows_affected() > 0 {
                let touched = now.max(p.last_read_at);
                sqlx::query(
                    "UPDATE book_files
                     SET last_accessed_at = MAX(last_accessed_at, ?1)
                     WHERE id = (SELECT file_id FROM books WHERE id = ?2)",
                )
                .bind(touched)
                .bind(&p.book_id)
                .execute(&mut *tx)
                .await?;
            }
```
  - Similarly inside `reading_sessions` when `res.rows_affected() == 1`, refresh `book_files.last_accessed_at = MAX(last_accessed_at, ?now)`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && cargo test`
Expected: All existing tests + new `sync_test` PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/Cargo.toml backend/Cargo.lock backend/migrations/0004_storage_tier_and_archive.sql backend/src/error.rs backend/src/config.rs backend/src/sync/service.rs backend/src/storage/mod.rs backend/src/storage/local.rs backend/tests/
git commit -m "feat(db,sync): add storage tier migration, archive config, and activity tracking"
```

---

### Task 2: Local Storage Relative Direct URLs & Chunked Upload Protocol

**Files:**
- Modify: `backend/src/storage/mod.rs`
- Modify: `backend/src/storage/local.rs`
- Modify: `backend/src/storage/r2.rs`
- Modify: `backend/src/api/storage.rs`
- Modify: `backend/src/library/service.rs`
- Modify: `backend/src/main.rs` (pass `upload_chunk_bytes` into `build_storage` / `LocalDiskStorage`)
- Test: `backend/tests/storage_test.rs`

**Interfaces:**
- Consumes: `Config.upload_chunk_bytes`, `StorageBackendConfig::Local.public_base_url: Option<String>` (from Task 1).
- Produces:
  - `Storage` trait methods:
    - `fn chunk_size_bytes(&self) -> Option<u64>` (returns `None` on `R2Storage`, `Some(chunk_size)` on `LocalDiskStorage`)
    - `async fn presign_chunked_put(&self, key: &str, upload_id: &str, size_bytes: u64, chunk_size: u64, total_chunks: u32, ttl: Duration) -> Result<PresignedUrl, AppError>`
    - `async fn finalize_upload(&self, key: &str, upload_id: &str, expected_size: u64, expected_sha256: &str) -> Result<(), AppError>`
    - `async fn cleanup_stale_chunks(&self, max_age_ms: i64) -> Result<usize, AppError>`
  - `UploadInitOutput` fields: `upload_mode: String` (`"direct" | "chunked"`), `chunk_size_bytes: Option<u64>`, `total_chunks: Option<u32>`.
  - `PUT /api/storage/direct/{token}?chunk_index=<i>&total_chunks=<N>` fixed-offset streaming chunk handler.

- [ ] **Step 1: Write failing integration tests in `backend/tests/storage_test.rs`**

Add tests covering:
1. `local_storage_returns_relative_urls_when_public_base_url_unset`
2. `local_storage_chunked_upload_retry_finalize_and_sha256_verification` (chunk_size = 4 bytes, 10-byte payload = 3 chunks: 4 + 4 + 2; re-upload chunk 1 idempotently; finalize verifies SHA-256 and atomically renames to final key)
3. `local_storage_chunked_upload_rejects_missing_chunk_oversized_chunk_and_bad_sha256`
4. `local_storage_cleans_up_stale_part_files`

```rust
#[tokio::test]
async fn local_storage_returns_relative_urls_when_public_base_url_unset() {
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        None,
        "super-secret-hmac-key-at-least-32-bytes".into(),
    ));
    let put = local
        .presign_put("books/ab/test.epub", "application/epub+zip", 10, Duration::from_secs(60))
        .await
        .unwrap();
    let get = local
        .presign_get("books/ab/test.epub", Duration::from_secs(60), None)
        .await
        .unwrap();
    assert!(put.url.starts_with("/api/storage/direct/"));
    assert!(get.url.starts_with("/api/storage/direct/"));
}

#[tokio::test]
async fn local_storage_chunked_upload_retry_finalize_and_sha256_verification() {
    use sha2::{Digest, Sha256};

    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(
        LocalDiskStorage::new(
            dir.path().to_path_buf(),
            None,
            "super-secret-hmac-key-at-least-32-bytes".into(),
        )
        .with_chunk_size(4),
    );
    let app = local_storage_router(local.clone());

    let data = b"0123456789";
    let sha = hex::encode(Sha256::digest(data));
    let signed = local
        .presign_chunked_put("books/ab/chunked.epub", "up-1", 10, 4, 3, Duration::from_secs(3600))
        .await
        .unwrap();

    // Upload chunks 0, 1, retry chunk 1 with corrupt then correct bytes, then chunk 2
    for (idx, slice) in [(0, &data[0..4]), (1, b"XXXX" as &[u8]), (1, &data[4..8]), (2, &data[8..10])] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri(format!("{}?chunk_index={idx}&total_chunks=3", signed.url))
                    .body(Body::from(slice.to_vec()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    // Wrong SHA-256 must fail
    let bad = local
        .finalize_upload("books/ab/chunked.epub", "up-1", 10, &"0".repeat(64))
        .await;
    assert!(bad.is_err());

    // Re-upload all chunks and finalize with valid SHA-256
    for (idx, slice) in [(0, &data[0..4]), (1, &data[4..8]), (2, &data[8..10])] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri(format!("{}?chunk_index={idx}&total_chunks=3", signed.url))
                    .body(Body::from(slice.to_vec()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    local
        .finalize_upload("books/ab/chunked.epub", "up-1", 10, &sha)
        .await
        .unwrap();
    let meta = local.head("books/ab/chunked.epub").await.unwrap().unwrap();
    assert_eq!(meta.size_bytes, 10);
    let saved = tokio::fs::read(local.object_path("books/ab/chunked.epub").unwrap())
        .await
        .unwrap();
    assert_eq!(&saved[..], data);
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test --test storage_test`
Expected: FAIL (missing `presign_chunked_put`, `finalize_upload`, `chunk_size` constructor arg).

- [ ] **Step 3: Implement chunked upload across `storage/mod.rs`, `storage/local.rs`, `storage/r2.rs`, `api/storage.rs`, and `library/service.rs`**

Key implementation details:
1. `backend/src/storage/mod.rs`:
   - Add methods with sensible defaults on `Storage`:
     - `fn chunk_size_bytes(&self) -> Option<u64> { None }`
     - `async fn presign_chunked_put(&self, key: &str, _upload_id: &str, size_bytes: u64, _chunk_size: u64, _total_chunks: u32, ttl: Duration) -> Result<PresignedUrl, AppError>` (default delegates to `presign_put`)
     - `async fn finalize_upload(&self, key: &str, _upload_id: &str, expected_size: u64, _expected_sha256: &str) -> Result<(), AppError>` (default checks `head(key)` matches `expected_size`)
     - `async fn cleanup_stale_chunks(&self, _max_age_ms: i64) -> Result<usize, AppError> { Ok(0) }`
   - Pass `upload_chunk_bytes` into `build_storage(cfg: &StorageBackendConfig, upload_chunk_bytes: u64)`.
2. `backend/src/storage/local.rs`:
   - Store `public_base_url: Option<String>` and `chunk_size_bytes: u64` (default `20 * 1024 * 1024` in `LocalDiskStorage::new`, overridable via `pub fn with_chunk_size(mut self, chunk_size_bytes: u64) -> Self`).
   - Helper `fn direct_url(&self, token: &str) -> String`:
     ```rust
     match &self.public_base_url {
         Some(base) if !base.is_empty() => format!("{base}/api/storage/direct/{token}"),
         _ => format!("/api/storage/direct/{token}"),
     }
     ```
   - Extend `LocalTokenClaims`:
     ```rust
     #[derive(Debug, Clone, Serialize, Deserialize)]
     pub struct LocalTokenClaims {
         pub op: String, // "put" | "get"
         pub key: String,
         pub max_bytes: Option<u64>,
         pub exp_ms: i64,
         #[serde(default)]
         pub upload_id: Option<String>,
         #[serde(default)]
         pub chunk_size: Option<u64>,
         #[serde(default)]
         pub total_chunks: Option<u32>,
     }
     ```
   - Add `pub struct ChunkMeta { pub size_bytes: u64, pub chunk_size: u64, pub total_chunks: u32, pub completed: Vec<u32> }` and helper methods `part_path(&self, key, upload_id)` -> `{object_path}.{upload_id}.part` and `meta_path(&self, key, upload_id)` -> `{object_path}.{upload_id}.part.meta`.
   - Implement `finalize_upload`:
     - If `meta_path` does not exist, fall back to verifying `head(key)` matches `expected_size` (direct upload case).
     - If `meta_path` exists: parse `ChunkMeta`, verify `meta.size_bytes == expected_size`, verify every `i in 0..meta.total_chunks` is present in `meta.completed`, verify `.part` file length == `expected_size`, run streaming SHA-256 in `tokio::task::spawn_blocking` (64 KB buffer) and compare lowercase hex against `expected_sha256` (on mismatch delete `.part` and `.part.meta` and return `AppError::BadRequest("uploaded file checksum mismatch".into())`), then `tokio::fs::rename(&part_path, &final_path)` and remove `meta_path`.
   - Implement `cleanup_stale_chunks(max_age_ms)`: recursively walk `self.root_dir` in `spawn_blocking`, remove any `*.part` or `*.part.meta` files whose `modified` time is older than `max_age_ms`.
3. `backend/src/api/storage.rs`:
   - Add `#[derive(Deserialize)] struct PutQuery { chunk_index: Option<u32>, total_chunks: Option<u32> }`.
   - In `handle_put(State(local), Path(token), Query(query), body)`:
     - If `query.chunk_index.is_some()` or `claims.upload_id.is_some()`:
       - Validate `chunk_index`, `total_chunks`, `upload_id`, `chunk_size`, `max_bytes`.
       - Compute `expected_len` (`chunk_size` for non-final chunks, `max_bytes - offset` for final chunk).
       - If existing `.part.meta` has mismatched `size_bytes`/`chunk_size`/`total_chunks`, remove `.part` and `.part.meta`.
       - Open `.part` with `OpenOptions::new().create(true).write(true)`, seek to `offset`, stream body checking `written <= expected_len` (exceeding -> `413 PayloadTooLarge`), verify `written == expected_len` (short -> `400 BadRequest`), flush, then atomically write updated `.part.meta` (write `.meta.tmp` + rename).
     - Else: preserve existing single-PUT `.uploading` + `TempUploadGuard` + atomic rename flow.
4. `backend/src/library/service.rs`:
   - Add `pub upload_mode: String`, `pub chunk_size_bytes: Option<u64>`, `pub total_chunks: Option<u32>` to `UploadInitOutput`.
   - In `upload_init`: if `self.storage.chunk_size_bytes()` is `Some(cs)` and `input.size_bytes > cs`:
     - Compute `total_chunks = input.size_bytes.div_ceil(cs) as u32`, call `presign_chunked_put(&storage_key, &file_id, input.size_bytes, cs, total_chunks, Duration::from_secs(3600))`, return `upload_mode: "chunked"`.
     - Else return `upload_mode: "direct"` via `presign_put` (covers both small local files and all R2 files).
   - In `upload_complete`: fetch `sha256` alongside `storage_key, size_bytes, cover_key, uploaded_by`, call `self.storage.finalize_upload(&storage_key, file_id, expected_size as u64, &sha256).await?`, and set `last_accessed_at = ?1` when transitioning `book_files` to `parse_status = 'pending'`.

- [ ] **Step 4: Run tests to verify all pass**

Run: `cd backend && cargo test`
Expected: PASS (all storage, library, hardening, sync, auth, parser tests green).

- [ ] **Step 5: Commit**

```bash
git add backend/src/storage/ backend/src/api/storage.rs backend/src/library/service.rs backend/src/main.rs backend/tests/
git commit -m "feat(storage): add local chunked upload with SHA-256 verification and relative direct URLs"
```

---

### Task 3: `ArchiveBackend` Trait & `RcloneArchive` Implementation

**Files:**
- Create: `backend/src/storage/archive.rs`
- Modify: `backend/src/storage/mod.rs`

**Interfaces:**
- Consumes: `ArchiveBackendConfig` (from Task 1), `validate_key` (from `storage/mod.rs`).
- Produces:
  - `#[async_trait] pub trait ArchiveBackend: Send + Sync` (`upload_file`, `download_file`, `stat_file`, `move_to_trash`, `prune_older_than`)
  - `pub struct RcloneArchive` with `Semaphore(1)` concurrency guard
  - `pub fn build_archive(cfg: &ArchiveBackendConfig) -> Option<Arc<dyn ArchiveBackend>>`
  - Path builders: `remote_book_path(storage_key)`, `remote_db_path(filename)`, `remote_trash_path(date_str, storage_key)`.

- [ ] **Step 1: Write unit tests for remote path helpers, `lsjson --stat` parser, and exit code mapping**

Create `backend/src/storage/archive.rs` with unit tests first (or write failing test module):
```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_paths_match_existing_gdrive_crypt_layout() {
        assert_eq!(
            remote_book_path("books/ab/abcdef.epub").unwrap(),
            "books/books/ab/abcdef.epub"
        );
        assert_eq!(
            remote_book_path("covers/f1/thumb.webp").unwrap(),
            "books/covers/f1/thumb.webp"
        );
        assert_eq!(
            remote_db_path("library-20270102-033000.db.gz").unwrap(),
            "db/library-20270102-033000.db.gz"
        );
        assert_eq!(
            remote_trash_path("2027-01-02", "books/ab/abcdef.epub").unwrap(),
            "trash/2027-01-02/books/ab/abcdef.epub"
        );
        assert!(remote_book_path("../escape").is_err());
    }

    #[test]
    fn parses_rclone_lsjson_stat_size() {
        let json = br#"{"Path":"a.epub","Name":"a.epub","Size":123456,"IsDir":false}"#;
        assert_eq!(parse_lsjson_stat_size(json).unwrap(), Some(123456));
        let dir_json = br#"{"Path":"books","Name":"books","Size":-1,"IsDir":true}"#;
        assert_eq!(parse_lsjson_stat_size(dir_json).unwrap(), None);
        assert!(is_rclone_not_found_exit(Some(3)));
        assert!(is_rclone_not_found_exit(Some(4)));
        assert!(!is_rclone_not_found_exit(Some(1)));
    }
}
```

- [ ] **Step 2: Run unit test to verify compilation & implementation**

Implement `ArchiveBackend`, `RcloneArchive`, `build_archive`, `remote_book_path`, `remote_db_path`, `remote_trash_path`, `parse_lsjson_stat_size`, and `is_rclone_not_found_exit` in `backend/src/storage/archive.rs`, and export `pub mod archive;` in `backend/src/storage/mod.rs`.

Key details of `RcloneArchive`:
- Holds `remote: String`, `config_path: String`, `bwlimit: String`, `semaphore: Arc<Semaphore>` (`Semaphore::new(1)`).
- Helper `async fn run_rclone(&self, args: &[&str], timeout: Duration) -> Result<std::process::Output, AppError>`:
  - Acquires `self.semaphore.acquire().await`.
  - Runs `tokio::process::Command::new("rclone")` with `--config`, `&self.config_path`, `--retries`, `"3"`, `--low-level-retries`, `"5"` plus `args`, wrapped in `tokio::time::timeout(timeout, cmd.output())`.
  - Always logs stderr on non-zero exit (except expected `3 | 4` not-found codes in `stat_file` / `move_to_trash`).
- `upload_file`: `copyto <local> <remote>:<path> --bwlimit <bwlimit> --transfers 1` (timeout 30 min).
- `download_file`: `copyto <remote>:<path> <dest> --bwlimit <bwlimit> --transfers 1` (timeout 30 min).
- `stat_file`: `lsjson --stat <remote>:<path>` (timeout 60s); exit code `3 | 4` -> `Ok(None)`; success -> `parse_lsjson_stat_size(&output.stdout)`.
- `move_to_trash`: `moveto <remote>:<src> <remote>:<dst>` (timeout 60s); exit code `3 | 4` -> `Ok(())`.
- `prune_older_than`: `delete <remote>:<dir> --min-age {days}d` then `rmdirs <remote>:<dir> --leave-root` (timeout 120s); exit code `3 | 4` -> `Ok(())`.

Run: `cd backend && cargo test storage::archive`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add backend/src/storage/archive.rs backend/src/storage/mod.rs
git commit -m "feat(storage): add ArchiveBackend trait and RcloneArchive adapter"
```

---

### Task 4: Daily Maintenance Pipeline (Backup, SQLite Snapshot, 14-Day Cold Eviction & Remote Trash GC)

**Files:**
- Modify: `backend/src/jobs/mod.rs`
- Create: `backend/tests/cold_tier_test.rs`

**Interfaces:**
- Consumes: `ArchiveBackend` (Task 3), `LocalDiskStorage` + `cleanup_stale_chunks` (Task 2), `book_files` migration columns (Task 1).
- Produces:
  - `MaintenanceReport { books_backed_up, covers_backed_up, db_snapshot_uploaded, books_evicted, orphans_cleaned, stale_chunks_cleaned }`
  - `MaintenanceStateSnapshot { running, last_run_at, last_report, last_error }`
  - `JobRunner::with_archive(...)` (keep `JobRunner::new(pools, storage)` working for existing tests!)
  - `JobRunner::run_maintenance(&self) -> Result<MaintenanceReport, AppError>`
  - `JobRunner::trigger_maintenance_async(self: Arc<Self>) -> Result<(), AppError>` (`409 Conflict` if already running)
  - `JobRunner::maintenance_snapshot(&self) -> MaintenanceStateSnapshot`
  - `JobRunner::restore_book_file(&self, file_id: &str) -> Result<(), AppError>` (shared helper also used by pre-parse restore and Task 5 on-demand restore!)

- [ ] **Step 1: Write failing integration tests in `backend/tests/cold_tier_test.rs`**

Implement an in-memory `MockArchive` (storing `Mutex<HashMap<String, Vec<u8>>>`, plus optional fault injection / stat-override hooks and download counter) and write tests for:
1. `maintenance_backs_up_books_covers_and_gzip_sqlite_snapshot`
2. `maintenance_evicts_idle_backed_up_books_keeping_covers_and_bumping_sync_version`
3. `maintenance_never_evicts_unbacked_or_remote_mismatched_books` (simulates remote file missing -> local file preserved, `backed_up_at` cleared to `NULL`!)
4. `reset_stale_running_recovers_stuck_restoring_books_to_cold`
5. `orphan_gc_moves_remote_files_to_trash`

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test --test cold_tier_test`
Expected: FAIL (missing `with_archive`, `run_maintenance`, `MaintenanceReport`).

- [ ] **Step 3: Implement `JobRunner` maintenance, SQLite `VACUUM INTO` gzip snapshot, cold eviction, remote trash GC, and boot recovery in `backend/src/jobs/mod.rs`**

Key implementation details:
1. **SQLite snapshot**:
   - Create `tmp_db = std::env::temp_dir().join(format!("library-snap-{}.db", new_id()))` and `tmp_gz = tmp_db.with_extension("db.gz")` (both wrapped in `TempFileGuard`).
   - Execute `sqlx::query("VACUUM INTO ?1").bind(tmp_db.to_string_lossy().as_ref()).execute(&self.pools.write).await?`.
   - In `tokio::task::spawn_blocking`: stream-compress `tmp_db` to `tmp_gz` via `flate2::write::GzEncoder::new(out_file, Compression::default())` + `std::io::copy`.
   - Upload `tmp_gz` to `remote_db_path(&format!("library-{ts}.db.gz"))` (UTC timestamp `YYYYMMDD-HHMMSS` via `time::OffsetDateTime::now_utc()`), then `archive.prune_older_than("db", 30).await?`.
2. **Book & cover incremental backup** (only when `self.local_storage.is_some()` and `self.archive.is_some()`):
   - Query `book_files WHERE parse_status = 'ready' AND storage_tier = 'local' AND backed_up_at IS NULL`.
   - For each `(id, storage_key, size_bytes)`: upload `local.object_path(&storage_key)` to `remote_book_path(&storage_key)`, call `archive.stat_file(&remote)` and check `== Some(size_bytes as u64)`, update `backed_up_at = now`.
   - Query `book_files WHERE cover_key IS NOT NULL AND cover_backed_up_at IS NULL`.
   - For each `(id, cover_key)`: if local cover file exists, upload to `remote_book_path(&cover_key)`, verify `stat_file` matches local length, update `cover_backed_up_at = now`.
3. **14-day cold eviction** (only when `local_storage.is_some()`, `archive.is_some()`, and `cold_evict_after_days > 0`):
   - `cutoff = now - (cold_evict_after_days as i64 * 86_400_000)`.
   - Query `book_files WHERE parse_status = 'ready' AND storage_tier = 'local' AND backed_up_at IS NOT NULL AND last_accessed_at <= ?1`.
   - For each `(file_id, storage_key, size_bytes)`:
     - Verify `archive.stat_file(&remote_book_path(&storage_key)).await? == Some(size_bytes as u64)`.
     - If mismatch or `None`: `UPDATE book_files SET backed_up_at = NULL, updated_at = ?1 WHERE id = ?2` and `continue` (NEVER delete local!).
     - Start write tx:
       `UPDATE book_files SET storage_tier = 'cold', updated_at = ?1 WHERE id = ?2 AND storage_tier = 'local' AND backed_up_at IS NOT NULL AND last_accessed_at <= ?3`
       If `rows_affected() == 1`: find `book_id` for `file_id`, call `bump_book_sync_versions(&mut tx, &book_id, now).await?`, commit tx, then `self.storage.delete(&storage_key).await?`.
4. **Orphan GC & remote trash**:
   - In `run_gc`: for each cleaned orphan `(id, storage_key, cover_key)`, delete local files and if `archive` is set, call `archive.move_to_trash(&remote_book_path(&storage_key), &remote_trash_path(&date, &storage_key))` (and same for `cover_key`), then `archive.prune_older_than("trash", 60)`.
   - Also call `self.storage.cleanup_stale_chunks(stale_uploading_ms)`.
5. **Boot recovery (`reset_stale_running`)**:
   - In addition to resetting `jobs.status = 'running' -> 'queued'`, execute:
     `UPDATE book_files SET storage_tier = 'cold', updated_at = ?1 WHERE storage_tier = 'restoring'`
6. **Pre-parse restore (`execute_parse_job`)**:
   - Read `storage_tier` alongside `format, storage_key, cover_key`; if `storage_tier == "cold"`, call `self.restore_book_file(&payload.file_id).await?` before `download_to_file`.
7. **Background scheduler (`spawn_background`)**:
   - Replace the old standalone GC loop with a single periodic loop every `backup_interval_hours` (skipping immediate tick 0 on boot so server starts fast, OR running GC/maintenance on schedule) that runs `run_maintenance()` when archive is configured, or `run_gc(24h, 30d)` when archive is `None`.

- [ ] **Step 4: Run tests to verify all pass**

Run: `cd backend && cargo test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/jobs/mod.rs backend/tests/cold_tier_test.rs
git commit -m "feat(jobs): add daily Google Drive backup, SQLite snapshot, cold eviction, and remote trash GC"
```

---

### Task 5: On-Demand Cold Restore (`202 Accepted` + Singleflight) & Admin Storage API

**Files:**
- Modify: `backend/src/library/service.rs`
- Modify: `backend/src/api/library.rs`
- Modify: `backend/src/main.rs`
- Test: `backend/tests/cold_tier_test.rs`

**Interfaces:**
- Consumes: `JobRunner::restore_book_file`, `JobRunner::trigger_maintenance_async`, `JobRunner::maintenance_snapshot` (Task 4), `AppError::ServiceUnavailable` (Task 1).
- Produces:
  - `FileUrlOutcome::{Ready(PresignedUrl), Restoring { retry_after_ms: u64 }}`
  - `StreamOutcome::{Ready(&'static str, StreamedObject), Restoring { retry_after_ms: u64 }}`
  - `GET /api/books/{book_id}/file-url[?poll=1]` -> `200 OK` or `202 Accepted { status: "restoring", retry_after_ms: 2000 }` or `503 RESTORE_FAILED`
  - `GET /api/books/{book_id}/file[?poll=1]` -> `200/206` stream or `202 Accepted` (`Retry-After: 2`) or `503 RESTORE_FAILED`
  - `GET /api/admin/storage/status` -> `200 OK` (`StorageStatusResponse`)
  - `POST /api/admin/storage/maintenance` -> `202 Accepted` or `409 Conflict`

- [ ] **Step 1: Write failing HTTP-level tests in `backend/tests/cold_tier_test.rs`**

Add integration tests using `library_router` + `tower::ServiceExt::oneshot`:
1. `cold_book_file_url_returns_202_singleflight_restores_and_poll_returns_200` (fires 2 concurrent requests to `/api/books/{id}/file-url`, asserts both get `202`, `MockArchive` download called **only once**, then `?poll=1` returns `200` with valid URL and DB `storage_tier == 'local'`).
2. `cold_book_restore_failure_returns_503_on_poll_and_allows_manual_retry` (first attempt fails in `MockArchive` -> `?poll=1` returns `503` with `code == "RESTORE_FAILED"` without spawning another download -> fresh non-poll request retries and succeeds).
3. `missing_local_file_with_backup_self_heals_via_restore` (`storage_tier == 'local'` in DB, file deleted from disk, `backed_up_at IS NOT NULL` -> triggers `202` restore and recovers).
4. `admin_storage_status_and_maintenance_endpoints_enforce_admin_role` (member gets `403`, admin gets `200` status and `202` maintenance trigger).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test --test cold_tier_test`
Expected: FAIL.

- [ ] **Step 3: Implement `RestoreCoordinator`, `LibraryService` restore/status methods, `api/library.rs` routes, and `main.rs` wiring**

Key details:
1. In `backend/src/library/service.rs`:
   - Add `in_flight_restores: Arc<Mutex<HashSet<String>>>` and `storage_backend_name: String` / `archive_backend_name: String` / `cold_evict_after_days: u64` (keep `LibraryService::new(...)` backwards compatible, add builder `.with_storage_info(...)` if needed).
   - `ensure_local_or_restore(file_id, storage_key, storage_tier, backed_up_at, restore_error, poll)`:
     - Check self-healing: if `storage_tier == "local"` and `self.storage.head(&storage_key).await?.is_none()`:
       - If `backed_up_at.is_some()` and `self.jobs.has_archive()`, treat as `"cold"`; else return `AppError::NotFound("book file not found in storage".into())`.
     - If `effective_tier == "local"`: return `Ok(true)` (ready).
     - If `!self.jobs.has_archive()`: return `Err(AppError::ServiceUnavailable("云端归档未配置，无法取回已归档文件".into()))`.
     - If `poll && effective_tier == "cold" && restore_error.is_some()`: return `Err(AppError::ServiceUnavailable(restore_error.unwrap()))`.
     - Singleflight check: insert `file_id` into `in_flight_restores`:
       - If newly inserted: set `storage_tier = 'restoring', restore_error = NULL` in DB, spawn tokio task that calls `jobs.restore_book_file(&file_id)` and ALWAYS removes `file_id` from `in_flight_restores` via a drop guard when done.
     - Return `Ok(false)` (restoring -> caller emits `202 Accepted`).
   - On hot access (`get_file_url` / `stream_book_file` returning ready): if `now - last_accessed_at > 3_600_000`, update `book_files.last_accessed_at = now`.
   - `get_storage_status()`: aggregate `local_book_count`, `cold_book_count`, `restoring_book_count`, `unbacked_book_count`, `local_bytes` (SUM of `size_bytes` where `storage_tier = 'local'`) from SQLite + `self.jobs.maintenance_snapshot()`.
2. In `backend/src/api/library.rs`:
   - Add `#[derive(Deserialize)] struct FileAccessQuery { poll: Option<u8> }`.
   - Update `handle_file_url` and `handle_stream_file` to return `Response` (`200`/`206` or `202 Accepted` with JSON `{ "status": "restoring", "retry_after_ms": 2000 }`).
   - Add routes:
     - `.route("/api/admin/storage/status", get(handle_admin_storage_status))`
     - `.route("/api/admin/storage/maintenance", post(handle_admin_storage_maintenance))`
3. In `backend/src/main.rs`:
   - Build `storage_bundle = build_storage(&cfg.storage, cfg.upload_chunk_bytes)?`.
   - Build `archive = build_archive(&cfg.archive)`.
   - Construct `JobRunner::with_archive(pools.clone(), storage_bundle.storage.clone(), storage_bundle.local.clone(), archive, cfg.backup_interval_hours, cfg.cold_evict_after_days)`.

- [ ] **Step 4: Run full backend test suite**

Run: `cd backend && cargo test`
Expected: PASS (every test green).

- [ ] **Step 5: Commit**

```bash
git add backend/src/library/service.rs backend/src/api/library.rs backend/src/main.rs backend/tests/
git commit -m "feat(api): add singleflight 202 cold book restore and admin storage endpoints"
```

---

### Task 6: Frontend Chunked Upload with Per-Chunk Retry & Cumulative Progress

**Files:**
- Modify: `web/src/features/upload/uploadWorkflow.ts`
- Test: `web/src/features/upload/__tests__/uploadFlow.test.ts`

**Interfaces:**
- Consumes: `POST /api/books/upload-init` returning `upload_mode?: 'direct' | 'chunked'`, `chunk_size_bytes?: number | null`, `total_chunks?: number | null`, `book_upload?: { url: string }` (Task 2).
- Produces: Transparent chunked upload inside `executeUploadWorkflow` (no changes needed to `UploadModal.tsx` public API).

- [ ] **Step 1: Write failing tests in `web/src/features/upload/__tests__/uploadFlow.test.ts`**

Add tests for:
1. `chunks files sequentially when upload_mode is chunked and reports cumulative progress`
2. `retries a failed chunk up to 2 times before succeeding`
3. `stops chunked upload immediately when AbortSignal fires`

```ts
  it('uploads chunks sequentially with cumulative progress when upload_mode is chunked', async () => {
    const fileBytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const file = new File([fileBytes], 'big.pdf', { type: 'application/pdf' });
    const calls: Array<{ url: string; size: number }> = [];
    const progressLog: Array<[number, number]> = [];

    const initFn = vi.fn().mockResolvedValue({
      deduplicated: false,
      file_id: 'f-chunk',
      upload_mode: 'chunked',
      chunk_size_bytes: 4,
      total_chunks: 3,
      book_upload: { url: '/api/storage/direct/tok123' },
    });
    const putFn = vi.fn(async (url: string, blob: Blob, opts?: { onProgress?: (l: number, t: number) => void }) => {
      calls.push({ url, size: blob.size });
      opts?.onProgress?.(blob.size, blob.size);
    });
    const completeFn = vi.fn().mockResolvedValue({ book_id: 'b-chunk' });

    const res = await executeUploadWorkflow(
      file,
      {
        hashFile: async () => 'c'.repeat(64),
        renderPdfCover: async () => null,
        uploadInit: initFn,
        putToUrl: putFn,
        uploadComplete: completeFn,
      },
      {
        onProgress: (l, t) => progressLog.push([l, t]),
      },
    );

    expect(res).toEqual({ bookId: 'b-chunk', deduplicated: false });
    expect(calls).toEqual([
      { url: '/api/storage/direct/tok123?chunk_index=0&total_chunks=3', size: 4 },
      { url: '/api/storage/direct/tok123?chunk_index=1&total_chunks=3', size: 4 },
      { url: '/api/storage/direct/tok123?chunk_index=2&total_chunks=3', size: 2 },
    ]);
    expect(progressLog).toEqual([
      [4, 10],
      [8, 10],
      [10, 10],
    ]);
  });

  it('retries transient chunk upload errors up to 2 times', async () => {
    const file = new File([new Uint8Array(10)], 'retry.epub', { type: 'application/epub+zip' });
    let chunk1Attempts = 0;
    const putFn = vi.fn(async (url: string) => {
      if (url.includes('chunk_index=1')) {
        chunk1Attempts += 1;
        if (chunk1Attempts < 3) throw new Error('上传失败：网络错误');
      }
    });

    await executeUploadWorkflow(
      file,
      {
        hashFile: async () => 'd'.repeat(64),
        renderPdfCover: async () => null,
        uploadInit: vi.fn().mockResolvedValue({
          deduplicated: false,
          file_id: 'f-retry',
          upload_mode: 'chunked',
          chunk_size_bytes: 4,
          total_chunks: 3,
          book_upload: { url: '/api/storage/direct/tok' },
        }),
        putToUrl: putFn,
        uploadComplete: vi.fn().mockResolvedValue({ book_id: 'b-retry' }),
      },
      { chunkRetryDelayMs: 0 },
    );

    expect(chunk1Attempts).toBe(3);
  });
```

- [ ] **Step 2: Run Vitest to verify it fails**

Run: `cd web && npx vitest run src/features/upload/__tests__/uploadFlow.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement chunked upload & per-chunk retry in `web/src/features/upload/uploadWorkflow.ts`**

- Extend `UploadDeps.uploadInit` return type with optional `upload_mode?: 'direct' | 'chunked'`, `chunk_size_bytes?: number | null`, `total_chunks?: number | null`.
- Add optional `chunkRetryDelayMs?: number` to `UploadHooks` (default `1000`, `0` in unit tests).
- Add helper `appendChunkQuery(baseUrl: string, chunkIndex: number, totalChunks: number): string` (handles `?` vs `&`).
- When `init.upload_mode === 'chunked'` and `init.chunk_size_bytes && init.total_chunks`:
  - Loop `i = 0 .. totalChunks - 1`:
    - Slice `file.slice(offset, Math.min(file.size, offset + chunkSize))`.
    - Retry up to 2 times on non-Abort errors (skipping retry if error status is 4xx client error like `400`/`401`/`403`/`413`, retrying on network error / timeout / 5xx).
    - Forward progress as `hooks.onProgress?.(Math.min(file.size, offset + chunkLoaded), file.size)`.
- Keep `direct` branch completely unchanged.

- [ ] **Step 4: Run Vitest to verify it passes**

Run: `cd web && npx vitest run src/features/upload/__tests__/uploadFlow.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/features/upload/uploadWorkflow.ts web/src/features/upload/__tests__/uploadFlow.test.ts
git commit -m "feat(web): support sequential chunked uploads with retry and cumulative progress"
```

---

### Task 7: Frontend Cold-Tier UX (`202` Restore Polling, Shelf Cloud Badge & Admin Storage Panel)

**Files:**
- Modify: `web/src/sync/db.ts`
- Modify: `web/src/features/reader/bookLoader.ts`
- Modify: `web/src/features/reader/ReaderPage.tsx`
- Modify: `web/src/features/shelf/BookshelfPage.tsx`
- Modify: `web/src/features/admin/AdminPage.tsx`
- Test: `web/src/features/reader/__tests__/book_loader.test.ts`

**Interfaces:**
- Consumes:
  - `GET /api/books/{id}/file-url[?poll=1]` returning `200 { url }` or `202 { status: 'restoring', retry_after_ms }` or `503 { code: 'RESTORE_FAILED', message }` (Task 5).
  - `GET /api/admin/storage/status` and `POST /api/admin/storage/maintenance` (Task 5).
  - `SyncUserBookRow.storage_tier` (Task 1).
- Produces:
  - `loadBookSource(bookId, format, deps, options?: { onStatus?: (status: 'loading' | 'restoring') => void; signal?: AbortSignal })`
  - Cold-book cloud badge on `BookCover` and storage panel on `AdminPage`.

- [ ] **Step 1: Write failing tests in `web/src/features/reader/__tests__/book_loader.test.ts`**

Add tests for:
1. `polls /file-url?poll=1 on 202 Accepted and reports restoring status until 200 OK`
2. `surfaces RESTORE_FAILED error immediately when poll returns 503`
3. `stops restore polling when AbortSignal aborts`

```ts
  it('polls with ?poll=1 on 202 restoring response and reports restoring status until ready', async () => {
    const statuses: string[] = [];
    const epubBlob = new Blob(['restored-epub'], { type: 'application/epub+zip' });
    const requestSignedUrl = vi
      .fn()
      .mockResolvedValueOnce({ status: 'restoring' as const, retryAfterMs: 1 })
      .mockResolvedValueOnce({ status: 'restoring' as const, retryAfterMs: 1 })
      .mockResolvedValueOnce({ status: 'ready' as const, url: '/api/storage/direct/tok' });

    const source = await loadBookSource(
      'book-cold',
      'epub',
      {
        getCached: vi.fn().mockResolvedValue(null),
        putCached: vi.fn().mockResolvedValue(undefined),
        requestSignedUrl,
        fetchDirect: vi.fn().mockResolvedValue(new Response(epubBlob, { status: 200 })),
        fetchProxyBlob: vi.fn(),
        sleep: async () => {},
      },
      { onStatus: (s) => statuses.push(s) },
    );

    expect(requestSignedUrl).toHaveBeenNthCalledWith(1, 'book-cold', false);
    expect(requestSignedUrl).toHaveBeenNthCalledWith(2, 'book-cold', true);
    expect(requestSignedUrl).toHaveBeenNthCalledWith(3, 'book-cold', true);
    expect(statuses).toContain('restoring');
    expect(source).toBeInstanceOf(File);
  });

  it('aborts restore polling promptly when signal is aborted', async () => {
    const controller = new AbortController();
    const requestSignedUrl = vi.fn().mockImplementation(async () => {
      controller.abort();
      return { status: 'restoring' as const, retryAfterMs: 5000 };
    });

    await expect(
      loadBookSource(
        'book-abort',
        'epub',
        {
          getCached: vi.fn().mockResolvedValue(null),
          putCached: vi.fn(),
          requestSignedUrl,
          fetchDirect: vi.fn(),
          fetchProxyBlob: vi.fn(),
        },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
```

- [ ] **Step 2: Run Vitest to verify it fails**

Run: `cd web && npx vitest run src/features/reader/__tests__/book_loader.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement frontend cold-tier support**

1. `web/src/sync/db.ts`: add `storage_tier?: 'local' | 'restoring' | 'cold';` to `LocalUserBook`.
2. `web/src/features/reader/bookLoader.ts`:
   - Keep backwards compatibility with `getSignedUrl` in tests while adding `requestSignedUrl?: (bookId: string, poll: boolean) => Promise<{ status: 'ready'; url: string } | { status: 'restoring'; retryAfterMs: number }>` (default implementation uses authenticated `fetch` with auto-refresh handling `200`, `202`, and throwing `ApiError` on `503 RESTORE_FAILED`).
   - Implement `resolveSignedUrlWithRestore(bookId, deps, options)`: loops while `status === 'restoring'` (capped at 5 min total), invokes `options?.onStatus?.('restoring')`, awaits abortable `sleep(retryAfterMs)`, and re-requests with `poll = true`.
   - When `resolveSignedUrlWithRestore` throws `RESTORE_FAILED` (`ApiError` with `code === 'RESTORE_FAILED'`) or `AbortError`, do NOT silently fall back to `fetchProxyBlob` — rethrow immediately so the user sees the real cloud restore failure!
3. `web/src/features/reader/ReaderPage.tsx`:
   - Add `const [loadStage, setLoadStage] = useState<'loading' | 'restoring'>('loading');` and `const [reloadNonce, setReloadNonce] = useState(0);`.
   - Create `AbortController` inside the boot `useEffect`, abort it on cleanup, pass `{ onStatus: setLoadStage, signal: controller.signal }` to `loadBookSource(bookId, format, undefined, ...)`.
   - In the loading overlay: show `loadStage === 'restoring' ? '正在从 Google Drive 取回电子书，请稍候…' : '正在打开电子书…'`.
   - In the error overlay: add a 「重试」 button (`onClick={() => { setError(null); setReloadNonce((n) => n + 1); }}`) next to 「返回书架」.
4. `web/src/features/shelf/BookshelfPage.tsx`:
   - Pass `isCached?: boolean` to `BookCover`, include `isCached` and `storage_tier` in `bookCoverPropsEqual`.
   - When `book.storage_tier === 'cold' && !isCached && book.parse_status === 'ready'`, render a compact top-left cloud badge (`<Cloud className="h-3 w-3" />`) with `title="已归档至 Google Drive，打开时自动取回"`.
5. `web/src/features/admin/AdminPage.tsx`:
   - Add a compact 「存储与备份」 section fetching `GET /api/admin/storage/status` and offering a 「立即备份与清理」 button calling `POST /api/admin/storage/maintenance` (polling status while `maintenance_running` is true).

- [ ] **Step 4: Run Vitest and production build**

Run: `cd web && npm test && npm run build`
Expected: All Vitest tests PASS and Vite production build succeeds cleanly.

- [ ] **Step 5: Commit**

```bash
git add web/src/sync/db.ts web/src/features/reader/bookLoader.ts web/src/features/reader/ReaderPage.tsx web/src/features/shelf/BookshelfPage.tsx web/src/features/admin/AdminPage.tsx web/src/features/reader/__tests__/book_loader.test.ts
git commit -m "feat(web): add cold-book 202 restore polling, shelf cloud badge, and admin storage panel"
```

---

### Task 8: Deployment Files, Existing VPS Migration Docs & End-to-End Verification

**Files:**
- Modify: `deploy/Dockerfile`
- Modify: `deploy/docker-compose.yml`
- Modify: `deploy/.env.example`
- Delete: `deploy/litestream.yml`
- Modify: `docs/deployment-and-backup.md`
- Modify: `AGENTS.md`

**Interfaces:**
- Consumes: All env vars from Task 1–5 (`STORAGE_BACKEND=local`, `LOCAL_STORAGE_DIR=/data/objects`, `UPLOAD_CHUNK_BYTES`, `ARCHIVE_BACKEND=rclone`, `ARCHIVE_RCLONE_REMOTE`, `ARCHIVE_RCLONE_CONFIG`, `ARCHIVE_BWLIMIT`, `BACKUP_INTERVAL_HOURS`, `COLD_EVICT_AFTER_DAYS`).
- Produces: Ready-to-deploy single-container Docker Compose configuration bound to `127.0.0.1:6789` + complete migration guide for existing VPS `rclone` and `cloudflared`.

- [ ] **Step 1: Update `deploy/Dockerfile`, `deploy/docker-compose.yml`, `deploy/.env.example`, and remove `deploy/litestream.yml`**

1. `deploy/Dockerfile` runtime stage:
```dockerfile
FROM debian:trixie-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates rclone && rm -rf /var/lib/apt/lists/*
RUN useradd -m -u 1000 appuser
WORKDIR /app
COPY --from=rust-builder /src/backend/target/release/personal-library /app/personal-library
USER appuser
EXPOSE 6789
ENTRYPOINT ["/app/personal-library"]
```

2. `deploy/docker-compose.yml`: single `library` service with `ports: - "127.0.0.1:${HOST_PORT:-6789}:6789"`, `STORAGE_BACKEND=local`, `LOCAL_STORAGE_DIR=/data/objects`, `ARCHIVE_BACKEND=${ARCHIVE_BACKEND:-rclone}`, `ARCHIVE_RCLONE_REMOTE=${ARCHIVE_RCLONE_REMOTE:-gdrive-crypt}`, `ARCHIVE_RCLONE_CONFIG=/data/rclone/rclone.conf`, `ARCHIVE_BWLIMIT=${ARCHIVE_BWLIMIT:-10M}`, `BACKUP_INTERVAL_HOURS=${BACKUP_INTERVAL_HOURS:-24}`, `COLD_EVICT_AFTER_DAYS=${COLD_EVICT_AFTER_DAYS:-14}`, `UPLOAD_CHUNK_BYTES=${UPLOAD_CHUNK_BYTES:-20971520}`. Remove `cloudflared` and `litestream` services.

3. `deploy/.env.example`: update to match the local + `rclone` defaults (with optional commented R2 variables for reference).

4. Delete `deploy/litestream.yml`.

- [ ] **Step 2: Update `docs/deployment-and-backup.md` and `AGENTS.md`**

- Rewrite `docs/deployment-and-backup.md` to reflect:
  - No Cloudflare R2 required (zero R2 billing risk);
  - Reusing host `cloudflared` pointing to `http://127.0.0.1:6789`;
  - Step-by-step migration for users who already configured `~/.config/rclone/rclone.conf` and `books-backup.timer` (copy to `/opt/books/data/rclone/rclone.conf`, `chown -R 1000:1000 /opt/books/data`, `chmod 600`, `systemctl disable --now books-backup.timer`, optional one-time `rclone copy` if migrating existing R2 books);
  - Disaster recovery instructions for restoring DB & objects from `gdrive-crypt:db/` and `gdrive-crypt:books/`.
- Update `AGENTS.md` overview & invariants (single `library` container, `rclone` single-concurrency guard, cold-tier safety invariants, `R2Storage` retained as optional backend).

- [ ] **Step 3: Run full verification suite**

Run:
```bash
cd web && npm test && npm run build && cd ../backend && cargo test
```
Expected:
- All Vitest frontend tests PASS
- `web/dist` builds cleanly (required before Rust `rust-embed`)
- All Rust backend unit & integration tests PASS
- `docker compose -f deploy/docker-compose.yml config` validates YAML syntax (if `docker` CLI is available locally)

- [ ] **Step 4: Commit**

```bash
git add deploy/ docs/deployment-and-backup.md AGENTS.md
git commit -m "chore(deploy,docs): switch default deployment to local storage + Google Drive archive and host cloudflared"
```
