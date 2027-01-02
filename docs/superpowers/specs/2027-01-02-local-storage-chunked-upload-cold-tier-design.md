# 去 Cloudflare R2：VPS 本地分片上传 + Google Drive 自动备份与冷热分层设计规格书

- **日期**：2027-01-02
- **状态**：已定稿待审（Draft for Review）
- **适用基础设施**：1 vCPU / 2 GB RAM / 30 GB SSD VPS + 宿主机已有 `cloudflared`（Cloudflare Tunnel）+ Google Drive（`rclone` + `gdrive-crypt` 端到端加密）
- **关联文档**：
  - [2027-01-01-personal-ebook-library-design.md](./2027-01-01-personal-ebook-library-design.md)
  - [docs/deployment-and-backup.md](../../deployment-and-backup.md)

---

## 1. 背景与目标

### 1.1 目标
1. **去掉生产环境对 Cloudflare R2 的依赖**：默认生产部署切换为 VPS 本地磁盘存储（`STORAGE_BACKEND=local`），移除 `litestream` 与 `R2_*` 必填项，彻底避免 R2 存储或高频 WAL 写入超出免费额度。
2. **保留 `R2Storage` 代码能力**：不删除 `backend/src/storage/r2.rs` 及相关配置与测试，未来若需切回任意 S3/R2 兼容对象存储仍可通过环境变量一键恢复。
3. **本地分片上传**：在本地存储模式下自动对超过单片阈值（默认 20 MiB）的电子书执行分片上传，绕过 Cloudflare Tunnel 免费版 100 MB 单请求体上限，继续支持 EPUB ≤ 200 MB、PDF ≤ 500 MB。
4. **Google Drive 每日加密备份与冷热分层存储优化**：
   - 保持**每日一次**备份频率（SQLite 一致性快照保留 30 天 + 书库文件与封面加密增量备份至 `gdrive-crypt`），兼容用户现有 `rclone.conf` 与远端目录结构。
   - **冷书自动淘汰**：超过 `COLD_EVICT_AFTER_DAYS`（默认 14 天，可配置）全站无人阅读/访问、且**二次核验确认已存在于 Google Drive** 的书籍正文文件，自动从 VPS 本地磁盘删除（WebP 封面与元数据永久留在 VPS）。
   - **按需自动回源**：用户打开冷书时，若设备本地 OPFS 未缓存，后端自动通过 `rclone` 从 Google Drive 取回本地盘并恢复阅读，免疫 Cloudflare 100 秒网关超时。
5. **精简容器部署并复用宿主机 `cloudflared`**：`deploy/docker-compose.yml` 仅保留 `library` 单容器，映射 `127.0.0.1:${HOST_PORT:-6789}:6789` 供宿主机已有 `cloudflared` 访问。

### 1.2 非目标
- 不移除或重构 `R2Storage` 的直传协议（R2 模式继续使用单次 `direct` 预签名 PUT/GET）。
- 不做自定义书架单本“常驻本地白名单”或按磁盘容量动态驱逐阈值（严格按固定天数 `COLD_EVICT_AFTER_DAYS` + 已备份校验触发，保持简单可预测）。
- 不在 Rust 进程内重新实现 Google Drive OAuth 或加密协议，统一复用成熟可靠的 `rclone` + `gdrive-crypt`。

---

## 2. 总体架构拓扑

```mermaid
flowchart TD
    subgraph Clients["多端 PWA 客户端 (iOS / Android / Tablet / PC)"]
        UI["React + Tailwind 界面 (冷书角标 / 回源进度)"]
        Uploader["分片上传器 (≤20 MiB 直传, >20 MiB 顺序分片)"]
        Reader["ReaderEngine + OPFS 离线缓存"]
    end

    subgraph Host["1C 2G / 30 GB VPS 宿主机"]
        CF["宿主机已有 cloudflared (指向 127.0.0.1:6789)"]
        subgraph Container["Docker 单容器 library (UID/GID 1000, mem_limit 512m)"]
            App["Rust Axum 后端 (LocalDiskStorage + 分片落盘 + 202 回源)"]
            Worker["JobRunner (单并发解析 + 每日备份/冷淘汰/GC)"]
            Rclone["容器内 rclone CLI (Semaphore 1 单并发短进程)"]
        end
        subgraph Data["持久化卷 ./data -> /data (1000:1000)"]
            DB["/data/library.db (SQLite WAL + FTS5)"]
            Obj["/data/objects/ (本地热书正文 + 永久 WebP 封面)"]
            RConf["/data/rclone/rclone.conf (可写以支持 OAuth Token 刷新)"]
        end
    end

    subgraph GDrive["Google Drive (gdrive-crypt 端到端加密)"]
        GBooks["gdrive-crypt:books/ (书籍正文与封面永久归档)"]
        GDB["gdrive-crypt:db/ (每日 SQLite .db.gz 快照, 保留 30 天)"]
        GTrash["gdrive-crypt:trash/YYYY-MM-DD/ (孤儿 GC 回收站, 保留 60 天)"]
    end

    Uploader -->|"HTTPS 20 MiB 分片 PUT"| CF
    Reader -->|"HTTPS Range GET / 202 轮询"| CF
    CF -->|"127.0.0.1:6789"| App
    App --> DB
    App --> Obj
    App -->|"冷书触发 Singleflight 回源"| Rclone
    Worker --> DB
    Worker -->|"每日增量备份 / DB 快照 / 冷淘汰核验 / 孤儿迁移"| Rclone
    Rclone <--> RConf
    Rclone -->|"copyto / lsjson / moveto (永不盲目 sync)"| GBooks
    Rclone -->|"copyto / delete >30d"| GDB
    Rclone -->|"moveto / delete >60d"| GTrash
```

### 2.1 1C 2G VPS 关键不变量保护
- 保持 Tokio `worker_threads(2)`、`max_blocking_threads(2)` 与解析 `Semaphore(1)` 不变。
- 新增独立的 `rclone_semaphore: Semaphore(1)`，任何时刻容器内最多运行 1 个 `rclone` 短生命周期子进程（常驻内存 0 MB，运行期约 30~40 MB），并在每日批量备份的**每本书之间释放许可**，确保用户打开冷书的按需回源不会被长时间批量备份阻塞。
- 所有大文件上传、SHA-256 校验、下载和 `rclone` 回源均为流式文件 I/O，绝不将整本电子书加载到内存。

---

## 3. 数据库迁移与状态机设计

### 3.1 新迁移：`backend/migrations/0004_storage_tier_and_archive.sql`

```sql
ALTER TABLE book_files ADD COLUMN storage_tier TEXT NOT NULL DEFAULT 'local'
    CHECK (storage_tier IN ('local', 'restoring', 'cold'));
ALTER TABLE book_files ADD COLUMN backed_up_at INTEGER;
ALTER TABLE book_files ADD COLUMN cover_backed_up_at INTEGER;
ALTER TABLE book_files ADD COLUMN last_accessed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE book_files ADD COLUMN restore_error TEXT;

-- 回填存量书籍的最近活跃时间：优先取所有拥有者中最新的 last_read_at，否则取 updated_at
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

### 3.2 `storage_tier` 状态机

```mermaid
stateDiagram-v2
    [*] --> local: 上传完成 (backed_up_at = NULL)
    local --> cold: 每日维护: 已备份 + 远程二次核验通过 + 超 N 天未活跃\n(删本地正文, 留封面, bump sync_version)
    cold --> restoring: 用户打开冷书 / 重试解析触发回源\n(Singleflight 去重, 清空 restore_error)
    restoring --> local: rclone copyto 成功 + 大小校验通过 + 原子 rename\n(刷新 last_accessed_at, bump sync_version)
    restoring --> cold: 回源失败 (写入 restore_error) 或进程重启自愈
```

### 3.3 `last_accessed_at` 活跃时间刷新规则
为防止「用户在手机本地 OPFS 离线连读 20 天、期间持续同步进度但没再下载书文件」导致 VPS 误判为闲置而淘汰，以下任一事件均会刷新 `book_files.last_accessed_at`：
1. **上传完成**（`upload_complete`）：置为当前时间 `now`。
2. **文件读取**（`get_file_url`、`stream_book_file`）：当 `now - last_accessed_at > 3_600_000`（1 小时节流）时刷新，避免 PDF Range 分片请求频繁触发 SQLite 写入。
3. **回源完成**（`cold -> local`）：置为当前时间 `now`，重新开始计算 14 天热期。
4. **多端阅读同步**（`POST /api/sync/push`）：当本次 push 更新了某本书的 `progress`（`last_read_at`）或成功插入了 `reading_sessions` 时，在同一写事务内更新对应 `book_files.last_accessed_at = MAX(last_accessed_at, ?now)`。

### 3.4 同步协议扩展
- `SyncUserBookRow`（[backend/src/sync/service.rs](../../backend/src/sync/service.rs)）新增 `pub storage_tier: String`（从 `bf.storage_tier` 选出）。
- 后端在冷淘汰（`local -> cold`）与回源成功（`restoring -> local`）提交事务前必须调用 `db::bump_book_sync_versions`，确保客户端增量拉取后通过 `useLiveQuery` 实时更新书架状态。
- 前端 `LocalUserBook`（[web/src/sync/db.ts](../../web/src/sync/db.ts)）新增可选字段 `storage_tier?: 'local' | 'restoring' | 'cold'`（无需破坏性升级 Dexie 索引版本）。

---

## 4. 本地分片上传与相对路径签发

### 4.1 配置项与 `PUBLIC_BASE_URL` 修复
- `Config` 新增 `upload_chunk_bytes: u64`（读取 `UPLOAD_CHUNK_BYTES`，默认 `20 * 1024 * 1024` = 20 MiB；安全范围限制在 `1 MiB..=90 MiB`，避免误配超过 Cloudflare 100 MB 限制）。
- `LocalDiskStorage` 的 `public_base_url` 改为 `Option<String>`：
  - 未设置或为空字符串时，`presign_put` / `presign_get` 直接返回**相对路径** `/api/storage/direct/{token}`；
  - 显式设置 `PUBLIC_BASE_URL` 时拼接 `{base}/api/storage/direct/{token}`（兼容已有测试和特殊跨域场景）。
  - 这样在生产环境（`cloudflared` HTTPS 反代）无需手动配置域名，杜绝 Mixed Content 和 `127.0.0.1:8080` 误拼问题。

### 4.2 协议定义（前后端完全向后兼容）
1. **`POST /api/books/upload-init` 响应扩展**（`UploadInitOutput`）：
   ```json
   {
     "deduplicated": false,
     "file_id": "019...",
     "book_id": null,
     "upload_mode": "chunked",
     "chunk_size_bytes": 20971520,
     "total_chunks": 13,
     "book_upload": { "url": "/api/storage/direct/<token>", "expires_at_ms": 1798860000000 },
     "cover_upload": { "url": "/api/storage/direct/<cover_token>", "expires_at_ms": 1798860000000 }
   }
   ```
   - `R2Storage`：始终返回 `upload_mode: "direct"`、`chunk_size_bytes: null`、`total_chunks: null`（现有 R2 流程零变化）。
   - `LocalDiskStorage`：
     - `size_bytes <= upload_chunk_bytes`：返回 `upload_mode: "direct"`，走现有单次 `PUT /api/storage/direct/{token}`（TTL 15 分钟）。
     - `size_bytes > upload_chunk_bytes`：返回 `upload_mode: "chunked"`、`chunk_size_bytes`、`total_chunks = ceil(size_bytes / chunk_size_bytes)`，签发 TTL 为 **60 分钟** 的分片上传令牌（`LocalTokenClaims` 新增 `upload_id: Option<String>`、`chunk_size: Option<u64>`、`total_chunks: Option<u32>`）。
     - 封面固定 ≤ 5 MiB，始终走 `direct` 上传。
2. **分片上传接口**：`PUT /api/storage/direct/{token}?chunk_index=<i>&total_chunks=<N>`
   - **安全与边界校验**：
     - 验证 token `op == "put"` 且未过期、含有效 `upload_id` / `chunk_size` / `total_chunks`；
     - 验证 `total_chunks` 与 claims 一致、`0 <= i < N`；
     - 计算该片精确预期字节数：`expected_chunk_len = if i + 1 < N { chunk_size } else { max_bytes - i * chunk_size }`；
     - 流式读取请求体写入，若超出 `expected_chunk_len` 立即返回 `413 Payload Too Large`；读完后若实际字节数不等于 `expected_chunk_len` 返回 `400 Bad Request`。
   - **零双倍临时空间落盘**：
     - 临时文件位于目标同目录：`{object_path}.{upload_id}.part`（确保最终 `rename` 同文件系统原子生效，且无需合并复制双倍磁盘空间）。
     - 每片以 `OpenOptions::create(true).write(true)` 打开 `.part`，`seek(SeekFrom::Start(i * chunk_size))` 流式写入（同一文件由前端严格顺序上传，单片失败重试覆盖同一偏移区间天然幂等；若服务端检测到已有 `.part.meta` 的 `chunk_size` 或 `size_bytes` 与当前令牌不一致，先清空重建 `.part` 与 `.part.meta`）。
     - 每片写入并 `flush` 成功后，原子更新旁路记录 `{object_path}.{upload_id}.part.meta`（JSON 记录 `completed: Vec<u32>`、`size_bytes`、`chunk_size`、`total_chunks`）。
3. **完成与强校验**：`POST /api/books/{file_id}/upload-complete`
   - 若为 `LocalDiskStorage` 且该 `file_id` 存在分片元数据（或通过 `Storage::finalize_upload(key, upload_id, expected_size, expected_sha256)` 抽象方法，R2 默认实现为校验 `head` 大小）：
     1. 校验 `.part.meta` 中 `0..total_chunks` 全部齐全、`.part` 实际长度等于 `expected_size`；
     2. 在 `tokio::task::spawn_blocking` 中流式读取 `.part`（64 KB 缓冲区）计算 SHA-256，校验与 `book_files.sha256` 完全一致（不一致则返回 `400 Bad Request` 并清理损坏临时文件）；
     3. 原子 `rename` `.part` → 最终 `storage_key`，删除 `.part.meta`。
   - 若为 `direct` 上传：保持原有 `head` 大小校验，落盘完成后将 `book_files.last_accessed_at = now` 写入数据库。
4. **前端分片上传器**（[web/src/features/upload/uploadWorkflow.ts](../../web/src/features/upload/uploadWorkflow.ts)）：
   - `uploadInit` 返回 `upload_mode === 'chunked'` 时，按 `i = 0 .. total_chunks - 1` 切出 `file.slice(start, end)`，依次调用 `putToUrl(`${url}?chunk_index=${i}&total_chunks=${total_chunks}`, chunk)`。
   - **单片自动重试**：单片遇到网络错误或 5xx 时最多自动重试 2 次（指数退避 1s / 2s），中途收到 `AbortSignal` 立即终止不重试。
   - **连续进度汇报**：向外汇报 `loaded = completedBytes + chunkLoaded, total = file.size`，UI 进度条与已传字节数完全平滑连续。

---

## 5. Google Drive 归档、每日备份、冷淘汰与按需回源

### 5.1 `ArchiveBackend` 抽象与 `RcloneArchive`
新增 `backend/src/storage/archive.rs`：

```rust
#[async_trait]
pub trait ArchiveBackend: Send + Sync {
    /// 将本地文件流式上传到远端相对路径（如 "books/books/ab/xxx.epub" 或 "db/library-20270102-033000.db.gz"）
    async fn upload_file(&self, local_path: &Path, remote_rel_path: &str) -> Result<(), AppError>;

    /// 将远端相对路径文件下载到本地目标路径
    async fn download_file(&self, remote_rel_path: &str, dest_path: &Path) -> Result<(), AppError>;

    /// 查询远端文件是否存在及其解密后字节数；不存在返回 Ok(None)
    async fn stat_file(&self, remote_rel_path: &str) -> Result<Option<u64>, AppError>;

    /// 将远端文件移入回收站路径；源文件不存在时视为幂等成功
    async fn move_to_trash(&self, remote_rel_path: &str, trash_rel_path: &str) -> Result<(), AppError>;

    /// 清理远端目录中超过 min_age_days 天的历史文件并移除空子目录
    async fn prune_older_than(&self, remote_dir: &str, min_age_days: u32) -> Result<(), AppError>;
}
```

#### `RcloneArchive` 具体命令映射
所有命令均通过 `tokio::process::Command` 直接以参数数组调用 `rclone`（无 shell 拼接，杜绝注入），固定传入 `--config <ARCHIVE_RCLONE_CONFIG>`、`--retries 3`、`--low-level-retries 5`，并在内部持有 `Semaphore(1)` 按单次调用互斥（超时保护：stat/move/prune 60s，upload/download 30m）：
- `upload_file`: `rclone copyto <local> <remote>:<path> --bwlimit <limit> --transfers 1`
- `download_file`: `rclone copyto <remote>:<path> <dest> --bwlimit <limit> --transfers 1`
- `stat_file`: `rclone lsjson --stat <remote>:<path>`，解析返回 JSON 的 `Size` 字段（若退出码为 `3`（Directory not found）或 `4`（File not found），返回 `Ok(None)`；其他非零退出码返回明确错误）
- `move_to_trash`: `rclone moveto <remote>:<src> <remote>:<dst>`（先检查不存在则忽略）
- `prune_older_than`: `rclone delete <remote>:<dir> --min-age <N>d` 后执行 `rclone rmdirs <remote>:<dir> --leave-root`

#### 远端目录规范（与原文档 100% 兼容）
假设 `ARCHIVE_RCLONE_REMOTE=gdrive-crypt`：
- 书籍正文：`gdrive-crypt:books/{storage_key}`（即 `gdrive-crypt:books/books/{sha2}/{sha}.{ext}`）
- 书籍封面：`gdrive-crypt:books/{cover_key}`（即 `gdrive-crypt:books/covers/{file_id}/thumb.webp`）
- 数据库快照：`gdrive-crypt:db/library-YYYYMMDD-HHMMSS.db.gz`
- 孤儿删除回收站：`gdrive-crypt:trash/YYYY-MM-DD/{storage_key}`

### 5.2 环境变量配置（`backend/src/config.rs`）

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `STORAGE_BACKEND` | `local` | `local` 或 `r2`（保留 R2 可选支持） |
| `LOCAL_STORAGE_DIR` | `./data/objects` | 本地书库与封面根目录 |
| `PUBLIC_BASE_URL` | `""`（空） | 为空时签发相对路径 `/api/storage/direct/{token}` |
| `UPLOAD_CHUNK_BYTES` | `20971520` (20 MiB) | 本地分片大小（1 MiB..=90 MiB） |
| `ARCHIVE_BACKEND` | `none` | `none`（禁用归档，默认适合本地开发/单测）或 `rclone` |
| `ARCHIVE_RCLONE_REMOTE` | `gdrive-crypt` | `rclone.conf` 中的加密远端名称 |
| `ARCHIVE_RCLONE_CONFIG` | `/data/rclone/rclone.conf` | `rclone.conf` 路径（容器需具备写权限以刷新 OAuth token） |
| `ARCHIVE_BWLIMIT` | `10M` | `rclone` 限速，保护 1C 2G 带宽与 I/O |
| `BACKUP_INTERVAL_HOURS` | `24` | 自动维护周期（默认 24 小时 = 每日一次） |
| `COLD_EVICT_AFTER_DAYS` | `14` | 超过多少天未活跃且已备份则淘汰正文；设为 `0` 关闭淘汰 |

### 5.3 每日维护任务流程（`JobRunner::run_maintenance`）
由 `JobRunner` 后台定时器每 `BACKUP_INTERVAL_HOURS` 执行一次（首次启动后延迟执行或按间隔执行，并支持管理员手动触发），通过 `maintenance_lock: Mutex<()>` 防止并发重入：

1. **阶段 1：增量备份新书正文与封面（永不 `sync` 覆盖，仅在启用 `LocalDiskStorage` 时对本地对象直传）**
   - 查 `book_files WHERE parse_status = 'ready' AND storage_tier = 'local' AND backed_up_at IS NULL`：
     - 对每条记录，先确认本地文件存在，调用 `archive.upload_file(local_path, "books/{storage_key}")`；
     - 调用 `archive.stat_file("books/{storage_key}")` 校验远端大小等于 `size_bytes`；
     - 写入 `backed_up_at = now`（单条出错仅记日志继续下一条，不影响其他书）。
   - 查 `book_files WHERE cover_key IS NOT NULL AND cover_backed_up_at IS NULL`：
     - 确认本地封面存在，调用 `archive.upload_file(cover_path, "books/{cover_key}")`，校验通过后写入 `cover_backed_up_at = now`。
   - *(注：若未来手动切回 `STORAGE_BACKEND=r2`，阶段 2 的 SQLite 快照备份依然生效，阶段 1/3 的本地冷热分层自动跳过。)*
2. **阶段 2：SQLite 事务一致性快照**
   - 在临时目录生成唯一路径 `/tmp/library-YYYYMMDD-HHMMSS.db`（挂 `TempFileGuard`），执行 SQLite 原生 `VACUUM INTO ?1`（WAL 安全、紧凑、无需外部 `sqlite3` CLI）。
   - 在 `spawn_blocking` 中用纯 Rust `flate2` 流式压缩为 `.db.gz`（挂 `TempFileGuard`）。
   - 上传至 `db/library-YYYYMMDD-HHMMSS.db.gz`，随后 `archive.prune_older_than("db", 30)` 清理 30 天前的旧快照。
3. **阶段 3：14 天冷书安全淘汰**
   - 前置条件：`STORAGE_BACKEND == local`、归档已启用、且 `COLD_EVICT_AFTER_DAYS > 0`。
   - 查候选：`parse_status = 'ready' AND storage_tier = 'local' AND backed_up_at IS NOT NULL AND last_accessed_at <= now - COLD_EVICT_AFTER_DAYS * 86400_000`。
   - 对每本候选书执行**三重保护**：
     1. **远端二次核验**：调用 `archive.stat_file("books/{storage_key}")`。若返回 `None` 或大小不等于 `size_bytes`，说明远端备份异常或被手动删过——**立即放弃删除本地文件**，并将 `backed_up_at = NULL` 以便下次重新备份。
     2. **事务内二次检查活跃时间**：开启 SQLite 写事务，执行条件更新：
        `UPDATE book_files SET storage_tier = 'cold', updated_at = ?1 WHERE id = ?2 AND storage_tier = 'local' AND backed_up_at IS NOT NULL AND last_accessed_at <= ?3`
        若 `rows_affected == 0`（说明校验期间正好有人读了这本书），放弃删除并回滚；若成功则调用 `bump_book_sync_versions` 并提交事务。
     3. **删除本地正文**：调用 `storage.delete(&storage_key)`。**绝不删除 `cover_key`**。
4. **阶段 4：孤儿文件与残片 GC**
   - 对超过 24 小时的未完成分片临时文件（`.part` / `.part.meta`）执行清理。
   - 沿用现有 30 天孤儿书籍 GC：删除本地文件（若存在），并在归档启用时将远端 `books/{storage_key}` 及 `books/{cover_key}` 移至 `trash/YYYY-MM-DD/...`，然后 `prune_older_than("trash", 60)`。

### 5.4 按需冷书回源（`202 Accepted` + Singleflight 去重）

#### API 行为契约
- **`GET /api/books/{book_id}/file-url`**（支持可选查询参数 `?poll=1`）：
  1. 校验用户持有该书，读取 `book_files` 的 `id, storage_key, size_bytes, storage_tier, backed_up_at, restore_error`。
  2. **本地文件缺失自愈**：若 `storage_tier == 'local'` 但本地盘 `head(storage_key)` 为 `None` 且 `backed_up_at.is_some()` 且归档已启用，视同 `cold` 自动走回源流程。
  3. **热书（`local`）**：若 `now - last_accessed_at > 3_600_000` 则异步/轻量刷新 `last_accessed_at`，返回 `200 OK` + `{ url, expires_at_ms }`。
  4. **冷书/回源中（`cold` / `restoring`）**：
     - 若未配置归档后端：返回 `503 Service Unavailable`（`{ "code": "RESTORE_FAILED", "message": "云端归档未配置，无法取回已归档文件" }`）。
     - 若带 `?poll=1` 且 `storage_tier == 'cold'` 且 `restore_error` 非空（说明本轮回源刚失败）：返回 `503 Service Unavailable`（`{ "code": "RESTORE_FAILED", "message": "<restore_error>" }`），避免前端死循环轮询。
     - 否则：通过内存 `RestoreCoordinator`（`Mutex<HashSet<String>>` 按 `file_id` Singleflight 去重）：
       - 若尚未在回源中：将 DB 置为 `storage_tier = 'restoring', restore_error = NULL`，派发后台 tokio 任务执行回源；
       - 立即返回 **`202 Accepted`**，Body 为 `{ "status": "restoring", "retry_after_ms": 2000 }`。
- **`GET /api/books/{book_id}/file`**（直出流式回退接口）：
  - 与 `/file-url` 保持一致的冷热判定；热书正常流式输出并节流刷新 `last_accessed_at`；冷书触发回源并返回 `202 Accepted`（附 `Retry-After: 2`）。
- **后台回源任务**：
  1. 获取 `rclone_semaphore` 单并发许可；
  2. 调用 `archive.download_file("books/{storage_key}", "{local_object_path}.{id}.restoring")`（受 `TempFileGuard` 保护）；
  3. 校验下载文件大小与 `book_files.size_bytes` 一致；
  4. 原子 `rename` 至 `local_object_path`；
  5. 写事务更新 `storage_tier = 'local', last_accessed_at = now, restore_error = NULL, updated_at = now` 并调用 `bump_book_sync_versions`；
  6. 若任意步骤失败，写回 `storage_tier = 'cold', restore_error = err_msg, updated_at = now`；无论成败均在 `finally` 移除 Singleflight 集合中的 `file_id`。
- **启动崩溃恢复**：`JobRunner::reset_stale_running()` 启动时同步将残留的 `storage_tier = 'restoring'` 重置为 `'cold'`。
- **解析任务兼容**：`execute_parse_job` 在读取书籍文件前，若发现 `storage_tier == 'cold'`，先同步调用回源逻辑拉回本地盘再解析。

### 5.5 管理员存储状态与手动触发接口
在 `library_router`（或独立 admin 存储路由）新增两个管理员接口（校验 `user.role == "admin"`）：
- `GET /api/admin/storage/status`：返回 `{ storage_backend, archive_backend, cold_evict_after_days, local_book_count, cold_book_count, restoring_book_count, unbacked_book_count, local_bytes, maintenance_running, last_run_at, last_report, last_error }`。
- `POST /api/admin/storage/maintenance`：若当前空闲则后台异步启动一次 `run_maintenance()` 并返回 `202 Accepted`；若正在运行中返回 `409 Conflict`。

### 5.6 前端 UI 与加载器适配
1. **阅读器加载器**（[web/src/features/reader/bookLoader.ts](../../web/src/features/reader/bookLoader.ts) & [web/src/features/reader/ReaderPage.tsx](../../web/src/features/reader/ReaderPage.tsx)）：
   - `loadBookSource` 优先命中 OPFS 本地离线缓存（命中直接秒开，零网络请求）。
   - 未命中时请求 `/api/books/{id}/file-url`；若收到 HTTP `202`，通过回调 `onStatus?.('restoring')` 通知 `ReaderPage` 显示「正在从 Google Drive 取回电子书，请稍候…」，按响应中的 `retry_after_ms`（默认 2000 ms，上限等待 5 分钟）带上 `?poll=1` 轮询直至收到 `200`（继续正常加载）或 `503 RESTORE_FAILED`（展示错误原因与「重试」按钮）；离开阅读页时通过 `AbortSignal` 立刻停止轮询。
2. **书架冷书角标**（[web/src/features/shelf/BookshelfPage.tsx](../../web/src/features/shelf/BookshelfPage.tsx)）：
   - 当书籍 `storage_tier === 'cold'` 且不在本地 `cachedFiles` 中时，封面右上角展示一个低调的云朵小图标（tooltip：`已归档至 Google Drive，打开时自动取回`）。
3. **管理后台存储面板**（[web/src/features/admin/AdminPage.tsx](../../web/src/features/admin/AdminPage.tsx)）：
   - 新增简洁的「存储与备份」卡片：展示热书/冷书数量、待备份数、上次备份时间，以及「立即备份与清理」按钮，方便部署后一键验收。

---

## 6. 部署配置与现有 VPS 平滑迁移

### 6.1 仓库部署文件变更
- **`backend/Cargo.toml`**：新增轻量纯 Rust `flate2 = "1"`（用于 SQLite 快照 gzip 压缩）。
- **`deploy/Dockerfile`**：运行时阶段增加官方源 `rclone`：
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
- **`deploy/docker-compose.yml`**：移除 `cloudflared` 与 `litestream`，精简为单容器并绑定本机回环：
  ```yaml
  name: personal-library

  services:
    library:
      image: ghcr.io/${GHCR_OWNER:?Set GHCR_OWNER in deploy/.env (see deploy/.env.example)}/personal-library:latest
      container_name: personal-library
      restart: unless-stopped
      user: "1000:1000"
      mem_limit: 512m
      ports:
        - "127.0.0.1:${HOST_PORT:-6789}:6789"
      environment:
        - BIND_ADDR=0.0.0.0:6789
        - DATABASE_PATH=/data/library.db
        - JWT_SECRET=${JWT_SECRET:?Set JWT_SECRET in deploy/.env}
        - BOOTSTRAP_TOKEN=${BOOTSTRAP_TOKEN:-}
        - COOKIE_SECURE=true
        - STORAGE_BACKEND=local
        - LOCAL_STORAGE_DIR=/data/objects
        - UPLOAD_CHUNK_BYTES=${UPLOAD_CHUNK_BYTES:-20971520}
        - ARCHIVE_BACKEND=${ARCHIVE_BACKEND:-rclone}
        - ARCHIVE_RCLONE_REMOTE=${ARCHIVE_RCLONE_REMOTE:-gdrive-crypt}
        - ARCHIVE_RCLONE_CONFIG=/data/rclone/rclone.conf
        - ARCHIVE_BWLIMIT=${ARCHIVE_BWLIMIT:-10M}
        - BACKUP_INTERVAL_HOURS=${BACKUP_INTERVAL_HOURS:-24}
        - COLD_EVICT_AFTER_DAYS=${COLD_EVICT_AFTER_DAYS:-14}
      volumes:
        - ./data:/data
      logging:
        driver: json-file
        options:
          max-size: "10m"
          max-file: "3"
  ```
- **移除 `deploy/litestream.yml`**，同步更新 `deploy/.env.example`、`docs/deployment-and-backup.md` 与 `AGENTS.md`。

### 6.2 宿主机已有 `rclone` 与 `cloudflared` 的迁移清单
1. **迁移 `rclone.conf` 到数据卷并授权 UID 1000**：
   ```bash
   mkdir -p /opt/books/data/rclone /opt/books/data/objects
   cp ~/.config/rclone/rclone.conf /opt/books/data/rclone/rclone.conf
   sudo chown -R 1000:1000 /opt/books/data
   chmod 600 /opt/books/data/rclone/rclone.conf
   ```
   > 保留原 `~/.config/rclone/rclone.conf` 作为离线备份；`rclone.conf` 中已有的 `gdrive` 与 `gdrive-crypt` 无需任何修改。
2. **停用宿主机旧 `books-backup.timer`（必须执行，防旧 `rclone sync` 误删冷书与 token 抢写）**：
   ```bash
   sudo systemctl disable --now books-backup.timer
   ```
3. **（可选，仅当旧 R2 主桶中已有电子书）一次性拷回本地盘**：
   ```bash
   rclone copy r2:personal-library /opt/books/data/objects --transfers 4
   sudo chown -R 1000:1000 /opt/books/data/objects
   ```
4. **宿主机 `cloudflared` 指向本机回环**：
   - 将 Tunnel 规则的目标 Service 改为 **`http://127.0.0.1:6789`**（防火墙保持关闭公网 6789）。
5. **拉取新镜像上线并验证**：
   - `docker compose pull && docker compose up -d --no-build`
   - 在管理后台「存储与备份」点击「立即备份与清理」，确认日志与 Google Drive 上 `db/` 和 `books/` 写入正常。

---

## 7. 错误处理与测试验证矩阵

### 7.1 后端集成测试（`cargo test`，全离线零网络）
1. **分片上传测试**：
   - 小于等于 `chunk_size` 走 `direct`，大于 `chunk_size` 走 `chunked`；
   - 多片顺序上传 + `upload-complete` 校验 SHA-256 并原子落盘，验证最终字节完全一致；
   - 单片重复上传覆盖（幂等重试）仍能成功落盘；
   - 缺片调用 `upload-complete` 返回 `400`；
   - 分片长度越界返回 `413` / `400`；
   - 内容被篡改（与声明 `sha256` 不符）时 `upload-complete` 拒绝并清理 `.part`；
   - `PUBLIC_BASE_URL` 未配置时返回相对路径 `/api/storage/direct/{token}`；
   - `R2Storage` 模式仍返回 `upload_mode: "direct"`；
   - GC 自动清理超过 24 小时的孤立 `.part` / `.part.meta`。
2. **备份、冷淘汰与按需回源测试（使用内存 `MockArchive`）**：
   - 每日维护上传未备份书籍与封面、记录 `backed_up_at` / `cover_backed_up_at`、生成有效 gzip SQLite 快照并触发 30 天清理；
   - 超过 14 天未活跃且已备份书自动淘汰为 `cold`，本地正文被删，**封面仍保留在本地可读**，且拥有者 `sync_version` 递增；
   - 未备份书（`backed_up_at IS NULL`）即使超过 14 天绝不淘汰；
   - 远端 `stat_file` 缺失或大小不一致时绝不删除本地文件，并重置 `backed_up_at = NULL`；
   - `POST /api/sync/push` 同步进度/阅读时长后刷新 `last_accessed_at`，阻止活跃离线书被误淘汰；
   - 冷书请求 `/api/books/{id}/file-url` 返回 `202 Accepted`，并发请求 Singleflight 只调用一次 `download_file`，回源完成后 `?poll=1` 返回 `200 OK` 并恢复 `local`；
   - 回源失败时 `?poll=1` 返回 `503 RESTORE_FAILED` 且不陷入死循环，重新发起非 poll 请求可再次重试；
   - 进程启动 `reset_stale_running()` 自动将卡在 `restoring` 的书重置为 `cold`；
   - 孤儿 GC 在归档启用时将远端文件 `move_to_trash` 并清理 60 天前回收站；
   - 管理员 `GET /api/admin/storage/status` 与 `POST /api/admin/storage/maintenance` 权限与去重校验（普通成员返回 `403`）。

### 7.2 前端单元测试（Vitest `npm test` + `npm run build`）
1. **`uploadWorkflow.test.ts`**：
   - `upload_mode === 'chunked'` 自动按 `chunk_size_bytes` 切片上传、进度累计平滑单调递增；
   - 单片瞬时失败自动重试成功；
   - 中途取消 `AbortSignal` 立即停止后续分片与重试；
   - `direct` 模式回归不变。
2. **`book_loader.test.ts`**：
   - OPFS 命中缓存时直接返回本地 `File`，不请求 `/file-url`；
   - 收到 `202 Accepted` 时触发 `onStatus('restoring')` 并带 `?poll=1` 轮询直至 `200 OK`；
   - 收到 `503 RESTORE_FAILED` 时中止轮询并抛出可读错误；
   - `AbortSignal` 取消时立刻停止轮询。
