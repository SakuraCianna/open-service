# Open-Service 项目交接文档

> 本文档完整记录 `open-service` 从最初架构设想、历次迭代与目前代码实现状态，到真实宿主机运行环境差异及后续待办事项，面向后续维护或接手开发使用。

---

## 一、初始设想与演进脉络

### 1.1 宿主机基座与核心约束
- **部署环境**：个人 Windows 宿主机（`32 GB` 内存、`NVIDIA GeForce RTX 4060 Laptop 8 GB` 显存、`F:\` 盘 `700 GB` 可用空间），项目根目录固定为 `f:\open-service`。
- **使用场景**：为唯一管理员及受邀好友提供个人网盘、好友同步观影、音视频提取下载、AI 语音处理（Applio + UVR5）与常用工具箱服务，通过 **Tailscale Funnel** 对外暴露单个入口。

### 1.2 关键架构决策与演进原因
1. **双 Rust 引擎解耦（防 OOM 与极低常驻内存）**：
   - 放弃在单进程内耦合所有静态托管、数据库、大文件 I/O，拆分为 **总控核心 (`open-service-core`)** 与 **独立网盘子服务 (`open-service-drive`)**。
   - 网盘大文件读写、分片合成、SHA-256 校验全部使用固定 `64 KB` (`STREAM_BUF_SIZE`) 缓冲区流式处理，避免因并发上传/下载大文件引发 OOM。
   - **当前实测内存占用**（Debug 版直跑）：`open-service-core` ~31.8 MB，`open-service-drive` ~20.9 MB。
2. **纯邮箱账号体系与自动发信**：
   - 不设独立用户名，统一使用 **Email 作为唯一登录账号**。
   - 唯一管理员通过 `.env` 启动时自动创建；管理员输入好友邮箱即可自动生成 **6 位防混淆随机密码** 并通过 **QQ 邮箱 SMTP (465 SSL)** 发出；改密与找回密码通过 **6 位大写字母+数字邮箱验证码**（10 分钟有效）完成。
3. **网盘物理隔离 + 独立数据库**：
   - 每位用户拥有物理隔离根目录 `storage/users/<storage_dir>`（默认 `50 GB` 配额，管理员可调至 `1~700 GB`），另有全员只读、管理员可写的公共资源区 `storage/public`。
   - 独立维护 `services/drive/data/drive.db`（上传断点会话与免登录分享链接），与网关库 `gateway/data/core.db` 解耦。
4. **单人独占 GPU 沙盒模型（Applio + UVR5）**：
   - 原版 Applio Gradio 为单用户应用，直接共享会互相看到模型、干音与成品。
   - 通过「独占锁 + `active_applio_user.txt` + 容器启动脚本 `entrypoint-sandbox.sh` 软链重定向 + 闲置 30 分钟自动停容器释放 8GB 显存 + 公共只读模型池」实现多好友隔离复用，同时内置不依赖 Docker 镜像的 **FFmpeg 轻量工作台**，确保点击即用。
5. **前端极简与零运行时 Node 开销**：
   - 基于 **Node `26.13.1` + React 19 + TypeScript + Tailwind CSS v4** 构建，遵循 **Google Material Design 3** 风格与 **Google Sans / Google Sans Mono** 字体体系；构建产出的 `gateway/web/dist` 直接由 Rust (`tower-http ServeDir`) 静态托管。
6. **端口与功能演进**：
   - 对外入口端口经历 `8080 -> 10000 -> 52114 -> 21021` 调整，最终锁定 **`21021`**。
   - 后期围绕联动体验补齐了：UVR5 人声分离并入 Applio 工作台、音视频下载直存网盘 / Applio 干音库、一起看同步放映室、常用工具箱、网盘在线流媒体预览/原地重命名/一键转发至 Applio 与放映室、固定左侧导航栏以及界面文案精简。

---

## 二、当前运行态与环境事实清单

> **注意**：当前系统实际运行的是 **宿主机原生 Windows 二进制进程模式**，尚未切换为全 Docker 容器栈。

### 2.1 当前运行进程与端口
| 服务名 | 运行形态 | 监听地址/端口 | 职责 |
| :--- | :--- | :--- | :--- |
| `open-service-core.exe` | 宿主机后台进程 (`target/debug/`) | `0.0.0.0:21021` | 门户静态托管、鉴权、监控、放映室、媒体下载、工具箱、Applio API 及 `/api/drive/*` 网关代理 |
| `open-service-drive.exe` | 宿主机后台进程 (`target/debug/`) | `0.0.0.0:3001` | 个人/公共存储读写、8MB 分片续传、SHA-256 校验、`Range` 流下载、公开分享 `/api/public/share/*` |

### 2.2 宿主机工具链与环境检查现状
- **Node.js**：`v26.13.1`（与 [`.node-version`](file:///f:/open-service/.node-version)、[`.nvmrc`](file:///f:/open-service/.nvmrc) 一致）
- **Rust / Cargo**：`cargo 1.92.0`
- **FFmpeg**：宿主机已安装 `ffmpeg version 8.1-full_build`（在 PATH 中，工具箱与 Applio 内置管线可直接使用）
- **yt-dlp**：**宿主机当前未安装**（`yt-dlp` 与 `python -m yt_dlp` 均不存在；Docker 镜像 [`gateway/Dockerfile`](file:///f:/open-service/gateway/Dockerfile) 已包含安装指令，但当前原生运行模式下缺失）
- **NVIDIA GPU**：宿主机检测到 `NVIDIA GeForce RTX 4060 Laptop GPU` (`8188 MiB`)，`nvidia-smi` 可正常被监控采集
- **Docker Desktop**：宿主机已有独立外部网络 `open-service-net`，但 **`open-service-*` 容器均尚未创建/启动**（`iahispano/applio:latest` 镜像未提前 pull）
- **Tailscale**：本机 CLI `1.102.2`，当前节点为 `mashiro` (`100.118.226.25`)，`tailscale funnel status` 显示 `No serve config`（尚未开启 Funnel 映射）
- **`.env` 配置状态**：
  - `ADMIN_EMAIL=754515922@qq.com`、`SMTP_USERNAME=754515922@qq.com` 与 16 位 `SMTP_AUTH_CODE` 已填入非占位值；
  - `GATEWAY_HTTP_PORT=21021`、`CORE_INTERNAL_PORT=21021`、`DRIVE_INTERNAL_PORT=3001`；
  - `STORAGE_ROOT_PATH=./storage`、`CORE_DATABASE_URL=sqlite://./gateway/data/core.db?mode=rwc`、`DRIVE_DATABASE_URL=sqlite://./services/drive/data/drive.db?mode=rwc`（当前为本地直跑路径）；
  - `PUBLIC_BASE_URL=http://localhost:21021`（待 Tailscale Funnel 开启后更新为 `https://...ts.net`）；
  - `SESSION_SECRET_KEY` 仍为 `.env.example` 默认模板值，公网正式上线前建议更换。
- **Git 仓库**：远程仓库 `https://github.com/SakuraCianna/open-service.git`，主干分支 `main`，最新提交 `68216d6`。

---

## 三、目录结构与核心代码实现细节

### 3.1 仓库文件索引
```text
f:\open-service\
├── Cargo.toml                         # Rust Workspace (gateway/core + services/drive)
├── .env / .env.example                # 运行时环境变量（.env 已被 .gitignore 忽略）
├── .editorconfig / .gitattributes     # 编码、换行符规范 (.ps1 CRLF, .sh/.rs/Dockerfile LF)
├── .node-version / .nvmrc             # 锁定 Node 26.13.1
├── docker-compose.yml                 # 全容器栈编排 (caddy + core + drive)
├── manage.ps1                         # PowerShell 快捷命令 (up / down / status / funnel / build-web / update-applio)
├── docs/
│   ├── ARCHITECTURE.md                # 初版架构与数据库设计规范
│   ├── TAILSCALE_AND_APPLIO.md        # Tailscale Funnel 与 Applio 隔离说明
│   └── HANDOFF.md                     # 本文档
├── gateway/
│   ├── Caddyfile                      # Caddy 反代模板（注意下方容器模式已知差异）
│   ├── Dockerfile                     # 多阶段构建: Node26 -> Rust Release -> Debian + docker.io + ffmpeg + yt-dlp
│   ├── core/src/
│   │   ├── main.rs                    # Axum 网关入口、认证、管理后台、服务锁、监控 WS、Drive/Gradio 代理 (1677 行)
│   │   ├── features.rs                # 一起看、媒体下载、工具箱 FFmpeg、Applio + UVR5 工作台 API (1480 行)
│   │   ├── mail.rs                    # lettre QQ SMTP 465 SSL 发信（邀新初始密码 & 10 分钟验证码）(196 行)
│   │   └── monitor.rs                 # sysinfo CPU/RAM/磁盘 + nvidia-smi + docker stats 采集与启停 (256 行)
│   └── web/                           # React 19 + TypeScript + Tailwind v4 前端工程
│       ├── vite.config.ts             # 开发态 /api -> 127.0.0.1:21021 (含 ws: true) 代理
│       └── src/
│           ├── types.ts               # 全局接口 TypeScript 类型定义
│           ├── utils/sha256.ts        # 纯 TS StreamingSha256 (兼容非 HTTPS 局域网) & formatBytes
│           ├── App.tsx                # 门户壳、固定左侧边栏、网盘主视图与预览/重命名/分片上传队列 (2212 行)
│           └── components/
│               ├── AuthView.tsx       # 邮箱登录 & 6位验证码重置密码界面
│               ├── PublicShareView.tsx# 免登录分享页 /s/:token
│               ├── WatchPartyView.tsx # 一起看放映室 (/watch/:code + 房间内切集 + 实时聊天)
│               ├── DownloaderView.tsx # 媒体下载任务队列 UI
│               ├── ToolboxView.tsx    # 音频处理/图片处理/SHA-256校验/开发编码工具 UI
│               └── ApplioView.tsx     # Applio + UVR5 工作台 (4 子标签 + 音频在线试听)
└── services/
    ├── drive/
    │   ├── Dockerfile
    │   └── src/main.rs                # 独立网盘 Rust 引擎 (1468 行)
    ├── applio/
    │   ├── docker-compose.yml         # GPU 容器编排 (端口 127.0.0.1:7860, GRADIO_ROOT_PATH=/applio/gradio)
    │   └── entrypoint-sandbox.sh      # 容器启动前读取 active_applio_user.txt 并重绑个人目录软链
    └── downloader/
        └── docker-compose.yml         # 可选独立 MeTube 容器配置（当前未依赖）
```

### 3.2 数据库结构（SQLite WAL 模式）
1. **主服务库 [`gateway/data/core.db`](file:///f:/open-service/gateway/core/src/main.rs#L1339-L1489)**：
   - `users`：`id`, `email` (UNIQUE), `storage_dir` (UNIQUE), `password_hash` (Argon2id), `role` (`'admin'|'user'`), `quota_gb` (默认 50，管理员 200), `is_active`, `created_at`。
   - `verification_codes`：`id`, `email`, `code` (6位), `purpose` (`'reset_password'|'change_password'`), `expires_at` (`now + 600s`), `used`, `created_at`。
   - `sessions`：`token_hash` (SHA-256 主键), `user_id` (FK级联删除), `email`, `role`, `expires_at` (`now + 7*86400s`), `last_seen_at`。
   - `managed_services`：`service_id` (`drive` | `applio` | `downloader` | `watch_party` | `toolbox`), `display_name`, `description`, `container_name`, `enabled`, `is_exclusive`, `idle_timeout_minutes` (默认 30), `occupied_by_email`, `occupied_since`, `last_active_at`。
2. **网盘库 [`services/drive/data/drive.db`](file:///f:/open-service/services/drive/src/main.rs#L1313-L1357)**：
   - `upload_sessions`：`upload_id` (主键，确定性 24 位哈希), `user_email`, `storage_dir`, `scope`, `filename`, `target_rel_path`, `total_size`, `chunk_size` (`8388608`), `total_chunks`, `file_sha256`, `created_at`, `expires_at` (`+24h`，后台每 30 分钟清理过期分片目录)。
   - `share_links`：`token` (10位字母数字短码), `owner_email`, `scope`, `storage_dir`, `file_rel_path`, `filename`, `file_size`, `file_sha256`, `download_count`, `created_at`, `expires_at` (`clamp(1, MAX_SHARE_LINK_DAYS=7)` 天)。

### 3.3 核心模块代码细节

#### 1) 统一鉴权、发号与透明代理 ([`gateway/core/src/main.rs`](file:///f:/open-service/gateway/core/src/main.rs) + [`mail.rs`](file:///f:/open-service/gateway/core/src/mail.rs))
- **凭据提取**：`extract_token_from_headers` 同时支持 `Authorization: Bearer <token>` 与 `Cookie: os_session=<token>`（登录后写入 `HttpOnly; SameSite=Lax; Max-Age=604800`）。
- **发号与密码策略**：
  - `generate_6char_password` 使用剔除 `0/O/1/I/l` 的 `CHARSET_6CHAR`，`generate_6char_code` 使用 `CHARSET_DIGITS_UPPER`。
  - 密码采用 `argon2::Argon2` 随机盐加密；发信调用 [`SmtpConfig`](file:///f:/open-service/gateway/core/src/mail.rs#L8-L40)（端口 465 TLS relay），若未配置真实授权码会降级返回调试 `dev_code_hint`（注意生产已填真实授权码，会正常发邮件）。
- **网盘透明代理 (`proxy_to_drive`)**：拦截 `/api/drive/*` 与 `/api/public/share/*`；非公开路由先执行 `state.authenticate` 并校验 `managed_services` 中 `drive.enabled`，随后注入 `X-Auth-Email`、`X-Auth-Role`、`X-Auth-Storage-Dir`、`X-Auth-Quota-GB`，透传 `Range`、`Content-Type`、`Content-Length` 与请求体流至 `DRIVE_INTERNAL_URL` (`http://127.0.0.1:3001`)。

#### 2) 独立网盘子服务 ([`services/drive/src/main.rs`](file:///f:/open-service/services/drive/src/main.rs))
- **权限与路径安全**：`extract_auth_user` 信任网关注入头；`sanitize_rel_path` 逐段过滤 `Component::Normal`，严禁 `..`、`\` 与空字节；`resolve_scope_root` 限制 `public` 区仅 `admin` 可写。
- **8MB 断点续传与完整性校验**：
  - 前端 [`utils/sha256.ts`](file:///f:/open-service/gateway/web/src/utils/sha256.ts) 在纯 HTTP 局域网也能通过内置 `StreamingSha256` 分片算哈希（避免浏览器 `crypto.subtle` 在非安全上下文不可用）。
  - `upload_init` 使用 `SHA256(email:scope:rel_path:sha256:size)[..24]` 生成确定性 `upload_id` 并扫描 `chunks_tmp/<upload_id>/*.part` 返回已上传分片索引，实现跨网络中断自动续传。
  - `upload_complete` 以 `64 KB` 缓冲区顺序拼接至 `.assembling` 临时文件并同步计算 SHA-256，校验字节数和哈希双一致后才原子重命名为最终文件。
- **扩展文件操作**：
  - `GET /api/drive/download?inline=1`：通过 `guess_mime_type` 返回音视频/图片/PDF/文本正确 MIME 并设 `Content-Disposition: inline`，完整支持 HTTP `Range` (`206 Partial Content`)，支撑网盘内视频拖拽与音频在线试听。
  - `POST /api/drive/rename` (`rename_item`)：同目录内原子重命名文件或文件夹。
  - `POST /api/drive/copy` (`copy_to_personal_dir`)：将个人或公共区文件一键复制到个人网盘指定子目录（用于“发送到 Applio”）。

#### 3) Applio + UVR5 工作台与容器隔离 ([`features.rs#L864-L1480`](file:///f:/open-service/gateway/core/src/features.rs#L864-L1480) + [`ApplioView.tsx`](file:///f:/open-service/gateway/web/src/components/ApplioView.tsx))
- **自动初始化 (`ensure_applio_initialized`)**：服务启动与用户进入工作台时自动创建：
  - 个人目录：`storage/users/<dir>/applio/{models, audios/uvr_vocals, audios/uvr_instrumentals, outputs, datasets}`；
  - 公共池：`storage/public/{applio_pretrained, uvr5_models, applio_plugins/uvr5_separator/plugin.json}`；
  - 若个人 `applio/audios` 下无测试音频，调用 `ffmpeg` 生成 3 秒 48kHz 立体声正弦示例音频 `sample_test_48k.wav`。
- **双模式架构（关键代码事实）**：
  1. **内置 FFmpeg 工作台（开箱即用，无需等待数 GB Docker 镜像）**：
     - `POST /api/applio/uvr` (`run_uvr_separation`)：使用 FFmpeg 滤镜链执行人声中置提取与降噪 (`highpass=110, lowpass=12500, afftdn, acompressor`) 以及立体声相位抵消伴奏提取 (`c0-c1`)，结果写入 `uvr_vocals/` 与 `uvr_instrumentals/`。
     - `POST /api/applio/infer` (`run_applio_inference`)：基于 `asetrate + atempo` 实现 `[-12, +12]` 半音变调与压缩美化，支持开关混响 (`aecho`)、可选叠加伴奏轨 (`amix`)，导出 48kHz WAV 或 320k MP3 至 `applio/outputs/`。
  2. **完整 Docker Gradio 沙盒（按需拉起）**：
     - `POST /api/applio/runtime` (`control_applio_runtime`) 支持 `init_workspace` / `start_docker` / `stop_docker`，后台运行 `docker compose -f services/applio/docker-compose.yml up -d`。
     - [`entrypoint-sandbox.sh`](file:///f:/open-service/services/applio/entrypoint-sandbox.sh) 读取 `storage/active_applio_user.txt`，将容器内的 `/app/logs`、`/app/assets/audios`、`/app/outputs`、`/app/datasets` 软链指向当前占用用户的网盘 `applio/*`，并挂载公共底模与插件。
     - 前端「Gradio 容器界面」页与 `/applio/gradio/*` 由 [`proxy_to_applio_gradio`](file:///f:/open-service/gateway/core/src/main.rs#L1274-L1333) 代理至 `http://127.0.0.1:7860`。

#### 4) 一起看放映室 ([`features.rs#L26-L461`](file:///f:/open-service/gateway/core/src/features.rs#L26-L461) + [`WatchPartyView.tsx`](file:///f:/open-service/gateway/web/src/components/WatchPartyView.tsx))
- 创建房间生成 6 位大写房间号与邀请链接 `/watch/:code`；支持直接在房间内切换下一集（`POST /api/watch/rooms/:code/video`）。
- 若片源在房主个人/公共网盘内，由 `/api/watch/rooms/:code/stream` 代表房主凭证向 `drive` 请求文件并透传 HTTP `Range` 响应头，使受邀好友无需复制原文件即可直接拉流。
- `/api/watch/ws/:code` 通过 `tokio::sync::broadcast` 同步 `play` / `pause` / `seek` / `rate` / `chat` 状态；前端判定进度差大于 `1.5s` 时执行自动校准（利用 `suppressSyncRef` 避免广播回环）。

#### 5) 媒体下载、工具箱与硬件监控
- **媒体下载 ([`create_extract_task`](file:///f:/open-service/gateway/core/src/features.rs#L501-L701))**：异步 `tokio::spawn` 优先尝试 `yt-dlp` 或 `python -m yt_dlp`（按 `wav_applio` / `mp3_320k` / `flac` / `mp4_best` 参数落盘到 `applio/audios` 或 `downloads`），不可用或失败时回退为 `reqwest` 直链流下载 + FFmpeg 转码。
- **工具箱 ([`run_media_toolbox`](file:///f:/open-service/gateway/core/src/features.rs#L729-L861) + [`ToolboxView.tsx`](file:///f:/open-service/gateway/web/src/components/ToolboxView.tsx))**：后端 FFmpeg（`convert`、`trim_for_applio`、`normalize_audio` `-16 LUFS` 响度标准化、`mix_vocal_inst`）+ 前端 Canvas 本地图片转码/限宽压缩/去 EXIF + 大文件分块 SHA-256 比对 + 时间戳互转 + JSON/Base64/URL/JWT 解析、文本行去重、随机密码/UUID 生成。
- **监控与 GPU 回收 ([`monitor.rs`](file:///f:/open-service/gateway/core/src/monitor.rs) + [`main.rs#L1563-L1609`](file:///f:/open-service/gateway/core/src/main.rs#L1563-L1609))**：`HardwareMonitor` 用 `sysinfo` 刷新 CPU/内存，按路径最长前缀匹配 `storage_root` 所在盘容量；并发执行 `nvidia-smi` 与 `docker ps -a` / `docker stats --no-stream`；WebSocket `/api/monitor/ws` 每 2 秒推一次快照；后台守望协程每 30 秒检查独占锁，超时 30 分钟无操作自动 `docker stop open-service-applio` 并清锁。

---

## 四、已知差异、陷阱与代码待修项（必看）

在接手或部署前，务必了解以下通过代码审阅确认的**实际差异与隐患**：

1. **容器化切换时的 4 处路由/配置冲突**：
   - [`gateway/Caddyfile`](file:///f:/open-service/gateway/Caddyfile#L14-L20)：目前写死 `handle_path /applio/*` 剥离前缀并直接反代至 `open-service-applio:7860`，且上游指向 `open-service-core:3000`。若按当前配置直接运行 `.\manage.ps1 up`，浏览器访问 `/applio/`（内置 React 工作台路由）会被 Caddy 截胡转给未适配路径前缀的 Gradio 容器，同时破坏 `GRADIO_ROOT_PATH=/applio/gradio`。**需修改为**：仅对 `/applio/gradio*` 做 `reverse_proxy`（不剥离路径）到 `open-service-applio:7860`，普通 `/applio` 页面留给 `open-service-core`。
   - [`gateway/core/src/main.rs::proxy_to_applio_gradio`](file:///f:/open-service/gateway/core/src/main.rs#L1292)：当前目标 URL 硬编码为 `http://127.0.0.1:7860`，并且只转发 HTTP 未透传 Gradio WebSocket 队列协议。一旦 `open-service-core` 跑进 Docker 容器内部，`127.0.0.1` 将无法连接到同网络下的 `open-service-applio` 容器——需改为读取 `APPLIO_INTERNAL_URL` 环境变量（宿主机直跑默认 `http://127.0.0.1:7860`，Compose 内设 `http://open-service-applio:7860`）。
   - [`docker-compose.yml`](file:///f:/open-service/docker-compose.yml#L58)：`open-service-drive` 服务 `environment` 区块第 58 行误写了 `- CORE_INTERNAL_PORT=3000`（虽不影响其读取 `DRIVE_INTERNAL_PORT=3001`，但建议更正）。
   - `.env` 当前绑定了本地路径（`./storage`、`sqlite://./...`、`CORE_INTERNAL_PORT=21021`）。切换到 `.\manage.ps1 up` 前需先停止本机调试进程（释放 `21021` 与 `3001` 端口），避免端口冲突。
2. **原生运行模式缺少 `yt-dlp` 与 AI 推理容器镜像**：
   - 本机目前未安装 `yt-dlp`，直接测试 B站/YouTube 等非直链 URL 会触发 HTTP 回退报错；安装 `pip install yt-dlp`（或放 `yt-dlp.exe` 到 PATH）后即可在原生模式下直接工作。
   - 本机内置 Applio/UVR5 工作台当前使用 FFmpeg DSP 管线实现，并非 PyTorch neural network 模型推理；如需真正加载 `.pth` / `.index` RVC 模型及 MDX23C/Kim_Vocal 模型分离，需要实际拉取并启动 `services/applio/docker-compose.yml`。
3. **内存态数据易失性**：
   - `watch_rooms`（放映室房间与聊天历史）与 `extract_tasks`（下载任务列表）目前保存在 `AppState` 的内存 `DashMap` 中，进程重启后会清空；不会影响已落盘网盘的文件。
4. **WebSocket 握手鉴权细节**：
   - `/api/monitor/ws` 与 `/api/watch/ws/:code` 当前未在握手阶段显式调用 `state.authenticate(&headers)` 校验会话 Cookie（放映室依赖前端传 `?email=`），公网开放前建议补齐握手强制鉴权，防止未登录直连 WS。
5. **运行二进制版本与安全凭据**：
   - 当前跑的是 `target/debug/*.exe`；长期稳定运行应编译 `--release` 版本并配置开机守护/Docker。
   - `.env` 中 `SESSION_SECRET_KEY` 目前仍是 `.env.example` 示例字符串（注：实际鉴权当前主要靠随机 32 字节会话 Token + SHA-256 存表，但建议一并替换为独立随机值）。

---

## 五、接下来要做的事（按优先级）

### P0：公网联调与核心依赖补齐（立即可做）
1. **完成 Tailscale Funnel 打通外网**：
   - 在 Tailscale Console 的 **Access controls -> JSON editor** 确认 `"nodeAttrs"` 包含 `"funnel"`，在 **DNS** 开启 **MagicDNS** 与 **Enable HTTPS**。
   - 本地管理员 PowerShell 运行 `tailscale funnel --bg 21021`。
   - 将得到的 `https://mashiro.<tailnet>.ts.net` 填入 `.env` 的 `PUBLIC_BASE_URL`，重启网关后发号邮件即可自带公网直达链接。
2. **宿主机补装 `yt-dlp`**：
   - 执行 `pip install yt-dlp` 或用 winget 安装，验证「媒体下载」对 B站/YouTube 链接的解析与转码直存。
3. **按需启用完整 AI 版 Applio + UVR5**：
   - 在有空闲时间下载大容量镜像时执行：
     ```powershell
     docker compose -f f:\open-service\services\applio\docker-compose.yml pull
     docker compose -f f:\open-service\services\applio\docker-compose.yml up --no-start
     ```
   - 将共用 RVC 底模、HuBERT/RMVPE 权重与 UVR5 权重模型分别放入 `storage/public/applio_pretrained` 与 `storage/public/uvr5_models`。

### P1：生产部署与代码一致性修复
1. **修复上述 Docker 切换隐患**：
   - 修改 `gateway/Caddyfile` 避免拦截 SPA 的 `/applio` 路径，仅放行 `/applio/gradio*` 或直接统一经 `open-service-core`；
   - 给 `proxy_to_applio_gradio` 补上 `APPLIO_INTERNAL_URL` 环境变量与 WebSocket 转发支持；
   - 修正 `docker-compose.yml` 第 58 行的冗余环境变量写法。
2. **加固 WebSocket 握手鉴权**：
   - 为 `/api/monitor/ws` 和 `/api/watch/ws/:code` 增加 `state.authenticate(&headers)` 校验，且放映室成员名直接取已认证的 `user.email`。
3. **切换至 Release 运行或容器托管**：
   - 若继续 Windows 原生部署，运行 `cargo build --workspace --release` 启用 Release 优化并考虑注册为 Windows Service / 计划任务；
   - 若切到全 Docker 部署，停掉宿主机 debug 进程后运行 `.\manage.ps1 up`。

### P2：功能深化与维护建议
1. **持久化放映室与下载记录**：在 `core.db` 中增加 `watch_rooms` / `extract_tasks` 表，使服务重启后保留记录。
2. **媒体下载进度细化**：解析 `yt-dlp --newline` stdout 百分比实时更新任务状态，并补充任务取消（杀子进程）按钮。
3. **接入更多可玩子服务**：按 `services/<name>/docker-compose.yml` + `managed_services` 登记机制继续扩展，如文档全能工具（Stirling-PDF）、轻量 RSS/书签或个人相册，均复用同一网关验票体系。
4. **清理宿主机无关历史容器**：当前 Docker 内有大量早期无关已退出容器（`seamfork-*` 等），可按个人需要选择性清理。

---

## 六、常用运维与开发速查

```powershell
# 1. 重新编译前端（必须先 build，Rust 静态目录直接托管 gateway/web/dist）
Set-Location f:\open-service\gateway\web
npm run build

# 2. 编译 Rust 工作区（Debug / Release）
Set-Location f:\open-service
cargo build --workspace
cargo build --workspace --release

# 3. 本地原生模式启动（先启动 drive 3001，再启动 core 21021）
.\target\debug\open-service-drive.exe
.\target\debug\open-service-core.exe

# 4. 健康检查
Invoke-RestMethod http://127.0.0.1:21021/api/health
Invoke-RestMethod http://127.0.0.1:3001/api/drive/health

# 5. Tailscale Funnel 映射与状态检查
tailscale funnel --bg 21021
tailscale funnel status
```
