# VPS 生产部署与 Google Drive 冷热分层备份指南

> 适用环境：**1 vCPU / 2 GB RAM / 30 GB SSD VPS** + **宿主机 `cloudflared`（Cloudflare Tunnel + CDN）** + **本地磁盘热存储 + 容器内置 `rclone` 加密归档到 Google Drive**。
>
> 本方案**不再依赖 Cloudflare R2 与 Litestream**，彻底消除 R2 计费与超额风险；大文件上传自动走 **20 MiB 分片直传**，安全绕过 Cloudflare 免费版 100 MB 单请求限制。

---

## 一、VPS 宿主机初始化（防 OOM、防爆盘、零公网端口暴露）

### 1. 安装 Docker 与基础工具
```bash
# Ubuntu / Debian
sudo apt-get update && sudo apt-get install -y ca-certificates curl gnupg sqlite3 rclone
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
# 重新登录 SSH 使 docker 组生效
```

### 2. 开启 2 GB Swap（1C 2G 内存安全垫）
```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swap.conf
sudo sysctl --system
```

### 3. 防火墙收敛（关闭公网 80 / 443 / 6789）
应用容器仅映射 `127.0.0.1:6789`，不要在公网放行 `80`、`443` 或 `6789`：
```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp   # 若 SSH 也走 Cloudflare Tunnel，可一并关闭 22
sudo ufw deny 80/tcp
sudo ufw deny 443/tcp
sudo ufw deny 6789/tcp
sudo ufw enable
```

### 4. 创建部署目录并设置 UID 1000 权限
`library` 容器以 `user: "1000:1000"` 运行，务必提前创建 `/opt/books/data/{objects,rclone}` 并授权给 `1000:1000`，否则 SQLite、本地电子书对象或 `rclone.conf` Token 刷新将无法写入：
```bash
sudo mkdir -p /opt/books/data/objects /opt/books/data/rclone
sudo chown -R 1000:1000 /opt/books
```

---

## 二、复用宿主机 `cloudflared` 与 Cloudflare 缓存规则

### 1. 宿主机 `cloudflared` 指向 `127.0.0.1:6789`
无需在 Docker Compose 中再启动 `cloudflared` 容器，直接复用宿主机已有的 `cloudflared`：
1. 在 **Cloudflare Zero Trust** → **Networks** → **Tunnels**（或本地 `config.yml`）中，将域名 `books.yourdomain.com` 的 **Public Hostname** Service 设为：
   - **Type**：`HTTP`
   - **URL**：`127.0.0.1:6789`
2. 保存后确认宿主机的 `cloudflared` 服务运行正常（`sudo systemctl status cloudflared`）。
3. **（稳定性建议）**：如果宿主机 `journalctl -u cloudflared` 日志中频繁出现 `failed to accept QUIC stream: timeout` 或浏览器偶发 `502`（部分海外 VPS 线路对 UDP/QUIC 存在丢包/限速），建议通过 `sudo systemctl edit cloudflared` 为 `cloudflared` 启动命令加上 `--protocol http2` 切换为 TCP HTTP/2 传输，并执行 `sudo systemctl daemon-reload && sudo systemctl restart cloudflared`。

> **说明**：本地存储模式下，客户端上传与下载默认使用相对路径 `/api/storage/direct/{token}`，由当前 HTTPS 域名直接经 `cloudflared` 转发到 `127.0.0.1:6789`，无需配置额外域名的 CORS 或 `PUBLIC_BASE_URL`。

### 2. 配置 Cloudflare Cache Rules
在域名面板 → **Caching** → **Cache Rules** 添加两条规则：
1. **静态产物长缓存**：`URI Path starts with /assets/` → Eligible for cache，尊重源站 `Cache-Control`（1 年 `immutable`）。
2. **跳过私有与动态 API**：`URI Path starts with /api/` → **Bypass cache**（私有封面通过浏览器/PWA `private, immutable` 本地缓存，不进入公共边缘）。

---

## 三、配置 `rclone` Google Drive 加密归档（全新安装 / 已有配置迁移）

容器内部通过 `rclone`（配置路径 `/data/rclone/rclone.conf`，对应宿主机 `/opt/books/data/rclone/rclone.conf`）执行**加密备份、14 天冷书淘汰与按需回源**。

### 场景 A：全新配置 `rclone`（尚未配置过 Google Drive）
1. 在**本地有浏览器的电脑**安装 `rclone`（推荐在 Google Cloud Console 创建自己的 Desktop App OAuth Client ID，避免共享限速），获取授权 Token：
   ```bash
   rclone authorize "drive" "<YOUR_CLIENT_ID>" "<YOUR_CLIENT_SECRET>"
   ```
2. 在 VPS 上执行 `rclone config`，依次创建两个 Remote：
   - **`gdrive`**：类型 `drive`，填入 `client_id` / `client_secret`，选择“Use auto config? **n**”，粘贴上一步输出的 JSON Token。
   - **`gdrive-crypt`**：类型 `crypt`（NaCl SecretBox XSalsa20+Poly1305，加密文件内容、文件名与目录名）：
     - `remote`：`gdrive:backups/personal-library`
     - `filename_encryption`：`standard`
     - `directory_name_encryption`：`true`
     - 设置强随机 `password` 和 `password2`（salt）。
3. 复制到数据卷并授权 UID 1000（若当前 SSH 用户非 UID 1000，使用 `sudo` 以避免权限不足）：
   ```bash
   sudo cp ~/.config/rclone/rclone.conf /opt/books/data/rclone/rclone.conf
   sudo chown -R 1000:1000 /opt/books/data
   sudo chmod 600 /opt/books/data/rclone/rclone.conf
   ```
4. 验证连通性（`rclone.conf` 为 `600` 权限且归属 `1000:1000`，非 UID 1000 用户需加 `sudo`；若触发了 Token 刷新，请确认文件仍归属 `1000:1000`）：
   ```bash
   sudo rclone --config /opt/books/data/rclone/rclone.conf lsd gdrive-crypt:
   sudo chown 1000:1000 /opt/books/data/rclone/rclone.conf
   ```

> **重要**：请务必将 `rclone.conf` 与加密口令备份至离线密码管理器！丢失 `password` / `password2` 将无法解密 Google Drive 上的任何电子书与数据库快照。

### 场景 B：从宿主机旧版 `rclone.conf` 与 `books-backup.timer` 平滑迁移
如果你已经在宿主机上配置过 `~/.config/rclone/rclone.conf`（内含 `gdrive` 与 `gdrive-crypt`）及 `books-backup.timer`，请按以下步骤平滑迁移：

1. **迁移 `rclone.conf` 到容器数据卷并授权 UID 1000**（原 `~/.config/rclone/rclone.conf` 可保留作离线备份，`gdrive` 与 `gdrive-crypt` 无需任何改动；非 UID 1000 SSH 用户请保留 `sudo`）：
   ```bash
   sudo mkdir -p /opt/books/data/rclone /opt/books/data/objects
   sudo cp ~/.config/rclone/rclone.conf /opt/books/data/rclone/rclone.conf
   sudo chown -R 1000:1000 /opt/books/data
   sudo chmod 600 /opt/books/data/rclone/rclone.conf
   ```
2. **停用宿主机旧 `books-backup.timer`（必须执行）**：
   旧版 `backup-to-gdrive.sh` 运行的是 `rclone sync "r2:personal-library" "gdrive-crypt:books"`（以 R2 为源同步到 Google Drive，而非读取本地磁盘），若不关闭，它会把新上传并由容器备份到 `gdrive-crypt:books/` 的本地新书当成“远端多余文件”覆盖或删除，同时还会与容器内 `rclone` 争抢刷新 `rclone.conf` 中的 OAuth Token：
   ```bash
   sudo systemctl disable --now books-backup.timer
   ```
3. **（可选，仅当旧 Cloudflare R2 主桶中已有电子书）一次性拷回本地磁盘**（使用原用户的 `~/.config/rclone/rclone.conf` 读取 `r2` 配置）：
   ```bash
   sudo rclone --config ~/.config/rclone/rclone.conf copy r2:personal-library /opt/books/data/objects --transfers 4
   sudo chown -R 1000:1000 /opt/books/data/objects
   ```

---

## 四、CI 镜像部署与管理后台验收

> **重要**：严禁在 1C 2G VPS 上原地 `cargo build`。生产镜像由 `.github/workflows/ci.yml` 自动构建（内置 `web/dist` 与 `rclone`）并推送至 `ghcr.io/<owner>/personal-library:latest`。

### 1. 登录镜像仓库（仅私有仓库需要）
```bash
echo "<YOUR_GITHUB_PAT>" | docker login ghcr.io -u <YOUR_GITHUB_USERNAME> --password-stdin
```

### 2. 复制部署文件并填写 `.env`
将仓库中的 `deploy/docker-compose.yml` 与 `deploy/.env.example` 复制到 `/opt/books/`（不再需要 `litestream.yml`）：
```bash
cd /opt/books
cp .env.example .env
chmod 600 .env
```
编辑 `/opt/books/.env`：
- `GHCR_OWNER`：GitHub 用户名或组织名（全小写）。
- `JWT_SECRET`：用 `openssl rand -hex 32` 生成（至少 32 位）。
- `BOOTSTRAP_TOKEN`：用 `openssl rand -hex 16` 生成一次性初始化令牌。
- 其余默认参数：`HOST_PORT=6789`、`UPLOAD_CHUNK_BYTES=20971520`（20 MiB）、`ARCHIVE_BACKEND=rclone`、`ARCHIVE_RCLONE_REMOTE=gdrive-crypt`、`ARCHIVE_BWLIMIT=10M`、`BACKUP_INTERVAL_HOURS=24`、`COLD_EVICT_AFTER_DAYS=14`。

### 3. 启动容器并初始化管理员
```bash
cd /opt/books
docker compose pull
docker compose up -d --no-build --remove-orphans
docker compose logs -f --tail=50
```
*(说明：从旧版多容器编排迁移升级时，加上 `--remove-orphans` 可自动清理已移除的 `library-cloudflared` / `library-litestream` 残留容器。)*
1. 首次部署：访问 `https://books.yourdomain.com`，切换到 **「初始化」** Tab，凭 `BOOTSTRAP_TOKEN` 创建首位管理员账号；完成后清空 `/opt/books/.env` 中的 `BOOTSTRAP_TOKEN` 并执行 `docker compose up -d --no-build library` 永久关闭初始化入口。
2. 验收：用管理员账号登录进入 **管理后台** → **「存储与备份」** 卡片，点击 **「立即备份与清理」**，随后检查容器日志与 Google Drive 内容：
   ```bash
   docker compose logs --tail=50 library
   sudo rclone --config /opt/books/data/rclone/rclone.conf ls gdrive-crypt:db/
   sudo rclone --config /opt/books/data/rclone/rclone.conf ls gdrive-crypt:books/
   ```

---

## 五、自动备份、14 天冷书淘汰与按需回源说明

- **只增不删的备份逻辑（绝不使用 `rclone sync`）**：容器按 `BACKUP_INTERVAL_HOURS`（默认 24 小时）定时运行维护任务，使用 `rclone copyto` 将未备份电子书正文上传至 `gdrive-crypt:books/{storage_key}`（如 `gdrive-crypt:books/books/{xx}/{sha}.{ext}`），并将封面上传至 `gdrive-crypt:books/{cover_key}`（如 `gdrive-crypt:books/covers/{file_id}/thumb.webp`）；同时通过 SQLite 原生 `VACUUM INTO` + gzip 流式压缩生成事务一致性快照上传至 `gdrive-crypt:db/library-YYYYMMDD-HHMMSS.db.gz`（保留最近 30 天）。
- **14 天冷书安全淘汰与三重保护**：当 `parse_status = 'ready'` 的书在本地超过 `COLD_EVICT_AFTER_DAYS`（默认 14 天）未被打开或同步阅读进度时，先校验：
  1. 已存在本地备份标记 `backed_up_at`；
  2. 通过 `rclone lsjson --stat` 确认远端文件存在且字节数与 `size_bytes` 完全一致；
  3. 在 SQLite 写事务内再次核对 `last_accessed_at` 未被并发阅读刷新。
  全部通过后才将 `storage_tier` 标记为 `'cold'` 并删除本地正文文件。**封面（`cover_key`）永远保留在本地**，书架浏览保持零延迟。
- **按需无缝回源**：
  - 已离线缓存到浏览器 OPFS 的书直接秒开，零网络请求。
  - 未缓存的冷书在打开时，后端返回 `202 Accepted` 并在后台通过 `rclone copyto`（Singleflight 去重 + 单并发限流）拉回 `/data/objects`，前端显示「正在从 Google Drive 取回电子书，请稍候…」并自动轮询直到就绪后无缝打开。
- **回收站与分片残片 GC**：被用户删除且无引用超过 30 天的书籍，会通过 `rclone moveto` 移入 `gdrive-crypt:trash/YYYY-MM-DD/` 保留 60 天；超过 24 小时未完成的临时上传分片（`.part`）会自动清理。
- **20 MiB 分片直传**：大于 `UPLOAD_CHUNK_BYTES`（默认 20 MiB）的电子书会在浏览器端自动切片逐片上传并在服务端校验 SHA-256 后原子落盘，绕过 Cloudflare 免费版 100 MB 单请求限制。

---

## 六、灾难恢复演练

### 1. 恢复 SQLite 数据库快照
（若当前 SSH 用户本身就是 UID 1000，以下命令可省略 `sudo`；非 UID 1000 用户请使用 `sudo` 或以 root 执行，并在最后修正 `1000:1000` 权限。）
```bash
# 1. 查看已加密归档的数据库历史快照（自动透明解密文件名）
sudo rclone --config /opt/books/data/rclone/rclone.conf ls gdrive-crypt:db/

# 2. 拉取、解压并校验最新快照
sudo rclone --config /opt/books/data/rclone/rclone.conf copyto gdrive-crypt:db/library-20270101-033000.db.gz /tmp/restore.db.gz
sudo gunzip /tmp/restore.db.gz
sudo sqlite3 /tmp/restore.db "PRAGMA integrity_check;"
# 确认输出为 ok

# 3. 停服后替换数据库（务必清理旧 -wal / -shm 文件并修正 UID 1000 权限）
cd /opt/books && docker compose stop library
sudo cp /opt/books/data/library.db /opt/books/data/library.db.bak.$(date +%s) 2>/dev/null || true
sudo rm -f /opt/books/data/library.db-wal /opt/books/data/library.db-shm
sudo mv /tmp/restore.db /opt/books/data/library.db
sudo chown 1000:1000 /opt/books/data/library.db
```

### 2. 恢复电子书对象文件到 `/opt/books/data/objects`
```bash
# 将 Google Drive 中的加密电子书与封面全量拷贝回本地对象目录
sudo rclone --config /opt/books/data/rclone/rclone.conf copy gdrive-crypt:books /opt/books/data/objects --transfers 4
sudo chown -R 1000:1000 /opt/books/data/objects

# 重启容器
cd /opt/books && docker compose up -d --no-build
```
> 若新 VPS 磁盘紧张，也可只恢复封面或等待用户打开冷书时自动按需回源（前提是数据库已恢复且书中 `backed_up_at` 记录存在，后台本地文件缺失自愈机制会自动从 `gdrive-crypt:books/` 拉取）。
