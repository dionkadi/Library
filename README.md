# Personal E-Book Library（私有跨设备电子图书馆）

一套面向个人与小圈子（邀请制多用户）打造的**轻量、高定制、离线优先**私有电子图书馆。专为低配 VPS（如 **1 vCPU / 2 GB RAM / 30 GB SSD**）配合 **Cloudflare（Tunnel + R2 + CDN）** 设计，后端基于 **Rust + SQLite**，常驻内存仅约 **15~30 MB**，全端通过响应式 PWA 覆盖 iOS、Android、平板与 PC。

---

## 核心特性

### 子项目 1：核心底座（当前设计阶段）
- **邀请制多用户与文件去重**：管理员可生成一次性邀请码；底层电子书按 SHA-256 全局内容寻址秒传去重，个人书架、书单、进度与笔记按用户完全隔离。
- **双格式深度阅读（EPUB 为主，PDF 为辅）**：
  - EPUB 基于 **`foliate-js`**，支持分页/滚动双模式、自定义字体/字号/主题、独立 SVG Overlayer 多色高亮与沙箱防 XSS。
  - PDF 基于 **`PDF.js`**，支持 R2 HTTP Range 分片按页加载与文本选区高亮，并在客户端直接生成 WebP 封面以减轻服务器负载。
- **离线优先 PWA 与跨设备增量同步**：
  - 本地双层缓存（IndexedDB 存结构化元数据与 Outbox 变更队列 + OPFS 存书籍文件与 LRU 自动管理）。
  - 统一单调游标增量同步（`POST /api/sync/push` + `GET /api/sync/pull`），涵盖**阅读进度（CFI / 页码）**、**划线笔记（支持软删除与上下文自愈重定位）**及**有效阅读时长统计**（剔除切后台与 60 秒无操作空闲）。
- **可插拔存储与零端口暴露部署**：
  - 后端抽象统一 `Storage` trait，生产默认 **Cloudflare R2** 预签名直传直下（零 VPS 大文件流量、零 R2 出站费），本地开发无缝切换 **LocalDisk**。
  - 通过 **Cloudflare Tunnel** 零端口暴露接入，配合 **Litestream** 将 SQLite 实时流式备份至独立 R2 备份桶。

### 演进路线（已在数据模型与插件槽位预留扩展）
- **子项目 2：AI 伴读引擎** — 划词 AI 解释/翻译、章节总结、基于 `SQLite FTS5 + sqlite-vec` 混合检索的整书问答（RAG）。
- **子项目 3：知识库联动与生态** — 划线与读书笔记自动导出/同步至 Obsidian / Notion / Markdown，并支持按需封装为 Tauri v2 原生桌面/移动应用。

---

## 技术栈

| 层级 | 技术选型 | 设计考量 |
| :--- | :--- | :--- |
| **后端** | Rust + Axum 0.8 + Tokio + Tower-HTTP | 无 GC、超低内存占用（~15–30 MB）、高吞吐 |
| **数据库与搜索** | SQLx 0.8 + SQLite（WAL + FTS5，读写双池隔离） | 单文件零额外进程，平滑演进至 `sqlite-vec` |
| **解析与存储** | `zip` + `quick-xml` + `lopdf` + `image` + `rusty-s3` | 单并发流式解析，无重型 C/Calibre/Poppler 依赖 |
| **前端与阅读器** | React + TypeScript + Vite PWA + `foliate-js` + `PDF.js` | 一套代码覆盖手机/平板/PC，离线优先 |
| **本地缓存** | Dexie.js（IndexedDB）+ OPFS（LRU 管理） | 断网秒开书籍与记笔记，恢复联网自动同步 |
| **部署与备份** | Docker Compose + `cloudflared` + `litestream` + Cloudflare R2 | 零公网端口暴露，CI 异地编译镜像，秒级 RPO 备份 |

---

## 项目目录规划

```text
books/
├── backend/                     # Rust 后端服务（Axum + SQLx + rust-embed）
│   ├── migrations/              # SQLx SQL 迁移文件
│   └── src/
│       ├── api/                 # HTTP 路由、中间件、内嵌 PWA 托管
│       ├── auth/                # 邀请制认证、Argon2id、JWT + Refresh 会话
│       ├── db/                  # SQLite 读写双连接池与 PRAGMA 初始化
│       ├── jobs/                # SQLite 持久化任务表 + 单并发 Worker + GC
│       ├── library/             # 书籍去重、书架/书单与 FTS5 搜索
│       ├── parser/              # 流式 EPUB / PDF 元数据解析与封面缩放
│       ├── storage/             # Storage trait（Cloudflare R2 & LocalDisk）
│       └── sync/                # 进度、笔记与阅读时长增量同步引擎
├── web/                         # React + TypeScript + Vite 离线优先 PWA
│   └── src/
│       ├── api/                 # HTTP 客户端与会话自动刷新
│       ├── engine/              # ReaderEngine 抽象（foliate-js / PDF.js）
│       ├── sync/                # IndexedDB + OPFS LRU + Outbox + 计时器
│       └── features/            # 书架、上传、阅读器、笔记、统计、管理后台
├── deploy/                      # Dockerfile、docker-compose.yml、litestream.yml
└── docs/
    └── superpowers/specs/       # 架构设计规格书
```

---

## 设计文档

- 完整架构规格书（子项目 1）：[docs/superpowers/specs/2027-01-01-personal-ebook-library-design.md](docs/superpowers/specs/2027-01-01-personal-ebook-library-design.md)

---

## 部署架构概览（1C 2G VPS + Cloudflare）

1. **构建方式**：通过 GitHub Actions CI 编译前端与交叉构建 Rust Release 镜像（避免在 1C 2G VPS 上原地编译触发 OOM），推送至容器仓库。
2. **VPS 运行**：仅运行 `library`（限制 512 MB 内存）+ `cloudflared` + `litestream` 三个容器，关闭公网 80/443 端口。
3. **存储与备份**：
   - R2 主桶（私有）：存储 EPUB/PDF 源文件与 WebP 封面。
   - R2 备份桶（独立私有）：由 `litestream` 实时同步 SQLite WAL 日志。
4. **宿主机建议**：开启 2 GB ZRAM 或 Swap，配置 Docker 日志轮转（`max-size: 10m`, `max-file: 3`）。

### Docker Compose 启动步骤

```bash
# 1. 准备环境变量文件（deploy/.env 已被 .gitignore 忽略）
cp deploy/.env.example deploy/.env
#    编辑 deploy/.env，至少填写 GHCR_OWNER、JWT_SECRET、R2_*、BACKUP_R2_*、CF_TUNNEL_TOKEN

# 2. 准备数据目录（uid/gid 1000，与容器内 appuser / litestream 一致）
mkdir -p deploy/data && sudo chown -R 1000:1000 deploy/data

# 3. 启动（仅拉取 CI 构建好的 GHCR 镜像，不在 VPS 上编译以避免 OOM）
cd deploy && docker compose pull && docker compose up -d --no-build

# 本地开发如需从源码构建镜像：
cd deploy && docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

> 注意：`deploy/docker-compose.yml` 中所有必需变量均使用 `${VAR:?提示}` 语法，未配置时 Compose 会直接给出明确报错，而不会拼出 `ghcr.io//...` 之类的非法镜像名。

---

## 当前状态

目前已完成 **子项目 1 的架构设计与正式规格书编写**，正在等待规格书审阅，随后将拆解详细实现计划并启动开发。
