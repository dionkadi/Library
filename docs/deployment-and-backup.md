# VPS 生产部署与 Google Drive 自动加密备份指南

> 适用环境：**1 vCPU / 2 GB RAM / 30 GB SSD VPS** + **Cloudflare（Tunnel + R2 + CDN）** + **Google Drive（端到端加密自动备份）**。

---

## 一、VPS 宿主机初始化（防 OOM、防爆盘、零端口暴露）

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

### 3. 防火墙收敛（关闭公网 80 / 443）
```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp   # 若 SSH 也走 Cloudflare Tunnel，可一并关闭 22
sudo ufw enable
```

### 4. 创建部署目录并设置 UID 1000 权限
`library` 与 `litestream` 容器均以 `1000:1000` 运行，务必提前创建数据目录并授权，否则 SQLite 无法写入：
```bash
sudo mkdir -p /opt/books/data
sudo chown -R 1000:1000 /opt/books
```

---

## 二、Cloudflare 侧 4 步配置

### 1. 创建两个私有 R2 Bucket
1. 进入 Cloudflare Dashboard → **R2 Object Storage**：
   - **主书库桶**（如 `personal-library`）：存放 EPUB / PDF 源文件与 WebP 封面，保持**完全私有**。
   - **数据库备份桶**（如 `personal-library-backup`）：供 Litestream 秒级备份 SQLite WAL，保持**完全私有**。
2. 为主书库桶配置 **CORS Policy**（支持浏览器直传与 PDF.js Range 分片加载）：
```json
[
  {
    "AllowedOrigins": ["https://books.yourdomain.com"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "Accept-Ranges", "Content-Range", "Content-Length"],
    "MaxAgeSeconds": 3600
  }
]
```
3. 按最小权限分别创建 2 个 **R2 API Token**（主桶读写 Token、备份桶读写 Token），并记下 S3 Endpoint：`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`。

### 2. 创建 Cloudflare Tunnel
1. 进入 **Cloudflare Zero Trust** → **Networks** → **Tunnels** → **Create a tunnel**（Cloudflared）。
2. 复制 **`CF_TUNNEL_TOKEN`**。
3. 在 **Public Hostname** 绑定 `books.yourdomain.com` → Service `HTTP` → `library:8080`。

### 3. 配置 Cloudflare Cache Rules
在域名面板 → **Caching** → **Cache Rules** 添加两条规则：
1. **静态产物长缓存**：`URI Path starts with /assets/` → Eligible for cache，尊重源站 `Cache-Control`（1 年 `immutable`）。
2. **跳过私有与动态 API**：`URI Path starts with /api/` → **Bypass cache**（私有封面通过浏览器/PWA `private, immutable` 本地缓存，不进入公共边缘）。

---

## 三、CI 出包与 VPS 上线

> **重要**：严禁在 1C 2G VPS 上原地 `cargo build`。请由 `.github/workflows/ci.yml` 自动构建并推送镜像至 `ghcr.io/<owner>/personal-library:latest`。

### 1. 拉取权限（仅私有仓库需要）
```bash
echo "<YOUR_GITHUB_PAT>" | docker login ghcr.io -u <YOUR_GITHUB_USERNAME> --password-stdin
```

### 2. 复制部署文件并填写 `.env`
将仓库中的 `deploy/docker-compose.yml`、`deploy/litestream.yml` 和 `deploy/.env.example` 复制到 `/opt/books/`：
```bash
cd /opt/books
cp .env.example .env
chmod 600 .env
# 编辑 .env，用 `openssl rand -hex 32` 生成 JWT_SECRET，用 `openssl rand -hex 16` 生成一次性 BOOTSTRAP_TOKEN
```

### 3. 启动服务与初始化管理员
```bash
cd /opt/books
docker compose pull
docker compose up -d --no-build
docker compose logs -f --tail=50
```
1. 访问 `https://books.yourdomain.com`，切换到 **「初始化」** Tab，凭 `BOOTSTRAP_TOKEN` 创建首位管理员账号。
2. **安全收尾**：编辑 `/opt/books/.env` 清空 `BOOTSTRAP_TOKEN`，执行 `docker compose up -d --no-build library` 永久关闭初始化入口。

---

## 四、自动端到端加密备份到 Google Drive

本方案实现跨云 **3-2-1 备份**：
- **SQLite 数据库**：Litestream 实时同步至独立 R2 备份桶（秒级 RPO）+ 每日 `sqlite3 .backup` 一致性快照端到端加密归档至 Google Drive（保留 30 天历史版本）。
- **R2 电子书文件**：`rclone sync` 内存流式直传至加密 Google Drive（**零 VPS 30 GB 硬盘占用**），并配合 `--backup-dir` 防误删覆盖。

> **警告**：切勿直接 `cp` 正在运行的 SQLite WAL 文件，必须使用 `sqlite3 .backup` 生成事务一致性快照。

### 第 1 步：在本地电脑完成 Google Drive OAuth 授权（适配无桌面 VPS）
1. *(推荐)* 在 Google Cloud Console 启用 Google Drive API 并创建 Desktop App 类型的 OAuth Client ID（避免 rclone 共享 ID 限速）。
2. 在**本地有浏览器的电脑**安装 `rclone`，执行并复制输出的 JSON Token：
```bash
rclone authorize "drive" "<YOUR_CLIENT_ID>" "<YOUR_CLIENT_SECRET>"
```

### 第 2 步：在 VPS 上配置 3 个 Rclone Remote
在 VPS 上执行 `rclone config` 配置：
1. **`r2`**：类型 `s3`（Cloudflare），填写主书库桶的 Key / Secret 与 `endpoint`。
2. **`gdrive`**：类型 `drive`，填入 `client_id`/`client_secret`，选择“Use auto config? **n**”，粘贴第 1 步获取的 JSON Token。
3. **`gdrive-crypt`**：类型 `crypt`（NaCl SecretBox XSalsa20+Poly1305，加密文件内容、文件名与目录名）：
   - `remote`: `gdrive:backups/personal-library`
   - `filename_encryption`: `standard`
   - `directory_name_encryption`: `true`
   - 设置强随机 `password` 和 `password2`（salt）。

> **务必将 `~/.config/rclone/rclone.conf` 与加密口令备份到离线密码管理器！丢失口令将无法解密 Google Drive 上的任何文件。**

验证配置：
```bash
rclone lsd r2:personal-library
rclone lsd gdrive-crypt:
```

### 第 3 步：创建每日自动加密备份脚本 `/opt/books/backup-to-gdrive.sh`

```bash
#!/usr/bin/env bash
set -euo pipefail

DATE=$(date +%Y-%m-%d)
TIMESTAMP=$(date +%Y%m%d-%H%M%S)
DB_PATH="/opt/books/data/library.db"
TMP_SNAP="/tmp/library-${TIMESTAMP}.db"
TMP_GZ="${TMP_SNAP}.gz"

cleanup() {
  rm -f "${TMP_SNAP}" "${TMP_GZ}"
}
trap cleanup EXIT

echo "[$(date -Is)] 1. Creating consistent SQLite snapshot..."
sqlite3 "${DB_PATH}" ".timeout 5000" ".backup '${TMP_SNAP}'"
sqlite3 "${TMP_SNAP}" "PRAGMA integrity_check;" | grep -qx "ok"
gzip -6 "${TMP_SNAP}"

echo "[$(date -Is)] 2. Uploading encrypted DB snapshot to Google Drive..."
rclone copyto "${TMP_GZ}" "gdrive-crypt:db/library-${TIMESTAMP}.db.gz" \
  --transfers 1 --retries 3

echo "[$(date -Is)] 3. Pruning DB snapshots older than 30 days..."
rclone delete "gdrive-crypt:db/" --min-age 30d

echo "[$(date -Is)] 4. Streaming encrypted R2 library sync to Google Drive..."
rclone sync "r2:personal-library" "gdrive-crypt:books" \
  --backup-dir "gdrive-crypt:trash/${DATE}" \
  --transfers 2 \
  --checkers 4 \
  --bwlimit 10M \
  --fast-list \
  --retries 3

echo "[$(date -Is)] 5. Pruning trash older than 60 days..."
rclone delete "gdrive-crypt:trash/" --min-age 60d
rclone rmdirs "gdrive-crypt:trash/" --leave-root

echo "[$(date -Is)] Backup finished successfully."
```

赋权并手动试跑：
```bash
chmod 700 /opt/books/backup-to-gdrive.sh
/opt/books/backup-to-gdrive.sh
```

### 第 4 步：配置 `systemd timer` 每日凌晨自动执行

创建 `/etc/systemd/system/books-backup.service`：
```ini
[Unit]
Description=Encrypted Personal Library Backup to Google Drive
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=oneshot
User=root
ExecStart=/opt/books/backup-to-gdrive.sh
Nice=15
IOSchedulingClass=idle
```

创建 `/etc/systemd/system/books-backup.timer`：
```ini
[Unit]
Description=Daily Encrypted Backup of Personal Library

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
```

启用并检查日志：
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now books-backup.timer
sudo systemctl list-timers books-backup.timer
journalctl -u books-backup.service -n 50 --no-pager
```

---

## 五、灾难恢复演练

```bash
# 1. 查看加密归档的数据库历史快照（自动透明解密文件名）
rclone ls gdrive-crypt:db/

# 2. 拉取并校验最新快照
rclone copyto gdrive-crypt:db/library-20270101-033000.db.gz ./restore.db.gz
gunzip restore.db.gz
sqlite3 restore.db "PRAGMA integrity_check;"
# 输出 ok 后覆盖至 /opt/books/data/library.db 并执行 sudo chown 1000:1000 /opt/books/data/library.db

# 3. 如需从 Google Drive 恢复 R2 主书库
rclone sync gdrive-crypt:books r2:new-personal-library --transfers 4 --fast-list
```
