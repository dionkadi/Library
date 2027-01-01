# 个人跨设备电子图书馆（子项目 1：核心底座）架构设计规格书

- **日期**：2027-01-01
- **状态**：已实现（Implemented — 子项目 1 已完成并通过审查）
- **目标基础设施**：1 vCPU / 2 GB RAM / 30 GB SSD VPS + Cloudflare（DNS / Tunnel / R2 / CDN）
- **核心技术栈**：Rust 2024（Axum 0.8 + Tokio + SQLx 0.9 + SQLite WAL/FTS5） + React 19 / TypeScript / Vite 8 PWA（`foliate-js` 1.0 + `pdfjs-dist` 6 + Dexie 4 + OPFS）

---

## 1. 项目愿景与分阶段演进

本项目旨在构建一套**高度可定制、轻量低耗、离线优先**的私有电子图书馆，支持在手机（iOS / Android）、平板与 PC 之间无缝阅读、同步进度、记录划线笔记与统计阅读时长，并支持邀请制小圈子多用户使用。

为控制复杂度并尽早交付可用产品，整体系统划分为三个独立演进的子项目，**本规格书完整定义子项目 1，并在数据模型与前端插件槽位中为子项目 2、3 预留清晰扩展点**：

1. **子项目 1（本规格书范围）**：邀请制多用户认证 + 书库上传与去重解析（R2 / 本地双存储抽象）+ 响应式离线优先 PWA 阅读器（EPUB 为主、PDF 为辅）+ 跨设备阅读进度、划线笔记与阅读时长同步 + 零端口暴露 VPS/Cloudflare 部署。
2. **子项目 2（后续迭代：AI 伴读引擎）**：划词 AI 解释/翻译、章节总结、基于 `SQLite FTS5 + sqlite-vec` 混合检索的整书问答（RAG），复用本阶段预留的 `book_files.text_indexed_at` 与阅读器划词/侧栏插件槽。
3. **子项目 3（后续迭代：知识库联动与生态）**：划线与读书笔记同步/导出至外部知识库（Obsidian / Notion / Markdown），复用 `annotations.external_ref_json`；按需扩展 OPDS 协议与 Tauri v2 原生壳（与 Rust 后端共享数据模型）。

---

## 2. 系统总体架构与 1C 2G 极限优化原则

### 2.1 架构拓扑

```mermaid
flowchart TD
    subgraph Clients["多端 PWA 客户端 (iOS / Android / Tablet / PC)"]
        UI["React + Tailwind 响应式界面"]
        Engine["ReaderEngine 隔离层 (foliate-js + PDF.js)"]
        Local["本地离线层 (Dexie IndexedDB + OPFS LRU + Outbox)"]
    end

    subgraph CF["Cloudflare 边缘层"]
        Edge["DNS / HTTPS / WAF / 静态资源 CDN 缓存"]
        R2Books["Cloudflare R2 私有书籍桶 (EPUB / PDF / WebP 封面)"]
        R2Backup["Cloudflare R2 独立备份桶 (Litestream WAL)"]
    end

    subgraph VPS["1C 2G / 30GB VPS (Docker Compose)"]
        Tunnel["cloudflared 加密隧道 (零公网端口暴露)"]
        App["Rust 单二进制 (Axum + SQLx + rust-embed PWA)"]
        Worker["单并发解析 Worker (SQLite Jobs + Semaphore 1)"]
        DB["SQLite 单文件 (WAL + FTS5 + 读写双连接池)"]
        Litestream["Litestream 实时备份守护进程"]
    end

    UI --> Engine
    UI --> Local
    Local -->|"HTTPS JSON 增量同步"| Edge
    Edge -->|"Outbound Tunnel"| Tunnel
    Tunnel --> App
    App --> DB
    App -->|"写入异步解析任务"| Worker
    Worker --> DB
    Worker -->|"流式拉取/上传 WebP 封面"| R2Books
    App -->|"签发短期 Presigned URL"| Local
    Local -.->|"直传书籍 / Range 分片直下"| R2Books
    Litestream -->|"实时 WAL 同步"| R2Backup
    Litestream -.->|"读取 WAL"| DB
```

### 2.2 面向 1 vCPU / 2 GB RAM / 30 GB 硬盘的核心优化设计

1. **计算与大流量卸载**：
   - **客户端卸载**：文件 SHA-256 计算、**PDF 首页渲染生成 WebP 封面**（前端 `PDF.js` Canvas 导出）、EPUB 排版分页全部在客户端完成，VPS 零重型 PDF 渲染依赖（不装 Poppler / MuPDF / Calibre）。
   - **边缘卸载**：大文件上传与下载全部直连 Cloudflare R2 Presigned URL，不经过 VPS 网卡与内存，同时绕过 Cloudflare Tunnel 免费版 100 MB 单请求体限制；前端静态资源走 Cloudflare CDN 永久不可变缓存，私有 WebP 封面带版本哈希由浏览器/PWA 本地 `private, immutable` 永久缓存。
2. **Rust 运行时与并发护栏**：
   - 常驻内存目标 **15~30 MB**（无 GC 抖动）。
   - Tokio 显式配置 `worker_threads(2)` 与 `max_blocking_threads(2)`。
   - 所有 CPU 密集任务（Argon2id 密码哈希、EPUB ZIP 解压、封面图片缩放）运行在 `tokio::task::spawn_blocking`，后台解析 Worker 通过 `Semaphore(1)` 全局锁死单并发。
3. **SQLite 读写双池隔离与 PRAGMA 调优**：
   - `read_pool`：6 个只读连接（`read_only(true)`）；`write_pool`：**严格 1 个写连接**，消除多线程写锁争用导致的 `SQLITE_BUSY`。
   - 统一 PRAGMA：`journal_mode = WAL`、`synchronous = NORMAL`、`foreign_keys = ON`、`busy_timeout = 5000`、`cache_size = -16000`（页缓存上限 16 MB）、`mmap_size = 134217728`（128 MB 内存映射加速读）。
   - 数据库**绝不存储文件或图片 BLOB**，确保 `.db` 文件始终轻盈（几十 MB 级）。
4. **异地编译与宿主机防护**：
   - **严禁在 1C 2G VPS 上原地 `cargo build --release`**；通过 GitHub Actions CI 编译前端与交叉构建最小 Docker 镜像（约 20~30 MB），VPS 仅执行拉取与运行。
   - VPS 配置 2 GB ZRAM 或 Swap，Docker 容器设 `mem_limit: 512m` 与日志轮转（`10m × 3`）。

---

## 3. 代码库结构与模块边界

采用单仓库（Monorepo）组织，每个模块边界清晰、可独立单元测试：

```text
books/
├── backend/
│   ├── Cargo.toml
│   ├── migrations/              # SQLx 版本化数据库迁移脚本
│   └── src/
│       ├── main.rs              # Tokio 线程池配置、依赖注入、优雅停机
│       ├── config.rs            # 环境变量解析与启动强校验
│       ├── error.rs             # 统一 AppError 与 HTTP 状态码/错误码映射
│       ├── db/                  # SQLite 读写双池、PRAGMA 初始化、迁移执行
│       ├── auth/                # Bootstrap 初始化、邀请码、Argon2id、JWT + Refresh Session
│       ├── storage/             # async Storage trait（R2 实现 + LocalDisk 实现）
│       ├── parser/              # 流式 EPUB 解析、PDF 元数据/大纲解析、封面安全缩放
│       ├── jobs/                # SQLite 任务队列、单并发 Worker、每日 GC 定时清理
│       ├── library/             # 秒传去重、入库状态机、个人书架/书单、FTS5 搜索
│       ├── sync/                # 进度(LWW)、笔记与阅读时长(单调游标增量同步)
│       └── api/                 # Axum 路由、认证/限流/安全头中间件、rust-embed 静态托管
├── web/
│   ├── package.json
│   ├── vite.config.ts           # Vite + vite-plugin-pwa (Workbox)
│   └── src/
│       ├── api/                 # 强类型 HTTP 客户端、自动 Refresh Token 拦截器
│       ├── engine/              # ReaderEngine 接口 + foliate-js / PDF.js 适配 + Action Registry
│       ├── sync/                # Dexie (IndexedDB) + OPFS LRU 缓存 + Outbox 引擎 + 阅读计时器
│       └── features/            # 登录/注册、书架、上传、阅读器、笔记中心、统计、管理后台
├── deploy/
│   ├── Dockerfile               # 多阶段构建（Node 构建前端 + Rust 构建静态二进制，debian:trixie-slim 运行时）
│   ├── docker-compose.yml       # library + cloudflared + litestream（生产仅拉取 CI 镜像）
│   ├── docker-compose.build.yml # 本地源码构建覆盖配置（切勿在 1C 2G VPS 使用）
│   ├── litestream.yml           # Litestream v0.5 单副本配置（SQLite 实时备份至 R2）
│   └── .env.example             # 环境变量模板
└── docs/
    └── superpowers/specs/       # 设计规格书
```

---

## 4. 数据库 Schema 设计（SQLite）

所有时间戳统一使用 **Unix 毫秒整数（`INTEGER`，UTC）**；实体主键统一采用 **UUID v7 文本（`TEXT`）**（按时间有序、客户端离线可安全生成且无碰撞）。

### 4.1 认证与会话表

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
```

### 4.2 全局去重文件与共享书目表

```sql
CREATE TABLE book_files (
    id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL UNIQUE,
    format TEXT NOT NULL CHECK (format IN ('epub', 'pdf')),
    size_bytes INTEGER NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,      -- books/{sha256[0..2]}/{sha256}.{ext}
    cover_key TEXT,                        -- covers/{file_id}/thumb.webp
    parse_status TEXT NOT NULL CHECK (parse_status IN ('uploading', 'pending', 'ready', 'failed')),
    parse_error TEXT,
    page_count INTEGER,                    -- PDF 总页数；EPUB 为 NULL
    toc_json TEXT,                         -- 归一化目录树 JSON
    text_indexed_at INTEGER,               -- [子项目 2 预留] 全文切片与向量索引完成时间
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
```

### 4.3 用户隔离书架、书单、笔记与阅读时长表

```sql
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
    progress_anchor_json TEXT,             -- 多态定位 JSON (epub-cfi 或 pdf-page)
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
    id TEXT PRIMARY KEY,                   -- 客户端生成 UUID v7（保证幂等）
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    anchor_type TEXT NOT NULL CHECK (anchor_type IN ('epub-cfi', 'pdf-rect')),
    anchor_json TEXT NOT NULL,             -- CFI 或归一化 [x, y, w, h] 矩形数组
    quote_text TEXT NOT NULL,              -- 选中原文（搜索 & CFI 失效自愈）
    context_prefix TEXT NOT NULL DEFAULT '',
    context_suffix TEXT NOT NULL DEFAULT '',
    note_markdown TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT 'yellow',
    tags_json TEXT NOT NULL DEFAULT '[]',
    external_ref_json TEXT,                -- [子项目 3 预留] Obsidian/Notion 外部映射
    sync_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);
CREATE INDEX idx_annotations_sync ON annotations(user_id, sync_version);
CREATE INDEX idx_annotations_book ON annotations(user_id, book_id, deleted_at);

CREATE TABLE reading_sessions (
    id TEXT PRIMARY KEY,                   -- 客户端生成 UUID v7（保证幂等）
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
```

### 4.4 异步任务队列表与 FTS5 全文检索

```sql
CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    job_type TEXT NOT NULL,                -- 'parse_book' | 'gc_orphans'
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

-- FTS5 书目搜索与笔记搜索（使用 unicode61 分词器，由数据库触发器维护同步）
CREATE VIRTUAL TABLE books_fts USING fts5(
    title, authors_json, description,
    content='books', content_rowid='rowid',
    tokenize='unicode61'
);

CREATE VIRTUAL TABLE annotations_fts USING fts5(
    quote_text, note_markdown,
    content='annotations', content_rowid='rowid',
    tokenize='unicode61'
);
```

---

## 5. 存储抽象、入库秒传与流式解析流水线

### 5.1 统一 `Storage` Trait

```rust
#[async_trait::async_trait]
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
```

- **Cloudflare R2 实现（生产默认）**：使用 `rusty-s3` 生成 SigV4 预签名 URL，使用 `reqwest` 执行后端流式读取与封面上传。R2 Bucket 保持完全私有，配置 CORS 允许前端域名访问并暴露 `Accept-Ranges`、`Content-Range`、`Content-Length`、`ETag`。
- **LocalDisk 实现（本地开发与零 R2 兜底）**：文件存于 `{DATA_DIR}/objects/{key}`；`presign_put` / `presign_get` 签发指向本服务 `/api/storage/direct/{hmac_token}` 的短期签名 URL（完整支持 `PUT` 流式落盘与 `GET` HTTP Range 分片读取），确保前后端上传下载协议 **100% 一致**。

### 5.2 上传、秒传与客户端卸载状态机

1. **客户端预处理**：Web Worker 流式计算文件 `sha256`；若为 PDF，前端同步用 `PDF.js` 将第 1 页渲染至离屏 Canvas 并编码为 ≤400px 宽的 WebP 封面（约 20~50 KB）。
2. **`POST /api/books/upload-init`**：提交 `sha256`、`format`、`size_bytes`、`filename`、`has_client_cover`。
   - 校验文件大小上限（默认 EPUB ≤ 200 MB，PDF ≤ 500 MB，可配置）。
   - 若 `book_files` 已存在同 `sha256` 且 `parse_status = 'ready'`：**直接秒传**，为当前用户创建/恢复 `user_books` 记录并返回 `deduplicated: true`。
   - 若不存在：写入 `book_files(parse_status = 'uploading')`，返回 `file_id`、书籍 `presigned_put_url`（15 分钟有效）及可选的封面 `cover_presigned_put_url`。
3. **客户端直传**：前端直接向预签名 URL 发起 `PUT`（不经过 VPS 带宽与 Tunnel 100 MB 限制）。
4. **`POST /api/books/{file_id}/upload-complete`**：后端调用 `storage.head(storage_key)` 验证对象已落盘且 `size_bytes` 一致；若携带客户端封面则同样校验 `cover_key`。单事务将状态更新为 `pending`、创建占位 `books` 与 `user_books`、写入 `jobs(job_type = 'parse_book')` 并立即返回。

### 5.3 单并发流式解析与容错

后台 Worker 轮询 `jobs` 表（或由上传完成事件通过 `tokio::sync::Notify` 立即唤醒），全程持 `Semaphore(1)` 在 `spawn_blocking` 中运行，临时文件 `/tmp/books-parse-{id}` 结束即通过 RAII Guard 删除：

- **EPUB 解析（`zip` + `quick-xml` + `image`）**：
  - 按 ZIP 中央目录定位 `META-INF/container.xml` → 读取 `.opf` 路径 → 流式解析 Dublin Core 元数据（title, creator, publisher, identifier/ISBN, language, description, date）与 Spine/Manifest。
  - 解析目录树（优先 EPUB 3 `nav.xhtml`，回退 EPUB 2 `toc.ncx`）写入 `toc_json`。
  - 查找封面条目（OPF `meta[name="cover"]` 或 `properties="cover-image"`），解码前先用 `image::ImageReader::into_dimensions()` 校验像素不超过 `6000 × 6000`（防图片解压炸弹），按比例缩放至宽 400px 并编码为 WebP 上传至 `covers/{file_id}/thumb.webp`。
- **PDF 解析（`lopdf`）**：
  - 仅读取 Trailer / Info / XMP 字典提取标题、作者、页数（`page_count`）与书签大纲（`toc_json`）；不执行页面光栅化渲染，内存占用极低；封面直接沿用客户端上传的 WebP。
- **宽容降级**：遇到不规范的民间 EPUB（缺少 OPF 字段、编码不规范、缺封面或封面损坏），记录 `tracing::warn!`，降级使用原始文件名去后缀作书名、默认排版封面完成入库，确保用户能正常阅读；仅当 ZIP/PDF 文件结构彻底损坏无法打开时，将 `parse_status` 置为 `failed` 并记录 `parse_error`，前端提供「重试解析」与「删除」操作。
- **每日定时 GC（`gc_orphans`）**：
  - 清理创建时间超过 24 小时仍停留在 `uploading` 状态的失败上传记录与对象。
  - 清理所有关联 `user_books` 均已软删除超过 30 天、无任何用户引用的孤儿 `book_files` 及其 R2 源文件与封面。

---

## 6. 核心 HTTP API 契约概览

所有 API 响应统一返回 JSON；错误格式为 `{ "code": "ERROR_CODE", "message": "人类可读提示" }`。除标注「公开」的端点外，全部要求有效 Access Token。

| 分类 | 方法与路径 | 说明 |
| :--- | :--- | :--- |
| **认证** | `POST /api/auth/bootstrap`（公开，仅限空库） | 凭 `BOOTSTRAP_TOKEN` 创建首位管理员 |
| | `POST /api/auth/register`（公开） | 凭管理员生成的邀请码注册账号 |
| | `POST /api/auth/login`（公开） | 邮箱/用户名 + 密码登录，签发 Access JWT + Refresh Cookie |
| | `POST /api/auth/refresh`（Cookie） | 轮换 Refresh Token，换取新 Access JWT |
| | `POST /api/auth/logout` | 吊销当前设备会话 |
| | `GET /api/auth/sessions` / `DELETE /api/auth/sessions/{id}` | 查看已登录设备列表 / 远程踢下线 |
| | `POST /api/admin/invitations`（仅 Admin） | 生成一次性有时效邀请码 |
| **书库与文件** | `POST /api/books/upload-init` | 秒传校验或签发 R2/Local 预签名上传 URL |
| | `POST /api/books/{file_id}/upload-complete` | 确认直传完成并触发异步解析 |
| | `GET /api/books/{book_id}/file-url` | 签发短期（15 分钟）直下/Range 阅读 URL |
| | `GET /api/books/{book_id}/cover?v={hash}` | 鉴权后返回 WebP 封面（`Cache-Control: private, max-age=31536000, immutable`，由浏览器/PWA 永久缓存且不泄露至公共边缘） |
| | `PATCH /api/books/{book_id}` | 修改个人自定义书名/书架状态；Admin 可修正共享书目元数据 |
| | `POST /api/books/{book_id}/retry-parse` | 对 `failed` 状态的书籍重新入队解析 |
| | `DELETE /api/books/{book_id}` | 从当前用户书架软删除（`deleted_at`） |
| | `GET /api/search?q=...&scope=all\|books\|notes` | 基于 FTS5 检索书目与个人笔记 |
| **同步与统计** | `POST /api/sync/push` | 批量幂等推送 Outbox（进度、书单、划线笔记、阅读时长） |
| | `GET /api/sync/pull?since={sync_version}` | 按单调游标增量拉取跨设备变更与软删除墓碑 |
| | `GET /api/stats/reading?from=...&to=...` | 获取阅读热力图、每日/每月阅读时长汇总 |
| **本地存储** | `PUT/GET /api/storage/direct/{token}` | 仅 `STORAGE_BACKEND=local` 时启用，支持 Range 请求 |

---

## 7. 前端阅读器与离线优先同步设计

### 7.1 统一 `ReaderEngine` 隔离接口与锚点规范

前端将 UI 壳（顶部菜单、目录、排版面板、划词气泡、笔记列表）与具体格式引擎彻底隔离：

```typescript
export type Anchor =
  | {
      type: 'epub-cfi';
      cfi: string;                  // 例: "epubcfi(/6/12!/4/2/2/1:0,/4/2/2/1:42)"
      percentage: number;           // 0.0 ~ 1.0 全书进度百分比
    }
  | {
      type: 'pdf-rect';
      page: number;                 // 1-indexed 页码
      rects: [number, number, number, number][]; // 归一化 [x, y, w, h] ∈ [0, 1]
    };

export interface ReaderAction {
  id: string;
  label: string;
  icon: string;
  // 划词浮窗或侧栏扩展槽（子项目 2 直接在此注册 "ai-explain" / "ai-chat"）
  placement: 'selection-popover' | 'side-panel';
  onTrigger: (ctx: { bookId: string; quote: string; anchor: Anchor }) => void;
}
```

- **EPUB 适配器（`foliate-js`）**：
  - 封装 `<foliate-view>` Web Component，支持分页（单栏/宽屏双栏）与连续滚动两种阅读流，支持字体、字号、行距、页边距、主题（亮白/羊皮纸/深灰/纯黑）实时生效并持久化到本地偏好。
  - 所有高亮均通过 `foliate-js` 内置 `Overlayer`（SVG 悬浮层）绘制，不污染原书 DOM；渲染 iframe 强制仅允许 `sandbox="allow-same-origin"`，严格禁用书籍内嵌脚本。
- **PDF 适配器（`PDF.js`）**：
  - 配置 `rangeChunkSize: 131072`（128 KB）与 `disableAutoFetch: true`，大体积 PDF 通过 R2 Range 分片按当前页与前后预取页流式渲染。
  - 叠加 `TextLayer` 支持文本选取、划线高亮渲染及缩放自适应（归一化矩形乘以当前 Canvas 视口尺寸）。

### 7.2 离线优先双层本地存储（PWA）

- **结构化数据层（Dexie.js / IndexedDB）**：
  - 本地完整镜像当前用户的 `user_books`、`books`、`shelves`、`shelf_books`、`annotations`、`reading_sessions`，外加 `outbox`（待同步变更队列）与 `sync_meta`（`last_sync_version`、`device_id`）。
  - 所有阅读操作（翻页、高亮、写笔记、建书单）先同步落库本地 IndexedDB 实现 0ms UI 响应，同时向 `outbox` 追加一条带 UUID v7 的变更记录。
- **书籍二进制缓存层（OPFS + LRU 淘汰）**：
  - EPUB 打开时自动缓存到浏览器 OPFS（`/books/{file_id}.epub`）；PDF 默认走流式 Range 阅读，用户点击「离线缓存」后整本写入 OPFS。
  - 默认缓存配额 500 MB（可在设置页调整），按 LRU 自动清理最久未读的非固定书籍；首次缓存时调用 `navigator.storage.persist()` 降低 iOS Safari / Android 自动回收概率。

### 7.3 跨设备同步、冲突解决与有效时长采集

- **触发时机**：应用启动、窗口切回前台（`visibilitychange`）、网络恢复（`online` 事件）、翻页防抖（3~5 秒）以及阅读中每 60 秒心跳。离页（`pagehide`）时对未刷新的进度与阅读时长使用 `fetch(..., { keepalive: true })` 兜底上报。
- **服务端单调游标**：每次 `POST /api/sync/push` 在 `write_pool` 单事务中自增该用户的 `sync_counters.current_version`，将其写入本批所有变更记录，保证客户端按 `since={version}` 拉取时绝不因设备本地时钟漂移而漏同步。
- **分类冲突处理**：
  - **阅读进度（LWW + 防打断提示）**：比较 `last_read_at`；若 `pull` 返回的更新进度来自不同 `device_id` 且用户当前正打开该书，弹出轻量浮条「其他设备已读至 48%，点击跳转」，避免静默强跳。
  - **划线与笔记（按 ID 合并 + 软删除 + CFI 自愈）**：新增与删除按 UUID v7 幂等合入，编辑按 `updated_at` 较新者胜出；渲染 EPUB 高亮时若 `resolveCfi` 失败，自动在章节纯文本中结合 `context_prefix + quote_text + context_suffix` 做模糊定位重锚定。
  - **阅读时长采集（防空转）**：前端维护轻量活跃状态机——仅在页面可见且距离上次交互（翻页、滚动、点击、按键）小于 **60 秒** 时累加计时；切后台、锁屏、离开阅读页或空闲超时即切片落盘一条 `reading_sessions`（最小有效切片 10 秒），推至服务端后事务内累加至 `user_books.total_read_seconds`。

---

## 8. 安全、部署拓扑与运维方案

### 8.1 安全策略

- **认证防护**：Argon2id 参数设定为 `m = 19456 KiB (19 MiB), t = 2, p = 1`（OWASP 推荐基线且不压垮 1C 2G 内存），执行在 `spawn_blocking` 中。Access Token 15 分钟过期；Refresh Token 30 天有效，存 `HttpOnly; Secure; SameSite=Lax` Cookie，服务端仅存 SHA-256 哈希并在每次刷新时轮换（检测到已轮换旧 Token 重放立即吊销该会话族）。
- **限流与防爬虫**：`/api/auth/login` 与 `/api/auth/register` 配置基于 IP 的轻量内存令牌桶限流（如 10 次/分钟）；全站输出 `X-Robots-Tag: noindex, nofollow` 与 `robots.txt` (`Disallow: /`)。
- **前端内容安全策略（CSP）**：禁止内联未授权脚本，仅允许 `connect-src` 指向自身域名与配置的 R2 Endpoint。

### 8.2 Docker Compose 部署（1C 2G VPS + Cloudflare）

VPS 防火墙关闭 80/443（全流量走 Cloudflare Tunnel），运行 3 个容器（总常驻内存 < 100 MB）：

- **`library`**：基于 GitHub Actions 多阶段构建的最小镜像（`debian:trixie-slim` + 单静态 Rust 二进制内嵌 PWA），以 `user: "1000:1000"` 运行，设置 `mem_limit: 512m`，挂载 `./data:/data`（SQLite 文件与可选本地对象目录）。
- **`cloudflared`**：官方 `cloudflare/cloudflared:latest`，通过 `TUNNEL_TOKEN` 连接至 `http://library:8080`。
- **`litestream`**：官方 `litestream/litestream:latest`（v0.5 `replica:` 语法），以 `user: "1000:1000"` 运行，持续将 `/data/library.db` 的 WAL 日志同步至独立的私有 Cloudflare R2 备份桶（`s3://my-books-backup/library.db`），实现秒级 RPO 容灾。此外可通过 `rclone crypt` 将一致性快照与 R2 书库每日端到端加密备份至 Google Drive（详见 `docs/deployment-and-backup.md`）。

**宿主机与 Cloudflare 配置清单**：
1. **VPS 宿主机**：配置 2 GB ZRAM（或 Swap 文件）；Docker daemon 配置日志上限 `max-size: 10m`、`max-file: 3`，防止日志写爆 30 GB 磁盘。
2. **Cloudflare Cache Rules**：仅对公开的静态前端产物 `/assets/*`（带内容哈希的 JS/CSS/字体）启用边缘 `immutable` 缓存；所有 `/api/*`（含鉴权封面、同步、认证端点）强制 `Bypass Cache`（封面通过带版本哈希的 `Cache-Control: private, immutable` 由浏览器和 PWA Workbox 本地永久缓存，兼顾秒开与隐私零泄露）。
3. **CI 发布流**：GitHub Actions 推送 `main` 分支或打 Tag 时自动跑测试、构建 `linux/amd64`（或 `arm64`）镜像推至 GHCR，VPS 仅执行 `docker compose pull && docker compose up -d`。

---

## 9. 测试与验证策略

1. **Rust 后端单元测试与集成测试**（基于内存 SQLite + 临时目录 `LocalDisk` Storage，无需外网/R2 即可全量运行）：
   - `parser`：使用仓库内置的最小真实样本（标准 EPUB 2/3、缺封面/畸形 XML EPUB、超大尺寸宣称的异常图片、带大纲的 PDF），验证元数据提取、WebP 缩放、解压炸弹拦截与宽容降级。
   - `sync`：验证多设备并发 Push/Pull、`sync_version` 单调性、重复 UUID v7 幂等防重、软删除墓碑同步、`reading_sessions` 与 `user_books.total_read_seconds` 事务一致性。
   - `library` & `auth`：验证 SHA-256 秒传去重、孤儿清理任务、Bootstrap 一次性锁死、邀请码过期/单次消费及 Refresh Token 轮换与重放吊销。
2. **前端单元测试（Vitest）**：
   - 验证 Outbox 离线队列合并与指数退避重试、60 秒空闲检测与阅读时长切片算法、EPUB CFI 失效时的上下文文本模糊重锚定逻辑、OPFS LRU 缓存淘汰策略。
3. **端到端冒烟测试（Playwright）**：
   - 覆盖桌面与移动端（iPhone / Android 视口）：管理员初始化 → 邀请新用户 → 上传 EPUB 与 PDF（验证客户端生成 PDF 封面与秒传）→ 阅读翻页 → 划线写笔记 → 模拟浏览器离线继续翻页与记笔记 → 恢复在线并在第二浏览器上下文中验证进度、笔记与阅读时长全部同步一致。
