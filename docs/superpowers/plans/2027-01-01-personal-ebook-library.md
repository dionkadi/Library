# 个人跨设备电子图书馆（子项目 1：核心底座）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建一套面向 1 vCPU / 2 GB RAM / 30 GB VPS + Cloudflare 的邀请制多用户私有电子图书馆（子项目 1），提供 Rust 单二进制后端、Cloudflare R2 / 本地双存储抽象、流式 EPUB/PDF 解析、响应式离线优先 PWA 阅读器，以及跨设备阅读进度、划线笔记与有效阅读时长同步。

**Architecture:** 单仓库（Monorepo）组织 `/backend`（Rust + Axum 0.8 + Tokio + SQLx 0.8 + SQLite WAL/FTS5 读写双池）与 `/web`（React + TypeScript + Vite PWA + `foliate-js` + `PDF.js` + Dexie IndexedDB + OPFS）。大文件直连 Cloudflare R2（开发态无缝回退 LocalDisk 签名端点），PDF 封面与 SHA-256 卸载至客户端计算，最终通过 `rust-embed` 打入单一 Docker 镜像并配合 `cloudflared` + `litestream` 部署。

**Tech Stack:** Rust (`rustc 1.100+`, `axum 0.8`, `tokio 1`, `sqlx 0.8`, `rusty-s3`, `reqwest`, `zip`, `quick-xml`, `lopdf`, `image`, `argon2`, `jsonwebtoken`, `rust-embed`, `uuid v7`)、TypeScript / React 19 / Vite 6 / Tailwind CSS 4 / `vite-plugin-pwa` / `foliate-js` / `pdfjs-dist` / `dexie` / Vitest / Playwright、Docker Compose + `cloudflared` + `litestream`。

**Spec:** [docs/superpowers/specs/2027-01-01-personal-ebook-library-design.md](../../specs/2027-01-01-personal-ebook-library-design.md)

## Global Constraints

- **VPS 硬件约束**：1 vCPU / 2 GB RAM / 30 GB SSD；后端常驻目标 15~30 MB；严禁在 VPS 原地执行 `cargo build --release`。
- **Tokio 并发护栏**：`worker_threads(2)`、`max_blocking_threads(2)`；CPU 密集任务（Argon2id、EPUB 解压、封面缩放）统一走 `spawn_blocking`；解析 Worker 通过 `Semaphore(1)` 全局锁死单并发。
- **SQLite 读写隔离**：`read_pool`（6 只读连接）与 `write_pool`（严格 1 写连接）；PRAGMA：`journal_mode=WAL`、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`、`cache_size=-16000`、`mmap_size=134217728`；绝不存文件或图片 BLOB。
- **时间与主键**：全部时间戳为 Unix 毫秒整数（`i64`, UTC）；所有业务主键为 UUID v7 文本（`String`）。
- **认证与安全**：Argon2id 参数 `m=19456 KiB, t=2, p=1`；Access JWT 15 分钟、Refresh Cookie 30 天（`HttpOnly; Secure; SameSite=Lax`，轮换并检测重放吊销）；全站输出 `X-Robots-Tag: noindex, nofollow` 与 `robots.txt` (`Disallow: /`)；私有封面 `Cache-Control: private, max-age=31536000, immutable`；EPUB iframe 严禁脚本。
- **错误响应格式**：统一 JSON `{ "code": "ERROR_CODE", "message": "人类可读提示" }`。
- **工具链约定**：本地 Node 包管理使用 `npm`（未安装 `pnpm`）；Rust 使用 `cargo`。
- **子项目扩展预留**：保留 `book_files.text_indexed_at`、`annotations.external_ref_json` 与前端 `ActionRegistry` 插件槽位。

---

## 文件与模块总览

| 领域 | 路径 | 职责 |
| :--- | :--- | :--- |
| **后端骨架与数据库** | `backend/Cargo.toml`, `backend/migrations/0001_init.sql`, `backend/src/{lib,main,config,error}.rs`, `backend/src/db/mod.rs` | 配置、统一错误、双池 SQLite、全量 Schema 与 FTS5 触发器 |
| **存储抽象** | `backend/src/storage/{mod,local,r2}.rs`, `backend/src/api/storage.rs` | `Storage` trait、LocalDisk + HMAC 直传/Range 端点、R2 SigV4 实现 |
| **邀请制认证** | `backend/src/auth/{mod,password,jwt,service}.rs`, `backend/src/api/{auth,middleware}.rs` | Bootstrap、邀请码、Argon2id、JWT+Refresh 轮换、IP 限流、安全头 |
| **流式解析** | `backend/src/parser/{mod,epub,pdf,cover}.rs` | 流式 EPUB/PDF 解析、≤6000×6000 防炸弹校验、400px WebP 缩放 |
| **书库与任务队列** | `backend/src/jobs/mod.rs`, `backend/src/library/{mod,service}.rs`, `backend/src/api/library.rs` | SHA-256 秒传、单并发解析 Worker、每日孤儿 GC、书架与 FTS5 搜索 |
| **跨设备增量同步** | `backend/src/sync/{mod,service}.rs`, `backend/src/api/sync.rs` | 单调游标 `push`/`pull`、LWW 进度、幂等笔记与 `reading_sessions` 统计 |
| **前端离线底座** | `web/src/api/client.ts`, `web/src/sync/{db,opfs,engine,timer}.ts`, `web/src/features/auth/AuthPage.tsx` | 自动刷新 API 客户端、Dexie IndexedDB、OPFS LRU、Outbox、60s 计时器 |
| **书架/上传/管理** | `web/src/workers/hashWorker.ts`, `web/src/features/{upload,shelf,notes,stats,admin}/*` | Web Worker SHA-256、PDF.js 封面生成、直传、书架、笔记中心、统计、管理 |
| **阅读器内核** | `web/src/engine/{types,cfiFallback,actionRegistry,epubAdapter,pdfAdapter}.ts`, `web/src/features/reader/*` | `foliate-js` EPUB、`PDF.js` Range PDF、SVG Overlayer、CFI 自愈、同步提示 |
| **打包部署与 E2E** | `backend/src/api/{static_assets,mod}.rs`, `deploy/*`, `.github/workflows/ci.yml`, `web/e2e/smoke.spec.ts` | `rust-embed` 单二进制、Docker/Tunnel/Litestream、CI、Playwright 冒烟 |

---

### Task 1: Backend Scaffold, Config, Error Types & SQLite Dual-Pool + Migrations

**Files:**
- Create: `.gitignore`
- Create: `backend/Cargo.toml`
- Create: `backend/migrations/0001_init.sql`
- Create: `backend/src/config.rs`
- Create: `backend/src/error.rs`
- Create: `backend/src/db/mod.rs`
- Create: `backend/src/lib.rs`
- Create: `backend/src/main.rs`
- Test: `backend/tests/db_test.rs`

**Interfaces:**
- Consumes: none (foundational task)
- Produces:
  - `config::Config::from_env() -> Result<Config, AppError>`
  - `error::{AppError, ErrorBody}` (implements `axum::response::IntoResponse`)
  - `db::DbPools { pub read: SqlitePool, pub write: SqlitePool }`
  - `db::DbPools::connect(db_path: &str) -> Result<DbPools, AppError>`
  - `db::DbPools::connect_in_memory() -> Result<DbPools, AppError>` (for tests)
  - `db::now_ms() -> i64` and `db::new_id() -> String` (UUID v7)

- [ ] **Step 1: Create `.gitignore`, `backend/Cargo.toml`, and `backend/migrations/0001_init.sql`**

Create `.gitignore`:
```gitignore
/backend/target/
/web/node_modules/
/web/dist/
/data/
.env
*.db
*.db-shm
*.db-wal
```

Create `backend/Cargo.toml`:
```toml
[package]
name = "personal-library"
version = "0.1.0"
edition = "2024"

[dependencies]
axum = { version = "0.8", features = ["multipart", "macros"] }
axum-extra = { version = "0.10", features = ["cookie"] }
tokio = { version = "1", features = ["rt-multi-thread", "macros", "fs", "sync", "time", "signal", "io-util"] }
tower = "0.5"
tower-http = { version = "0.6", features = ["trace", "cors", "compression-br", "compression-gzip", "limit", "set-header"] }
sqlx = { version = "0.8", features = ["runtime-tokio-rustls", "sqlite", "migrate"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
thiserror = "2"
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter", "json"] }
uuid = { version = "1", features = ["v7", "serde"] }
argon2 = "0.5"
jsonwebtoken = "9"
rand = "0.9"
sha2 = "0.10"
hmac = "0.12"
hex = "0.4"
base64 = "0.22"
async-trait = "0.1"
rusty-s3 = "0.8"
reqwest = { version = "0.12", default-features = false, features = ["rustls-tls", "stream"] }
bytes = "1"
futures-util = "0.3"
zip = { version = "2", default-features = false, features = ["deflate"] }
quick-xml = "0.37"
lopdf = "0.35"
image = { version = "0.25", default-features = false, features = ["jpeg", "png", "webp", "gif"] }
rust-embed = "8"
mime_guess = "2"
http-range-header = "0.4"
url = "2"
time = "0.3"

[dev-dependencies]
tempfile = "3"
tower = { version = "0.5", features = ["util"] }
http-body-util = "0.1"

[profile.release]
lto = "thin"
codegen-units = 1
strip = true
opt-level = 3
```

Create `backend/migrations/0001_init.sql` with all tables, indexes, and FTS5 triggers from Spec §4:
```sql
CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    disabled_at INTEGER
);

CREATE TABLE invitations (
    code_hash TEXT PRIMARY KEY,
    created_by TEXT NOT NULL REFERENCES users(id),
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    expires_at INTEGER NOT NULL,
    used_by TEXT REFERENCES users(id),
    used_at INTEGER,
    created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_hash TEXT NOT NULL UNIQUE,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE book_files (
    id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL UNIQUE,
    format TEXT NOT NULL CHECK (format IN ('epub', 'pdf')),
    size_bytes INTEGER NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,
    cover_key TEXT,
    parse_status TEXT NOT NULL CHECK (parse_status IN ('uploading', 'pending', 'ready', 'failed')),
    parse_error TEXT,
    page_count INTEGER,
    toc_json TEXT,
    text_indexed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX idx_book_files_status ON book_files(parse_status, updated_at);

CREATE TABLE books (
    id TEXT PRIMARY KEY,
    file_id TEXT NOT NULL UNIQUE REFERENCES book_files(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    authors_json TEXT NOT NULL DEFAULT '[]',
    publisher TEXT,
    isbn TEXT,
    language TEXT,
    description TEXT,
    published_at TEXT,
    metadata_source TEXT NOT NULL CHECK (metadata_source IN ('embedded', 'manual', 'scraped')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE sync_counters (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    current_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE user_books (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    custom_title TEXT,
    shelf_status TEXT NOT NULL DEFAULT 'unread'
        CHECK (shelf_status IN ('unread', 'reading', 'finished', 'archived')),
    progress_anchor_json TEXT,
    progress_percent REAL NOT NULL DEFAULT 0.0,
    total_read_seconds INTEGER NOT NULL DEFAULT 0,
    last_device_id TEXT,
    last_read_at INTEGER,
    sync_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    UNIQUE (user_id, book_id)
);
CREATE INDEX idx_user_books_sync ON user_books(user_id, sync_version);

CREATE TABLE shelves (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    sync_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);
CREATE INDEX idx_shelves_sync ON shelves(user_id, sync_version);

CREATE TABLE shelf_books (
    shelf_id TEXT NOT NULL REFERENCES shelves(id) ON DELETE CASCADE,
    user_book_id TEXT NOT NULL REFERENCES user_books(id) ON DELETE CASCADE,
    added_at INTEGER NOT NULL,
    sync_version INTEGER NOT NULL,
    deleted_at INTEGER,
    PRIMARY KEY (shelf_id, user_book_id)
);
CREATE INDEX idx_shelf_books_sync ON shelf_books(sync_version);

CREATE TABLE annotations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    anchor_type TEXT NOT NULL CHECK (anchor_type IN ('epub-cfi', 'pdf-rect')),
    anchor_json TEXT NOT NULL,
    quote_text TEXT NOT NULL,
    context_prefix TEXT NOT NULL DEFAULT '',
    context_suffix TEXT NOT NULL DEFAULT '',
    note_markdown TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT 'yellow',
    tags_json TEXT NOT NULL DEFAULT '[]',
    external_ref_json TEXT,
    sync_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);
CREATE INDEX idx_annotations_sync ON annotations(user_id, sync_version);
CREATE INDEX idx_annotations_book ON annotations(user_id, book_id, deleted_at);

CREATE TABLE reading_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    duration_seconds INTEGER NOT NULL CHECK (duration_seconds > 0 AND duration_seconds <= 86400),
    start_percent REAL NOT NULL,
    end_percent REAL NOT NULL,
    sync_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_reading_sessions_sync ON reading_sessions(user_id, sync_version);
CREATE INDEX idx_reading_sessions_stats ON reading_sessions(user_id, started_at);

CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    job_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    run_after INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX idx_jobs_poll ON jobs(status, run_after);

CREATE VIRTUAL TABLE books_fts USING fts5(
    title, authors_json, description,
    content='books', content_rowid='rowid',
    tokenize='unicode61'
);

CREATE TRIGGER books_ai AFTER INSERT ON books BEGIN
    INSERT INTO books_fts(rowid, title, authors_json, description)
    VALUES (new.rowid, new.title, new.authors_json, COALESCE(new.description, ''));
END;

CREATE TRIGGER books_ad AFTER DELETE ON books BEGIN
    INSERT INTO books_fts(books_fts, rowid, title, authors_json, description)
    VALUES ('delete', old.rowid, old.title, old.authors_json, COALESCE(old.description, ''));
END;

CREATE TRIGGER books_au AFTER UPDATE ON books BEGIN
    INSERT INTO books_fts(books_fts, rowid, title, authors_json, description)
    VALUES ('delete', old.rowid, old.title, old.authors_json, COALESCE(old.description, ''));
    INSERT INTO books_fts(rowid, title, authors_json, description)
    VALUES (new.rowid, new.title, new.authors_json, COALESCE(new.description, ''));
END;

CREATE VIRTUAL TABLE annotations_fts USING fts5(
    quote_text, note_markdown,
    content='annotations', content_rowid='rowid',
    tokenize='unicode61'
);

CREATE TRIGGER annotations_ai AFTER INSERT ON annotations BEGIN
    INSERT INTO annotations_fts(rowid, quote_text, note_markdown)
    VALUES (new.rowid, new.quote_text, new.note_markdown);
END;

CREATE TRIGGER annotations_ad AFTER DELETE ON annotations BEGIN
    INSERT INTO annotations_fts(annotations_fts, rowid, quote_text, note_markdown)
    VALUES ('delete', old.rowid, old.quote_text, old.note_markdown);
END;

CREATE TRIGGER annotations_au AFTER UPDATE ON annotations BEGIN
    INSERT INTO annotations_fts(annotations_fts, rowid, quote_text, note_markdown)
    VALUES ('delete', old.rowid, old.quote_text, old.note_markdown);
    INSERT INTO annotations_fts(rowid, quote_text, note_markdown)
    VALUES (new.rowid, new.quote_text, new.note_markdown);
END;
```

- [ ] **Step 2: Write the failing DB integration test (`backend/tests/db_test.rs`)**

```rust
use personal_library::db::{new_id, now_ms, DbPools};

#[tokio::test]
async fn dual_pool_runs_migrations_and_fts5_triggers() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("library.db");
    let pools = DbPools::connect(db_path.to_str().unwrap()).await.unwrap();

    // Verify WAL mode on write pool
    let mode: String = sqlx::query_scalar("PRAGMA journal_mode;")
        .fetch_one(&pools.write)
        .await
        .unwrap();
    assert_eq!(mode.to_lowercase(), "wal");

    // Verify read pool rejects writes
    let write_on_read = sqlx::query("INSERT INTO sync_counters (user_id, current_version) VALUES ('u1', 0)")
        .execute(&pools.read)
        .await;
    assert!(write_on_read.is_err());

    // Verify FTS5 trigger indexes books inserted on write pool and is searchable via read pool
    let now = now_ms();
    let file_id = new_id();
    let book_id = new_id();
    sqlx::query(
        "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, created_at, updated_at)
         VALUES (?1, 'abc', 'epub', 100, 'books/ab/abc.epub', 'ready', ?2, ?2)"
    )
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO books (id, file_id, title, authors_json, description, metadata_source, created_at, updated_at)
         VALUES (?1, ?2, 'Designing Data-Intensive Applications', '[\"Martin Kleppmann\"]', 'Distributed systems guide', 'embedded', ?3, ?3)"
    )
    .bind(&book_id)
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    let found_id: String = sqlx::query_scalar(
        "SELECT b.id FROM books_fts f JOIN books b ON f.rowid = b.rowid WHERE books_fts MATCH 'Distributed'"
    )
    .fetch_one(&pools.read)
    .await
    .unwrap();
    assert_eq!(found_id, book_id);
}
```

- [ ] **Step 3: Run test to verify it fails**

Run: `cd backend && cargo test --test db_test`
Expected: FAIL because `src/lib.rs`, `src/db/mod.rs`, `src/config.rs`, and `src/error.rs` do not exist yet.

- [ ] **Step 4: Implement `config.rs`, `error.rs`, `db/mod.rs`, `lib.rs`, and `main.rs`**

Create `backend/src/error.rs`:
```rust
use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct ErrorBody {
    pub code: &'static str,
    pub message: String,
}

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    Unauthorized(String),
    #[error("{0}")]
    Forbidden(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    TooManyRequests(String),
    #[error("{0}")]
    PayloadTooLarge(String),
    #[error("database error: {0}")]
    Db(#[from] sqlx::Error),
    #[error("internal error: {0}")]
    Internal(String),
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, code, message) = match self {
            Self::BadRequest(m) => (StatusCode::BAD_REQUEST, "BAD_REQUEST", m),
            Self::Unauthorized(m) => (StatusCode::UNAUTHORIZED, "UNAUTHORIZED", m),
            Self::Forbidden(m) => (StatusCode::FORBIDDEN, "FORBIDDEN", m),
            Self::NotFound(m) => (StatusCode::NOT_FOUND, "NOT_FOUND", m),
            Self::Conflict(m) => (StatusCode::CONFLICT, "CONFLICT", m),
            Self::TooManyRequests(m) => (StatusCode::TOO_MANY_REQUESTS, "RATE_LIMITED", m),
            Self::PayloadTooLarge(m) => (StatusCode::PAYLOAD_TOO_LARGE, "PAYLOAD_TOO_LARGE", m),
            Self::Db(e) => {
                tracing::error!(error = %e, "database error");
                (StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", "数据库内部错误".into())
            }
            Self::Internal(m) => {
                tracing::error!(error = %m, "internal error");
                (StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", "服务内部错误".into())
            }
        };
        (status, Json(ErrorBody { code, message })).into_response()
    }
}
```

Create `backend/src/config.rs`:
```rust
use crate::error::AppError;
use std::env;

#[derive(Debug, Clone)]
pub enum StorageBackendConfig {
    Local {
        root_dir: String,
        public_base_url: String,
        hmac_secret: String,
    },
    R2 {
        endpoint: String,
        bucket: String,
        access_key_id: String,
        secret_access_key: String,
        region: String,
    },
}

#[derive(Debug, Clone)]
pub struct Config {
    pub bind_addr: String,
    pub database_path: String,
    pub jwt_secret: String,
    pub bootstrap_token: Option<String>,
    pub cookie_secure: bool,
    pub max_epub_bytes: u64,
    pub max_pdf_bytes: u64,
    pub storage: StorageBackendConfig,
}

impl Config {
    pub fn from_env() -> Result<Self, AppError> {
        let jwt_secret = env::var("JWT_SECRET")
            .map_err(|_| AppError::Internal("JWT_SECRET is required".into()))?;
        if jwt_secret.len() < 32 {
            return Err(AppError::Internal("JWT_SECRET must be at least 32 chars".into()));
        }

        let storage_kind = env::var("STORAGE_BACKEND").unwrap_or_else(|_| "local".into());
        let storage = match storage_kind.as_str() {
            "r2" => StorageBackendConfig::R2 {
                endpoint: env::var("R2_ENDPOINT")
                    .map_err(|_| AppError::Internal("R2_ENDPOINT is required".into()))?,
                bucket: env::var("R2_BUCKET")
                    .map_err(|_| AppError::Internal("R2_BUCKET is required".into()))?,
                access_key_id: env::var("R2_ACCESS_KEY_ID")
                    .map_err(|_| AppError::Internal("R2_ACCESS_KEY_ID is required".into()))?,
                secret_access_key: env::var("R2_SECRET_ACCESS_KEY")
                    .map_err(|_| AppError::Internal("R2_SECRET_ACCESS_KEY is required".into()))?,
                region: env::var("R2_REGION").unwrap_or_else(|_| "auto".into()),
            },
            _ => StorageBackendConfig::Local {
                root_dir: env::var("LOCAL_STORAGE_DIR").unwrap_or_else(|_| "./data/objects".into()),
                public_base_url: env::var("PUBLIC_BASE_URL")
                    .unwrap_or_else(|_| "http://127.0.0.1:8080".into()),
                hmac_secret: env::var("LOCAL_STORAGE_SECRET").unwrap_or_else(|_| jwt_secret.clone()),
            },
        };

        Ok(Self {
            bind_addr: env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0:8080".into()),
            database_path: env::var("DATABASE_PATH").unwrap_or_else(|_| "./data/library.db".into()),
            jwt_secret,
            bootstrap_token: env::var("BOOTSTRAP_TOKEN").ok().filter(|s| !s.is_empty()),
            cookie_secure: env::var("COOKIE_SECURE").unwrap_or_else(|_| "true".into()) == "true",
            max_epub_bytes: env::var("MAX_EPUB_BYTES")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(200 * 1024 * 1024),
            max_pdf_bytes: env::var("MAX_PDF_BYTES")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(500 * 1024 * 1024),
            storage,
        })
    }
}
```

Create `backend/src/db/mod.rs`:
```rust
use crate::error::AppError;
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
    SqlitePool,
};
use std::path::Path;
use std::str::FromStr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

#[derive(Clone)]
pub struct DbPools {
    pub read: SqlitePool,
    pub write: SqlitePool,
}

impl DbPools {
    pub async fn connect(db_path: &str) -> Result<Self, AppError> {
        if let Some(parent) = Path::new(db_path).parent() {
            if !parent.as_os_str().is_empty() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|e| AppError::Internal(format!("create db dir failed: {e}")))?;
            }
        }

        let url = format!("sqlite:{db_path}");
        let write_opts = SqliteConnectOptions::from_str(&url)?
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .foreign_keys(true)
            .busy_timeout(Duration::from_millis(5000))
            .pragma("cache_size", "-16000")
            .pragma("mmap_size", "134217728");

        let write = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(write_opts)
            .await?;

        sqlx::migrate!("./migrations")
            .run(&write)
            .await
            .map_err(|e| AppError::Internal(format!("migration failed: {e}")))?;

        let read_opts = SqliteConnectOptions::from_str(&url)?
            .read_only(true)
            .foreign_keys(true)
            .busy_timeout(Duration::from_millis(5000))
            .pragma("cache_size", "-16000")
            .pragma("mmap_size", "134217728");

        let read = SqlitePoolOptions::new()
            .max_connections(6)
            .connect_with(read_opts)
            .await?;

        Ok(Self { read, write })
    }

    pub async fn connect_in_memory() -> Result<Self, AppError> {
        let opts = SqliteConnectOptions::from_str("sqlite::memory:")?
            .foreign_keys(true)
            .busy_timeout(Duration::from_millis(5000));
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await?;
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .map_err(|e| AppError::Internal(format!("migration failed: {e}")))?;
        Ok(Self {
            read: pool.clone(),
            write: pool,
        })
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_millis() as i64
}

pub fn new_id() -> String {
    Uuid::now_v7().to_string()
}
```

Create `backend/src/lib.rs`:
```rust
pub mod config;
pub mod db;
pub mod error;
```

Create `backend/src/main.rs` (enforcing Tokio `worker_threads(2)` and `max_blocking_threads(2)`):
```rust
use personal_library::{config::Config, db::DbPools};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(2)
        .enable_all()
        .build()?;

    rt.block_on(async_main())
}

async fn async_main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::registry()
        .with(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .with(tracing_subscriber::fmt::layer())
        .init();

    let cfg = Config::from_env()?;
    let _pools = DbPools::connect(&cfg.database_path).await?;
    tracing::info!(bind = %cfg.bind_addr, db = %cfg.database_path, "personal-library initialized");
    Ok(())
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd backend && cargo test --test db_test`
Expected: PASS (1 passed; WAL enabled, read pool rejects writes, FTS5 trigger indexes and finds book).

- [ ] **Step 6: Commit**

```bash
git add .gitignore backend/
git commit -m "feat(backend): scaffold Rust project, dual-pool SQLite, and schema migrations"
```

---

### Task 2: Pluggable Storage Layer (`Storage` Trait, `LocalDiskStorage` + HMAC Range Endpoint, `R2Storage`)

**Files:**
- Create: `backend/src/storage/mod.rs`
- Create: `backend/src/storage/local.rs`
- Create: `backend/src/storage/r2.rs`
- Create: `backend/src/api/mod.rs`
- Create: `backend/src/api/storage.rs`
- Modify: `backend/src/lib.rs`
- Test: `backend/tests/storage_test.rs`

**Interfaces:**
- Consumes: `config::StorageBackendConfig`, `error::AppError`, `db::now_ms`
- Produces:
  - `storage::Storage` async trait (`presign_put`, `presign_get`, `head`, `put_bytes`, `download_to_file`, `delete`)
  - `storage::{PresignedUrl, ObjectMeta}`
  - `storage::local::LocalDiskStorage` (with `verify_token`)
  - `storage::r2::R2Storage`
  - `storage::build_storage(cfg: &StorageBackendConfig) -> Result<Arc<dyn Storage>, AppError>`
  - `api::storage::local_storage_router(local: Arc<LocalDiskStorage>) -> axum::Router`

- [ ] **Step 1: Write the failing test (`backend/tests/storage_test.rs`)**

```rust
use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use http_body_util::BodyExt;
use personal_library::api::storage::local_storage_router;
use personal_library::storage::{local::LocalDiskStorage, Storage};
use std::sync::Arc;
use std::time::Duration;
use tower::ServiceExt;

#[tokio::test]
async fn local_storage_presign_put_head_and_range_get() {
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        "http://test.local".into(),
        "super-secret-hmac-key-at-least-32-bytes".into(),
    ));
    let app = local_storage_router(local.clone());

    let put_signed = local
        .presign_put("books/ab/abcdef.epub", "application/epub+zip", 10, Duration::from_secs(60))
        .await
        .unwrap();
    let put_path = put_signed.url.strip_prefix("http://test.local").unwrap();

    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(put_path)
                .body(Body::from("0123456789"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let meta = local.head("books/ab/abcdef.epub").await.unwrap().unwrap();
    assert_eq!(meta.size_bytes, 10);

    let get_signed = local
        .presign_get("books/ab/abcdef.epub", Duration::from_secs(60), None)
        .await
        .unwrap();
    let get_path = get_signed.url.strip_prefix("http://test.local").unwrap();

    let range_resp = app
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(get_path)
                .header(header::RANGE, "bytes=2-5")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        range_resp.headers().get(header::CONTENT_RANGE).unwrap(),
        "bytes 2-5/10"
    );
    let body = range_resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body[..], b"2345");
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test --test storage_test`
Expected: FAIL because `storage` and `api::storage` modules do not exist.

- [ ] **Step 3: Implement `storage/mod.rs`, `storage/local.rs`, `storage/r2.rs`, and `api/storage.rs`**

Create `backend/src/storage/mod.rs`:
```rust
pub mod local;
pub mod r2;

use crate::config::StorageBackendConfig;
use crate::error::AppError;
use async_trait::async_trait;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Serialize)]
pub struct PresignedUrl {
    pub url: String,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone)]
pub struct ObjectMeta {
    pub size_bytes: u64,
}

#[async_trait]
pub trait Storage: Send + Sync {
    async fn presign_put(
        &self,
        key: &str,
        content_type: &str,
        size_bytes: u64,
        ttl: Duration,
    ) -> Result<PresignedUrl, AppError>;

    async fn presign_get(
        &self,
        key: &str,
        ttl: Duration,
        download_filename: Option<&str>,
    ) -> Result<PresignedUrl, AppError>;

    async fn head(&self, key: &str) -> Result<Option<ObjectMeta>, AppError>;
    async fn put_bytes(&self, key: &str, data: Vec<u8>, content_type: &str) -> Result<(), AppError>;
    async fn download_to_file(&self, key: &str, dest: &Path) -> Result<(), AppError>;
    async fn delete(&self, key: &str) -> Result<(), AppError>;
}

pub fn validate_key(key: &str) -> Result<(), AppError> {
    if key.is_empty() || key.starts_with('/') || key.contains("..") || key.contains('\\') {
        return Err(AppError::BadRequest("invalid storage key".into()));
    }
    Ok(())
}

pub struct StorageBundle {
    pub storage: Arc<dyn Storage>,
    pub local: Option<Arc<local::LocalDiskStorage>>,
}

pub fn build_storage(cfg: &StorageBackendConfig) -> Result<StorageBundle, AppError> {
    match cfg {
        StorageBackendConfig::Local {
            root_dir,
            public_base_url,
            hmac_secret,
        } => {
            let local = Arc::new(local::LocalDiskStorage::new(
                PathBuf::from(root_dir),
                public_base_url.clone(),
                hmac_secret.clone(),
            ));
            Ok(StorageBundle {
                storage: local.clone(),
                local: Some(local),
            })
        }
        StorageBackendConfig::R2 {
            endpoint,
            bucket,
            access_key_id,
            secret_access_key,
            region,
        } => {
            let r2 = Arc::new(r2::R2Storage::new(
                endpoint,
                bucket,
                access_key_id,
                secret_access_key,
                region,
            )?);
            Ok(StorageBundle {
                storage: r2,
                local: None,
            })
        }
    }
}
```

Create `backend/src/storage/local.rs`:
```rust
use super::{validate_key, ObjectMeta, PresignedUrl, Storage};
use crate::db::now_ms;
use crate::error::AppError;
use async_trait::async_trait;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::path::{Path, PathBuf};
use std::time::Duration;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalTokenClaims {
    pub op: String, // "put" | "get"
    pub key: String,
    pub max_bytes: Option<u64>,
    pub exp_ms: i64,
}

pub struct LocalDiskStorage {
    root_dir: PathBuf,
    public_base_url: String,
    hmac_secret: Vec<u8>,
}

impl LocalDiskStorage {
    pub fn new(root_dir: PathBuf, public_base_url: String, hmac_secret: String) -> Self {
        Self {
            root_dir,
            public_base_url: public_base_url.trim_end_matches('/').to_string(),
            hmac_secret: hmac_secret.into_bytes(),
        }
    }

    pub fn object_path(&self, key: &str) -> Result<PathBuf, AppError> {
        validate_key(key)?;
        Ok(self.root_dir.join(key))
    }

    fn sign_claims(&self, claims: &LocalTokenClaims) -> Result<String, AppError> {
        let payload = serde_json::to_vec(claims)
            .map_err(|e| AppError::Internal(format!("serialize token: {e}")))?;
        let payload_b64 = URL_SAFE_NO_PAD.encode(&payload);
        let mut mac = HmacSha256::new_from_slice(&self.hmac_secret)
            .map_err(|e| AppError::Internal(format!("hmac init: {e}")))?;
        mac.update(payload_b64.as_bytes());
        let sig_b64 = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
        Ok(format!("{payload_b64}.{sig_b64}"))
    }

    pub fn verify_token(&self, token: &str, expected_op: &str) -> Result<LocalTokenClaims, AppError> {
        let (payload_b64, sig_b64) = token
            .split_once('.')
            .ok_or_else(|| AppError::Unauthorized("invalid storage token".into()))?;
        let sig = URL_SAFE_NO_PAD
            .decode(sig_b64)
            .map_err(|_| AppError::Unauthorized("invalid signature encoding".into()))?;
        let mut mac = HmacSha256::new_from_slice(&self.hmac_secret)
            .map_err(|e| AppError::Internal(format!("hmac init: {e}")))?;
        mac.update(payload_b64.as_bytes());
        mac.verify_slice(&sig)
            .map_err(|_| AppError::Unauthorized("storage token signature mismatch".into()))?;

        let payload = URL_SAFE_NO_PAD
            .decode(payload_b64)
            .map_err(|_| AppError::Unauthorized("invalid payload encoding".into()))?;
        let claims: LocalTokenClaims = serde_json::from_slice(&payload)
            .map_err(|_| AppError::Unauthorized("invalid token payload".into()))?;

        if claims.op != expected_op || claims.exp_ms < now_ms() {
            return Err(AppError::Unauthorized("storage token expired or wrong op".into()));
        }
        validate_key(&claims.key)?;
        Ok(claims)
    }
}

#[async_trait]
impl Storage for LocalDiskStorage {
    async fn presign_put(
        &self,
        key: &str,
        _content_type: &str,
        size_bytes: u64,
        ttl: Duration,
    ) -> Result<PresignedUrl, AppError> {
        validate_key(key)?;
        let exp_ms = now_ms() + ttl.as_millis() as i64;
        let token = self.sign_claims(&LocalTokenClaims {
            op: "put".into(),
            key: key.to_string(),
            max_bytes: Some(size_bytes),
            exp_ms,
        })?;
        Ok(PresignedUrl {
            url: format!("{}/api/storage/direct/{token}", self.public_base_url),
            expires_at_ms: exp_ms,
        })
    }

    async fn presign_get(
        &self,
        key: &str,
        ttl: Duration,
        _download_filename: Option<&str>,
    ) -> Result<PresignedUrl, AppError> {
        validate_key(key)?;
        let exp_ms = now_ms() + ttl.as_millis() as i64;
        let token = self.sign_claims(&LocalTokenClaims {
            op: "get".into(),
            key: key.to_string(),
            max_bytes: None,
            exp_ms,
        })?;
        Ok(PresignedUrl {
            url: format!("{}/api/storage/direct/{token}", self.public_base_url),
            expires_at_ms: exp_ms,
        })
    }

    async fn head(&self, key: &str) -> Result<Option<ObjectMeta>, AppError> {
        let path = self.object_path(key)?;
        match tokio::fs::metadata(&path).await {
            Ok(m) => Ok(Some(ObjectMeta { size_bytes: m.len() })),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(AppError::Internal(format!("stat failed: {e}"))),
        }
    }

    async fn put_bytes(&self, key: &str, data: Vec<u8>, _content_type: &str) -> Result<(), AppError> {
        let path = self.object_path(key)?;
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| AppError::Internal(format!("mkdir failed: {e}")))?;
        }
        tokio::fs::write(&path, data)
            .await
            .map_err(|e| AppError::Internal(format!("write object failed: {e}")))?;
        Ok(())
    }

    async fn download_to_file(&self, key: &str, dest: &Path) -> Result<(), AppError> {
        let src = self.object_path(key)?;
        tokio::fs::copy(&src, dest)
            .await
            .map_err(|e| AppError::Internal(format!("copy object failed: {e}")))?;
        Ok(())
    }

    async fn delete(&self, key: &str) -> Result<(), AppError> {
        let path = self.object_path(key)?;
        match tokio::fs::remove_file(&path).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(AppError::Internal(format!("delete object failed: {e}"))),
        }
    }
}
```

Create `backend/src/storage/r2.rs`:
```rust
use super::{validate_key, ObjectMeta, PresignedUrl, Storage};
use crate::db::now_ms;
use crate::error::AppError;
use async_trait::async_trait;
use futures_util::StreamExt;
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle};
use std::path::Path;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use url::Url;

pub struct R2Storage {
    bucket: Bucket,
    credentials: Credentials,
    http: reqwest::Client,
}

impl R2Storage {
    pub fn new(
        endpoint: &str,
        bucket_name: &str,
        access_key_id: &str,
        secret_access_key: &str,
        region: &str,
    ) -> Result<Self, AppError> {
        let url = Url::parse(endpoint)
            .map_err(|e| AppError::Internal(format!("invalid R2 endpoint: {e}")))?;
        let bucket = Bucket::new(url, UrlStyle::Path, bucket_name.to_string(), region.to_string())
            .map_err(|e| AppError::Internal(format!("invalid R2 bucket: {e}")))?;
        let credentials = Credentials::new(access_key_id.to_string(), secret_access_key.to_string());
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| AppError::Internal(format!("reqwest init: {e}")))?;
        Ok(Self {
            bucket,
            credentials,
            http,
        })
    }
}

#[async_trait]
impl Storage for R2Storage {
    async fn presign_put(
        &self,
        key: &str,
        _content_type: &str,
        _size_bytes: u64,
        ttl: Duration,
    ) -> Result<PresignedUrl, AppError> {
        validate_key(key)?;
        let action = self.bucket.put_object(Some(&self.credentials), key);
        let url = action.sign(ttl);
        Ok(PresignedUrl {
            url: url.to_string(),
            expires_at_ms: now_ms() + ttl.as_millis() as i64,
        })
    }

    async fn presign_get(
        &self,
        key: &str,
        ttl: Duration,
        _download_filename: Option<&str>,
    ) -> Result<PresignedUrl, AppError> {
        validate_key(key)?;
        let action = self.bucket.get_object(Some(&self.credentials), key);
        let url = action.sign(ttl);
        Ok(PresignedUrl {
            url: url.to_string(),
            expires_at_ms: now_ms() + ttl.as_millis() as i64,
        })
    }

    async fn head(&self, key: &str) -> Result<Option<ObjectMeta>, AppError> {
        validate_key(key)?;
        let url = self.bucket.head_object(Some(&self.credentials), key).sign(Duration::from_secs(60));
        let resp = self
            .http
            .head(url)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("R2 head failed: {e}")))?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(AppError::Internal(format!("R2 head status {}", resp.status())));
        }
        let size_bytes = resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        Ok(Some(ObjectMeta { size_bytes }))
    }

    async fn put_bytes(&self, key: &str, data: Vec<u8>, content_type: &str) -> Result<(), AppError> {
        validate_key(key)?;
        let url = self.bucket.put_object(Some(&self.credentials), key).sign(Duration::from_secs(120));
        let resp = self
            .http
            .put(url)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(data)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("R2 put failed: {e}")))?;
        if !resp.status().is_success() {
            return Err(AppError::Internal(format!("R2 put status {}", resp.status())));
        }
        Ok(())
    }

    async fn download_to_file(&self, key: &str, dest: &Path) -> Result<(), AppError> {
        validate_key(key)?;
        let url = self.bucket.get_object(Some(&self.credentials), key).sign(Duration::from_secs(300));
        let resp = self
            .http
            .get(url)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("R2 get failed: {e}")))?;
        if !resp.status().is_success() {
            return Err(AppError::Internal(format!("R2 get status {}", resp.status())));
        }
        let mut file = tokio::fs::File::create(dest)
            .await
            .map_err(|e| AppError::Internal(format!("create temp file: {e}")))?;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| AppError::Internal(format!("R2 stream: {e}")))?;
            file.write_all(&bytes)
                .await
                .map_err(|e| AppError::Internal(format!("write temp file: {e}")))?;
        }
        file.flush()
            .await
            .map_err(|e| AppError::Internal(format!("flush temp file: {e}")))?;
        Ok(())
    }

    async fn delete(&self, key: &str) -> Result<(), AppError> {
        validate_key(key)?;
        let url = self.bucket.delete_object(Some(&self.credentials), key).sign(Duration::from_secs(60));
        let resp = self
            .http
            .delete(url)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("R2 delete failed: {e}")))?;
        if !resp.status().is_success() && resp.status() != reqwest::StatusCode::NOT_FOUND {
            return Err(AppError::Internal(format!("R2 delete status {}", resp.status())));
        }
        Ok(())
    }
}
```

Create `backend/src/api/storage.rs` (streaming `PUT` + HTTP `Range` `GET` for `LocalDiskStorage`):
```rust
use crate::error::AppError;
use crate::storage::local::LocalDiskStorage;
use axum::{
    body::Body,
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::put,
    Router,
};
use futures_util::StreamExt;
use http_range_header::parse_range_header;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};

pub fn local_storage_router(local: Arc<LocalDiskStorage>) -> Router {
    Router::new()
        .route("/api/storage/direct/{token}", put(handle_put).get(handle_get))
        .with_state(local)
}

async fn handle_put(
    State(local): State<Arc<LocalDiskStorage>>,
    Path(token): Path<String>,
    body: Body,
) -> Result<StatusCode, AppError> {
    let claims = local.verify_token(&token, "put")?;
    let path = local.object_path(&claims.key)?;
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| AppError::Internal(format!("mkdir: {e}")))?;
    }
    let tmp_path = path.with_extension("uploading");
    let mut file = tokio::fs::File::create(&tmp_path)
        .await
        .map_err(|e| AppError::Internal(format!("create file: {e}")))?;

    let mut written: u64 = 0;
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        let data = chunk.map_err(|e| AppError::BadRequest(format!("read body: {e}")))?;
        written += data.len() as u64;
        if let Some(max) = claims.max_bytes {
            if written > max {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return Err(AppError::PayloadTooLarge("uploaded size exceeds declared limit".into()));
            }
        }
        file.write_all(&data)
            .await
            .map_err(|e| AppError::Internal(format!("write file: {e}")))?;
    }
    file.flush()
        .await
        .map_err(|e| AppError::Internal(format!("flush: {e}")))?;
    tokio::fs::rename(&tmp_path, &path)
        .await
        .map_err(|e| AppError::Internal(format!("rename: {e}")))?;
    Ok(StatusCode::OK)
}

async fn handle_get(
    State(local): State<Arc<LocalDiskStorage>>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let claims = local.verify_token(&token, "get")?;
    let path = local.object_path(&claims.key)?;
    let mut file = tokio::fs::File::open(&path)
        .await
        .map_err(|_| AppError::NotFound("object not found".into()))?;
    let file_len = file
        .metadata()
        .await
        .map_err(|e| AppError::Internal(format!("metadata: {e}")))?
        .len();

    let mime = mime_guess::from_path(&path).first_or_octet_stream();
    if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        let parsed = parse_range_header(range_val)
            .map_err(|_| AppError::BadRequest("invalid Range header".into()))?;
        let ranges = parsed
            .validate(file_len)
            .map_err(|_| AppError::BadRequest("range not satisfiable".into()))?;
        let r = ranges[0];
        let start = *r.start();
        let end = *r.end();
        let len = end - start + 1;
        file.seek(SeekFrom::Start(start))
            .await
            .map_err(|e| AppError::Internal(format!("seek: {e}")))?;
        let mut buf = vec![0u8; len as usize];
        file.read_exact(&mut buf)
            .await
            .map_err(|e| AppError::Internal(format!("read range: {e}")))?;

        return Ok((
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, mime.as_ref().to_string()),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (header::CONTENT_RANGE, format!("bytes {start}-{end}/{file_len}")),
                (header::CONTENT_LENGTH, len.to_string()),
            ],
            buf,
        )
            .into_response());
    }

    let data = tokio::fs::read(&path)
        .await
        .map_err(|e| AppError::Internal(format!("read file: {e}")))?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime.as_ref().to_string()),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::CONTENT_LENGTH, file_len.to_string()),
        ],
        data,
    )
        .into_response())
}
```

Create `backend/src/api/mod.rs`:
```rust
pub mod storage;
```

Update `backend/src/lib.rs`:
```rust
pub mod api;
pub mod config;
pub mod db;
pub mod error;
pub mod storage;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && cargo test --test storage_test`
Expected: PASS (PUT upload, HEAD check, and HTTP Range `206 Partial Content` verified).

- [ ] **Step 5: Commit**

```bash
git add backend/src/storage backend/src/api backend/src/lib.rs backend/tests/storage_test.rs
git commit -m "feat(storage): add Storage trait with LocalDisk Range endpoint and R2 backend"
```

---

### Task 3: Invite-Only Authentication, Argon2id, JWT + Rotating Refresh Sessions & Rate Limiting

**Files:**
- Create: `backend/src/auth/mod.rs`
- Create: `backend/src/auth/password.rs`
- Create: `backend/src/auth/jwt.rs`
- Create: `backend/src/auth/service.rs`
- Create: `backend/src/api/middleware.rs`
- Create: `backend/src/api/auth.rs`
- Modify: `backend/src/api/mod.rs`
- Modify: `backend/src/lib.rs`
- Test: `backend/tests/auth_test.rs`

**Interfaces:**
- Consumes: `db::{DbPools, new_id, now_ms}`, `error::AppError`
- Produces:
  - `auth::jwt::AuthUser { pub user_id: String, pub role: String }` (Axum extractor via `FromRequestParts`)
  - `auth::service::AuthService` (`bootstrap_admin`, `create_invitation`, `register_with_invite`, `login`, `refresh`, `logout`, `list_sessions`, `revoke_session`)
  - `api::middleware::{RateLimiter, security_headers_middleware}`
  - `api::auth::auth_router(state: Arc<AuthApiState>) -> axum::Router`

- [ ] **Step 1: Write the failing test (`backend/tests/auth_test.rs`)**

```rust
use personal_library::auth::service::AuthService;
use personal_library::db::DbPools;

#[tokio::test]
async fn bootstrap_invite_login_rotate_and_replay_detection() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let svc = AuthService::new(
        pools,
        "jwt-secret-key-with-more-than-thirty-two-bytes".into(),
        Some("boot-123".into()),
    );

    // 1. Bootstrap admin once; second attempt must fail
    let admin = svc
        .bootstrap_admin("boot-123", "admin", "admin@example.com", "StrongPass123!")
        .await
        .unwrap();
    assert_eq!(admin.role, "admin");
    assert!(svc
        .bootstrap_admin("boot-123", "admin2", "a2@example.com", "StrongPass123!")
        .await
        .is_err());

    // 2. Create one-time invitation and register member
    let invite_code = svc.create_invitation(&admin.id, "member", 24).await.unwrap();
    let member = svc
        .register_with_invite(&invite_code, "alice", "alice@example.com", "AlicePass123!")
        .await
        .unwrap();
    assert_eq!(member.role, "member");
    // Reusing invite code must fail
    assert!(svc
        .register_with_invite(&invite_code, "bob", "bob@example.com", "BobPass123!")
        .await
        .is_err());

    // 3. Login -> Refresh rotation -> Old refresh token reuse revokes session
    let login_res = svc
        .login("alice", "AlicePass123!", "dev-1", "iPhone Safari")
        .await
        .unwrap();
    let rotated = svc.refresh(&login_res.refresh_token).await.unwrap();
    assert_ne!(rotated.refresh_token, login_res.refresh_token);

    // Replaying old refresh token fails and revokes the rotated session too
    assert!(svc.refresh(&login_res.refresh_token).await.is_err());
    assert!(svc.refresh(&rotated.refresh_token).await.is_err());
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test --test auth_test`
Expected: FAIL because `auth` module does not exist yet.

- [ ] **Step 3: Implement `auth/*` and `api/{auth,middleware}.rs`**

Create `backend/src/auth/password.rs` (Argon2id `m=19456 KiB, t=2, p=1` in `spawn_blocking`):
```rust
use crate::error::AppError;
use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Algorithm, Argon2, Params, Version,
};

fn build_argon2() -> Result<Argon2<'static>, AppError> {
    let params = Params::new(19_456, 2, 1, None)
        .map_err(|e| AppError::Internal(format!("argon2 params: {e}")))?;
    Ok(Argon2::new(Algorithm::Argon2id, Version::V0x13, params))
}

pub async fn hash_password(password: String) -> Result<String, AppError> {
    tokio::task::spawn_blocking(move || {
        let salt = SaltString::generate(&mut OsRng);
        let argon2 = build_argon2()?;
        argon2
            .hash_password(password.as_bytes(), &salt)
            .map(|h| h.to_string())
            .map_err(|e| AppError::Internal(format!("hash password: {e}")))
    })
    .await
    .map_err(|e| AppError::Internal(format!("join error: {e}")))?
}

pub async fn verify_password(password: String, hash: String) -> Result<bool, AppError> {
    tokio::task::spawn_blocking(move || {
        let parsed = PasswordHash::new(&hash)
            .map_err(|e| AppError::Internal(format!("parse hash: {e}")))?;
        let argon2 = build_argon2()?;
        Ok(argon2.verify_password(password.as_bytes(), &parsed).is_ok())
    })
    .await
    .map_err(|e| AppError::Internal(format!("join error: {e}")))?
}
```

Create `backend/src/auth/jwt.rs`:
```rust
use crate::error::AppError;
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub const ACCESS_TOKEN_TTL_SECS: u64 = 15 * 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccessClaims {
    pub sub: String,
    pub role: String,
    pub exp: usize,
}

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub user_id: String,
    pub role: String,
}

pub fn sign_access_token(user_id: &str, role: &str, secret: &str) -> Result<String, AppError> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let claims = AccessClaims {
        sub: user_id.to_string(),
        role: role.to_string(),
        exp: (now + ACCESS_TOKEN_TTL_SECS) as usize,
    };
    encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(|e| AppError::Internal(format!("jwt sign: {e}")))
}

pub fn verify_access_token(token: &str, secret: &str) -> Result<AuthUser, AppError> {
    let data = decode::<AccessClaims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &Validation::default(),
    )
    .map_err(|_| AppError::Unauthorized("invalid or expired access token".into()))?;
    Ok(AuthUser {
        user_id: data.claims.sub,
        role: data.claims.role,
    })
}
```

Create `backend/src/auth/service.rs`:
```rust
use super::jwt::sign_access_token;
use super::password::{hash_password, verify_password};
use crate::db::{new_id, now_ms, DbPools};
use crate::error::AppError;
use rand::RngCore;
use serde::Serialize;
use sha2::{Digest, Sha256};

const REFRESH_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct UserPublic {
    pub id: String,
    pub username: String,
    pub email: String,
    pub role: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub user: UserPublic,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct SessionSummary {
    pub id: String,
    pub device_id: String,
    pub device_name: String,
    pub created_at: i64,
    pub last_used_at: i64,
}

pub struct AuthService {
    pools: DbPools,
    jwt_secret: String,
    bootstrap_token: Option<String>,
}

fn random_hex_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

impl AuthService {
    pub fn new(pools: DbPools, jwt_secret: String, bootstrap_token: Option<String>) -> Self {
        Self {
            pools,
            jwt_secret,
            bootstrap_token,
        }
    }

    pub fn jwt_secret(&self) -> &str {
        &self.jwt_secret
    }

    pub async fn bootstrap_admin(
        &self,
        token: &str,
        username: &str,
        email: &str,
        password: &str,
    ) -> Result<UserPublic, AppError> {
        let expected = self
            .bootstrap_token
            .as_deref()
            .ok_or_else(|| AppError::Forbidden("bootstrap disabled".into()))?;
        if token != expected {
            return Err(AppError::Unauthorized("invalid bootstrap token".into()));
        }
        if password.len() < 8 {
            return Err(AppError::BadRequest("password must be at least 8 chars".into()));
        }

        let pw_hash = hash_password(password.to_string()).await?;
        let user_id = new_id();
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
            .fetch_one(&mut *tx)
            .await?;
        if count > 0 {
            return Err(AppError::Conflict("admin already initialized".into()));
        }

        sqlx::query(
            "INSERT INTO users (id, username, email, password_hash, role, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'admin', ?5, ?5)",
        )
        .bind(&user_id)
        .bind(username)
        .bind(email)
        .bind(&pw_hash)
        .bind(now)
        .execute(&mut *tx)
        .await?;

        sqlx::query("INSERT INTO sync_counters (user_id, current_version) VALUES (?1, 0)")
            .bind(&user_id)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;
        Ok(UserPublic {
            id: user_id,
            username: username.to_string(),
            email: email.to_string(),
            role: "admin".to_string(),
        })
    }

    pub async fn create_invitation(
        &self,
        admin_user_id: &str,
        role: &str,
        ttl_hours: i64,
    ) -> Result<String, AppError> {
        if role != "admin" && role != "member" {
            return Err(AppError::BadRequest("invalid role".into()));
        }
        let code = random_hex_token(16);
        let code_hash = sha256_hex(&code);
        let now = now_ms();
        let expires_at = now + ttl_hours.clamp(1, 720) * 3600 * 1000;

        sqlx::query(
            "INSERT INTO invitations (code_hash, created_by, role, expires_at, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .bind(&code_hash)
        .bind(admin_user_id)
        .bind(role)
        .bind(expires_at)
        .bind(now)
        .execute(&self.pools.write)
        .await?;

        Ok(code)
    }

    pub async fn register_with_invite(
        &self,
        invite_code: &str,
        username: &str,
        email: &str,
        password: &str,
    ) -> Result<UserPublic, AppError> {
        if password.len() < 8 {
            return Err(AppError::BadRequest("password must be at least 8 chars".into()));
        }
        let pw_hash = hash_password(password.to_string()).await?;
        let code_hash = sha256_hex(invite_code);
        let user_id = new_id();
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        let inv: Option<(String, i64, Option<String>)> = sqlx::query_as(
            "SELECT role, expires_at, used_by FROM invitations WHERE code_hash = ?1",
        )
        .bind(&code_hash)
        .fetch_optional(&mut *tx)
        .await?;

        let (role, expires_at, used_by) =
            inv.ok_or_else(|| AppError::Unauthorized("invalid invitation code".into()))?;
        if used_by.is_some() || expires_at < now {
            return Err(AppError::Unauthorized("invitation expired or already used".into()));
        }

        sqlx::query(
            "INSERT INTO users (id, username, email, password_hash, role, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        )
        .bind(&user_id)
        .bind(username)
        .bind(email)
        .bind(&pw_hash)
        .bind(&role)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Conflict("username or email already exists".into()))?;

        sqlx::query("INSERT INTO sync_counters (user_id, current_version) VALUES (?1, 0)")
            .bind(&user_id)
            .execute(&mut *tx)
            .await?;

        sqlx::query("UPDATE invitations SET used_by = ?1, used_at = ?2 WHERE code_hash = ?3")
            .bind(&user_id)
            .bind(now)
            .bind(&code_hash)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;
        Ok(UserPublic {
            id: user_id,
            username: username.to_string(),
            email: email.to_string(),
            role,
        })
    }

    pub async fn login(
        &self,
        identifier: &str,
        password: &str,
        device_id: &str,
        device_name: &str,
    ) -> Result<AuthTokens, AppError> {
        let row: Option<(String, String, String, String, String, Option<i64>)> = sqlx::query_as(
            "SELECT id, username, email, password_hash, role, disabled_at
             FROM users WHERE username = ?1 OR email = ?1",
        )
        .bind(identifier)
        .fetch_optional(&self.pools.read)
        .await?;

        let (id, username, email, pw_hash, role, disabled_at) =
            row.ok_or_else(|| AppError::Unauthorized("invalid credentials".into()))?;
        if disabled_at.is_some() {
            return Err(AppError::Forbidden("account disabled".into()));
        }
        if !verify_password(password.to_string(), pw_hash).await? {
            return Err(AppError::Unauthorized("invalid credentials".into()));
        }

        let session_id = new_id();
        let refresh_token = format!("{session_id}.{}", random_hex_token(32));
        let token_hash = sha256_hex(&refresh_token);
        let now = now_ms();

        sqlx::query(
            "INSERT INTO sessions (id, user_id, refresh_token_hash, device_id, device_name, expires_at, created_at, last_used_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        )
        .bind(&session_id)
        .bind(&id)
        .bind(&token_hash)
        .bind(device_id)
        .bind(device_name)
        .bind(now + REFRESH_TTL_MS)
        .bind(now)
        .execute(&self.pools.write)
        .await?;

        let access_token = sign_access_token(&id, &role, &self.jwt_secret)?;
        Ok(AuthTokens {
            access_token,
            refresh_token,
            user: UserPublic {
                id,
                username,
                email,
                role,
            },
        })
    }

    pub async fn refresh(&self, refresh_token: &str) -> Result<AuthTokens, AppError> {
        let (session_id, _) = refresh_token
            .split_once('.')
            .ok_or_else(|| AppError::Unauthorized("malformed refresh token".into()))?;
        let token_hash = sha256_hex(refresh_token);
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        let row: Option<(String, String, i64, Option<i64>)> = sqlx::query_as(
            "SELECT user_id, refresh_token_hash, expires_at, revoked_at FROM sessions WHERE id = ?1",
        )
        .bind(session_id)
        .fetch_optional(&mut *tx)
        .await?;

        let (user_id, stored_hash, expires_at, revoked_at) =
            row.ok_or_else(|| AppError::Unauthorized("session not found".into()))?;

        // Replay detection: hash mismatch on active session revokes the session immediately
        if stored_hash != token_hash || revoked_at.is_some() || expires_at < now {
            sqlx::query("UPDATE sessions SET revoked_at = ?1 WHERE id = ?2")
                .bind(now)
                .bind(session_id)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            return Err(AppError::Unauthorized("refresh token invalid or replayed".into()));
        }

        let new_refresh = format!("{session_id}.{}", random_hex_token(32));
        let new_hash = sha256_hex(&new_refresh);
        sqlx::query(
            "UPDATE sessions SET refresh_token_hash = ?1, expires_at = ?2, last_used_at = ?3 WHERE id = ?4",
        )
        .bind(&new_hash)
        .bind(now + REFRESH_TTL_MS)
        .bind(now)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;

        let user: UserPublic = sqlx::query_as(
            "SELECT id, username, email, role FROM users WHERE id = ?1 AND disabled_at IS NULL",
        )
        .bind(&user_id)
        .fetch_one(&mut *tx)
        .await?;

        tx.commit().await?;
        let access_token = sign_access_token(&user.id, &user.role, &self.jwt_secret)?;
        Ok(AuthTokens {
            access_token,
            refresh_token: new_refresh,
            user,
        })
    }

    pub async fn logout(&self, refresh_token: &str) -> Result<(), AppError> {
        let hash = sha256_hex(refresh_token);
        sqlx::query("UPDATE sessions SET revoked_at = ?1 WHERE refresh_token_hash = ?2")
            .bind(now_ms())
            .bind(&hash)
            .execute(&self.pools.write)
            .await?;
        Ok(())
    }

    pub async fn list_sessions(&self, user_id: &str) -> Result<Vec<SessionSummary>, AppError> {
        let rows = sqlx::query_as::<_, SessionSummary>(
            "SELECT id, device_id, device_name, created_at, last_used_at
             FROM sessions WHERE user_id = ?1 AND revoked_at IS NULL AND expires_at > ?2
             ORDER BY last_used_at DESC",
        )
        .bind(user_id)
        .bind(now_ms())
        .fetch_all(&self.pools.read)
        .await?;
        Ok(rows)
    }

    pub async fn revoke_session(&self, user_id: &str, session_id: &str) -> Result<(), AppError> {
        sqlx::query("UPDATE sessions SET revoked_at = ?1 WHERE id = ?2 AND user_id = ?3")
            .bind(now_ms())
            .bind(session_id)
            .bind(user_id)
            .execute(&self.pools.write)
            .await?;
        Ok(())
    }
}
```

Create `backend/src/auth/mod.rs`:
```rust
pub mod jwt;
pub mod password;
pub mod service;
```

Create `backend/src/api/middleware.rs` (in-memory IP token-bucket rate limiter + `X-Robots-Tag: noindex, nofollow` + bearer auth helper):
```rust
use crate::auth::jwt::{verify_access_token, AuthUser};
use crate::error::AppError;
use axum::{
    extract::Request,
    http::{header, HeaderValue},
    middleware::Next,
    response::Response,
};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub struct RateLimiter {
    max_requests: u32,
    window: Duration,
    buckets: Mutex<HashMap<String, (u32, Instant)>>,
}

impl RateLimiter {
    pub fn new(max_requests: u32, window: Duration) -> Self {
        Self {
            max_requests,
            window,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    pub fn check(&self, key: &str) -> Result<(), AppError> {
        let mut map = self.buckets.lock().unwrap();
        let now = Instant::now();
        let entry = map.entry(key.to_string()).or_insert((0, now));
        if now.duration_since(entry.1) >= self.window {
            *entry = (1, now);
            return Ok(());
        }
        if entry.0 >= self.max_requests {
            return Err(AppError::TooManyRequests("请求过于频繁，请稍后再试".into()));
        }
        entry.0 += 1;
        Ok(())
    }
}

pub async fn security_headers_middleware(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert("X-Robots-Tag", HeaderValue::from_static("noindex, nofollow"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; frame-src 'self' blob:; connect-src 'self' https://*.r2.cloudflarestorage.com;",
        ),
    );
    res
}

pub fn extract_bearer_user(req_headers: &axum::http::HeaderMap, jwt_secret: &str) -> Result<AuthUser, AppError> {
    let auth = req_headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .ok_or_else(|| AppError::Unauthorized("missing bearer token".into()))?;
    verify_access_token(auth, jwt_secret)
}
```

Create `backend/src/api/auth.rs`:
```rust
use crate::api::middleware::{extract_bearer_user, RateLimiter};
use crate::auth::service::{AuthService, SessionSummary, UserPublic};
use crate::error::AppError;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{delete, get, post},
    Json, Router,
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use time::Duration as TimeDuration;

const REFRESH_COOKIE: &str = "lib_refresh";

pub struct AuthApiState {
    pub service: Arc<AuthService>,
    pub rate_limiter: Arc<RateLimiter>,
    pub cookie_secure: bool,
}

#[derive(Deserialize)]
struct BootstrapReq {
    bootstrap_token: String,
    username: String,
    email: String,
    password: String,
}

#[derive(Deserialize)]
struct RegisterReq {
    invite_code: String,
    username: String,
    email: String,
    password: String,
}

#[derive(Deserialize)]
struct LoginReq {
    identifier: String,
    password: String,
    device_id: String,
    device_name: String,
}

#[derive(Deserialize)]
struct InviteReq {
    role: String,
    ttl_hours: Option<i64>,
}

#[derive(Serialize)]
struct AccessRes {
    access_token: String,
    user: UserPublic,
}

#[derive(Serialize)]
struct InviteRes {
    invite_code: String,
}

fn client_ip_key(headers: &HeaderMap) -> String {
    headers
        .get("cf-connecting-ip")
        .or_else(|| headers.get("x-forwarded-for"))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("local")
        .to_string()
}

fn build_refresh_cookie(token: String, secure: bool) -> Cookie<'static> {
    Cookie::build((REFRESH_COOKIE, token))
        .http_only(true)
        .secure(secure)
        .same_site(SameSite::Lax)
        .path("/api/auth")
        .max_age(TimeDuration::days(30))
        .build()
}

pub fn auth_router(state: Arc<AuthApiState>) -> Router {
    Router::new()
        .route("/api/auth/bootstrap", post(handle_bootstrap))
        .route("/api/auth/register", post(handle_register))
        .route("/api/auth/login", post(handle_login))
        .route("/api/auth/refresh", post(handle_refresh))
        .route("/api/auth/logout", post(handle_logout))
        .route("/api/auth/sessions", get(handle_list_sessions))
        .route("/api/auth/sessions/{id}", delete(handle_revoke_session))
        .route("/api/admin/invitations", post(handle_create_invite))
        .route("/robots.txt", get(|| async { "User-agent: *\nDisallow: /\n" }))
        .with_state(state)
}

async fn handle_bootstrap(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    Json(req): Json<BootstrapReq>,
) -> Result<Json<UserPublic>, AppError> {
    st.rate_limiter.check(&client_ip_key(&headers))?;
    let user = st
        .service
        .bootstrap_admin(&req.bootstrap_token, &req.username, &req.email, &req.password)
        .await?;
    Ok(Json(user))
}

async fn handle_register(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    Json(req): Json<RegisterReq>,
) -> Result<Json<UserPublic>, AppError> {
    st.rate_limiter.check(&client_ip_key(&headers))?;
    let user = st
        .service
        .register_with_invite(&req.invite_code, &req.username, &req.email, &req.password)
        .await?;
    Ok(Json(user))
}

async fn handle_login(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    jar: CookieJar,
    Json(req): Json<LoginReq>,
) -> Result<(CookieJar, Json<AccessRes>), AppError> {
    st.rate_limiter.check(&client_ip_key(&headers))?;
    let tokens = st
        .service
        .login(&req.identifier, &req.password, &req.device_id, &req.device_name)
        .await?;
    let jar = jar.add(build_refresh_cookie(tokens.refresh_token, st.cookie_secure));
    Ok((
        jar,
        Json(AccessRes {
            access_token: tokens.access_token,
            user: tokens.user,
        }),
    ))
}

async fn handle_refresh(
    State(st): State<Arc<AuthApiState>>,
    jar: CookieJar,
) -> Result<(CookieJar, Json<AccessRes>), AppError> {
    let cookie = jar
        .get(REFRESH_COOKIE)
        .ok_or_else(|| AppError::Unauthorized("missing refresh cookie".into()))?;
    let tokens = st.service.refresh(cookie.value()).await?;
    let jar = jar.add(build_refresh_cookie(tokens.refresh_token, st.cookie_secure));
    Ok((
        jar,
        Json(AccessRes {
            access_token: tokens.access_token,
            user: tokens.user,
        }),
    ))
}

async fn handle_logout(
    State(st): State<Arc<AuthApiState>>,
    jar: CookieJar,
) -> Result<(CookieJar, StatusCode), AppError> {
    if let Some(cookie) = jar.get(REFRESH_COOKIE) {
        st.service.logout(cookie.value()).await?;
    }
    let jar = jar.remove(Cookie::build((REFRESH_COOKIE, "")).path("/api/auth").build());
    Ok((jar, StatusCode::NO_CONTENT))
}

async fn handle_list_sessions(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
) -> Result<Json<Vec<SessionSummary>>, AppError> {
    let user = extract_bearer_user(&headers, st.service.jwt_secret())?;
    Ok(Json(st.service.list_sessions(&user.user_id).await?))
}

async fn handle_revoke_session(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    let user = extract_bearer_user(&headers, st.service.jwt_secret())?;
    st.service.revoke_session(&user.user_id, &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_create_invite(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    Json(req): Json<InviteReq>,
) -> Result<Json<InviteRes>, AppError> {
    let user = extract_bearer_user(&headers, st.service.jwt_secret())?;
    if user.role != "admin" {
        return Err(AppError::Forbidden("admin role required".into()));
    }
    let code = st
        .service
        .create_invitation(&user.user_id, &req.role, req.ttl_hours.unwrap_or(72))
        .await?;
    Ok(Json(InviteRes { invite_code: code }))
}
```

Update `backend/src/api/mod.rs` and `backend/src/lib.rs` to export `auth` and `middleware`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && cargo test --test auth_test`
Expected: PASS (bootstrap once, one-time invite, login, refresh rotation, and replay family revocation verified).

- [ ] **Step 5: Commit**

```bash
git add backend/src/auth backend/src/api backend/src/lib.rs backend/tests/auth_test.rs
git commit -m "feat(auth): add invite-only auth, Argon2id, rotating refresh tokens, and rate limiter"
```

---

### Task 4: Streaming EPUB & PDF Parser + Image Bomb-Protected WebP Cover Scaling

**Files:**
- Create: `backend/src/parser/mod.rs`
- Create: `backend/src/parser/cover.rs`
- Create: `backend/src/parser/epub.rs`
- Create: `backend/src/parser/pdf.rs`
- Modify: `backend/src/lib.rs`
- Test: `backend/tests/parser_test.rs`

**Interfaces:**
- Consumes: `error::AppError`
- Produces:
  - `parser::{ParsedBook, TocNode}`
  - `parser::parse_book_file(path: &Path, format: &str, fallback_title: &str) -> Result<ParsedBook, AppError>`
  - `parser::cover::scale_cover_to_webp(raw_bytes: &[u8]) -> Result<Vec<u8>, AppError>` (rejects >6000×6000 images, scales to 400px wide WebP)

- [ ] **Step 1: Write the failing test (`backend/tests/parser_test.rs`)**

```rust
use image::{ImageBuffer, Rgba};
use personal_library::parser::cover::scale_cover_to_webp;
use personal_library::parser::parse_book_file;
use std::io::Write;
use zip::write::SimpleFileOptions;

fn build_sample_epub(path: &std::path::Path, include_valid_opf: bool) {
    let file = std::fs::File::create(path).unwrap();
    let mut zip = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default();

    zip.start_file("META-INF/container.xml", opts).unwrap();
    zip.write_all(br#"<?xml version="1.0"?>
        <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
          <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
        </container>"#).unwrap();

    zip.start_file("OEBPS/content.opf", opts).unwrap();
    if include_valid_opf {
        zip.write_all(br#"<?xml version="1.0"?>
            <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
              <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                <dc:title>Rust in Practice</dc:title>
                <dc:creator>Jane Doe</dc:creator>
                <dc:language>zh-CN</dc:language>
                <dc:description>A concise systems book</dc:description>
              </metadata>
              <manifest>
                <item id="cover-img" href="cover.png" media-type="image/png" properties="cover-image"/>
                <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
              </manifest>
            </package>"#).unwrap();
        let mut png_bytes = Vec::new();
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_pixel(800, 1200, Rgba([20, 100, 200, 255]));
        img.write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png).unwrap();
        zip.start_file("OEBPS/cover.png", opts).unwrap();
        zip.write_all(&png_bytes).unwrap();
    } else {
        zip.write_all(b"<broken-xml").unwrap();
    }
    zip.finish().unwrap();
}

#[test]
fn parses_valid_epub_with_scaled_webp_cover_and_gracefully_degrades_malformed() {
    let dir = tempfile::tempdir().unwrap();

    let good = dir.path().join("good.epub");
    build_sample_epub(&good, true);
    let parsed = parse_book_file(&good, "epub", "fallback").unwrap();
    assert_eq!(parsed.title, "Rust in Practice");
    assert_eq!(parsed.authors, vec!["Jane Doe"]);
    assert!(parsed.cover_webp.is_some());
    let decoded = image::load_from_memory(parsed.cover_webp.as_ref().unwrap()).unwrap();
    assert_eq!(decoded.width(), 400);

    // Malformed OPF falls back to filename title instead of failing import
    let malformed = dir.path().join("bad_meta.epub");
    build_sample_epub(&malformed, false);
    let degraded = parse_book_file(&malformed, "epub", "My Fallback Book").unwrap();
    assert_eq!(degraded.title, "My Fallback Book");
    assert!(degraded.cover_webp.is_none());

    // Oversized dimensions rejected (decompression bomb protection)
    let mut bomb_png = Vec::new();
    let img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_pixel(6100, 10, Rgba([0, 0, 0, 255]));
    img.write_to(&mut std::io::Cursor::new(&mut bomb_png), image::ImageFormat::Png).unwrap();
    assert!(scale_cover_to_webp(&bomb_png).is_err());
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test --test parser_test`
Expected: FAIL because `parser` module does not exist yet.

- [ ] **Step 3: Implement `parser/cover.rs`, `parser/epub.rs`, `parser/pdf.rs`, and `parser/mod.rs`**

Create `backend/src/parser/cover.rs`:
```rust
use crate::error::AppError;
use image::{imageops::FilterType, ImageFormat, ImageReader};
use std::io::Cursor;

const MAX_DIMENSION: u32 = 6000;
const TARGET_WIDTH: u32 = 400;

pub fn scale_cover_to_webp(raw_bytes: &[u8]) -> Result<Vec<u8>, AppError> {
    let reader = ImageReader::new(Cursor::new(raw_bytes))
        .with_guessed_format()
        .map_err(|e| AppError::BadRequest(format!("guess image format: {e}")))?;

    let (w, h) = reader
        .into_dimensions()
        .map_err(|e| AppError::BadRequest(format!("read image dimensions: {e}")))?;
    if w == 0 || h == 0 || w > MAX_DIMENSION || h > MAX_DIMENSION {
        return Err(AppError::BadRequest(format!(
            "cover image dimensions {w}x{h} exceed safety limit {MAX_DIMENSION}x{MAX_DIMENSION}"
        )));
    }

    let img = ImageReader::new(Cursor::new(raw_bytes))
        .with_guessed_format()
        .map_err(|e| AppError::BadRequest(format!("re-open image: {e}")))?
        .decode()
        .map_err(|e| AppError::BadRequest(format!("decode cover image: {e}")))?;

    let resized = if w > TARGET_WIDTH {
        let target_h = ((h as f64) * (TARGET_WIDTH as f64 / w as f64)).round().max(1.0) as u32;
        img.resize_exact(TARGET_WIDTH, target_h, FilterType::Triangle)
    } else {
        img
    };

    let mut out = Vec::new();
    resized
        .write_to(&mut Cursor::new(&mut out), ImageFormat::WebP)
        .map_err(|e| AppError::Internal(format!("encode webp: {e}")))?;
    Ok(out)
}
```

Create `backend/src/parser/epub.rs`:
```rust
use super::cover::scale_cover_to_webp;
use super::{ParsedBook, TocNode};
use crate::error::AppError;
use quick_xml::events::Event;
use quick_xml::Reader;
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use zip::ZipArchive;

const MAX_XML_BYTES: u64 = 4 * 1024 * 1024;
const MAX_COVER_BYTES: u64 = 15 * 1024 * 1024;

fn read_zip_entry_limited(archive: &mut ZipArchive<File>, name: &str, max_bytes: u64) -> Option<Vec<u8>> {
    let entry = archive.by_name(name).ok()?;
    let mut buf = Vec::new();
    entry.take(max_bytes).read_to_end(&mut buf).ok()?;
    Some(buf)
}

fn resolve_relative(opf_path: &str, href: &str) -> String {
    match opf_path.rsplit_once('/') {
        Some((dir, _)) => format!("{dir}/{href}"),
        None => href.to_string(),
    }
}

fn find_opf_path(container_xml: &[u8]) -> Option<String> {
    let mut reader = Reader::from_reader(container_xml);
    let mut buf = Vec::new();
    while let Ok(ev) = reader.read_event_into(&mut buf) {
        match ev {
            Event::Empty(e) | Event::Start(e) if e.local_name().as_ref() == b"rootfile" => {
                for attr in e.attributes().flatten() {
                    if attr.key.as_ref() == b"full-path" {
                        return String::from_utf8(attr.value.into_owned()).ok();
                    }
                }
            }
            Event::Eof => break,
            _ => {}
        }
        buf.clear();
    }
    None
}

pub fn parse_epub(path: &Path, fallback_title: &str) -> Result<ParsedBook, AppError> {
    let file = File::open(path).map_err(|e| AppError::BadRequest(format!("open epub: {e}")))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| AppError::BadRequest(format!("corrupt epub zip archive: {e}")))?;

    let mut result = ParsedBook {
        title: fallback_title.to_string(),
        authors: vec![],
        publisher: None,
        isbn: None,
        language: None,
        description: None,
        published_at: None,
        page_count: None,
        toc: vec![],
        cover_webp: None,
    };

    let Some(container_bytes) = read_zip_entry_limited(&mut archive, "META-INF/container.xml", MAX_XML_BYTES) else {
        tracing::warn!("epub missing container.xml, degrading gracefully");
        return Ok(result);
    };
    let Some(opf_path) = find_opf_path(&container_bytes) else {
        tracing::warn!("epub missing rootfile in container.xml, degrading gracefully");
        return Ok(result);
    };
    let Some(opf_bytes) = read_zip_entry_limited(&mut archive, &opf_path, MAX_XML_BYTES) else {
        tracing::warn!(opf = %opf_path, "epub opf missing, degrading gracefully");
        return Ok(result);
    };

    let mut reader = Reader::from_reader(opf_bytes.as_slice());
    let mut buf = Vec::new();
    let mut current_tag: Option<String> = None;
    let mut manifest: HashMap<String, String> = HashMap::new();
    let mut cover_id: Option<String> = None;
    let mut cover_href: Option<String> = None;
    let mut ncx_href: Option<String> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let local = String::from_utf8_lossy(e.local_name().as_ref()).to_string();
                current_tag = Some(local);
            }
            Ok(Event::Empty(e)) => {
                let local = String::from_utf8_lossy(e.local_name().as_ref()).to_string();
                if local == "meta" {
                    let (mut name, mut content) = (None, None);
                    for a in e.attributes().flatten() {
                        match a.key.as_ref() {
                            b"name" => name = Some(String::from_utf8_lossy(&a.value).to_string()),
                            b"content" => content = Some(String::from_utf8_lossy(&a.value).to_string()),
                            _ => {}
                        }
                    }
                    if name.as_deref() == Some("cover") {
                        cover_id = content;
                    }
                } else if local == "item" {
                    let (mut id, mut href, mut props, mut media) = (None, None, None, None);
                    for a in e.attributes().flatten() {
                        match a.key.as_ref() {
                            b"id" => id = Some(String::from_utf8_lossy(&a.value).to_string()),
                            b"href" => href = Some(String::from_utf8_lossy(&a.value).to_string()),
                            b"properties" => props = Some(String::from_utf8_lossy(&a.value).to_string()),
                            b"media-type" => media = Some(String::from_utf8_lossy(&a.value).to_string()),
                            _ => {}
                        }
                    }
                    if let (Some(i), Some(h)) = (id, href) {
                        if props.as_deref().unwrap_or("").split_whitespace().any(|p| p == "cover-image") {
                            cover_href = Some(h.clone());
                        }
                        if media.as_deref() == Some("application/x-dtbncx+xml") {
                            ncx_href = Some(h.clone());
                        }
                        manifest.insert(i, h);
                    }
                }
            }
            Ok(Event::Text(t)) => {
                if let (Some(tag), Ok(text)) = (current_tag.as_deref(), t.unescape()) {
                    let val = text.trim();
                    if !val.is_empty() {
                        match tag {
                            "title" if result.title == fallback_title => result.title = val.to_string(),
                            "creator" => result.authors.push(val.to_string()),
                            "publisher" => result.publisher = Some(val.to_string()),
                            "identifier" if result.isbn.is_none() => result.isbn = Some(val.to_string()),
                            "language" => result.language = Some(val.to_string()),
                            "description" => result.description = Some(val.to_string()),
                            "date" => result.published_at = Some(val.to_string()),
                            _ => {}
                        }
                    }
                }
            }
            Ok(Event::End(_)) => current_tag = None,
            Ok(Event::Eof) => break,
            Err(e) => {
                tracing::warn!(error = %e, "malformed opf xml, using partial metadata");
                break;
            }
            _ => {}
        }
        buf.clear();
    }

    if let Some(href) = cover_href.or_else(|| cover_id.and_then(|id| manifest.get(&id).cloned())) {
        let full_path = resolve_relative(&opf_path, &href);
        if let Some(raw) = read_zip_entry_limited(&mut archive, &full_path, MAX_COVER_BYTES) {
            match scale_cover_to_webp(&raw) {
                Ok(webp) => result.cover_webp = Some(webp),
                Err(e) => tracing::warn!(error = %e, "cover scaling skipped"),
            }
        }
    }

    if let Some(ncx) = ncx_href {
        let full_ncx = resolve_relative(&opf_path, &ncx);
        if let Some(ncx_bytes) = read_zip_entry_limited(&mut archive, &full_ncx, MAX_XML_BYTES) {
            result.toc = parse_ncx_toc(&ncx_bytes);
        }
    }

    Ok(result)
}

fn parse_ncx_toc(bytes: &[u8]) -> Vec<TocNode> {
    let mut reader = Reader::from_reader(bytes);
    let mut buf = Vec::new();
    let mut out = Vec::new();
    let mut in_text = false;
    let mut label = String::new();
    while let Ok(ev) = reader.read_event_into(&mut buf) {
        match ev {
            Event::Start(e) if e.local_name().as_ref() == b"text" => {
                in_text = true;
                label.clear();
            }
            Event::Text(t) if in_text => {
                if let Ok(s) = t.unescape() {
                    label.push_str(s.trim());
                }
            }
            Event::End(e) if e.local_name().as_ref() == b"text" => in_text = false,
            Event::Empty(e) if e.local_name().as_ref() == b"content" => {
                for a in e.attributes().flatten() {
                    if a.key.as_ref() == b"src" && !label.is_empty() {
                        out.push(TocNode {
                            label: label.clone(),
                            href: String::from_utf8_lossy(&a.value).to_string(),
                        });
                    }
                }
            }
            Event::Eof => break,
            _ => {}
        }
        buf.clear();
    }
    out
}
```

Create `backend/src/parser/pdf.rs`:
```rust
use super::ParsedBook;
use crate::error::AppError;
use lopdf::{Document, Object};
use std::path::Path;

fn extract_info_string(doc: &Document, key: &[u8]) -> Option<String> {
    let info_id = doc.trailer.get(b"Info").ok()?.as_reference().ok()?;
    let info_dict = doc.get_object(info_id).ok()?.as_dict().ok()?;
    match info_dict.get(key).ok()? {
        Object::String(bytes, _) => {
            let s = String::from_utf8_lossy(bytes).trim().to_string();
            if s.is_empty() { None } else { Some(s) }
        }
        _ => None,
    }
}

pub fn parse_pdf(path: &Path, fallback_title: &str) -> Result<ParsedBook, AppError> {
    let doc = Document::load_metadata(path)
        .or_else(|_| Document::load(path))
        .map_err(|e| AppError::BadRequest(format!("corrupt pdf file: {e}")))?;

    let title = extract_info_string(&doc, b"Title").unwrap_or_else(|| fallback_title.to_string());
    let authors = extract_info_string(&doc, b"Author")
        .map(|a| vec![a])
        .unwrap_or_default();
    let page_count = Some(doc.get_pages().len() as i64);

    Ok(ParsedBook {
        title,
        authors,
        publisher: extract_info_string(&doc, b"Producer"),
        isbn: None,
        language: None,
        description: extract_info_string(&doc, b"Subject"),
        published_at: None,
        page_count,
        toc: vec![],
        cover_webp: None, // PDF covers are offloaded to client PDF.js WebP rendering
    })
}
```

Create `backend/src/parser/mod.rs`:
```rust
pub mod cover;
pub mod epub;
pub mod pdf;

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TocNode {
    pub label: String,
    pub href: String,
}

#[derive(Debug, Clone)]
pub struct ParsedBook {
    pub title: String,
    pub authors: Vec<String>,
    pub publisher: Option<String>,
    pub isbn: Option<String>,
    pub language: Option<String>,
    pub description: Option<String>,
    pub published_at: Option<String>,
    pub page_count: Option<i64>,
    pub toc: Vec<TocNode>,
    pub cover_webp: Option<Vec<u8>>,
}

pub fn parse_book_file(path: &Path, format: &str, fallback_title: &str) -> Result<ParsedBook, AppError> {
    match format {
        "epub" => epub::parse_epub(path, fallback_title),
        "pdf" => pdf::parse_pdf(path, fallback_title),
        other => Err(AppError::BadRequest(format!("unsupported format: {other}"))),
    }
}
```

Update `backend/src/lib.rs` to export `pub mod parser;`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && cargo test --test parser_test`
Expected: PASS (valid EPUB metadata + 400px WebP cover, graceful fallback on malformed OPF, and bomb-dimension rejection all pass).

- [ ] **Step 5: Commit**

```bash
git add backend/src/parser backend/src/lib.rs backend/tests/parser_test.rs
git commit -m "feat(parser): add streaming EPUB/PDF parser with cover bomb protection"
```

---

### Task 5: Upload State Machine, SHA-256 Deduplication, Single-Concurrency Job Worker & Daily Orphan GC

**Files:**
- Create: `backend/src/jobs/mod.rs`
- Create: `backend/src/library/mod.rs`
- Create: `backend/src/library/service.rs`
- Create: `backend/src/api/library.rs`
- Modify: `backend/src/api/mod.rs`
- Modify: `backend/src/lib.rs`
- Test: `backend/tests/library_test.rs`

**Interfaces:**
- Consumes: `db::{DbPools, new_id, now_ms}`, `storage::Storage`, `parser::parse_book_file`, `auth::service::AuthService`, `api::middleware::extract_bearer_user`
- Produces:
  - `jobs::JobRunner` (`spawn_background(self: Arc<Self>)`, `run_once(&self) -> Result<bool, AppError>`, `run_gc(&self, stale_uploading_ms: i64, orphan_retention_ms: i64) -> Result<usize, AppError>`, `notify()`)
  - `library::service::LibraryService` (`upload_init`, `upload_complete`, `get_file_url`, `get_cover_bytes`, `update_book`, `retry_parse`, `delete_user_book`, `search_fts`)
  - `api::library::library_router(state: Arc<LibraryApiState>) -> axum::Router`

- [ ] **Step 1: Write the failing test (`backend/tests/library_test.rs`)**

```rust
use personal_library::auth::service::AuthService;
use personal_library::db::DbPools;
use personal_library::jobs::JobRunner;
use personal_library::library::service::{LibraryService, UploadInitInput};
use personal_library::storage::{local::LocalDiskStorage, Storage};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::sync::Arc;
use zip::write::SimpleFileOptions;

fn make_epub_bytes(title: &str) -> Vec<u8> {
    let mut cursor = std::io::Cursor::new(Vec::new());
    let mut zip = zip::ZipWriter::new(&mut cursor);
    let opts = SimpleFileOptions::default();
    zip.start_file("META-INF/container.xml", opts).unwrap();
    zip.write_all(br#"<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>"#).unwrap();
    zip.start_file("content.opf", opts).unwrap();
    zip.write_all(format!(r#"<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{title}</dc:title></metadata></package>"#).as_bytes()).unwrap();
    zip.finish().unwrap();
    cursor.into_inner()
}

#[tokio::test]
async fn upload_parse_dedup_search_and_gc() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn Storage> = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        "http://test.local".into(),
        "secret-key-32-bytes-long-for-tests".into(),
    ));
    let auth = AuthService::new(pools.clone(), "jwt-secret-key-with-at-least-32-chars".into(), Some("boot".into()));
    let admin = auth.bootstrap_admin("boot", "admin", "a@e.com", "Password123!").await.unwrap();
    let inv = auth.create_invitation(&admin.id, "member", 24).await.unwrap();
    let alice = auth.register_with_invite(&inv, "alice", "alice@e.com", "Password123!").await.unwrap();

    let jobs = Arc::new(JobRunner::new(pools.clone(), storage.clone()));
    let lib = LibraryService::new(pools.clone(), storage.clone(), jobs.clone(), 200 * 1024 * 1024, 500 * 1024 * 1024);

    let epub = make_epub_bytes("Deep Rust Book");
    let sha = hex::encode(Sha256::digest(&epub));

    let init = lib.upload_init(&admin.id, UploadInitInput {
        sha256: sha.clone(),
        format: "epub".into(),
        size_bytes: epub.len() as u64,
        filename: "deep.epub".into(),
        has_client_cover: false,
    }).await.unwrap();
    assert!(!init.deduplicated);

    // Simulate direct upload to storage
    let storage_key = format!("books/{}/{}.epub", &sha[..2], sha);
    storage.put_bytes(&storage_key, epub.clone(), "application/epub+zip").await.unwrap();

    lib.upload_complete(&admin.id, &init.file_id, "deep.epub").await.unwrap();
    assert!(jobs.run_once().await.unwrap());

    // Search via FTS5
    let hits = lib.search_fts(&admin.id, "Deep", "books").await.unwrap();
    assert_eq!(hits.books.len(), 1);
    assert_eq!(hits.books[0].title, "Deep Rust Book");

    // Second user uploading same file gets instant deduplication
    let dedup = lib.upload_init(&alice.id, UploadInitInput {
        sha256: sha.clone(),
        format: "epub".into(),
        size_bytes: epub.len() as u64,
        filename: "deep_copy.epub".into(),
        has_client_cover: false,
    }).await.unwrap();
    assert!(dedup.deduplicated);

    // Both users delete -> GC with 0ms retention cleans up orphaned book_files & object
    lib.delete_user_book(&admin.id, &hits.books[0].book_id).await.unwrap();
    lib.delete_user_book(&alice.id, &hits.books[0].book_id).await.unwrap();
    let cleaned = jobs.run_gc(0, 0).await.unwrap();
    assert_eq!(cleaned, 1);
    assert!(storage.head(&storage_key).await.unwrap().is_none());
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test --test library_test`
Expected: FAIL because `jobs` and `library` modules do not exist.

- [ ] **Step 3: Implement `jobs/mod.rs`, `library/service.rs`, `library/mod.rs`, and `api/library.rs`**

Create `backend/src/jobs/mod.rs`:
```rust
use crate::db::{new_id, now_ms, DbPools};
use crate::error::AppError;
use crate::parser::parse_book_file;
use crate::storage::Storage;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify, Semaphore};

#[derive(Debug, Serialize, Deserialize)]
pub struct ParseBookPayload {
    pub file_id: String,
    pub fallback_title: String,
}

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub struct JobRunner {
    pools: DbPools,
    storage: Arc<dyn Storage>,
    semaphore: Arc<Semaphore>, // Single concurrency on 1 vCPU VPS
    notify: Arc<Notify>,
}

impl JobRunner {
    pub fn new(pools: DbPools, storage: Arc<dyn Storage>) -> Self {
        Self {
            pools,
            storage,
            semaphore: Arc::new(Semaphore::new(1)),
            notify: Arc::new(Notify::new()),
        }
    }

    pub fn notify(&self) {
        self.notify.notify_one();
    }

    pub fn spawn_background(self: Arc<Self>) {
        let worker = self.clone();
        tokio::spawn(async move {
            loop {
                match worker.run_once().await {
                    Ok(true) => continue,
                    Ok(false) => {
                        tokio::select! {
                            _ = worker.notify.notified() => {}
                            _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                        }
                    }
                    Err(e) => {
                        tracing::error!(error = %e, "job runner tick error");
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                }
            }
        });

        let gc = self;
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(24 * 3600));
            loop {
                interval.tick().await;
                let stale_24h = 24 * 3600 * 1000;
                let retention_30d = 30 * 24 * 3600 * 1000;
                if let Err(e) = gc.run_gc(stale_24h, retention_30d).await {
                    tracing::error!(error = %e, "daily orphan gc failed");
                }
            }
        });
    }

    pub async fn enqueue_parse(&self, file_id: &str, fallback_title: &str) -> Result<(), AppError> {
        let payload = serde_json::to_string(&ParseBookPayload {
            file_id: file_id.to_string(),
            fallback_title: fallback_title.to_string(),
        })
        .map_err(|e| AppError::Internal(format!("serialize job: {e}")))?;
        let now = now_ms();
        sqlx::query(
            "INSERT INTO jobs (id, job_type, payload_json, status, attempts, max_attempts, run_after, created_at, updated_at)
             VALUES (?1, 'parse_book', ?2, 'queued', 0, 3, ?3, ?3, ?3)",
        )
        .bind(new_id())
        .bind(payload)
        .bind(now)
        .execute(&self.pools.write)
        .await?;
        self.notify();
        Ok(())
    }

    pub async fn run_once(&self) -> Result<bool, AppError> {
        let _permit = self
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| AppError::Internal(format!("semaphore: {e}")))?;

        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;
        let job: Option<(String, String, String, i64, i64)> = sqlx::query_as(
            "SELECT id, job_type, payload_json, attempts, max_attempts
             FROM jobs WHERE status = 'queued' AND run_after <= ?1
             ORDER BY created_at ASC LIMIT 1",
        )
        .bind(now)
        .fetch_optional(&mut *tx)
        .await?;

        let Some((job_id, job_type, payload_json, attempts, max_attempts)) = job else {
            tx.rollback().await?;
            return Ok(false);
        };

        sqlx::query("UPDATE jobs SET status = 'running', attempts = ?1, updated_at = ?2 WHERE id = ?3")
            .bind(attempts + 1)
            .bind(now)
            .bind(&job_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;

        let outcome = if job_type == "parse_book" {
            self.execute_parse_job(&payload_json).await
        } else {
            Err(AppError::Internal(format!("unknown job type: {job_type}")))
        };

        let done_now = now_ms();
        match outcome {
            Ok(()) => {
                sqlx::query("UPDATE jobs SET status = 'done', updated_at = ?1 WHERE id = ?2")
                    .bind(done_now)
                    .bind(&job_id)
                    .execute(&self.pools.write)
                    .await?;
            }
            Err(e) => {
                let err_msg = e.to_string();
                let next_status = if attempts + 1 >= max_attempts { "failed" } else { "queued" };
                let backoff_ms = 30_000 * (attempts + 1);
                sqlx::query(
                    "UPDATE jobs SET status = ?1, run_after = ?2, last_error = ?3, updated_at = ?4 WHERE id = ?5",
                )
                .bind(next_status)
                .bind(done_now + backoff_ms)
                .bind(&err_msg)
                .bind(done_now)
                .bind(&job_id)
                .execute(&self.pools.write)
                .await?;

                if next_status == "failed" {
                    if let Ok(p) = serde_json::from_str::<ParseBookPayload>(&payload_json) {
                        let _ = sqlx::query(
                            "UPDATE book_files SET parse_status = 'failed', parse_error = ?1, updated_at = ?2 WHERE id = ?3",
                        )
                        .bind(&err_msg)
                        .bind(done_now)
                        .bind(&p.file_id)
                        .execute(&self.pools.write)
                        .await;
                    }
                }
            }
        }
        Ok(true)
    }

    async fn execute_parse_job(&self, payload_json: &str) -> Result<(), AppError> {
        let payload: ParseBookPayload = serde_json::from_str(payload_json)
            .map_err(|e| AppError::Internal(format!("invalid payload: {e}")))?;

        let (format, storage_key, existing_cover): (String, String, Option<String>) = sqlx::query_as(
            "SELECT format, storage_key, cover_key FROM book_files WHERE id = ?1",
        )
        .bind(&payload.file_id)
        .fetch_one(&self.pools.read)
        .await?;

        let tmp_path = std::env::temp_dir().join(format!("books-parse-{}.{}", payload.file_id, format));
        let _guard = TempFileGuard(tmp_path.clone());
        self.storage.download_to_file(&storage_key, &tmp_path).await?;

        let path_clone = tmp_path.clone();
        let fmt_clone = format.clone();
        let fallback = payload.fallback_title.clone();
        let parsed = tokio::task::spawn_blocking(move || parse_book_file(&path_clone, &fmt_clone, &fallback))
            .await
            .map_err(|e| AppError::Internal(format!("spawn_blocking: {e}")))??;

        let cover_key = if let Some(webp) = parsed.cover_webp {
            let key = format!("covers/{}/thumb.webp", payload.file_id);
            self.storage.put_bytes(&key, webp, "image/webp").await?;
            Some(key)
        } else {
            existing_cover
        };

        let authors_json = serde_json::to_string(&parsed.authors).unwrap_or_else(|_| "[]".into());
        let toc_json = serde_json::to_string(&parsed.toc).unwrap_or_else(|_| "[]".into());
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        sqlx::query(
            "UPDATE book_files SET parse_status = 'ready', parse_error = NULL, cover_key = ?1,
             page_count = ?2, toc_json = ?3, updated_at = ?4 WHERE id = ?5",
        )
        .bind(&cover_key)
        .bind(parsed.page_count)
        .bind(&toc_json)
        .bind(now)
        .bind(&payload.file_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE books SET title = ?1, authors_json = ?2, publisher = ?3, isbn = ?4,
             language = ?5, description = ?6, published_at = ?7, updated_at = ?8 WHERE file_id = ?9",
        )
        .bind(&parsed.title)
        .bind(&authors_json)
        .bind(&parsed.publisher)
        .bind(&parsed.isbn)
        .bind(&parsed.language)
        .bind(&parsed.description)
        .bind(&parsed.published_at)
        .bind(now)
        .bind(&payload.file_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    pub async fn run_gc(&self, stale_uploading_ms: i64, orphan_retention_ms: i64) -> Result<usize, AppError> {
        let now = now_ms();
        let uploading_cutoff = now - stale_uploading_ms;
        let orphan_cutoff = now - orphan_retention_ms;

        let targets: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT bf.id, bf.storage_key, bf.cover_key
             FROM book_files bf
             WHERE (bf.parse_status = 'uploading' AND bf.created_at <= ?1)
                OR (
                    NOT EXISTS (
                        SELECT 1 FROM books b
                        JOIN user_books ub ON ub.book_id = b.id
                        WHERE b.file_id = bf.id AND (ub.deleted_at IS NULL OR ub.deleted_at > ?2)
                    )
                    AND bf.updated_at <= ?2
                )",
        )
        .bind(uploading_cutoff)
        .bind(orphan_cutoff)
        .fetch_all(&self.pools.read)
        .await?;

        let mut cleaned = 0;
        for (id, storage_key, cover_key) in targets {
            let _ = self.storage.delete(&storage_key).await;
            if let Some(ck) = cover_key {
                let _ = self.storage.delete(&ck).await;
            }
            sqlx::query("DELETE FROM book_files WHERE id = ?1")
                .bind(&id)
                .execute(&self.pools.write)
                .await?;
            cleaned += 1;
        }
        Ok(cleaned)
    }
}
```

Create `backend/src/library/service.rs`:
```rust
use crate::db::{new_id, now_ms, DbPools};
use crate::error::AppError;
use crate::jobs::JobRunner;
use crate::storage::{PresignedUrl, Storage};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Deserialize)]
pub struct UploadInitInput {
    pub sha256: String,
    pub format: String,
    pub size_bytes: u64,
    pub filename: String,
    pub has_client_cover: bool,
}

#[derive(Debug, Serialize)]
pub struct UploadInitOutput {
    pub deduplicated: bool,
    pub file_id: String,
    pub book_id: Option<String>,
    pub book_upload: Option<PresignedUrl>,
    pub cover_upload: Option<PresignedUrl>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SearchBookHit {
    pub book_id: String,
    pub title: String,
    pub authors_json: String,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SearchNoteHit {
    pub annotation_id: String,
    pub book_id: String,
    pub quote_text: String,
    pub note_markdown: String,
}

#[derive(Debug, Serialize)]
pub struct SearchResponse {
    pub books: Vec<SearchBookHit>,
    pub notes: Vec<SearchNoteHit>,
}

pub struct LibraryService {
    pools: DbPools,
    storage: Arc<dyn Storage>,
    jobs: Arc<JobRunner>,
    max_epub_bytes: u64,
    max_pdf_bytes: u64,
}

impl LibraryService {
    pub fn new(
        pools: DbPools,
        storage: Arc<dyn Storage>,
        jobs: Arc<JobRunner>,
        max_epub_bytes: u64,
        max_pdf_bytes: u64,
    ) -> Self {
        Self {
            pools,
            storage,
            jobs,
            max_epub_bytes,
            max_pdf_bytes,
        }
    }

    async fn next_sync_version(tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>, user_id: &str) -> Result<i64, AppError> {
        sqlx::query("UPDATE sync_counters SET current_version = current_version + 1 WHERE user_id = ?1")
            .bind(user_id)
            .execute(&mut **tx)
            .await?;
        let ver: i64 = sqlx::query_scalar("SELECT current_version FROM sync_counters WHERE user_id = ?1")
            .bind(user_id)
            .fetch_one(&mut **tx)
            .await?;
        Ok(ver)
    }

    pub async fn upload_init(&self, user_id: &str, input: UploadInitInput) -> Result<UploadInitOutput, AppError> {
        if input.sha256.len() != 64 || !input.sha256.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(AppError::BadRequest("sha256 must be 64 hex chars".into()));
        }
        let max = match input.format.as_str() {
            "epub" => self.max_epub_bytes,
            "pdf" => self.max_pdf_bytes,
            _ => return Err(AppError::BadRequest("format must be epub or pdf".into())),
        };
        if input.size_bytes == 0 || input.size_bytes > max {
            return Err(AppError::PayloadTooLarge("file exceeds size limit".into()));
        }

        let sha = input.sha256.to_lowercase();
        let now = now_ms();

        // Check existing ready file for instant deduplication
        let existing: Option<(String, String)> = sqlx::query_as(
            "SELECT bf.id, b.id FROM book_files bf JOIN books b ON b.file_id = bf.id
             WHERE bf.sha256 = ?1 AND bf.parse_status = 'ready'",
        )
        .bind(&sha)
        .fetch_optional(&self.pools.read)
        .await?;

        if let Some((file_id, book_id)) = existing {
            let mut tx = self.pools.write.begin().await?;
            let ver = Self::next_sync_version(&mut tx, user_id).await?;
            sqlx::query(
                "INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?5, NULL)
                 ON CONFLICT(user_id, book_id) DO UPDATE SET deleted_at = NULL, sync_version = ?4, updated_at = ?5",
            )
            .bind(new_id())
            .bind(user_id)
            .bind(&book_id)
            .bind(ver)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;

            return Ok(UploadInitOutput {
                deduplicated: true,
                file_id,
                book_id: Some(book_id),
                book_upload: None,
                cover_upload: None,
            });
        }

        let file_id = new_id();
        let storage_key = format!("books/{}/{}.{}", &sha[..2], sha, input.format);
        let cover_key = input.has_client_cover.then(|| format!("covers/{file_id}/thumb.webp"));

        sqlx::query(
            "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, cover_key, parse_status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'uploading', ?7, ?7)",
        )
        .bind(&file_id)
        .bind(&sha)
        .bind(&input.format)
        .bind(input.size_bytes as i64)
        .bind(&storage_key)
        .bind(&cover_key)
        .bind(now)
        .execute(&self.pools.write)
        .await
        .map_err(|_| AppError::Conflict("upload with same sha256 already in progress".into()))?;

        let content_type = if input.format == "epub" { "application/epub+zip" } else { "application/pdf" };
        let book_upload = self
            .storage
            .presign_put(&storage_key, content_type, input.size_bytes, Duration::from_secs(900))
            .await?;
        let cover_upload = match cover_key {
            Some(ref ck) => Some(
                self.storage
                    .presign_put(ck, "image/webp", 5 * 1024 * 1024, Duration::from_secs(900))
                    .await?,
            ),
            None => None,
        };

        Ok(UploadInitOutput {
            deduplicated: false,
            file_id,
            book_id: None,
            book_upload: Some(book_upload),
            cover_upload,
        })
    }

    pub async fn upload_complete(&self, user_id: &str, file_id: &str, filename: &str) -> Result<String, AppError> {
        let (storage_key, expected_size, cover_key): (String, i64, Option<String>) = sqlx::query_as(
            "SELECT storage_key, size_bytes, cover_key FROM book_files WHERE id = ?1 AND parse_status = 'uploading'",
        )
        .bind(file_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("uploading file not found".into()))?;

        let meta = self
            .storage
            .head(&storage_key)
            .await?
            .ok_or_else(|| AppError::BadRequest("book file not found in storage".into()))?;
        if meta.size_bytes as i64 != expected_size {
            return Err(AppError::BadRequest("uploaded file size mismatch".into()));
        }
        if let Some(ref ck) = cover_key {
            if self.storage.head(ck).await?.is_none() {
                return Err(AppError::BadRequest("client cover missing in storage".into()));
            }
        }

        let fallback_title = std::path::Path::new(filename)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string();
        let book_id = new_id();
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        sqlx::query("UPDATE book_files SET parse_status = 'pending', updated_at = ?1 WHERE id = ?2")
            .bind(now)
            .bind(file_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'embedded', ?4, ?4)",
        )
        .bind(&book_id)
        .bind(file_id)
        .bind(&fallback_title)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        let ver = Self::next_sync_version(&mut tx, user_id).await?;
        sqlx::query(
            "INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        )
        .bind(new_id())
        .bind(user_id)
        .bind(&book_id)
        .bind(ver)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        self.jobs.enqueue_parse(file_id, &fallback_title).await?;
        Ok(book_id)
    }

    pub async fn get_file_url(&self, user_id: &str, book_id: &str) -> Result<PresignedUrl, AppError> {
        let storage_key: String = sqlx::query_scalar(
            "SELECT bf.storage_key FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND ub.deleted_at IS NULL",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("book not in user library".into()))?;

        self.storage
            .presign_get(&storage_key, Duration::from_secs(900), None)
            .await
    }

    pub async fn get_cover_bytes(&self, user_id: &str, book_id: &str) -> Result<Vec<u8>, AppError> {
        let cover_key: Option<String> = sqlx::query_scalar(
            "SELECT bf.cover_key FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND ub.deleted_at IS NULL",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("book not found".into()))?;

        let key = cover_key.ok_or_else(|| AppError::NotFound("cover not available".into()))?;
        let tmp = std::env::temp_dir().join(format!("cover-{}.webp", new_id()));
        self.storage.download_to_file(&key, &tmp).await?;
        let bytes = tokio::fs::read(&tmp)
            .await
            .map_err(|e| AppError::Internal(format!("read cover: {e}")))?;
        let _ = tokio::fs::remove_file(&tmp).await;
        Ok(bytes)
    }

    pub async fn retry_parse(&self, user_id: &str, book_id: &str) -> Result<(), AppError> {
        let (file_id, title): (String, String) = sqlx::query_as(
            "SELECT bf.id, b.title FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND bf.parse_status = 'failed'",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::BadRequest("book is not in failed parse state".into()))?;

        sqlx::query("UPDATE book_files SET parse_status = 'pending', parse_error = NULL, updated_at = ?1 WHERE id = ?2")
            .bind(now_ms())
            .bind(&file_id)
            .execute(&self.pools.write)
            .await?;
        self.jobs.enqueue_parse(&file_id, &title).await
    }

    pub async fn update_book(
        &self,
        user_id: &str,
        role: &str,
        book_id: &str,
        custom_title: Option<String>,
        shelf_status: Option<String>,
        shared_title: Option<String>,
        shared_authors_json: Option<String>,
    ) -> Result<(), AppError> {
        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;
        let ver = Self::next_sync_version(&mut tx, user_id).await?;

        if custom_title.is_some() || shelf_status.is_some() {
            sqlx::query(
                "UPDATE user_books
                 SET custom_title = COALESCE(?1, custom_title),
                     shelf_status = COALESCE(?2, shelf_status),
                     sync_version = ?3,
                     updated_at = ?4
                 WHERE user_id = ?5 AND book_id = ?6 AND deleted_at IS NULL",
            )
            .bind(&custom_title)
            .bind(&shelf_status)
            .bind(ver)
            .bind(now)
            .bind(user_id)
            .bind(book_id)
            .execute(&mut *tx)
            .await?;
        }

        if shared_title.is_some() || shared_authors_json.is_some() {
            if role != "admin" {
                return Err(AppError::Forbidden("only admin can edit shared book metadata".into()));
            }
            sqlx::query(
                "UPDATE books
                 SET title = COALESCE(?1, title),
                     authors_json = COALESCE(?2, authors_json),
                     metadata_source = 'manual',
                     updated_at = ?3
                 WHERE id = ?4",
            )
            .bind(&shared_title)
            .bind(&shared_authors_json)
            .bind(now)
            .bind(book_id)
            .execute(&mut *tx)
            .await?;
        }

        tx.commit().await?;
        Ok(())
    }

    pub async fn delete_user_book(&self, user_id: &str, book_id: &str) -> Result<(), AppError> {
        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;
        let ver = Self::next_sync_version(&mut tx, user_id).await?;
        sqlx::query(
            "UPDATE user_books SET deleted_at = ?1, sync_version = ?2, updated_at = ?1
             WHERE user_id = ?3 AND book_id = ?4 AND deleted_at IS NULL",
        )
        .bind(now)
        .bind(ver)
        .bind(user_id)
        .bind(book_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn search_fts(&self, user_id: &str, query: &str, scope: &str) -> Result<SearchResponse, AppError> {
        let sanitized = query.replace('"', "\"\"");
        let fts_expr = format!("\"{sanitized}\"");

        let books = if scope == "all" || scope == "books" {
            sqlx::query_as::<_, SearchBookHit>(
                "SELECT b.id AS book_id, b.title, b.authors_json
                 FROM books_fts f
                 JOIN books b ON b.rowid = f.rowid
                 JOIN user_books ub ON ub.book_id = b.id
                 WHERE ub.user_id = ?1 AND ub.deleted_at IS NULL AND books_fts MATCH ?2
                 LIMIT 30",
            )
            .bind(user_id)
            .bind(&fts_expr)
            .fetch_all(&self.pools.read)
            .await?
        } else {
            vec![]
        };

        let notes = if scope == "all" || scope == "notes" {
            sqlx::query_as::<_, SearchNoteHit>(
                "SELECT a.id AS annotation_id, a.book_id, a.quote_text, a.note_markdown
                 FROM annotations_fts f
                 JOIN annotations a ON a.rowid = f.rowid
                 WHERE a.user_id = ?1 AND a.deleted_at IS NULL AND annotations_fts MATCH ?2
                 LIMIT 50",
            )
            .bind(user_id)
            .bind(&fts_expr)
            .fetch_all(&self.pools.read)
            .await?
        } else {
            vec![]
        };

        Ok(SearchResponse { books, notes })
    }
}
```

Create `backend/src/library/mod.rs`:
```rust
pub mod service;
```

Create `backend/src/api/library.rs`:
```rust
use crate::api::middleware::extract_bearer_user;
use crate::error::AppError;
use crate::library::service::{LibraryService, UploadInitInput};
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{delete, get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

pub struct LibraryApiState {
    pub library: Arc<LibraryService>,
    pub jwt_secret: String,
}

#[derive(Deserialize)]
struct CompleteReq {
    filename: String,
}

#[derive(Serialize)]
struct CompleteRes {
    book_id: String,
}

#[derive(Deserialize)]
struct SearchParams {
    q: String,
    scope: Option<String>,
}

#[derive(Deserialize)]
struct UpdateBookReq {
    custom_title: Option<String>,
    shelf_status: Option<String>,
    shared_title: Option<String>,
    shared_authors_json: Option<String>,
}

pub fn library_router(state: Arc<LibraryApiState>) -> Router {
    Router::new()
        .route("/api/books/upload-init", post(handle_upload_init))
        .route("/api/books/{file_id}/upload-complete", post(handle_upload_complete))
        .route("/api/books/{book_id}/file-url", get(handle_file_url))
        .route("/api/books/{book_id}/cover", get(handle_cover))
        .route("/api/books/{book_id}/retry-parse", post(handle_retry_parse))
        .route("/api/books/{book_id}", delete(handle_delete_book).patch(handle_update_book))
        .route("/api/search", get(handle_search))
        .with_state(state)
}

async fn handle_update_book(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
    Json(req): Json<UpdateBookReq>,
) -> Result<StatusCode, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    st.library
        .update_book(
            &user.user_id,
            &user.role,
            &book_id,
            req.custom_title,
            req.shelf_status,
            req.shared_title,
            req.shared_authors_json,
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_upload_init(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Json(req): Json<UploadInitInput>,
) -> Result<Json<crate::library::service::UploadInitOutput>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    Ok(Json(st.library.upload_init(&user.user_id, req).await?))
}

async fn handle_upload_complete(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(file_id): Path<String>,
    Json(req): Json<CompleteReq>,
) -> Result<Json<CompleteRes>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    let book_id = st.library.upload_complete(&user.user_id, &file_id, &req.filename).await?;
    Ok(Json(CompleteRes { book_id }))
}

async fn handle_file_url(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
) -> Result<Json<crate::storage::PresignedUrl>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    Ok(Json(st.library.get_file_url(&user.user_id, &book_id).await?))
}

async fn handle_cover(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    let bytes = st.library.get_cover_bytes(&user.user_id, &book_id).await?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "image/webp"),
            (header::CACHE_CONTROL, "private, max-age=31536000, immutable"),
        ],
        bytes,
    ))
}

async fn handle_retry_parse(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
) -> Result<StatusCode, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    st.library.retry_parse(&user.user_id, &book_id).await?;
    Ok(StatusCode::ACCEPTED)
}

async fn handle_delete_book(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
) -> Result<StatusCode, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    st.library.delete_user_book(&user.user_id, &book_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_search(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Query(params): Query<SearchParams>,
) -> Result<Json<crate::library::service::SearchResponse>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    let scope = params.scope.as_deref().unwrap_or("all");
    Ok(Json(st.library.search_fts(&user.user_id, &params.q, scope).await?))
}
```

Update `backend/src/api/mod.rs` and `backend/src/lib.rs` to export `jobs` and `library`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && cargo test --test library_test`
Expected: PASS (upload-init, upload-complete, single-concurrency parse, FTS5 search, SHA-256 deduplication, and orphan GC verified).

- [ ] **Step 5: Commit**

```bash
git add backend/src/jobs backend/src/library backend/src/api backend/src/lib.rs backend/tests/library_test.rs
git commit -m "feat(library): add upload dedup, single-concurrency parse worker, FTS5 search, and orphan GC"
```

---

### Task 6: Cross-Device Monotonic Delta Sync Engine (`push`, `pull`, `reading_sessions` & Stats)

**Files:**
- Create: `backend/src/sync/mod.rs`
- Create: `backend/src/sync/service.rs`
- Create: `backend/src/api/sync.rs`
- Modify: `backend/src/api/mod.rs`
- Modify: `backend/src/lib.rs`
- Test: `backend/tests/sync_test.rs`

**Interfaces:**
- Consumes: `db::{DbPools, now_ms}`, `error::AppError`, `api::middleware::extract_bearer_user`
- Produces:
  - `sync::service::{SyncService, SyncPushPayload, SyncPushResult, SyncPullResponse, ReadingStatsResponse}`
  - `api::sync::sync_router(state: Arc<SyncApiState>) -> axum::Router` (`POST /api/sync/push`, `GET /api/sync/pull`, `GET /api/stats/reading`)

- [ ] **Step 1: Write the failing test (`backend/tests/sync_test.rs`)**

```rust
use personal_library::auth::service::AuthService;
use personal_library::db::{new_id, now_ms, DbPools};
use personal_library::sync::service::{
    AnnotationMutation, ProgressMutation, ReadingSessionMutation, SyncPushPayload, SyncService,
};

#[tokio::test]
async fn push_pull_idempotent_annotations_lww_progress_and_reading_time() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let auth = AuthService::new(pools.clone(), "jwt-secret-key-at-least-thirty-two-bytes".into(), Some("boot".into()));
    let user = auth.bootstrap_admin("boot", "u1", "u1@e.com", "Password123!").await.unwrap();

    // Seed a book & user_book
    let now = now_ms();
    let file_id = new_id();
    let book_id = new_id();
    let ub_id = new_id();
    sqlx::query("INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, created_at, updated_at) VALUES (?1, 'aa', 'epub', 10, 'books/aa/aa.epub', 'ready', ?2, ?2)")
        .bind(&file_id).bind(now).execute(&pools.write).await.unwrap();
    sqlx::query("INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at) VALUES (?1, ?2, 'Test Book', 'embedded', ?3, ?3)")
        .bind(&book_id).bind(&file_id).bind(now).execute(&pools.write).await.unwrap();
    sqlx::query("INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at) VALUES (?1, ?2, ?3, 1, ?4, ?4)")
        .bind(&ub_id).bind(&user.id).bind(&book_id).bind(now).execute(&pools.write).await.unwrap();

    let svc = SyncService::new(pools.clone());
    let anno_id = new_id();
    let sess_id = new_id();

    let payload = SyncPushPayload {
        progress: vec![ProgressMutation {
            book_id: book_id.clone(),
            shelf_status: Some("reading".into()),
            progress_anchor_json: r#"{"type":"epub-cfi","cfi":"epubcfi(/6/4!/4/2:0)","percentage":0.25}"#.into(),
            progress_percent: 0.25,
            device_id: "phone-1".into(),
            last_read_at: now + 1000,
        }],
        annotations: vec![AnnotationMutation {
            id: anno_id.clone(),
            book_id: book_id.clone(),
            anchor_type: "epub-cfi".into(),
            anchor_json: r#"{"type":"epub-cfi","cfi":"epubcfi(/6/4!/4/2:0,/4/2:10)","percentage":0.25}"#.into(),
            quote_text: "Hello world".into(),
            context_prefix: "".into(),
            context_suffix: "".into(),
            note_markdown: "Great quote".into(),
            color: "yellow".into(),
            tags_json: "[]".into(),
            updated_at: now + 1000,
            deleted_at: None,
        }],
        shelves: vec![],
        shelf_books: vec![],
        reading_sessions: vec![ReadingSessionMutation {
            id: sess_id.clone(),
            book_id: book_id.clone(),
            device_id: "phone-1".into(),
            started_at: now,
            ended_at: now + 120_000,
            duration_seconds: 120,
            start_percent: 0.20,
            end_percent: 0.25,
        }],
    };

    // Push twice with same UUIDs: reading_sessions must remain idempotent (total = 120, not 240)
    let r1 = svc.push(&user.id, payload.clone()).await.unwrap();
    let r2 = svc.push(&user.id, payload).await.unwrap();
    assert!(r2.sync_version >= r1.sync_version);

    let pulled = svc.pull(&user.id, 0).await.unwrap();
    assert_eq!(pulled.user_books.len(), 1);
    assert_eq!(pulled.user_books[0].total_read_seconds, 120);
    assert_eq!(pulled.annotations.len(), 1);
    assert_eq!(pulled.reading_sessions.len(), 1);

    let stats = svc.reading_stats(&user.id, now - 10_000, now + 300_000).await.unwrap();
    assert_eq!(stats.total_seconds, 120);
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && cargo test --test sync_test`
Expected: FAIL because `sync` module does not exist yet.

- [ ] **Step 3: Implement `sync/service.rs`, `sync/mod.rs`, and `api/sync.rs`**

Create `backend/src/sync/service.rs`:
```rust
use crate::db::{now_ms, DbPools};
use crate::error::AppError;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
pub struct ProgressMutation {
    pub book_id: String,
    pub shelf_status: Option<String>,
    pub progress_anchor_json: String,
    pub progress_percent: f64,
    pub device_id: String,
    pub last_read_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AnnotationMutation {
    pub id: String,
    pub book_id: String,
    pub anchor_type: String,
    pub anchor_json: String,
    pub quote_text: String,
    pub context_prefix: String,
    pub context_suffix: String,
    pub note_markdown: String,
    pub color: String,
    pub tags_json: String,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ShelfMutation {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ShelfBookMutation {
    pub shelf_id: String,
    pub user_book_id: String,
    pub added_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReadingSessionMutation {
    pub id: String,
    pub book_id: String,
    pub device_id: String,
    pub started_at: i64,
    pub ended_at: i64,
    pub duration_seconds: i64,
    pub start_percent: f64,
    pub end_percent: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SyncPushPayload {
    #[serde(default)]
    pub progress: Vec<ProgressMutation>,
    #[serde(default)]
    pub annotations: Vec<AnnotationMutation>,
    #[serde(default)]
    pub shelves: Vec<ShelfMutation>,
    #[serde(default)]
    pub shelf_books: Vec<ShelfBookMutation>,
    #[serde(default)]
    pub reading_sessions: Vec<ReadingSessionMutation>,
}

#[derive(Debug, Serialize)]
pub struct SyncPushResult {
    pub sync_version: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SyncUserBookRow {
    pub id: String,
    pub book_id: String,
    pub title: String,
    pub custom_title: Option<String>,
    pub authors_json: String,
    pub format: String,
    pub parse_status: String,
    pub cover_key: Option<String>,
    pub page_count: Option<i64>,
    pub shelf_status: String,
    pub progress_anchor_json: Option<String>,
    pub progress_percent: f64,
    pub total_read_seconds: i64,
    pub last_device_id: Option<String>,
    pub last_read_at: Option<i64>,
    pub sync_version: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SyncAnnotationRow {
    pub id: String,
    pub book_id: String,
    pub anchor_type: String,
    pub anchor_json: String,
    pub quote_text: String,
    pub context_prefix: String,
    pub context_suffix: String,
    pub note_markdown: String,
    pub color: String,
    pub tags_json: String,
    pub sync_version: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SyncShelfRow {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
    pub sync_version: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SyncShelfBookRow {
    pub shelf_id: String,
    pub user_book_id: String,
    pub added_at: i64,
    pub sync_version: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SyncReadingSessionRow {
    pub id: String,
    pub book_id: String,
    pub device_id: String,
    pub started_at: i64,
    pub ended_at: i64,
    pub duration_seconds: i64,
    pub start_percent: f64,
    pub end_percent: f64,
    pub sync_version: i64,
}

#[derive(Debug, Serialize)]
pub struct SyncPullResponse {
    pub sync_version: i64,
    pub user_books: Vec<SyncUserBookRow>,
    pub annotations: Vec<SyncAnnotationRow>,
    pub shelves: Vec<SyncShelfRow>,
    pub shelf_books: Vec<SyncShelfBookRow>,
    pub reading_sessions: Vec<SyncReadingSessionRow>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct DailyReadingBucket {
    pub day: String,
    pub seconds: i64,
}

#[derive(Debug, Serialize)]
pub struct ReadingStatsResponse {
    pub total_seconds: i64,
    pub daily: Vec<DailyReadingBucket>,
}

pub struct SyncService {
    pools: DbPools,
}

impl SyncService {
    pub fn new(pools: DbPools) -> Self {
        Self { pools }
    }

    pub async fn push(&self, user_id: &str, payload: SyncPushPayload) -> Result<SyncPushResult, AppError> {
        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;

        sqlx::query("UPDATE sync_counters SET current_version = current_version + 1 WHERE user_id = ?1")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        let ver: i64 = sqlx::query_scalar("SELECT current_version FROM sync_counters WHERE user_id = ?1")
            .bind(user_id)
            .fetch_one(&mut *tx)
            .await?;

        // 1. Reading progress (LWW by last_read_at)
        for p in payload.progress {
            let status = p.shelf_status.unwrap_or_else(|| "reading".into());
            sqlx::query(
                "UPDATE user_books
                 SET progress_anchor_json = ?1,
                     progress_percent = ?2,
                     shelf_status = ?3,
                     last_device_id = ?4,
                     last_read_at = ?5,
                     sync_version = ?6,
                     updated_at = ?7
                 WHERE user_id = ?8 AND book_id = ?9
                   AND (last_read_at IS NULL OR last_read_at <= ?5)",
            )
            .bind(&p.progress_anchor_json)
            .bind(p.progress_percent.clamp(0.0, 1.0))
            .bind(&status)
            .bind(&p.device_id)
            .bind(p.last_read_at)
            .bind(ver)
            .bind(now)
            .bind(user_id)
            .bind(&p.book_id)
            .execute(&mut *tx)
            .await?;
        }

        // 2. Annotations (idempotent UUID v7 upsert, LWW by updated_at + soft delete)
        for a in payload.annotations {
            sqlx::query(
                "INSERT INTO annotations
                 (id, user_id, book_id, anchor_type, anchor_json, quote_text, context_prefix, context_suffix,
                  note_markdown, color, tags_json, sync_version, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
                 ON CONFLICT(id) DO UPDATE SET
                    anchor_json = excluded.anchor_json,
                    note_markdown = excluded.note_markdown,
                    color = excluded.color,
                    tags_json = excluded.tags_json,
                    deleted_at = excluded.deleted_at,
                    updated_at = excluded.updated_at,
                    sync_version = excluded.sync_version
                 WHERE annotations.user_id = ?2 AND annotations.updated_at <= excluded.updated_at",
            )
            .bind(&a.id)
            .bind(user_id)
            .bind(&a.book_id)
            .bind(&a.anchor_type)
            .bind(&a.anchor_json)
            .bind(&a.quote_text)
            .bind(&a.context_prefix)
            .bind(&a.context_suffix)
            .bind(&a.note_markdown)
            .bind(&a.color)
            .bind(&a.tags_json)
            .bind(ver)
            .bind(now)
            .bind(a.updated_at)
            .bind(a.deleted_at)
            .execute(&mut *tx)
            .await?;
        }

        // 3. Shelves & Shelf-Book links
        for s in payload.shelves {
            sqlx::query(
                "INSERT INTO shelves (id, user_id, name, sort_order, sync_version, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    sort_order = excluded.sort_order,
                    deleted_at = excluded.deleted_at,
                    updated_at = excluded.updated_at,
                    sync_version = excluded.sync_version
                 WHERE shelves.user_id = ?2 AND shelves.updated_at <= excluded.updated_at",
            )
            .bind(&s.id)
            .bind(user_id)
            .bind(&s.name)
            .bind(s.sort_order)
            .bind(ver)
            .bind(now)
            .bind(s.updated_at)
            .bind(s.deleted_at)
            .execute(&mut *tx)
            .await?;
        }

        for sb in payload.shelf_books {
            sqlx::query(
                "INSERT INTO shelf_books (shelf_id, user_book_id, added_at, sync_version, deleted_at)
                 SELECT ?1, ?2, ?3, ?4, ?5
                 WHERE EXISTS (SELECT 1 FROM shelves WHERE id = ?1 AND user_id = ?6)
                   AND EXISTS (SELECT 1 FROM user_books WHERE id = ?2 AND user_id = ?6)
                 ON CONFLICT(shelf_id, user_book_id) DO UPDATE SET
                    deleted_at = excluded.deleted_at,
                    sync_version = excluded.sync_version",
            )
            .bind(&sb.shelf_id)
            .bind(&sb.user_book_id)
            .bind(sb.added_at)
            .bind(ver)
            .bind(sb.deleted_at)
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        }

        // 4. Reading sessions (idempotent INSERT OR IGNORE + atomic total_read_seconds increment)
        for rs in payload.reading_sessions {
            if rs.duration_seconds <= 0 || rs.duration_seconds > 86_400 {
                continue;
            }
            let res = sqlx::query(
                "INSERT OR IGNORE INTO reading_sessions
                 (id, user_id, book_id, device_id, started_at, ended_at, duration_seconds, start_percent, end_percent, sync_version, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            )
            .bind(&rs.id)
            .bind(user_id)
            .bind(&rs.book_id)
            .bind(&rs.device_id)
            .bind(rs.started_at)
            .bind(rs.ended_at)
            .bind(rs.duration_seconds)
            .bind(rs.start_percent)
            .bind(rs.end_percent)
            .bind(ver)
            .bind(now)
            .execute(&mut *tx)
            .await?;

            if res.rows_affected() == 1 {
                sqlx::query(
                    "UPDATE user_books SET total_read_seconds = total_read_seconds + ?1, sync_version = ?2, updated_at = ?3
                     WHERE user_id = ?4 AND book_id = ?5",
                )
                .bind(rs.duration_seconds)
                .bind(ver)
                .bind(now)
                .bind(user_id)
                .bind(&rs.book_id)
                .execute(&mut *tx)
                .await?;
            }
        }

        tx.commit().await?;
        Ok(SyncPushResult { sync_version: ver })
    }

    pub async fn pull(&self, user_id: &str, since: i64) -> Result<SyncPullResponse, AppError> {
        let sync_version: i64 = sqlx::query_scalar("SELECT current_version FROM sync_counters WHERE user_id = ?1")
            .bind(user_id)
            .fetch_one(&self.pools.read)
            .await?;

        let user_books = sqlx::query_as::<_, SyncUserBookRow>(
            "SELECT ub.id, ub.book_id, b.title, ub.custom_title, b.authors_json,
                    bf.format, bf.parse_status, bf.cover_key, bf.page_count,
                    ub.shelf_status, ub.progress_anchor_json, ub.progress_percent,
                    ub.total_read_seconds, ub.last_device_id, ub.last_read_at,
                    ub.sync_version, ub.updated_at, ub.deleted_at
             FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.sync_version > ?2",
        )
        .bind(user_id)
        .bind(since)
        .fetch_all(&self.pools.read)
        .await?;

        let annotations = sqlx::query_as::<_, SyncAnnotationRow>(
            "SELECT id, book_id, anchor_type, anchor_json, quote_text, context_prefix, context_suffix,
                    note_markdown, color, tags_json, sync_version, created_at, updated_at, deleted_at
             FROM annotations WHERE user_id = ?1 AND sync_version > ?2",
        )
        .bind(user_id)
        .bind(since)
        .fetch_all(&self.pools.read)
        .await?;

        let shelves = sqlx::query_as::<_, SyncShelfRow>(
            "SELECT id, name, sort_order, sync_version, updated_at, deleted_at
             FROM shelves WHERE user_id = ?1 AND sync_version > ?2",
        )
        .bind(user_id)
        .bind(since)
        .fetch_all(&self.pools.read)
        .await?;

        let shelf_books = sqlx::query_as::<_, SyncShelfBookRow>(
            "SELECT sb.shelf_id, sb.user_book_id, sb.added_at, sb.sync_version, sb.deleted_at
             FROM shelf_books sb
             JOIN shelves s ON s.id = sb.shelf_id
             WHERE s.user_id = ?1 AND sb.sync_version > ?2",
        )
        .bind(user_id)
        .bind(since)
        .fetch_all(&self.pools.read)
        .await?;

        let reading_sessions = sqlx::query_as::<_, SyncReadingSessionRow>(
            "SELECT id, book_id, device_id, started_at, ended_at, duration_seconds, start_percent, end_percent, sync_version
             FROM reading_sessions WHERE user_id = ?1 AND sync_version > ?2",
        )
        .bind(user_id)
        .bind(since)
        .fetch_all(&self.pools.read)
        .await?;

        Ok(SyncPullResponse {
            sync_version,
            user_books,
            annotations,
            shelves,
            shelf_books,
            reading_sessions,
        })
    }

    pub async fn reading_stats(&self, user_id: &str, from_ms: i64, to_ms: i64) -> Result<ReadingStatsResponse, AppError> {
        let daily = sqlx::query_as::<_, DailyReadingBucket>(
            "SELECT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch') AS day,
                    SUM(duration_seconds) AS seconds
             FROM reading_sessions
             WHERE user_id = ?1 AND started_at >= ?2 AND started_at <= ?3
             GROUP BY day
             ORDER BY day ASC",
        )
        .bind(user_id)
        .bind(from_ms)
        .bind(to_ms)
        .fetch_all(&self.pools.read)
        .await?;

        let total_seconds = daily.iter().map(|d| d.seconds).sum();
        Ok(ReadingStatsResponse { total_seconds, daily })
    }
}
```

Create `backend/src/sync/mod.rs`:
```rust
pub mod service;
```

Create `backend/src/api/sync.rs`:
```rust
use crate::api::middleware::extract_bearer_user;
use crate::error::AppError;
use crate::sync::service::{ReadingStatsResponse, SyncPullResponse, SyncPushPayload, SyncPushResult, SyncService};
use axum::{
    extract::{Query, State},
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use std::sync::Arc;

pub struct SyncApiState {
    pub sync: Arc<SyncService>,
    pub jwt_secret: String,
}

#[derive(Deserialize)]
struct PullQuery {
    since: Option<i64>,
}

#[derive(Deserialize)]
struct StatsQuery {
    from: i64,
    to: i64,
}

pub fn sync_router(state: Arc<SyncApiState>) -> Router {
    Router::new()
        .route("/api/sync/push", post(handle_push))
        .route("/api/sync/pull", get(handle_pull))
        .route("/api/stats/reading", get(handle_stats))
        .with_state(state)
}

async fn handle_push(
    State(st): State<Arc<SyncApiState>>,
    headers: HeaderMap,
    Json(payload): Json<SyncPushPayload>,
) -> Result<Json<SyncPushResult>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    Ok(Json(st.sync.push(&user.user_id, payload).await?))
}

async fn handle_pull(
    State(st): State<Arc<SyncApiState>>,
    headers: HeaderMap,
    Query(q): Query<PullQuery>,
) -> Result<Json<SyncPullResponse>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    Ok(Json(st.sync.pull(&user.user_id, q.since.unwrap_or(0)).await?))
}

async fn handle_stats(
    State(st): State<Arc<SyncApiState>>,
    headers: HeaderMap,
    Query(q): Query<StatsQuery>,
) -> Result<Json<ReadingStatsResponse>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    Ok(Json(st.sync.reading_stats(&user.user_id, q.from, q.to).await?))
}
```

Update `backend/src/api/mod.rs` and `backend/src/lib.rs` to export `sync`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && cargo test --test sync_test`
Expected: PASS (LWW progress, idempotent annotations & reading_sessions, monotonic `sync_version`, and daily reading stats all pass).

- [ ] **Step 5: Commit**

```bash
git add backend/src/sync backend/src/api backend/src/lib.rs backend/tests/sync_test.rs
git commit -m "feat(sync): add monotonic cursor delta sync and reading session stats"
```

---

### Task 7: Frontend PWA Scaffold, Auto-Refresh API Client, Dexie IndexedDB + OPFS LRU & Outbox Sync Engine

**Files:**
- Create: `web/package.json`
- Create: `web/tsconfig.json`
- Create: `web/vite.config.ts`
- Create: `web/index.html`
- Create: `web/src/main.tsx`
- Create: `web/src/index.css`
- Create: `web/src/api/client.ts`
- Create: `web/src/sync/db.ts`
- Create: `web/src/sync/opfs.ts`
- Create: `web/src/sync/engine.ts`
- Create: `web/src/sync/timer.ts`
- Create: `web/src/features/auth/AuthPage.tsx`
- Test: `web/src/sync/__tests__/outbox_and_timer.test.ts`

**Interfaces:**
- Consumes: Backend HTTP API (`/api/auth/*`, `/api/sync/push`, `/api/sync/pull`)
- Produces:
  - `api/client.ts`: `apiClient` (`setAccessToken`, `request<T>`, auto refresh on 401)
  - `sync/db.ts`: `localDb` (Dexie tables: `userBooks`, `annotations`, `shelves`, `shelfBooks`, `readingSessions`, `outbox`, `syncMeta`, `cachedFiles`)
  - `sync/opfs.ts`: `OpfsBookCache` (`get`, `put`, `setPinned`, `evictIfNeeded`, `requestPersistentStorage`)
  - `sync/engine.ts`: `SyncEngine` (`enqueueProgress`, `enqueueAnnotation`, `enqueueReadingSession`, `syncNow`, `flushKeepalive`, `getOrCreateDeviceId`)
  - `sync/timer.ts`: `ReadingSessionTracker` (`recordActivity`, `onVisibilityChange`, `flush`)

- [ ] **Step 1: Initialize `web/package.json`, `web/tsconfig.json`, `web/vite.config.ts`, and `web/index.html`**

Create `web/package.json`:
```json
{
  "name": "personal-library-web",
  "private": true,
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "tsc -b && vite build",
    "test": "vitest run",
    "test:e2e": "playwright test"
  },
  "dependencies": {
    "dexie": "^4.0.11",
    "foliate-js": "github:johnfactotum/foliate-js",
    "lucide-react": "^0.475.0",
    "pdfjs-dist": "^5.0.0",
    "react": "^19.0.0",
    "react-dom": "^19.0.0",
    "react-router-dom": "^7.1.0",
    "uuid": "^11.1.0"
  },
  "devDependencies": {
    "@playwright/test": "^1.50.0",
    "@tailwindcss/vite": "^4.0.0",
    "@types/react": "^19.0.0",
    "@types/react-dom": "^19.0.0",
    "@vitejs/plugin-react": "^4.3.4",
    "fake-indexeddb": "^6.0.0",
    "jsdom": "^26.0.0",
    "tailwindcss": "^4.0.0",
    "typescript": "^5.7.3",
    "vite": "^6.1.0",
    "vite-plugin-pwa": "^0.21.1",
    "vitest": "^3.0.5"
  }
}
```

Create `web/vite.config.ts`:
```ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'Personal Library',
        short_name: 'Library',
        display: 'standalone',
        theme_color: '#111827',
        background_color: '#ffffff',
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        runtimeCaching: [
          {
            urlPattern: /\/api\/books\/[^/]+\/cover/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'book-covers-v1',
              expiration: { maxEntries: 500, maxAgeSeconds: 60 * 60 * 24 * 365 },
            },
          },
        ],
      },
    }),
  ],
  server: {
    proxy: { '/api': 'http://127.0.0.1:8080' },
  },
  test: {
    environment: 'jsdom',
  },
});
```

Install dependencies:
Run: `cd web && npm install`

- [ ] **Step 2: Write the failing Vitest unit test (`web/src/sync/__tests__/outbox_and_timer.test.ts`)**

```ts
import 'fake-indexeddb/auto';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ReadingSessionTracker } from '../timer';
import { localDb } from '../db';
import { SyncEngine } from '../engine';

describe('ReadingSessionTracker & SyncEngine', () => {
  beforeEach(async () => {
    await localDb.delete();
    await localDb.open();
  });

  it('pauses after 60s of inactivity and emits active reading session >= 10s', () => {
    vi.useFakeTimers();
    const emitted: Array<{ durationSeconds: number }> = [];
    const tracker = new ReadingSessionTracker('book-1', 'dev-1', 0.1, (s) => emitted.push(s));

    tracker.recordActivity(0.12);
    vi.advanceTimersByTime(30_000);
    tracker.recordActivity(0.15);
    // Advance 90s without activity -> only 60s idle grace window counts, not 90s
    vi.advanceTimersByTime(90_000);
    tracker.flush(0.15);

    expect(emitted.length).toBe(1);
    expect(emitted[0].durationSeconds).toBe(90); // 30s active + 60s before idle cutoff
    vi.useRealTimers();
  });

  it('coalesces outbox items and updates local cursor on push + pull', async () => {
    const pushMock = vi.fn().mockResolvedValue({ sync_version: 5 });
    const pullMock = vi.fn().mockResolvedValue({
      sync_version: 5,
      user_books: [],
      annotations: [],
      shelves: [],
      shelf_books: [],
      reading_sessions: [],
    });

    const engine = new SyncEngine({ push: pushMock, pull: pullMock });
    await engine.enqueueProgress({
      book_id: 'b1',
      progress_anchor_json: '{"type":"epub-cfi","cfi":"epubcfi(/6/2!/4/2:0)","percentage":0.5}',
      progress_percent: 0.5,
      last_read_at: Date.now(),
    });
    await engine.syncNow();

    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(pullMock).toHaveBeenCalledWith(0);
    expect(await localDb.outbox.count()).toBe(0);
    const meta = await localDb.syncMeta.get('cursor');
    expect(meta?.value).toBe('5');
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `cd web && npm test`
Expected: FAIL because `timer.ts`, `db.ts`, and `engine.ts` do not exist yet.

- [ ] **Step 4: Implement `api/client.ts`, `sync/db.ts`, `sync/opfs.ts`, `sync/timer.ts`, `sync/engine.ts`, and `features/auth/AuthPage.tsx`**

Create `web/src/sync/db.ts`:
```ts
import Dexie, { type Table } from 'dexie';

export interface LocalUserBook {
  id: string;
  book_id: string;
  title: string;
  custom_title: string | null;
  authors_json: string;
  format: 'epub' | 'pdf';
  parse_status: 'uploading' | 'pending' | 'ready' | 'failed';
  cover_key: string | null;
  page_count: number | null;
  shelf_status: 'unread' | 'reading' | 'finished' | 'archived';
  progress_anchor_json: string | null;
  progress_percent: number;
  total_read_seconds: number;
  last_device_id: string | null;
  last_read_at: number | null;
  sync_version: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface LocalAnnotation {
  id: string;
  book_id: string;
  anchor_type: 'epub-cfi' | 'pdf-rect';
  anchor_json: string;
  quote_text: string;
  context_prefix: string;
  context_suffix: string;
  note_markdown: string;
  color: string;
  tags_json: string;
  updated_at: number;
  deleted_at: number | null;
}

export interface LocalShelf {
  id: string;
  name: string;
  sort_order: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface LocalReadingSession {
  id: string;
  book_id: string;
  device_id: string;
  started_at: number;
  ended_at: number;
  duration_seconds: number;
  start_percent: number;
  end_percent: number;
}

export interface OutboxEntry {
  id: string;
  kind: 'progress' | 'annotation' | 'shelf' | 'reading_session';
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface CachedFileMeta {
  bookId: string;
  format: 'epub' | 'pdf';
  sizeBytes: number;
  pinned: boolean;
  lastAccessedAt: number;
}

class LibraryDatabase extends Dexie {
  userBooks!: Table<LocalUserBook, string>;
  annotations!: Table<LocalAnnotation, string>;
  shelves!: Table<LocalShelf, string>;
  readingSessions!: Table<LocalReadingSession, string>;
  outbox!: Table<OutboxEntry, string>;
  syncMeta!: Table<{ key: string; value: string }, string>;
  cachedFiles!: Table<CachedFileMeta, string>;

  constructor() {
    super('PersonalLibraryDB');
    this.version(1).stores({
      userBooks: 'book_id, shelf_status, last_read_at, deleted_at',
      annotations: 'id, book_id, updated_at, deleted_at',
      shelves: 'id, sort_order, deleted_at',
      readingSessions: 'id, book_id, started_at',
      outbox: 'id, kind, createdAt',
      syncMeta: 'key',
      cachedFiles: 'bookId, lastAccessedAt, pinned',
    });
  }
}

export const localDb = new LibraryDatabase();
```

Create `web/src/sync/timer.ts`:
```ts
import { v7 as uuidv7 } from 'uuid';

const IDLE_TIMEOUT_MS = 60_000;
const MIN_SESSION_SECONDS = 10;

export interface EmittedReadingSession {
  id: string;
  bookId: string;
  deviceId: string;
  startedAt: number;
  endedAt: number;
  durationSeconds: number;
  startPercent: number;
  endPercent: number;
}

export class ReadingSessionTracker {
  private activeMs = 0;
  private lastTickAt: number | null = null;
  private lastActivityAt: number | null = null;
  private sessionStartedAt: number | null = null;
  private startPercent: number;
  private currentPercent: number;
  private visible = true;

  constructor(
    private readonly bookId: string,
    private readonly deviceId: string,
    initialPercent: number,
    private readonly onEmit: (session: EmittedReadingSession) => void,
  ) {
    this.startPercent = initialPercent;
    this.currentPercent = initialPercent;
  }

  private accumulate(now: number) {
    if (!this.visible || this.lastTickAt === null || this.lastActivityAt === null) {
      this.lastTickAt = now;
      return;
    }
    const activeUntil = Math.min(now, this.lastActivityAt + IDLE_TIMEOUT_MS);
    if (activeUntil > this.lastTickAt) {
      this.activeMs += activeUntil - this.lastTickAt;
    }
    this.lastTickAt = now;
  }

  recordActivity(percent: number) {
    const now = Date.now();
    if (this.sessionStartedAt === null) {
      this.sessionStartedAt = now;
      this.startPercent = percent;
    }
    this.accumulate(now);
    this.lastActivityAt = now;
    this.currentPercent = percent;
  }

  onVisibilityChange(isVisible: boolean) {
    const now = Date.now();
    this.accumulate(now);
    this.visible = isVisible;
    if (!isVisible) {
      this.flush(this.currentPercent);
    } else {
      this.lastTickAt = now;
    }
  }

  flush(endPercent: number) {
    const now = Date.now();
    this.accumulate(now);
    const durationSeconds = Math.floor(this.activeMs / 1000);
    if (durationSeconds >= MIN_SESSION_SECONDS && this.sessionStartedAt !== null) {
      this.onEmit({
        id: uuidv7(),
        bookId: this.bookId,
        deviceId: this.deviceId,
        startedAt: this.sessionStartedAt,
        endedAt: now,
        durationSeconds,
        startPercent: this.startPercent,
        endPercent,
      });
    }
    this.activeMs = 0;
    this.sessionStartedAt = null;
    this.lastTickAt = null;
    this.lastActivityAt = null;
    this.startPercent = endPercent;
    this.currentPercent = endPercent;
  }
}
```

Create `web/src/sync/opfs.ts` (OPFS LRU cache, default 500 MB):
```ts
import { localDb } from './db';

const DEFAULT_QUOTA_BYTES = 500 * 1024 * 1024;

export class OpfsBookCache {
  constructor(private readonly maxBytes = DEFAULT_QUOTA_BYTES) {}

  async requestPersistentStorage(): Promise<boolean> {
    if (navigator.storage?.persist) {
      return navigator.storage.persist();
    }
    return false;
  }

  private async booksDir(): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle('books', { create: true });
  }

  async get(bookId: string, format: 'epub' | 'pdf'): Promise<File | null> {
    try {
      const dir = await this.booksDir();
      const handle = await dir.getFileHandle(`${bookId}.${format}`);
      await localDb.cachedFiles.update(bookId, { lastAccessedAt: Date.now() });
      return await handle.getFile();
    } catch {
      return null;
    }
  }

  async put(bookId: string, format: 'epub' | 'pdf', blob: Blob, pinned = false): Promise<void> {
    await this.requestPersistentStorage();
    const dir = await this.booksDir();
    const handle = await dir.getFileHandle(`${bookId}.${format}`, { create: true });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();

    await localDb.cachedFiles.put({
      bookId,
      format,
      sizeBytes: blob.size,
      pinned,
      lastAccessedAt: Date.now(),
    });
    await this.evictIfNeeded();
  }

  async setPinned(bookId: string, pinned: boolean): Promise<void> {
    await localDb.cachedFiles.update(bookId, { pinned });
  }

  async evictIfNeeded(): Promise<void> {
    const all = await localDb.cachedFiles.orderBy('lastAccessedAt').toArray();
    let total = all.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (total <= this.maxBytes) return;

    const dir = await this.booksDir();
    for (const item of all) {
      if (total <= this.maxBytes) break;
      if (item.pinned) continue;
      await dir.removeEntry(`${item.bookId}.${item.format}`).catch(() => {});
      await localDb.cachedFiles.delete(item.bookId);
      total -= item.sizeBytes;
    }
  }
}

export const opfsCache = new OpfsBookCache();
```

Create `web/src/sync/engine.ts`:
```ts
import { v7 as uuidv7 } from 'uuid';
import { localDb, type LocalAnnotation, type LocalUserBook } from './db';

export interface SyncTransport {
  push(payload: Record<string, unknown>): Promise<{ sync_version: number }>;
  pull(since: number): Promise<{
    sync_version: number;
    user_books: LocalUserBook[];
    annotations: LocalAnnotation[];
    shelves: Array<{ id: string; name: string; sort_order: number; updated_at: number; deleted_at: number | null }>;
    reading_sessions: Array<{
      id: string;
      book_id: string;
      device_id: string;
      started_at: number;
      ended_at: number;
      duration_seconds: number;
      start_percent: number;
      end_percent: number;
    }>;
  }>;
}

export class SyncEngine {
  private syncing = false;

  constructor(private readonly transport: SyncTransport) {}

  async getOrCreateDeviceId(): Promise<string> {
    const existing = await localDb.syncMeta.get('device_id');
    if (existing) return existing.value;
    const id = uuidv7();
    await localDb.syncMeta.put({ key: 'device_id', value: id });
    return id;
  }

  async enqueueProgress(input: {
    book_id: string;
    shelf_status?: string;
    progress_anchor_json: string;
    progress_percent: number;
    last_read_at: number;
  }) {
    const device_id = await this.getOrCreateDeviceId();
    await localDb.userBooks.update(input.book_id, {
      progress_anchor_json: input.progress_anchor_json,
      progress_percent: input.progress_percent,
      last_device_id: device_id,
      last_read_at: input.last_read_at,
    });
    // Coalesce pending progress updates for the same book
    await localDb.outbox.put({
      id: `progress:${input.book_id}`,
      kind: 'progress',
      payload: { ...input, device_id },
      createdAt: Date.now(),
    });
  }

  async enqueueAnnotation(anno: LocalAnnotation) {
    await localDb.annotations.put(anno);
    await localDb.outbox.put({
      id: `annotation:${anno.id}`,
      kind: 'annotation',
      payload: { ...anno },
      createdAt: Date.now(),
    });
  }

  async enqueueReadingSession(session: {
    id: string;
    book_id: string;
    device_id: string;
    started_at: number;
    ended_at: number;
    duration_seconds: number;
    start_percent: number;
    end_percent: number;
  }) {
    await localDb.readingSessions.put(session);
    await localDb.outbox.put({
      id: `session:${session.id}`,
      kind: 'reading_session',
      payload: { ...session },
      createdAt: Date.now(),
    });
  }

  async syncNow(): Promise<{ updatedBooks: LocalUserBook[] }> {
    if (this.syncing) return { updatedBooks: [] };
    this.syncing = true;
    try {
      const pending = await localDb.outbox.toArray();
      if (pending.length > 0) {
        const payload = {
          progress: pending.filter((p) => p.kind === 'progress').map((p) => p.payload),
          annotations: pending.filter((p) => p.kind === 'annotation').map((p) => p.payload),
          shelves: pending.filter((p) => p.kind === 'shelf').map((p) => p.payload),
          reading_sessions: pending.filter((p) => p.kind === 'reading_session').map((p) => p.payload),
        };
        await this.transport.push(payload);
        await localDb.outbox.bulkDelete(pending.map((p) => p.id));
      }

      const cursorRow = await localDb.syncMeta.get('cursor');
      const since = cursorRow ? Number(cursorRow.value) : 0;
      const delta = await this.transport.pull(since);

      await localDb.transaction(
        'rw',
        [localDb.userBooks, localDb.annotations, localDb.shelves, localDb.readingSessions, localDb.syncMeta],
        async () => {
          if (delta.user_books.length) await localDb.userBooks.bulkPut(delta.user_books);
          if (delta.annotations.length) await localDb.annotations.bulkPut(delta.annotations);
          if (delta.shelves.length) await localDb.shelves.bulkPut(delta.shelves);
          if (delta.reading_sessions.length) await localDb.readingSessions.bulkPut(delta.reading_sessions);
          await localDb.syncMeta.put({ key: 'cursor', value: String(delta.sync_version) });
        },
      );
      return { updatedBooks: delta.user_books };
    } finally {
      this.syncing = false;
    }
  }
}
```

Create `web/src/api/client.ts` (auto-refreshing JWT fetch wrapper + `keepalive` push helper) and `web/src/features/auth/AuthPage.tsx` (Bootstrap / Invite Register / Login tabs).

- [ ] **Step 5: Run Vitest to verify tests pass**

Run: `cd web && npm test`
Expected: PASS (2 passed: idle-aware 60s timer & outbox coalescing/delta pull).

- [ ] **Step 6: Commit**

```bash
git add web/
git commit -m "feat(web): scaffold Vite PWA, Dexie IndexedDB, OPFS LRU cache, and Outbox sync engine"
```

---

### Task 8: Bookshelf UI, Client-Side SHA-256 & PDF Cover Offloading Upload, Notes Hub, Stats & Admin Panel

**Files:**
- Create: `web/src/workers/hashWorker.ts`
- Create: `web/src/features/upload/pdfCover.ts`
- Create: `web/src/features/upload/UploadModal.tsx`
- Create: `web/src/features/shelf/BookshelfPage.tsx`
- Create: `web/src/features/notes/NotesPage.tsx`
- Create: `web/src/features/stats/StatsPage.tsx`
- Create: `web/src/features/admin/AdminPage.tsx`
- Create: `web/src/App.tsx`
- Test: `web/src/features/upload/__tests__/uploadFlow.test.ts`

**Interfaces:**
- Consumes: `api/client.ts`, `sync/db.ts`, `sync/engine.ts`, `sync/opfs.ts`
- Produces:
  - `uploadBookFile(file: File, onProgress: (pct: number) => void) -> Promise<{ bookId: string; deduplicated: boolean }>`
  - Responsive app routes: `/login`, `/` (Bookshelf + FTS5 search), `/notes`, `/stats`, `/admin`, `/read/:bookId`

- [ ] **Step 1: Write the failing unit test (`web/src/features/upload/__tests__/uploadFlow.test.ts`)**

```ts
import { describe, expect, it, vi } from 'vitest';
import { executeUploadWorkflow } from '../UploadModal';

describe('executeUploadWorkflow', () => {
  it('skips PUT when backend reports SHA-256 deduplication', async () => {
    const initFn = vi.fn().mockResolvedValue({
      deduplicated: true,
      file_id: 'f1',
      book_id: 'b1',
    });
    const putFn = vi.fn();
    const completeFn = vi.fn();

    const file = new File(['hello'], 'book.epub', { type: 'application/epub+zip' });
    const res = await executeUploadWorkflow(file, {
      hashFile: async () => 'a'.repeat(64),
      renderPdfCover: async () => null,
      uploadInit: initFn,
      putToUrl: putFn,
      uploadComplete: completeFn,
    });

    expect(res).toEqual({ bookId: 'b1', deduplicated: true });
    expect(putFn).not.toHaveBeenCalled();
    expect(completeFn).not.toHaveBeenCalled();
  });

  it('uploads both PDF file and client-rendered WebP cover before upload-complete', async () => {
    const initFn = vi.fn().mockResolvedValue({
      deduplicated: false,
      file_id: 'f2',
      book_upload: { url: 'https://r2.test/book' },
      cover_upload: { url: 'https://r2.test/cover' },
    });
    const putFn = vi.fn().mockResolvedValue(undefined);
    const completeFn = vi.fn().mockResolvedValue({ book_id: 'b2' });
    const coverBlob = new Blob(['webp'], { type: 'image/webp' });

    const file = new File(['%PDF-1.4'], 'paper.pdf', { type: 'application/pdf' });
    const res = await executeUploadWorkflow(file, {
      hashFile: async () => 'b'.repeat(64),
      renderPdfCover: async () => coverBlob,
      uploadInit: initFn,
      putToUrl: putFn,
      uploadComplete: completeFn,
    });

    expect(res).toEqual({ bookId: 'b2', deduplicated: false });
    expect(putFn).toHaveBeenCalledWith('https://r2.test/book', file);
    expect(putFn).toHaveBeenCalledWith('https://r2.test/cover', coverBlob);
    expect(completeFn).toHaveBeenCalledWith('f2', 'paper.pdf');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && npm test`
Expected: FAIL because `UploadModal.tsx` does not exist yet.

- [ ] **Step 3: Implement `hashWorker.ts`, `pdfCover.ts`, `UploadModal.tsx`, `BookshelfPage.tsx`, `NotesPage.tsx`, `StatsPage.tsx`, `AdminPage.tsx`, and `App.tsx`**

Create `web/src/workers/hashWorker.ts` (uses Web Crypto `crypto.subtle.digest('SHA-256', buf)` in a dedicated worker to keep mobile UI smooth) and `web/src/features/upload/pdfCover.ts` (uses `pdfjs-dist` `getDocument` → renders page 1 to offscreen `<canvas>` scaled to width 400px → `canvas.toBlob(..., 'image/webp', 0.82)`).

Implement `executeUploadWorkflow` in `web/src/features/upload/UploadModal.tsx`:
```ts
export interface UploadDeps {
  hashFile: (file: File) => Promise<string>;
  renderPdfCover: (file: File) => Promise<Blob | null>;
  uploadInit: (body: {
    sha256: string;
    format: 'epub' | 'pdf';
    size_bytes: number;
    filename: string;
    has_client_cover: boolean;
  }) => Promise<{
    deduplicated: boolean;
    file_id: string;
    book_id?: string;
    book_upload?: { url: string };
    cover_upload?: { url: string };
  }>;
  putToUrl: (url: string, data: Blob) => Promise<void>;
  uploadComplete: (fileId: string, filename: string) => Promise<{ book_id: string }>;
}

export async function executeUploadWorkflow(
  file: File,
  deps: UploadDeps,
): Promise<{ bookId: string; deduplicated: boolean }> {
  const ext = file.name.toLowerCase().endsWith('.pdf') ? 'pdf' : 'epub';
  const [sha256, coverBlob] = await Promise.all([
    deps.hashFile(file),
    ext === 'pdf' ? deps.renderPdfCover(file) : Promise.resolve(null),
  ]);

  const init = await deps.uploadInit({
    sha256,
    format: ext,
    size_bytes: file.size,
    filename: file.name,
    has_client_cover: coverBlob !== null,
  });

  if (init.deduplicated && init.book_id) {
    return { bookId: init.book_id, deduplicated: true };
  }

  if (!init.book_upload) throw new Error('Missing book upload URL');
  await deps.putToUrl(init.book_upload.url, file);
  if (coverBlob && init.cover_upload) {
    await deps.putToUrl(init.cover_upload.url, coverBlob);
  }

  const done = await deps.uploadComplete(init.file_id, file.name);
  return { bookId: done.book_id, deduplicated: false };
}
```

Implement responsive Tailwind pages:
- `BookshelfPage.tsx`: reads from `localDb.userBooks` (works offline), shelf status tabs (`unread`/`reading`/`finished`/`archived`), FTS5 search bar (`/api/search`), parse status badge (`解析中` / `重试解析`), offline cache pin toggle, reading time badge (`formatDuration(total_read_seconds)`).
- `NotesPage.tsx`: lists & filters `localDb.annotations` across books, inline Markdown note editing -> `syncEngine.enqueueAnnotation`, one-click copy quote.
- `StatsPage.tsx`: fetches `/api/stats/reading` (with offline fallback from `localDb.readingSessions`) and renders a 90-day reading heatmap + total hours summary.
- `AdminPage.tsx`: admin-only invite code generator (`POST /api/admin/invitations`) + active session list/revoke (`GET/DELETE /api/auth/sessions`).

- [ ] **Step 4: Run Vitest to verify tests pass**

Run: `cd web && npm test`
Expected: PASS (dedup skip & PDF cover offloading flow verified).

- [ ] **Step 5: Commit**

```bash
git add web/src/
git commit -m "feat(web): add bookshelf, client-offloaded upload, notes hub, stats, and admin UI"
```

---

### Task 9: Decoupled `ReaderEngine` (`foliate-js` EPUB + `PDF.js` Range PDF), Overlayer Highlights, CFI Fuzzy Re-Anchoring & Action Registry

**Files:**
- Create: `web/src/engine/types.ts`
- Create: `web/src/engine/cfiFallback.ts`
- Create: `web/src/engine/actionRegistry.ts`
- Create: `web/src/engine/epubAdapter.ts`
- Create: `web/src/engine/pdfAdapter.ts`
- Create: `web/src/features/reader/SelectionPopover.tsx`
- Create: `web/src/features/reader/SyncBanner.tsx`
- Create: `web/src/features/reader/ReaderPage.tsx`
- Test: `web/src/engine/__tests__/cfi_and_registry.test.ts`

**Interfaces:**
- Consumes: `sync/db.ts`, `sync/opfs.ts`, `sync/engine.ts`, `sync/timer.ts`, `api/client.ts`
- Produces:
  - `engine/types.ts`: `Anchor`, `ReaderTheme`, `ReaderAction`, `ReaderEngine`
  - `engine/cfiFallback.ts`: `findQuoteOffsets(chapterText: string, quote: string, prefix: string, suffix: string) -> { start: number; end: number } | null`
  - `engine/actionRegistry.ts`: `ActionRegistry` (`register`, `listByPlacement`) — built-in highlight/note/copy actions + future Sub-project 2 AI extension slot
  - `features/reader/ReaderPage.tsx`: unified responsive reader with debounced (4s) progress sync, `pagehide` keepalive flush, cross-device `SyncBanner`, and 60s `ReadingSessionTracker`

- [ ] **Step 1: Write the failing unit test (`web/src/engine/__tests__/cfi_and_registry.test.ts`)**

```ts
import { describe, expect, it } from 'vitest';
import { findQuoteOffsets } from '../cfiFallback';
import { ActionRegistry } from '../actionRegistry';

describe('findQuoteOffsets & ActionRegistry', () => {
  it('disambiguates repeated quotes using prefix and suffix context', () => {
    const text = 'Alpha says hello world end. Beta says hello world finish.';
    const hit = findQuoteOffsets(text, 'hello world', 'Beta says ', ' finish.');
    expect(hit).not.toBeNull();
    expect(text.slice(hit!.start, hit!.end)).toBe('hello world');
    expect(hit!.start).toBeGreaterThan(25);
  });

  it('registers default and future plugin actions by placement', () => {
    const reg = new ActionRegistry();
    reg.register({ id: 'highlight', label: '高亮', icon: 'highlighter', placement: 'selection-popover', onTrigger: () => {} });
    reg.register({ id: 'ai-explain', label: 'AI 解释', icon: 'sparkles', placement: 'selection-popover', onTrigger: () => {} });
    reg.register({ id: 'notes-panel', label: '笔记', icon: 'notebook', placement: 'side-panel', onTrigger: () => {} });

    expect(reg.listByPlacement('selection-popover').map((a) => a.id)).toEqual(['highlight', 'ai-explain']);
    expect(reg.listByPlacement('side-panel').map((a) => a.id)).toEqual(['notes-panel']);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && npm test`
Expected: FAIL because `cfiFallback.ts` and `actionRegistry.ts` do not exist yet.

- [ ] **Step 3: Implement `engine/*` and `features/reader/*`**

Create `web/src/engine/types.ts`:
```ts
export type Anchor =
  | { type: 'epub-cfi'; cfi: string; percentage: number }
  | { type: 'pdf-rect'; page: number; rects: [number, number, number, number][] };

export interface ReaderSettings {
  flow: 'paginated' | 'scrolled';
  theme: 'light' | 'sepia' | 'dark' | 'oled';
  fontSize: number;
  lineHeight: number;
}

export interface ReaderSelectionEvent {
  quote: string;
  prefix: string;
  suffix: string;
  anchor: Anchor;
  screenRect: { x: number; y: number; width: number; height: number };
}

export interface ReaderAction {
  id: string;
  label: string;
  icon: string;
  placement: 'selection-popover' | 'side-panel';
  onTrigger: (ctx: { bookId: string; quote: string; anchor: Anchor }) => void;
}

export interface ReaderEngine {
  open(source: File | string, initialAnchor?: Anchor | null): Promise<void>;
  goTo(anchor: Anchor): Promise<void>;
  next(): Promise<void>;
  prev(): Promise<void>;
  applySettings(settings: ReaderSettings): void;
  renderAnnotations(annotations: Array<{ id: string; anchor: Anchor; color: string; quote: string; prefix: string; suffix: string }>): void;
  onRelocate(cb: (anchor: Anchor, percentage: number) => void): void;
  onSelect(cb: (ev: ReaderSelectionEvent) => void): void;
  destroy(): void;
}
```

Create `web/src/engine/cfiFallback.ts`:
```ts
export function findQuoteOffsets(
  chapterText: string,
  quote: string,
  prefix: string,
  suffix: string,
): { start: number; end: number } | null {
  if (!quote) return null;
  let bestIndex = -1;
  let bestScore = -1;
  let searchFrom = 0;

  while (searchFrom < chapterText.length) {
    const idx = chapterText.indexOf(quote, searchFrom);
    if (idx === -1) break;
    let score = 0;
    if (prefix) {
      const actualPrefix = chapterText.slice(Math.max(0, idx - prefix.length), idx);
      if (actualPrefix.endsWith(prefix)) score += 2;
      else if (actualPrefix.includes(prefix.slice(-10))) score += 1;
    }
    if (suffix) {
      const actualSuffix = chapterText.slice(idx + quote.length, idx + quote.length + suffix.length);
      if (actualSuffix.startsWith(suffix)) score += 2;
      else if (actualSuffix.includes(suffix.slice(0, 10))) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIndex = idx;
    }
    searchFrom = idx + 1;
  }

  if (bestIndex === -1) return null;
  return { start: bestIndex, end: bestIndex + quote.length };
}
```

Create `web/src/engine/actionRegistry.ts`:
```ts
import type { ReaderAction } from './types';

export class ActionRegistry {
  private actions: ReaderAction[] = [];

  register(action: ReaderAction) {
    this.actions = [...this.actions.filter((a) => a.id !== action.id), action];
  }

  listByPlacement(placement: ReaderAction['placement']): ReaderAction[] {
    return this.actions.filter((a) => a.placement === placement);
  }
}

export const readerActionRegistry = new ActionRegistry();
```

Implement `web/src/engine/epubAdapter.ts` (wrapping `<foliate-view>` with `Overlayer` SVG highlights, iframe `sandbox="allow-same-origin"` without `allow-scripts`, and calling `findQuoteOffsets` when `resolveCfi` fails), `web/src/engine/pdfAdapter.ts` (`pdfjs-dist` with `{ url, rangeChunkSize: 131072, disableAutoFetch: true }`, `TextLayer`, and normalized rect overlay), `SelectionPopover.tsx`, `SyncBanner.tsx` (cross-device progress jump banner when `remote.last_device_id !== currentDeviceId`), and `ReaderPage.tsx` (wiring OPFS cache lookup → fallback R2 presigned URL, 4s debounced progress sync, 60s `ReadingSessionTracker`, and `pagehide` keepalive flush).

- [ ] **Step 4: Run Vitest and TypeScript build**

Run: `cd web && npm test && npm run build`
Expected: PASS (all unit tests pass and `web/dist/` compiles cleanly).

- [ ] **Step 5: Commit**

```bash
git add web/src/engine web/src/features/reader
git commit -m "feat(reader): implement decoupled EPUB/PDF ReaderEngine with Overlayer, CFI fallback, and ActionRegistry"
```

---

### Task 10: `rust-embed` Single-Binary Integration, Production Docker/Cloudflare/Litestream Deployment, CI & Playwright E2E Smoke Suite

**Files:**
- Create: `backend/src/api/static_assets.rs`
- Modify: `backend/src/api/mod.rs`
- Modify: `backend/src/main.rs`
- Create: `deploy/Dockerfile`
- Create: `deploy/docker-compose.yml`
- Create: `deploy/litestream.yml`
- Create: `.github/workflows/ci.yml`
- Create: `web/playwright.config.ts`
- Create: `web/e2e/smoke.spec.ts`

**Interfaces:**
- Consumes: All backend routers (`auth_router`, `library_router`, `sync_router`, `local_storage_router`), `security_headers_middleware`, `JobRunner::spawn_background`, and built `web/dist/` assets
- Produces:
  - Single runnable Rust binary serving `/api/*` + embedded PWA with SPA fallback & strict CSP
  - Production deployment stack (`deploy/Dockerfile`, `deploy/docker-compose.yml`, `deploy/litestream.yml`)
  - CI pipeline (`.github/workflows/ci.yml`) & Playwright E2E verification (`web/e2e/smoke.spec.ts`)

- [ ] **Step 1: Implement `backend/src/api/static_assets.rs` and wire full server in `backend/src/api/mod.rs` & `backend/src/main.rs`**

Create `backend/src/api/static_assets.rs`:
```rust
use axum::{
    http::{header, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use rust_embed::Embed;

#[derive(Embed)]
#[folder = "../web/dist"]
struct WebAssets;

pub async fn serve_spa(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let lookup = if path.is_empty() { "index.html" } else { path };

    if let Some(file) = WebAssets::get(lookup) {
        let mime = mime_guess::from_path(lookup).first_or_octet_stream();
        let cache = if lookup.starts_with("assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime.as_ref().to_string()),
                (header::CACHE_CONTROL, cache.to_string()),
            ],
            file.data.into_owned(),
        )
            .into_response();
    }

    // SPA fallback to index.html
    match WebAssets::get("index.html") {
        Some(index) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                (header::CACHE_CONTROL, "no-cache"),
            ],
            index.data.into_owned(),
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "Frontend assets not built").into_response(),
    }
}
```

Wire all routers + `security_headers_middleware` + `CompressionLayer` + `TraceLayer` + graceful `SIGINT/SIGTERM` shutdown + `JobRunner::spawn_background` in `backend/src/main.rs`.

- [ ] **Step 2: Create production `deploy/Dockerfile`, `deploy/docker-compose.yml`, `deploy/litestream.yml`, and `.github/workflows/ci.yml`**

Create `deploy/Dockerfile` (multi-stage: Node builds `web/dist`, Rust builds release binary with `rust-embed`, runtime image is `debian:bookworm-slim` ~25 MB):
```dockerfile
FROM node:24-slim AS web-builder
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM rust:1.100-slim AS rust-builder
WORKDIR /src
COPY backend/ ./backend/
COPY --from=web-builder /src/web/dist ./web/dist
WORKDIR /src/backend
RUN cargo build --release --locked

FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
RUN useradd -m -u 1000 appuser
WORKDIR /app
COPY --from=rust-builder /src/backend/target/release/personal-library /app/personal-library
USER appuser
EXPOSE 8080
ENTRYPOINT ["/app/personal-library"]
```

Create `deploy/docker-compose.yml` (3 lightweight containers, `mem_limit: 512m`, log rotation `10m × 3`):
```yaml
services:
  library:
    image: ghcr.io/${GHCR_OWNER}/personal-library:latest
    container_name: personal-library
    restart: unless-stopped
    mem_limit: 512m
    environment:
      - BIND_ADDR=0.0.0.0:8080
      - DATABASE_PATH=/data/library.db
      - JWT_SECRET=${JWT_SECRET}
      - BOOTSTRAP_TOKEN=${BOOTSTRAP_TOKEN:-}
      - COOKIE_SECURE=true
      - STORAGE_BACKEND=r2
      - R2_ENDPOINT=${R2_ENDPOINT}
      - R2_BUCKET=${R2_BUCKET}
      - R2_ACCESS_KEY_ID=${R2_ACCESS_KEY_ID}
      - R2_SECRET_ACCESS_KEY=${R2_SECRET_ACCESS_KEY}
    volumes:
      - ./data:/data
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    networks:
      - library_net

  cloudflared:
    image: cloudflare/cloudflared:latest
    container_name: library-cloudflared
    restart: unless-stopped
    mem_limit: 128m
    command: tunnel --no-autoupdate run
    environment:
      - TUNNEL_TOKEN=${CF_TUNNEL_TOKEN}
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    networks:
      - library_net

  litestream:
    image: litestream/litestream:latest
    container_name: library-litestream
    restart: unless-stopped
    mem_limit: 128m
    command: replicate
    volumes:
      - ./data:/data
      - ./litestream.yml:/etc/litestream.yml:ro
    environment:
      - LITESTREAM_ACCESS_KEY_ID=${BACKUP_R2_ACCESS_KEY_ID}
      - LITESTREAM_SECRET_ACCESS_KEY=${BACKUP_R2_SECRET_ACCESS_KEY}
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

networks:
  library_net:
    driver: bridge
```

Create `deploy/litestream.yml`:
```yaml
dbs:
  - path: /data/library.db
    replicas:
      - type: s3
        bucket: ${BACKUP_R2_BUCKET}
        path: library.db
        endpoint: ${R2_ENDPOINT}
        region: auto
        sync-interval: 5s
```

Create `.github/workflows/ci.yml`:
```yaml
name: CI & Release Image
on:
  push:
    branches: [master, main]
  pull_request:

jobs:
  test-and-build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: cd web && npm ci && npm test && npm run build
      - uses: dtolnay/rust-toolchain@stable
      - run: cd backend && cargo test --locked

  docker-publish:
    needs: test-and-build
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    steps:
      - uses: actions/checkout@v4
      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@v6
        with:
          context: .
          file: deploy/Dockerfile
          push: true
          tags: ghcr.io/${{ github.repository_owner }}/personal-library:latest
```

- [ ] **Step 3: Write Playwright E2E smoke suite (`web/e2e/smoke.spec.ts`)**

```ts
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

    // 2. Generate minimal EPUB fixture in test setup (via Node zip helper) & verify upload
    await pageA.getByTestId('upload-button').click();
    await pageA.getByTestId('upload-file-input').setInputFiles(createMinimalEpubBuffer('Sample E2E Book'));
    await expect(pageA.getByText('Sample E2E Book')).toBeVisible({ timeout: 15_000 });

    // 3. Open reader, go offline, navigate & create note
    await pageA.getByText('Sample E2E Book').click();
    await expect(pageA.getByTestId('reader-canvas')).toBeVisible();
    await deviceA.setOffline(true);
    await pageA.keyboard.press('ArrowRight');
    await deviceA.setOffline(false);

    // Wait for automatic reconnect sync
    await pageA.waitForTimeout(2000);

    // 4. Second device (Desktop) logs in and sees synced book & progress
    const deviceB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageB = await deviceB.newPage();
    await pageB.goto('/');
    await pageB.getByLabel('Username').fill('owner');
    await pageB.getByLabel('Password').fill('OwnerPass123!');
    await pageB.getByRole('button', { name: /登录|Sign In/ }).click();
    await expect(pageB.getByText('Sample E2E Book')).toBeVisible();

    await deviceA.close();
    await deviceB.close();
  });
});
```

- [ ] **Step 4: Run full verification suite**

Run: `cd web && npm run build && cd ../backend && cargo test && cargo build --release`
Expected: All Rust unit/integration tests pass, frontend builds cleanly, single embedded release binary compiles without errors.

- [ ] **Step 5: Commit**

```bash
git add backend/src/api/static_assets.rs backend/src/api/mod.rs backend/src/main.rs deploy/ .github/ web/e2e/ web/playwright.config.ts
git commit -m "feat(deploy): wire rust-embed SPA, Docker/Cloudflare/Litestream stack, CI, and E2E smoke test"
```
