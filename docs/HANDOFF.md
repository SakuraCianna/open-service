# Open-Service 项目交接文档

更新日期：2026-11-14。本文区分已实现代码、已验证运行态与仍需实机联调的内容；不以旧提交行号或最初架构设想代替当前实现。

本日最新部署：网盘行操作、下载到 UVR/放映室的入口、受邀放映室交互、模型分区及音图工具界面已更新。随后按用户确认将服务列表限为管理员管理入口，监控只显示状态行。当前 Core 镜像为 `b811e7a9849a…`，Applio 正式镜像为 `000720b4b982…`，下次启动应用；Drive 保持 `6e534fa59a69…` 及原容器。数据库结构、3 个账号及实际配置保持检查通过。此前完整界面批次的固定公网入口检查为首页、健康和新版脚本 200，匿名子入口 401；本次权限收口另通过 17 项 Docker 回归。详情见 [界面与流程记录](INTERFACE_FLOW.md)。

上一批网盘基础体验、首次改密弹窗及旧工具清理记录见 [首次改密与清理记录](FIRST_LOGIN_AND_CLEANUP.md)。本批未重启 Caddy、Drive、ConvertX、IT-Tools；下文更早的部署 ID 和测试数字保留为历史记录。

证据保留说明：用户随后清空了 `target`，下文此前运行的日志、截图及清理清单路径仅作为历史记录，当前不再提供这些产物。提交前从 Git 暂存树重新构建 Docker 环境并执行的检查，另见 [发布验证记录](PUBLISH_VALIDATION.md)；历史 GPU、部署和联合测试不据此声称本轮重跑。

## 1. 项目约束与当前方向

项目供唯一管理员与受邀好友使用，根目录固定为 `F:\open-service`。宿主机为 Windows，具备 32 GB 内存与 NVIDIA GeForce RTX 4060 Laptop 8 GB GPU；磁盘容量和实时占用以监控结果为准。

构建、测试与运行工具链统一由 Docker 提供。停止继续调用宿主机 Node、Rust、Python、FFmpeg 等项目运行环境；PowerShell 用于 Docker 编排和项目文件管理，Tailscale 沿用已配置的入口。测试工具镜像与 `manage.ps1 test-*` 提供独立环境和项目内输出目录。

最高业务边界：文件、数据库及辅助文件、执行命令的工作目录、运行时临时文件和缓存必须留在项目内。拒绝盘符、UNC、ADS、`..`、符号链接和 Windows junction/reparse 等重定向；先验证各级路径，再创建或写入。系统工具链与安装依赖不属于业务数据。项目用于朋友之间共享，不额外引入与此目标无关的复杂风控或开发数据库强制备份流程。

部署保持 Caddy 统一入口、主 Core 容器和横向子服务容器。Drive 独立运行，Applio 按需创建；ConvertX、IT-Tools 已完成隔离联合验收并更新到顶层内部服务。门户前端编译为静态文件，由 Core 托管；Node 不作为常驻 Web 服务。

## 2. 当前已验证的环境事实

| 项目 | 当前状态 |
| --- | --- |
| 公网入口 | [https://mashiro.tail13585c.ts.net](https://mashiro.tail13585c.ts.net)，Tailscale Funnel 已实际开启 |
| 入口验证 | 公网首页、健康接口返回 200；受保护 API 的匿名请求返回 401 |
| 正在承载公网入口的服务 | Docker Caddy/Core/Drive；2026-11-13 首次切换后，本轮已更新 Core 并部署内部 ConvertX/IT-Tools。Windows 原生 Core/Drive 不参与运行 |
| 端口 | 宿主机 `21021` → Caddy；Core 容器 `3000`、Drive 容器 `3001` 不直接发布；Applio 按需使用 `7860` |
| Rust | `rust-toolchain.toml` 固定 `1.99.1`，官方发布日期 2026-10-15；Docker 内 `rustc 1.99.1`、`cargo 1.99.1` 已核验 |
| Docker 构建 | 已部署的 Core/Drive、ConvertX、IT-Tools 与按需 Applio 均从本地源码构建；Applio 四个固定 wheel 官方 SHA-256 全部校验。独立 tools 镜像提供开发测试环境 |
| Node | 门户使用 `26.13.1`，用于前端构建及 yt-dlp JS 解析；IT-Tools 保留 Node 24/pnpm 12.6.0，ConvertX 使用 Bun 1.4.4 |
| FFmpeg | Core 与工具镜像内提供 FFmpeg / FFprobe，项目运行不调用宿主机程序 |
| yt-dlp | Core 镜像内 `2026.10.26` 与 Node `26.13.1` 已实际执行；yt-dlp 从校验官方 SHA-256 的 PyPI wheel 安装到容器独立 venv，不依赖宿主机程序 |
| Applio 镜像 | `open-service-applio:3.7.1`，当前生产为本地源码镜像 `9b2af4db1cae…`；包含 UVR、默认模型入口、双语及 Gradio 固定版本适配。GPU 训练/推理的既有证据与最终 UVR→RVC 回归分别保留 |
| 工具箱适配 | 真实 Core/Drive 联合通过非文档 221、文档 133、最终 IT-Tools 20 项 HTTP 检查，门户 8 组及最终手机 3 组通过；新镜像已运行，正式六容器均使用 `open-service` 项目标签 |
| 配置与凭据 | 本轮未修改实际 `.env`、管理员密码、SMTP 授权码或其他密钥 |
| 门户链接 | 当前 Core 容器的 `PUBLIC_BASE_URL` 为 `https://mashiro.tail13585c.ts.net`；通过启动环境传入，未写入 `.env` |
| 已完成检查 | 本轮完整 Rust 120 项（Core 94、Drive 26）、静态错误词条覆盖 2 项、Applio 文件边界 51 项、语言/UVR 23 项通过；最终镜像真实 GPU 36 项、工具箱真实引擎 51 项及双语 Chromium 8 组通过。门户构建/回归、真实多容器联合和生产检查分别见下文 |

Applio 官方 3.7.1 发布于 2026-10-26，初始源码来自提交 `6f69726b140c615c8cc6831a7db8b7c5e48ba8af`，随后在该基线上进行项目适配。镜像标签、构建成功和依赖检查与实际工作流分别记录。

首次切换后，容器内 Core/Drive/网关健康检查均返回 200。通过公共 DoH 查询并固定当时公网 IP、保留 TLS 主机名后，公网首页与健康接口均为 200，匿名 `/api/auth/me` 为 401，避免把 MagicDNS 本机回环当作公网验证。当时两份数据库完整性均为 `ok`，原有 2 个启用账号及会话保留；会话数量随实际登录变化。后续启动应继续使用正确的 `-PublicBaseUrl`。

2026-11-14 部署验收时实际镜像为 Core `349fb5dc6019…`、Drive `6014479fdd1a…`、ConvertX `d7b0ed5dea53…`、IT-Tools `5f65d29bde2b…`、Applio `9b2af4db1cae…`，Caddy 保持 `78bd35025c7b…`；当时六容器均为 running，并使用同一 `open-service` 项目标签。之后 Applio 可按闲置策略退出，不代表其镜像被删除。部署前后 ID 原记录在 `target/i18n-release/before-images.json`、`after-images.json`，现已随用户清空 `target` 移除。提交前按用户最新指令完成项目测试/旧镜像清理，正式六镜像 ID 保持不变，见 [发布验证记录](PUBLISH_VALIDATION.md)。不做全局 prune、删卷或停止其他项目。

更新前检查并创建两个工具项目数据目录，保留 HTTPS `PUBLIC_BASE_URL` 后通过 Compose 更新，未改实际 `.env` 或 Funnel 配置。生产健康 200、两工具 available=true，匿名三个子入口 401、登录后 ConvertX history/IT-Tools 根页 200；2 个账号均启用，主库 integrity_check=ok。Applio ready/gradio_running=true、Gradio 6.20 `sse_v3` 配置 200，5 个限定 bind、无宿主端口发布。证据为 `target/production-adaptation-verify.log`。

最终真实公网检查固定 DoH 查询的公网 IPv4 并保留 TLS SNI，健康与 Applio SPA 为 200，两工具匿名入口 401（`target/production-public-entry-final.json`）。按实际 HTTPS `PUBLIC_BASE_URL` 执行的生产 Core→Gradio 24 项只读代理检查通过，包含 JS/CSS、三字体、原生 `sse_v3` 回调及队列结束，最终证据是 `target/production-applio-proxy-public-final-retry.json`；早期脚本 origin/空模型默认值判断失败不作最终结果。

本轮工作在 `bugfix/access-storage-runtime` 分支推进，具体提交和工作区状态以 Git 为准，不在文档固化“最新提交”哈希。

## 3. 目录与代码地图

```text
F:\open-service\
├── rust-toolchain.toml                  # Rust 1.99.1
├── Cargo.toml / Cargo.lock              # Core + Drive workspace
├── docker-compose.yml                  # Caddy / Core / Drive / ConvertX / IT-Tools；Applio 按需
├── manage.ps1                          # 启停、构建、Funnel、Applio 更新
├── tools/install-yt-dlp.ps1             # 官方下载与 SHA-256 核验
├── tools/requirements-test-fixtures.txt # 仅用于 Docker 测试的 DOCX/PDF 校验依赖
├── tools/fetch-fonts.ps1                # 官方 OFL 字体子集及许可
├── tools/preview-emails.mjs             # 同源邮件预览，不发送邮件
├── gateway/
│   ├── Caddyfile                        # 统一反代 Core，拒绝内部接口
│   ├── Dockerfile
│   ├── core/src/
│   │   ├── main.rs                      # 账号、管理、代理、监控与启动
│   │   ├── storage.rs                   # 项目边界、命令目录/缓存、统一提交
│   │   ├── features.rs                  # 放映室、媒体下载、工具箱、原生 Applio 状态
│   │   ├── drive_activity.rs            # 网盘成功操作的已鉴权活动记录
│   │   ├── applio.rs                    # 独占容器生命周期
│   │   ├── model_library.rs             # 原生模型下载、来源与公开管理
│   │   ├── toolbox_proxy.rs             # 工具子路径、门户鉴权及可信身份转发
│   │   ├── toolbox_conversion.rs        # 转换结果流式暂存并提交 Drive
│   │   ├── media_proxy.rs               # 媒体下载出网处理
│   │   ├── audio_preview.rs             # 音频预览
│   │   ├── initial_password.rs          # 首次改密与当前会话保留
│   │   ├── mail.rs / monitor.rs
│   ├── core/templates/                 # 邀请与验证码 HTML 邮件
│   ├── data/core.db
│   └── web/src/
│       ├── App.tsx                     # 门户、网盘、上传、管理
│       ├── components/                 # 登录、分享、放映室、下载、工具箱、Applio
│       │   └── toolbox/                # Audio / Image / 嵌入工具
│       ├── fonts.css                   # Google Sans / Code / Noto 本地子集声明
│       └── utils/                      # 流式 SHA-256、复制兜底、预览硬上限
├── services/
│   ├── drive/src/main.rs               # 文件、配额、分片、分享、内部提交
│   ├── drive/data/                     # drive.db / chunks_tmp / tmp
│   ├── applio/
│   │   ├── Dockerfile                  # COPY 本地源码构建自有镜像
│   │   ├── Dockerfile.adapt            # 已有本项目镜像时的源码/字体快速更新
│   │   ├── upstream/                   # 完整 Applio 3.7.1，可直接修改
│   │   ├── README.md                   # 固定来源与源码构建说明
│   │   ├── entrypoint-sandbox.sh
│   │   ├── bootstrap.py                # 工作区/缓存重定向与原版下载适配
│   │   ├── test_bootstrap.py
│   │   └── docker-compose.yml          # 明确指定用户的手工模板
│   └── toolbox/
│       ├── convertx/                   # upstream / Dockerfile / data / tests
│       └── it-tools/                   # upstream / Dockerfile / runtime / tests
└── storage/
    ├── users/<storage_dir>/applio/      # models / audios / outputs / datasets / .runtime
    ├── public/                         # 公共资源、底模、已公开模型
    ├── jobs_tmp/                       # 任务暂存，交 Drive 提交
    └── runtime/                        # 命令、SQLite 临时目录及缓存
```

`services/downloader`、`services/watch-party` 及工具箱目录中的历史独立配置不代表当前运行态。下载和放映室仍由 Core 实现；ConvertX/IT-Tools 使用新增顶层服务定义，部署进度见本表，不因源码或镜像存在就视为运行中。

## 4. 已实现的主要行为

### 4.1 账号与权限

邮箱为唯一账号。管理员首次初始化来自环境配置，好友由管理界面邀请，初始密码固定为 `123456` 并尝试 SMTP 通知；默认配额 50 GB，管理员可设 1–700 GB。

仍使用初始密码的好友登录或刷新后先进入首次改密弹窗，设置后保留当前 Cookie、撤销其他会话；使用当前登录即可完成，无需 SMTP 验证码。不增加数据库字段，也不重置已改密码的账号。接口、旧工具清理及本轮验证见 [首次改密与清理记录](FIRST_LOGIN_AND_CLEANUP.md)。

密码使用 Argon2；会话为随机 Token，数据库保存 SHA-256，支持 HttpOnly Cookie 与 Bearer Token。鉴权读取账号当前启用状态、角色和配额。改密验证码有效期 10 分钟；成功改密在事务内撤销旧会话与验证码，前端回登录页。

旧版“SMTP 未配置时向浏览器返回 `dev_code_hint`”已移除。验证码发送失败返回错误并清理本次记录，不允许依赖调试回显完成真实账号重置。

邀请与验证码邮件采用 Google 家族风格的蓝白 table 模板，动态字段 HTML 转义，保留纯文本 alternative。文案使用“账号已开通”“用下面的邮箱和密码登录”等直接表达，展示账号、初始密码及门户链接。生产发送与预览通过同一模板渲染；`target/previews` 的桌面/手机样图只含虚构邮箱、密码和 example.invalid 链接，没有发送真实邮件。邮件不请求外部字体，使用收件客户端已安装字体及系统后备；浏览器预览从项目字体加载。

监控及放映室 WebSocket 握手已鉴权；身份不再取客户端 `?email=`。Core 统一执行 HTTP/WS 鉴权，Drive 只信任内部 Core 注入的身份头，不应公开暴露 Drive 端口。

### 4.2 网盘、配额及分享

个人与公共区域分离。上传先计算完整 SHA-256，按 8 MB 分片续传；服务端检查分片长度、归属、过期及配额预留，流式合并后核对总长度和哈希。

重名分配 `file(1).ext`、`file(2).ext`，续传保留已预留名称，并发提交不覆盖已有文件。媒体下载和工具箱走项目内暂存目录，再经 Drive 内部提交接口统一处理配额、最终名称和路径；内部提交接口不对公网开放。

目录内容不缓存，容量展示按账号缓存 2 秒，并发列表复用扫描；Drive 写操作开始前清缓存，外部程序直接写入需等缓存到期。配额检查及未完成上传预留完全不使用展示缓存。网盘活动改由 Core 用已认证身份、真实成功状态记录，无鉴权的 Drive 回调已移除；失败、列表轮询及匿名分享不会写成成功活动。

下载支持 HTTP Range 和内联音视频预览。分享最长 7 天，保存 SHA-256 与文件版本；删除、重命名或同路径替换后，旧分享失效，重建同名文件不会让旧链接复活。旧版 `share_links` 启动时补充版本字段，旧记录先校验内容再绑定版本。

前端目录请求按账号、目录与请求代次检查；上传完成只刷新当前相同目录。退出取消哈希/上传并清理 File、目录、预览、分享和管理数据。文本预览同时请求 Range 和执行 256 KiB 流读取硬上限；复制链接支持 HTTP 场景回退及手动复制；配额和浏览器历史导航已同步修正。

Google Sans、Google Sans Code 和 Noto Sans SC 使用项目内官方 OFL 字体子集，运行时无在线字体请求；浏览器回归检查实际 FontFace 加载。窄屏侧栏改为折叠菜单。服务卡使用一个主状态按钮，按 builtin/native/container 区分逻辑开关与真实容器动作，运行中的容器才显示次级重启；等待后端实际状态后更新显示，失败不会显示假成功，普通好友无管理员操作。

已复现并移除在线字体 CSS 对首屏的阻塞。功能页和工具箱子页使用懒加载；静态构建预生成 Brotli/Gzip，`web_assets.rs` 只作用于静态资源，版本化文件长期缓存、HTML 验证更新，动态 API/Drive/Gradio 不共用该缓存或压缩逻辑。Docker 观测共享 2 秒缓存，无运行中托管容器时跳过 `stats`，容器管理操作后主动失效。权限与占用者不缓存。

性能回归使用 CPU 4 倍减速、空缓存的隔离 Chrome：固定同一真实 Funnel 入口的单次匿名首屏 FCP 从 27.04 秒降至 3.76 秒，LCP 从 31.60 秒降至 5.58 秒；入口由 423,740 字节未压缩改为约 78,142 字节 Brotli，CSS 25,277 字节。报告在 `target/previews/performance-before-funnel.json` 与 `performance-after-final.json`。这些是一次受网络波动影响的比较，不能视为时延保证。字体故障注入、本地字体实际加载、业务 chunk 按需获取、chunk 失败提示/重试及 WS 断线 HTTP 兜底也已检查。

上述性能及下载测速属于此前原生预览阶段的测量；本次 Docker 切换验证了真实公网可达性和权限，不将旧吞吐或首屏数值当作新运行态的复测结果。

测速脚本为 `tools/measure-drive.mjs`，创建独立随机文件与短期分享，完成后撤销分享并删除样本，不使用好友密码。宿主机 MagicDNS 会将自身域名解析到本机 100.x 地址；脚本通过公网 DoH 查询 Funnel 入口、固定连接公网 IP 并保留 TLS 主机名，避免把本机 tailnet 速度当公网速度。实测报告位于 `target/diagnostics/drive-speed-*.json`；2026-11-13 的本机 16 MiB 下载约 0.06–0.08 秒，真实 Funnel 一条入口约 5–7 KiB/s 且 120 秒未完成，另一入口 256 KiB 完整下载约 33 KiB/s。结果是服务器经公网回测，不能代表每位好友的网络或保证后续吞吐。

最新复测完整下载 1 MiB 用时 39.7 秒，约 25.8 KiB/s；256 KiB Range 为 206、约 25.4 KiB/s，两者内容 SHA-256 均核对通过，样本和分享已清理（`drive-speed-after.json`）。Tailscale 只读检查 UDP/IPv4/IPv6 可用、无 Captive Portal，Funnel 指向 21021；未发现明确配置异常，未调整 DNS、代理或 MTU。当前证据只能定位公网路径较慢，不能确定具体限额或原因。

### 4.3 受邀放映室

房间号只定位房间。房主获得带邀请 Token 的 `/watch/<code>#invite=<token>` 链接；受邀账号调用加入接口后取得成员资格。房间列表、详情、视频流、切集与 WebSocket 均检查成员资格。普通成员与广播快照不会取得邀请 Token。

网盘片源由 Core 代表片源所有者向 Drive 拉流，支持 Range；播放、暂停、进度、倍速和聊天经 WebSocket 同步，播放状态快照会推进经过的时间。

### 4.4 下载与工具箱

yt-dlp 优先使用 Core 镜像内独立 venv 的程序，Node 26 提供 JS 解析能力；失败时有 Python 模块或直链回退。FFprobe 校验音视频内容，FFmpeg 转码，Drive 最终提交。伪装成媒体的 HTML、无效文件、转码错误、配额不足等不能标为成功任务。

源码中的工具箱改为“格式转换、音频编辑、图片处理、数据工具”，已访问的面板切换时保留状态。原门户音频、图片编辑保留；ConvertX 和 IT-Tools 的真实 Core 联合验收与部署切换正在进行：

- 音频使用 FFmpeg 生成真实波形，支持拖动裁剪边界、秒数输入、双轨混音音量实时预听、转格式及 -16 LUFS 响度标准化。从电脑添加音频复用 App 上传队列，导出经 Drive 统一提交。
- 图片通过浏览器 Canvas 本地转换 WebP/JPEG/PNG、调整画质及等比缩小，前后滑块对比并展示大小变化。文件不上传；EXIF 不保留，动图只保存首帧。输入上限 50 MiB、6400 万像素。
- 格式转换接本地源码构建的 ConvertX v0.20.0，首批开放 DOC/DOCX→PDF、DOCX↔Markdown、Markdown→PDF、PDF→Markdown、JPEG/PNG/WebP、MP4 压缩及常用音频互转。复用 LibreOffice、Pandoc、MarkItDown、ImageMagick、FFmpeg。任务全局并发 2，压缩参数、HOME/TMP/XDG/cwd 和 LibreOffice profile 均按任务隔离。扫描 PDF 无 OCR，PDF→Word 和冷门引擎未开放。
- 数据工具接本地源码构建的 IT-Tools，编译入口限定 19 个上游工具目录，包含 JSON、YAML/TOML/CSV、JWT 生成/解析/验签、编码、时间戳、哈希、UUID/密码。HS256、RS256 正确与错误密钥、篡改及算法混淆已由真实 Chromium 验证。工具输入仅保留当前组件内存，不写 URL、历史或持久内容存储。

新增子路径为 `/toolbox/convert/` 和 `/toolbox/data/`，页面和资源均经 Core 鉴权，不发布子服务宿主端口。ConvertX 不保留第二套账号；Core 删除外来身份头后注入已认证 ID 和用户目录，worker 每次核对任务归属。结果“下载”按产物 ID 读取；“保存到网盘”由 Core 流式暂存并调用 Drive，复用配额和同名改名规则。IT-Tools 无服务器端用户数据，只挂项目内 `/tmp`。

IT-Tools 三份配置各设 10 秒超时并行读取，手动重试不刷新输入，自动 reload/PWA/SW/统计已关闭。基线独立 Chromium 11 组、lint 0 错误（52 条上游 warning）、完整 vue-tsc 与 83 项单测通过。最终 JSON 高级选项/Schema 默认收起，输入在手机首屏可见；新布局的定向 UI 4 组、真实 Core 手机 3 组、SFC 编译与生产构建通过。最后完整 vue-tsc 复核在 2 GiB heap、约 2.5 GiB 容器限制下仍 OOM，exit 134，无类型诊断；因此不记为最终完整类型检查通过，日志为 `target/it-tools-final-typecheck/typecheck.log`。

ConvertX 独立 42 项测试、11 项浏览器检查通过，点号用户目录修复另过 HTTP/runtime 5 项、63 断言。真实文档联合发现 LibreOffice oosplash 只检查硬编码 `/tmp`，只读根下报 `no valid pipe path found`；改用同版本 `soffice.bin`，官方 `-env:OSL_SOCKET_PATH` 指向挂载内短路径 `/workspace/.ipc/<全局任务ID>`，owner 普通文件绑定原任务 root，拒绝链接、归属不符及越界。HOME/TMP/profile 原布局保留，正常重启码 81 只重试一次。非 root/只读根、118 字符目录的五个文档方向、3 项 IPC 边界及 3 项环境/取消/GFM 回归通过；最终 worker 镜像为 `5cb929bd6ca3…`。接口与独立报告见 [工具箱适配](TOOLBOX_ADAPTATION.md) 和服务 README。

隔离真实 Core→worker→Drive 联合结果：

- 非文档 221 项 HTTP 检查通过：图片、FLAC、MP4 转换后下载及保存 Drive，完整字节哈希相同；中文同名 `(1)`、两账号隔离/伪造身份、匿名 401、跨 Origin 403、两用户视频并发、Drive 停用 403、真实 1 GiB 配额预留后保存 413，任务暂存清空。证据：`target/toolbox-integration-toolbox-1794573001820/client-output/non-documents/integration-report.json`。
- 中文文档 133 项通过：DOCX→PDF、Markdown→DOCX 实际上传、转换、下载及保存，检查下载哈希和正文/表格。证据为同根 `client-output/documents/integration-report.json`。
- 最终 IT-Tools 20 项 Core HTTP 通过：健康、鉴权、深链、缺失资源 404、gzip 原文与 Range 206。证据为同根 `client-output/it-final/integration-report.json`。
- 真实门户 Chromium 8 组通过：UI 登录默认转换、PNG→WebP→保存网盘、JSON 切页保留、三应用 9 个本地字体 face、390px 门户/314px iframe 无溢出、退出卸载及换号任务/JSON 隔离；276 请求，公网请求和脚本错误均为 0。证据为同根 `browser-output/toolbox-browser/report.json`。最终 JSON 手机 3 组报告为 `browser-output/toolbox-mobile-final/report.json`，输入首屏可见约 218px。

旧 `DocumentTools`、`DataTools`、Core Python 文档接口及转换脚本已移除；Core 不再安装旧文档虚拟环境。真实工具验收所需 DOCX/PDF 检查库仅保留在 Docker 测试工具 SDK。此前的分包挂起与响应体超时回归保留，不能套作新子应用联合验证。Chromium 镜像使用 `C.UTF-8` 保留中文下载名。复杂文档和更多设备仍需实际联调；`yt-dlp --version` 不能代表所有网站已通过下载测试。

### 4.5 Applio 与模型范围

目标为一位用户独占的 Applio 子容器，仅挂当前用户工作区及只读公共池。Core 调度容器生命周期；bootstrap 将模型、音频、输出、数据集和运行时缓存绑定到当前用户目录，不通过共享整棵用户目录实现切换。保留闲置回收及活动训练/推理识别。

完整源码位于 `services/applio/upstream`，初始 224 个文件从固定提交导出并逐文件核对 Git blob，不含嵌套 Git 仓库；当前代码已包含项目适配，不再与初始 blob 全部相同。Dockerfile 复制本地源码到 `/app`，不另取远程应用源码覆盖修改。已有本项目镜像时，`Dockerfile.adapt` 可快速复制源码和字体；它核对 `requirements*.txt`，依赖变化即拒绝，首次或系统包/Torch/CUDA/依赖修改仍使用完整 Dockerfile。

真实容器测试发现 OverlayFS 对镜像层目录重命名返回 `EXDEV`。bootstrap 仅对该错误采用复制后删除原镜像目录的回退，保留挂载检查和已有用户文件；其他错误仍抛出。最终镜像 Python 回归 48/48 通过，覆盖受控链接、业务命令 cwd、原生文件路径和 Gradio 结果白名单；用户自行创建的链接即使指向工作区内部也拒绝。

早期 `target/applio-gpu-tests` 的 CLI 合成语音验证后，已通过隔离 Core 的真实 Gradio `sse_v3` 回调继续完成预处理、GPU 提取、1 epoch / 13 optimizer steps 训练、推理模型及索引导出。终端进度经 Core SSE 并行读取，generator loss 为有限值 176.06，导出张量检查通过。训练镜像与最终镜像的训练/推理核心源码哈希一致；最终修复仅调整 Gradio 可返回结果目录，并以最终 `99a179b24e55…` 复核结果访问。私有及公开模型均实际推理 30.68 秒、32 kHz 音频，有限、非零，HTTP 下载哈希与产物相同，Range 为 206，匿名访问为 401。一轮合成语音训练用于验证流程，不评价音色质量。

同一完整工作流实际下载包含训练权重的受控 ZIP，核对原版下载器来源哈希，再公开、在原生界面选择公共模型推理、验证公共池只读并撤回；训练来源模型发布返回 403。批量推理在首个音频开始后取消，3 个输入仅完成当前 1 个 4.98 秒结果，后两个未运行，Gradio 服务仍可用；取消不会结束整个应用。最终报告为 `target/applio-adaptation-smoke/workflow-1794567729638/summary.json`，包括 24 项 HTTP 与 31 项工作流检查，测试容器/网络已移除，数据和报告保留。

原生 Gradio 6.20 的页面、配置、资源及 HTTPS 外部地址已检查。15 项官方公共预训练/预测器/嵌入资源在核对固定官方 revision、大小及 SHA-256 后，复制到 `storage/public/applio_pretrained`，共 1,911,694,956 字节；新工作区只读复用，避免逐用户重复下载，不包含个人训练模型。真实生产 Core 已成功按当前用户创建 Applio，冷启动额外下载为 0；生产门户 Chromium 桌面、入口重载、356px 手机宽度和三种真实本地 FontFace 均通过，无在线字体或资源失败，报告为 `target/applio-portal-browser-9d7f7f3104bb4ba9b2a0b130ad4c0953/report.json`。

早期创建额外测试 Core 和删除临时客户端脚本曾被自动审批拦截；这是历史记录。后来在用户确认的隔离实施范围内已完成上述 Core 代理工作流验证，不能继续将旧拦截写作当前阻断。

模型下载复用 Applio 原版 `model_download_pipeline`，下载结果校验路径并记录来源哈希，解压在写入前检查路径和链接。门户与原生下载入口均接入来源记录。

镜像构建/拉取不再长期持有启停锁；重复构建在 Core 内合并，停止/后续启动使旧请求失效，准备结束后重验账号和占用者。取消等待不会在稍后重启旧工作区，镜像准备可以继续保留共享缓存；准备期间删除/禁用账号会释放占用。管理员停止、释放占用与禁用在同一锁内完成。门户下载模型绑定已核对的容器 ID，下载期间释放生命周期锁，结束后重验；停止或切换工作区后旧任务不能借同名容器写入另一位用户目录。

HTTP 请求在核对工作区后释放短生命周期锁；请求读租约保留到上游响应头到达，启停写租约等待旧请求，SSE 响应体不占生命周期锁。长上传和慢响应头期间，配置及取消仍可并行；代理保留压缩/长度、Range 和重定向，门户 Cookie/Token 不转给 Gradio。前端以容器 ID 与启动时间识别真实运行实例，暂时健康异常不会重建 iframe 或丢掉输入。

Docker Desktop 原先显示独立 Applio 源于缺少 Compose 标签；生产新实例已实际核对 `com.docker.compose.project=open-service`、`service=open-service-applio` 并正常 ready。创建逻辑也检查复用实例的标签，顶层 `core-managed` profile 仅作受管服务声明，误用直接退出；个人工作区仍由 Core 创建，不将子应用塞进主容器。

下载模型最初私有，内容与来源哈希匹配时可由本人显式公开；公共副本位于 `storage/public/applio_models`，发布者可以撤回。训练、上传、来源未知及下载后被修改的模型保持私有。模型界面用 `scope:rel_path` 区分个人和公共同名模型，跳转原生 Applio 使用。

旧轻量工作台与专用处理接口已删除。侧栏 Applio 直接进入原生应用；无人占用时自动请求启动一次，启动中和他人占用状态原位显示，失败可重试，主动释放后不被轮询重新启动。模型共享收在折叠入口，保留下载来源与私有/公开规则；长模型下载期间允许释放。工作区初始化只建真实目录，不再生成 `sample_test_48k.wav`、虚构 `plugin.json` 或 `active_applio_user.txt`；未知用户文件原样保留。

现有工作区中已核对并删除一份旧生成测试音频（解码 PCM 与旧生成逻辑逐字节一致）、虚构插件描述及其空目录，以及内容与现有账号匹配的旧当前用户标记。未删除其他音频、模型或数据集；更新后的 Core 已重启，首页与健康检查通过。

## 5. 历史问题修复与验证边界

| 旧交接中的问题 | 当前代码状态 |
| --- | --- |
| Caddy 截走 `/applio/*`、绕过 Core | 已统一反代 Core，内部路径拒绝 |
| Gradio 上游硬编码、缺 WS 代理 | 已读取 `APPLIO_INTERNAL_URL`，Core 提供 HTTP/WS 代理 |
| Compose 端口及原生/容器路径混用 | Compose 为容器显式覆盖端口、路径、内部 URL；原生配置独立使用 |
| 监控/房间 WS 匿名连接、邮箱伪造 | 已增加握手鉴权和房间成员检查 |
| 放映室只凭房间号访问 | 已改为邀请 Token 兑换成员资格 |
| 并发配额、上传重名和分享复活 | 预留/提交锁、序号重名、分享版本与撤销逻辑已实现 |
| Core 产物绕过 Drive 配额 | 统一走 Drive 内部提交 |
| SMTP 验证码调试泄露 | 已移除回显，发送失败返回错误 |
| 运行时路径和缓存可落项目外 | 已增加启动锚点、逐级链接检查与项目内 cwd/temp/cache |
| 原生环境缺 yt-dlp | 项目内官方程序已安装并验证版本/哈希 |
| Funnel 尚未启用 | 已启用，公网入口及匿名权限已检查 |
| 旧第三方 Applio 镜像假设可用 | 实际拉取失败，改为官方固定源码的本地构建方案 |

Docker 入口、真实 Core 创建 Applio、Core→Gradio HTTP/SSE GPU 训练与推理、UVR 分离、模型下载公开/撤回及生产门户界面均有实际证据；测试中没有使用好友文件或发送真实邮件。所有网站下载、SMTP 投递和未开放的实时能力不据此视为通过。不要保留“100% 无状态/无损”等未经实机证明的表述。

### 2026-11-14：UVR、中英文与最终部署

- UVR 插件源码在 `services/applio/upstream/tabs/plugins/installed/UVR/`；SDK 使用独立 `/app/.venv-uvr`，保留原 RVC/Torch 依赖。默认 anvuew BS-RoFormer ft1 权重、配置、来源约 195 MiB，位于 `storage/public/uvr5_models`，受固定清单和 SHA-256 约束；共享只读，任务与输出留在个人目录。
- 门户、Applio/UVR、ConvertX、IT-Tools 使用同一 `open-service:locale` 和 `os_locale`，支持 `zh-CN` / `en`。切换保留输入、文件、模型、任务、会话和结果。Core/Drive 共享 388 条消息及请求 task-local；保留 HTTP/业务字段，补稳定 `code` / `params`，技术详情单独返回。词法检查覆盖嵌套状态码表达式，防止再遗漏静态摘要。
- Gradio 固定 6.20.0，构建时对三个确切资产做可逆、可重复的 SHA 校验补丁，修复上传区和批量标签的语言刷新；未知版本明确失败。后台 Message 保持普通字符串语义，并按 session 重译已有状态。实时变声和 TensorBoard 不建受管页面/事件；原始源码保留。
- 新好友初始密码固定 `123456`；重复邮箱邀请返回 409，原密码、配额、停用状态不变。验证码随机逻辑不变。中英文邀请和验证码仅生成预览，没有实际发信。
- 最终镜像真实 CUDA 36 项回归通过：连续 32 秒音乐，960000 samples、batch 1、overlap 4、autocast；分离 30.152 秒，峰值 allocated 1.62 GiB / reserved 1.85 GiB；处理中切英文、完成后切中文原结果重译通过。取消 0.734 秒、跨会话隔离、越界拒绝、共享只读及后续 RVC 推理/下载通过。报告：`target/uvr-validation-prep-e9bb2ccb8073476486c399b99719f098/stack-uvr-74e399d7de0545be95881f27670e6090/client-output/uvr-workflow-report.json`。没有音频感知工具，未声称主观试听或本地 SDR 测评通过；低内存预设未另做实际 GPU 评测。
- 门户最终构建、19 项组合检查及另两套完整浏览器回归通过，见 `target/frontend-i18n-portal/final-checks.log`、`entry-and-portal.log`；IT-Tools 完整 lint/typecheck 通过（52 条原有 warning、0 error）。ConvertX 51 项真实引擎/文件命令边界回归通过；内部双语 Chromium 8 组通过，见 `target/toolbox-i18n-20261114/reports/report.json`，其中保存接口为契约模拟。
- 实际 Core+Drive+两工具另以隔离账号/数据库完成严格联合：最终 `target/frontend-i18n-2fe5b3d4f72f45d5bcdcc557ab65dbcc/reports/verified-summary.json` 记录 64 次 API 和 20 项真实浏览器检查通过（轮询次数比上一轮少一次）。包含语言头防伪、权限、Range、替换失效分享、跨账号隔离及真正保存哈希；3 个隔离浏览器上下文使用真实 API。1 GiB 仅元数据预留触发真实 413，改隔离配额后同一 job/file 保存成功，无大文件占盘。手机状态词保持一行，文件名正常分两行，314px 无横向溢出；稳定截图为同目录 `real-core-convert-save-en-mobile-font-ready.png`，测试容器/网络清理记录为 `cleanup.json`。
- 正式服务已更新并验证：`target/i18n-release/production-verify.log` 为 29 次 HTTP 检查、Applio ready、UVR 可见、隐藏未接入入口、双语应答、2/2 账号启用、主库完整性 ok；`public-verify.log` 为 HTTPS 首页/健康 200、匿名账号 401。PUBLIC_BASE_URL 保持原 Funnel 地址，未改 `.env`、凭据或主库结构。

## 6. 已知限制与按需后续

Applio 本批保留原生控件并接入七种文件/目录选择目标，支持本人网盘和电脑导入；训练与批处理目录整批预检，重名保留编号，上传模型保持私有。门户下拉共用项目组件，工具箱嵌入页按剩余空间伸缩并保持单一滚动区域。接口与验证入口见 [Applio 文件选择](APPLIO_FILE_PICKER.md)。

本批放映室重连、房主控制开关、同目录 SRT / VTT 字幕，以及默认原音频下载、主动音频选择与 Gradio 控件边框的接口和验证边界见 [放映室与下载更新](WATCH_RESILIENCE.md)。重连恢复仍依赖当前 Core 内存中的房间，不能跨 Core 重启恢复。

网盘基础体验新增多选与跨目录移动、站内删除确认、PDF 和同目录预览切换；接口、文件安全与 Windows Docker 兼容细节见 [网盘基础体验](DRIVE_EXPERIENCE.md)。搜索、回收站和 ZIP 未包含在此批次。

1. 当前 Caddy/Core/Drive 全 Docker 入口已验证，后续变更通过容器构建和测试后更新，不再启动 Windows 原生调试进程。新增依赖应同时核对实际运行镜像，不能只在构建阶段可用。
2. Core/Drive/ConvertX/IT-Tools/Applio 已完成本轮生产更新和入口检查。IT-Tools 早期 OOM 已由 4 GiB heap、6 GiB 容器的完整 vue-tsc 补齐，本轮完整 lint/typecheck 和生产构建也通过，不再列为未完成。
3. 合成训练只验证流程，不评价音色；UVR 与默认模型已开放并实测，实时麦克风和 TensorBoard 暂时隐藏，其他未核验插件仍按真实需求另排。
4. 用真实受邀好友账号联调邮件、跨公网大文件、受邀放映室及使用体验；确认后续启动仍使用正确的 `PUBLIC_BASE_URL`。公网下载路径较慢的问题暂按用户要求搁置，不擅自切换映射。
5. 按需求持久化放映室与下载任务记录。目前房间、成员、聊天、下载列表和最近活动仍在 Core 内存中，重启会清空，落盘文件保留。下载的真实进度与取消已接入，接口及执行边界见 [媒体下载进度与取消](DOWNLOAD_PROGRESS.md)。

常见图片、音视频、中文正文/表格和手机界面已完成上述真实联合检查；更多浏览器的音频解码/混音、特殊尺寸和复杂文档仍按实际需求验证。模拟 API 回归与真实 Core/Drive 流程继续分别记录。

开发数据库无需强制备份；本轮不以配置调整、部署切换或测试为由自动清空用户数据。实际 `.env` 与密钥保持原样。

此前手动清理清单 `target/diagnostics/cleanup-candidates-20261114.md` 已随用户清空 `target` 移除。项目测试/旧镜像已按最新授权实际删除；正式共享模型池、个人文件、数据库、正式镜像和其他项目资源保留。

## 7. 运维与验证速查

```powershell
Set-Location F:\open-service

# 所有编译和项目工具链均在 Docker 内执行
.\manage.ps1 build
.\manage.ps1 up -PublicBaseUrl https://mashiro.tail13585c.ts.net
.\manage.ps1 status

# 工具镜像内的 Chromium / Node / Rust / Python / FFmpeg
.\manage.ps1 test
.\manage.ps1 test-web
.\manage.ps1 test-rust
.\manage.ps1 test-python

# 单独使用 Docker 前端阶段导出静态构建
.\manage.ps1 build-web

# Docker 内检查服务健康，不借用宿主机项目工具链
docker exec open-service-core curl --fail http://127.0.0.1:3000/api/health
```

常规容器回归使用白名单源码与镜像内依赖，不复制真实 `.env`、业务数据库、宿主机 `node_modules` 或 Windows 虚拟环境，输出位于项目 `target`。模拟 API 的浏览器回归与真实 Core/worker 联调分开记录；上述 Applio HTTP/SSE 工作流使用隔离 Core 与真实 Gradio，不是模拟结果。真实 SMTP、各媒体网站及更多复杂文档仍需单独联调。
