# Personal E-Book Library（私有跨设备电子图书馆）

一套面向个人与小圈子（邀请制多用户）打造的**轻量、高定制、离线优先**私有电子图书馆。专为低配 VPS（如 **1 vCPU / 2 GB RAM / 30 GB SSD**）配合 **Cloudflare（Tunnel + R2 + CDN）** 设计，后端基于 **Rust + SQLite**，常驻内存仅约 **15~30 MB**，全端通过响应式 PWA 覆盖 iOS、Android、平板与 PC。

---

## 核心特性

### 子项目 1：核心底座与体验打磨（已完成并通过全栈/E2E 回归验证）
- **邀请制多用户、个人设置与安全会话**：支持一次性 `BOOTSTRAP_TOKEN`（常量时间摘要校验）初始化管理员、一次性邀请码注册、Argon2id（`19 MiB / t=2 / p=1`）密码哈希、JWT + 轮换 Refresh Cookie（含重放检测与限流）；所有成员均可在 `/settings` 查看可读设备名、当前设备标记、强制下线及离线缓存空间占用；退出登录自动清理本地业务库、离线书籍缓存与封面缓存防共享设备串号。
- **批量去重入库与低内存流式解析**：支持多文件排队上传、真实 XHR 字节进度与中断取消，客户端 Web Worker 4 MB 分块流式计算 SHA-256（防移动端大文件 OOM）实现全局秒传与断点续传；PDF 在客户端生成 400px WebP 封面；后端采用单并发 `Semaphore(1)` 流式解析 EPUB/PDF（支持中文 UTF-16BE PDF 元数据、40 MB 内存解析红线与防解压炸弹 `<=6000×6000` WebP 封面），并自动每日清理孤儿文件。
- **双格式深度阅读（EPUB 为主，PDF 为辅）**：
  - **EPUB（`foliate-js`）**：分页/滚动双模式、纯白/纸张/夜读/纯黑全界面主题（含深色浮层与抽屉）、字体/字号/行距/版宽/段落对齐（含英文连字符）、仿真纸页翻页与键盘极速翻页、书内全文搜索、弹窗脚注、图片灯箱、独立 SVG `Overlayer` 多色高亮（正文点击原地编辑/换色/删除）、屏幕常亮（Wake Lock）、EPUB 脚本剥离与 CFI 失效自愈。
  - **PDF（`PDF.js`）**：R2 HTTP Range（128 KB）分片按页加载、直接从已读页恢复、真实 PDF 书签大纲目录、点击页码直达跳转、夜读/纯黑反色护眼滤镜、`TextLayer` 选字划线与可点击归一化 SVG 高亮层。
- **书架管理、离线优先 PWA 与跨设备增量同步**：
  - 书架支持「继续阅读」焦点卡片、状态自动流转（未读→在读与读完提示）、自定义书架分组、书籍详情与元数据编辑/原书下载、0ms 本地即时筛选 + 后端 SQLite FTS5 `trigram` 中英文子串搜索。
  - 笔记中心支持安全 Markdown 渲染预览与点击编辑、按书籍分组、一键导出 `.md`、每日重温及 `?note=` 锚点深链直达原文高亮。
  - 路由与阅读引擎按需懒加载（首屏主包 ~382 KB / gzip 122 KB）、完整 PWA 图标与移动端触控优化、Dexie IndexedDB + OPFS/Cache API 双层离线缓存；单调游标增量同步覆盖进度（含卸载即时 flush 与 `pagehide` keepalive）、划线笔记、自定义书架与按本地时区聚合的阅读热力图统计。
- **可插拔存储与零端口暴露部署**：
  - 统一异步 `Storage` trait，生产默认 **Cloudflare R2** 预签名直传直下（零 VPS 大文件流量、零 R2 出站费，流式下载采用连接/读取分段超时），本地开发无缝切换 **LocalDisk**（流式 `ReaderStream` + HTTP Range + RAII 临时文件清理）。
  - 配合 **Cloudflare Tunnel**（零公网端口）+ **Litestream v0.5**（SQLite 实时备份至独立 R2 桶）+ **rclone crypt**（每日端到端加密备份至 Google Drive）。

### 演进路线（已在数据模型与插件槽位预留扩展）
- **子项目 2：AI 伴读引擎** — 划词 AI 解释/翻译、章节总结、基于 `SQLite FTS5 + sqlite-vec` 混合检索的整书问答（RAG），复用 `book_files.text_indexed_at` 与 `readerActionRegistry`。
- **子项目 3：知识库联动与生态** — 划线与读书笔记自动导出/同步至 Obsidian / Notion / Markdown（复用 `annotations.external_ref_json`），按需扩展 OPDS 与 Tauri v2 原生壳。

---

## 技术栈

| 层级 | 技术选型 | 设计考量 |
| :--- | :--- | :--- |
| **后端** | Rust 2024 + Axum 0.8 + Tokio + Tower-HTTP | 无 GC、超低内存占用（~15–30 MB）、高吞吐 |
| **数据库与搜索** | SQLx 0.9 + SQLite（WAL + FTS5，读写双池隔离） | 单文件零额外进程，平滑演进至 `sqlite-vec` |
| **解析与存储** | `zip` + `quick-xml` + `lopdf` + `image` + `rusty-s3` | 单并发流式解析，无重型 Calibre / Poppler 依赖 |
| **前端与阅读器** | React 19 + TypeScript + Vite 8 PWA + `foliate-js` 1.0 + `pdfjs-dist` 6 | 一套代码覆盖手机/平板/PC，离线优先 |
| **本地缓存** | Dexie 4（`dexie-react-hooks`）+ OPFS（LRU 管理） | 断网秒开书籍与记笔记，恢复联网自动同步 |
| **部署与备份** | Docker Compose + `cloudflared` + `litestream` v0.5 + Cloudflare R2 + `rclone crypt` | 零公网端口暴露，CI 异地编译镜像，跨云 3-2-1 加密备份 |

---

## 项目目录结构

```text
books/
├── AGENTS.md                    # 工程约束、架构红线与 Agent 协作指南
├── backend/                     # Rust 后端服务（Axum + SQLx + rust-embed）
│   ├── migrations/              # SQLx SQL 迁移文件
│   ├── src/
│   │   ├── api/                 # HTTP 路由、安全头/限流/压缩中间件、内嵌 PWA 托管
│   │   ├── auth/                # 邀请制认证、Argon2id、JWT + 轮换 Refresh 会话
│   │   ├── db/                  # SQLite 读写双连接池、PRAGMA 初始化、游标推进
│   │   ├── jobs/                # SQLite 持久化任务表、单并发解析 Worker、每日孤儿 GC
│   │   ├── library/             # 秒传去重、上传状态机、个人书架与 FTS5 搜索
│   │   ├── parser/              # 流式 EPUB / PDF 解析与防炸弹 WebP 封面缩放
│   │   ├── storage/             # Storage trait（Cloudflare R2 & LocalDisk）
│   │   └── sync/                # 进度、笔记与阅读时长单调游标增量同步
│   └── tests/                   # 集成测试与加固回归测试（30 项）
├── web/                         # React + TypeScript + Vite 离线优先 PWA
│   ├── public/                  # PWA 图标集（icon.svg / pwa-192 / pwa-512 / apple-touch-icon）
│   ├── src/
│   │   ├── api/                 # 自动续期 HTTP 客户端与鉴权 Blob 拉取
│   │   ├── engine/              # ReaderEngine 抽象（foliate-js / PDF.js / 大纲 / 脚注 / 检索 / CFI 自愈）
│   │   ├── sync/                # Dexie IndexedDB (v2)、OPFS/Cache LRU、单例 SyncEngine、60s 空闲计时器
│   │   ├── workers/             # Web Worker 4 MB 分块流式 SHA-256 哈希计算
│   │   └── features/            # 认证、书架（含自定义分组/详情）、批量上传、阅读器、笔记、统计、个人设置、管理后台
│   └── e2e/                     # Playwright 端到端回归测试
├── deploy/                      # Dockerfile、docker-compose.yml、docker-compose.build.yml、litestream.yml、.env.example
└── docs/
    ├── deployment-and-backup.md # VPS 生产部署与 Google Drive 自动加密备份手册
    └── superpowers/
        ├── specs/               # 架构设计规格书
        └── plans/               # 分步骤实现计划
```

---

## 本地开发与测试

```bash
# 1. 运行前端单测并构建（后端 rust-embed 依赖 web/dist，构建 Rust Release 前需先构建前端）
cd web && npm ci && npm test && npm run build

# 2. 运行后端集成与加固测试（纯内存 SQLite + 临时本地目录，无需配置 R2）
cd backend && cargo test

# 3. 本地双终端联调（使用本地磁盘存储）
# 终端 A：启动 Rust 后端
cd backend && \
  JWT_SECRET="dev-jwt-secret-at-least-thirty-two-bytes-long" \
  BOOTSTRAP_TOKEN="dev-bootstrap" \
  COOKIE_SECURE="false" \
  STORAGE_BACKEND="local" \
  cargo run

# 终端 B：启动 Vite 开发服务器（自动代理 /api -> 127.0.0.1:8080）
cd web && npm run dev
```

---

## 生产部署（1C 2G VPS + Cloudflare）

详细步骤（含宿主机 Swap/防火墙初始化、Cloudflare R2 CORS/Tunnel/Cache Rules、以及 **Google Drive 自动端到端加密备份**）请直接查看 **[docs/deployment-and-backup.md](docs/deployment-and-backup.md)**。

快速启动命令（镜像由 `.github/workflows/ci.yml` 自动构建推送至 GHCR）：

```bash
# 1. 准备环境变量文件（deploy/.env 已被 .gitignore 忽略）
cp deploy/.env.example deploy/.env
#    编辑 deploy/.env，填写 GHCR_OWNER、JWT_SECRET、R2_*、BACKUP_R2_*、CF_TUNNEL_TOKEN

# 2. 准备数据目录（uid/gid 1000，与容器内 appuser / litestream 一致）
mkdir -p deploy/data && sudo chown -R 1000:1000 deploy/data

# 3. 启动（仅拉取 CI 构建好的 GHCR 镜像，不在 VPS 上编译以避免 OOM）
cd deploy && docker compose pull && docker compose up -d --no-build

# 本地开发如需从源码构建镜像：
cd deploy && docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

> 注意：`deploy/docker-compose.yml` 中所有必需变量均使用 `${VAR:?提示}` 语法，未配置时 Compose 会直接报错提醒；完成首次管理员初始化后，请清空 `.env` 中的 `BOOTSTRAP_TOKEN` 并重启 `library` 容器。

---

## 文档导航

- **Agent 与开发约束指南**：[AGENTS.md](AGENTS.md)
- **VPS 部署与 Google Drive 加密备份手册**：[docs/deployment-and-backup.md](docs/deployment-and-backup.md)
- **架构设计规格书（子项目 1）**：[docs/superpowers/specs/2027-01-01-personal-ebook-library-design.md](docs/superpowers/specs/2027-01-01-personal-ebook-library-design.md)
- **分步骤实现计划（子项目 1）**：[docs/superpowers/plans/2027-01-01-personal-ebook-library.md](docs/superpowers/plans/2027-01-01-personal-ebook-library.md)
- **体验、性能与后端加固路线图（已落地）**：[docs/superpowers/plans/2027-01-02-ux-performance-hardening-roadmap.md](docs/superpowers/plans/2027-01-02-ux-performance-hardening-roadmap.md)
