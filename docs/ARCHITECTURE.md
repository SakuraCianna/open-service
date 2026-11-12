# Open-Service 架构与设计规范文档

## 1. 项目定位与核心目标

`open-service` 是部署在 Windows 宿主机（32GB RAM、NVIDIA GeForce RTX 4060 Laptop 8GB VRAM、`F:\` 盘 700GB 存储空间）上的个人对外服务总控平台。
项目将 `f:\open-service` 作为对外服务器的根目录，采用 **全 Docker 容器化编排**，按 **“大服务总控基座（Gateway & Core） + 独立子服务群（Sub-services） + 物理隔离存储池（Storage）”** 分层设计，并通过 **Tailscale Funnel** 暴露至公网供好友安全访问。

---

## 2. 核心设计决策汇总

1. **运行与部署模式（全 Docker 模式）**：
   * 主服务（`open-service-core`）、网关（`Caddy`）、网盘子服务（`services/drive`）以及 AI 子服务（如 `services/applio`）全部通过 Docker 容器编排运行。
   * 主服务通过挂载 `/var/run/docker.sock` 与 NVIDIA GPU 驱动，实现对宿主机硬件（CPU / 内存 / 700GB 磁盘 / RTX 4060 显卡）及所有子服务容器的实时监控与一键启停控制。
2. **账号、发号与邮箱验证码体系（无用户名，纯邮箱凭证）**：
   * **唯一管理员初始化**：系统首次启动时自动读取 `.env` 中的 `ADMIN_EMAIL` 与 `ADMIN_INITIAL_PASSWORD` 创建唯一管理员账号。
   * **好友发号**：不设独立的用户名字段，**直接以邮箱（Email）作为唯一账号**。管理员在控制台输入好友邮箱点击生成，系统自动生成 **6 位随机字符密码** 并通过 QQ 邮箱 SMTP 发送给好友。
   * **改密与找回密码**：好友不允许修改邮箱账号，但支持自行**修改密码**与**找回/重置密码**；两者均通过向其邮箱发送 **6 位随机验证码**（10 分钟有效）完成验证。
3. **网盘子服务（`services/drive`）规范**：
   * **目录与配额**：支持**新建多级文件夹**；每个好友默认分配 **50GB 配额**（管理员可在后台随时单独调大或调小）；同时提供 **“公共资源区（`storage/public`）”**（所有好友只读可下载，管理员可上传与管理）。
   * **传输与校验**：支持 **8MB 分片断点续传上传** + **SHA-256 完整性校验**（前后端哈希一致才落盘） + **HTTP `Range` (`206 Partial Content`) 断点下载**。
   * **免密公开分享**：支持生成公开短链接（`/s/<token>`），任何拿到链接的人无需登录即可查看校验信息并直接下载，有效期可选 1 / 3 / 7 天（硬性上限 **最晚 7 天过期**）。
4. **单人独占 GPU 子服务（以 `services/applio` 为例）调度策略**：
   * **先到先得 + 动态目录挂载**：某位好友点击启动时，主服务将该好友的专属网盘子目录（`storage/users/<user_dir>/applio/`）动态挂载进 Applio 容器并加锁；其他好友此时会看到“当前某某正在使用”的提示。
   * **30 分钟无操作自动休眠**：使用者主动点击“结束使用”或**连续 30 分钟无操作**，主服务自动停止 Applio 容器，立即释放 8GB 显存。
   * **管理员一键强控**：唯一管理员可在控制台随时通过开关按钮一键启动/停止任何子服务，或强制踢出占用者并回收资源。
5. **前端技术栈与视觉规范**：
   * 使用 **Node 26 (`26.13.1` LTS) + Vite + React + TypeScript + Tailwind CSS** 开发。
   * 全面采用 **Google Material Design 3 (M3)** 设计语言，全局使用 **Google Sans / Google Sans Text** 与 **Google Sans Mono** 字体。
   * 构建后的静态产物由后端直接托管，运行时零 Node.js 内存开销。

---

## 3. 总体架构拓扑

```mermaid
flowchart TB
    Friend["好友浏览器 / 下载工具"] -->|HTTPS :443 / :8443| Funnel["Tailscale Funnel"]
    Funnel --> Caddy["Caddy 统一网关容器"]

    subgraph Gateway["【大服务】gateway (总控基座)"]
        Caddy
        Core["open-service-core (Rust / Axum)<br/>数据库: core.db (SQLite WAL)<br/>前端: React + TS (Google Material Design 3)"]
    end

    subgraph SubServices["【小服务群】services/*"]
        Drive["services/drive (Rust 个人隔离网盘容器)<br/>数据库: drive.db (SQLite WAL)<br/>职责: 多级目录 / 50GB配额 / 分片断点续传 / SHA256校验 / 7天分享"]
        Applio["services/applio (Python + CUDA GPU 容器)<br/>职责: RVC 语音工坊 (先到先得锁 + 30m空闲自动休眠 + 动态挂载用户目录)"]
    end

    Storage[("F:\open-service\storage\<br/>users/<user_dir> (50GB默认配额物理隔离)<br/>public/ (所有人只读公共资源池)")]

    Caddy -->|1. forward_auth 验票| Core
    Caddy -->|2. 注入 X-Auth-Email / X-Auth-Role / X-Auth-Quota| Drive
    Caddy -->|2. 验票 + 独占锁校验后转发| Applio
    Caddy -->|免登录公开路由 /s/*| Drive

    Core -.->|SMTP 465 发6位初始密码/6位验证码| QQMail["QQ 邮箱服务"]
    Core -.->|Docker Socket + NVML| Monitor["CPU / 内存 / 700G磁盘 / RTX 4060 监控 & 容器启停控制"]

    Drive -->|读写私有目录 & 只读公共区| Storage
    Applio -.->|动态挂载当前占用用户的 applio 目录| Storage
```

---

## 4. 数据库表结构设计（SQLite WAL 模式）

### 4.1 主服务数据库：`gateway/data/core.db`

```sql
-- 1. 用户表（以 email 为唯一登录账号）
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,          -- 唯一登录邮箱
    storage_dir TEXT UNIQUE NOT NULL,    -- 对应 storage/users/<storage_dir> 安全文件夹名
    password_hash TEXT NOT NULL,         -- Argon2 密码哈希
    role TEXT NOT NULL DEFAULT 'user',   -- 'admin' | 'user'
    quota_gb INTEGER NOT NULL DEFAULT 50,-- 网盘容量配额 (GB)，管理员可随时调整
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
);

-- 2. 邮箱验证码表（用于修改密码、找回/重置密码，6位随机码）
CREATE TABLE IF NOT EXISTS verification_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    code TEXT NOT NULL,                  -- 6 位字符验证码
    purpose TEXT NOT NULL,               -- 'reset_password' | 'change_password'
    expires_at INTEGER NOT NULL,         -- 10 分钟有效期
    used INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);

-- 3. 登录会话表
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL,
    ip_addr TEXT,
    user_agent TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 4. 子服务注册与独占锁表
CREATE TABLE IF NOT EXISTS managed_services (
    service_id TEXT PRIMARY KEY,         -- 'drive' | 'applio' 等
    display_name TEXT NOT NULL,
    description TEXT NOT NULL,
    container_name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,  -- 管理员总开关 (1=开启, 0=关闭)
    is_exclusive INTEGER NOT NULL DEFAULT 0, -- 是否为单人独占 GPU 服务
    idle_timeout_minutes INTEGER NOT NULL DEFAULT 30, -- 空闲自动关停分钟数
    occupied_by_email TEXT,              -- 当前占用者邮箱
    occupied_since INTEGER,
    last_active_at INTEGER
);
```

### 4.2 网盘子服务数据库：`services/drive/data/drive.db`

```sql
-- 1. 分片断点续传会话表
CREATE TABLE IF NOT EXISTS upload_sessions (
    upload_id TEXT PRIMARY KEY,
    user_email TEXT NOT NULL,
    storage_dir TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'personal', -- 'personal' | 'public' (仅admin可写public)
    filename TEXT NOT NULL,
    target_rel_path TEXT NOT NULL,
    total_size INTEGER NOT NULL,
    chunk_size INTEGER NOT NULL,         -- 8MB (8388608 bytes)
    total_chunks INTEGER NOT NULL,
    file_sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);

-- 2. 免密公开分享链接表（最晚 7 天过期）
CREATE TABLE IF NOT EXISTS share_links (
    token TEXT PRIMARY KEY,              -- 随机短码，如 'K9mP2x8Q'
    owner_email TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'personal', -- 'personal' | 'public'
    storage_dir TEXT NOT NULL,
    file_rel_path TEXT NOT NULL,
    filename TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    file_sha256 TEXT NOT NULL,
    download_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL          -- 强制 <= created_at + 7 * 86400
);
```

---

## 5. 目录结构规范

```text
f:\open-service\
├── .env                          # 实际环境变量配置文件（与 .env.example 同步初始化）
├── .env.example                  # 环境变量配置模板
├── docker-compose.yml            # 顶层一键总控 Docker Compose 编排
├── manage.ps1                    # Windows PowerShell 快捷管理与 Tailscale Funnel 脚本
├── docs\
│   └── ARCHITECTURE.md           # 架构与设计规范文档
├── gateway\                      # 【大服务】总控基座
│   ├── Caddyfile                 # Caddy 网关反代与 ForwardAuth 路由规则
│   ├── core\                     # 主服务 Rust 源码 (Axum + SQLx + Lettre + Bollard + Sysinfo)
│   ├── web\                      # 前端源码 (Node 26 + React + TS + Google Material Design 3)
│   └── data\                     # 存放 core.db
├── services\                     # 【小服务群】
│   ├── drive\                    # 个人隔离网盘子服务 (Rust / Axum)
│   │   ├── src\                  # 网盘后端源码 (多级目录 / 分片续传 / SHA256校验 / 7天分享)
│   │   └── data\                 # 存放 drive.db 与 chunks_tmp
│   └── applio\                   # Applio 语音克隆子服务配置与沙盒挂载模板
│       └── docker-compose.yml
└── storage\                      # 【700G 物理数据池】
    ├── users\                    # 各好友物理隔离目录 (自动创建 applio/ 工作区子目录)
    └── public\                   # 全员只读、管理员可写的公共资源池
```
