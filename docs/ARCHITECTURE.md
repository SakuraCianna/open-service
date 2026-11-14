# Open-Service 架构与实现

本文记录当前代码实现。运行环境与实机验证状态见 [HANDOFF.md](HANDOFF.md)；公网入口由 Docker 中的 Caddy、Core 和 Drive 承载，Applio 已由真实 Core 启动并通过 HTTP/SSE GPU 工作流验证。ConvertX、IT-Tools 的自建镜像、独立验收和隔离真实 Core/Drive/门户联合验收均有报告。本轮 UVR 与中英文接入的源码、候选检查和生产部署分别记录，完成检查不等于已更新运行镜像。构建、测试及运行工具链均由容器提供。

## 1. 项目边界与职责

项目根目录为 `F:\open-service`。业务文件、数据库及其辅助文件、任务暂存、命令工作目录和运行时缓存必须留在项目内。运行时路径由项目根锚定，检查每级目录并拒绝链接、Windows junction/reparse、盘符、UNC、ADS 和路径穿越。工具链与系统依赖由 Docker 镜像提供；Core 子命令的 HOME/config/cache/temp 和 Applio HOME 均指向项目工作区，Caddy 配置及数据也绑定项目目录。

Core 与 Drive 分进程：Core 负责账号、服务调度、门户及业务 API；Drive 负责文件读写、配额、上传会话和分享。大文件传输与哈希按固定缓冲区流式处理，前端分块计算 SHA-256，避免整文件载入内存。

## 2. 入口与目标部署

```mermaid
flowchart TB
    Browser[好友浏览器] --> Funnel[Tailscale Funnel HTTPS]
    Funnel --> Caddy[Caddy 宿主机端口 21021]
    Caddy --> Core[Core 容器端口 3000]
    Core --> Drive[Drive 容器端口 3001]
    Core --> Applio[按需 Applio 容器端口 7860]
    Core --> ConvertX[ConvertX 容器端口 3000]
    Core --> IT[IT-Tools 静态容器端口 8080]
    Core --> Mail[QQ SMTP]
    Core --> Docker[Docker CLI / 容器状态]
    Drive --> Storage[项目 storage]
    Applio --> Personal[当前用户 applio 工作区]
    Applio -.只读.-> Public[公共模型与资源]
    ConvertX --> Jobs[项目内按用户隔离的转换任务]
```

Caddy 统一反代至 Core，不直接分流 `/applio` 或向 Drive 注入身份。`/applio` 是原生应用入口，空闲时请求启动并在主区域嵌入应用；`/applio/gradio/*` 经 Core 校验后代理至 Applio，HTTP 与 WebSocket 使用同一入口。Caddy 拒绝内部接口路径。

顶层 Compose 定义 Caddy、Core、Drive、ConvertX、IT-Tools；Applio 由 Core 根据占用者创建或复用。Core 与 Drive 通过内部 `core-drive` 网络通信，Core 与 ConvertX/IT-Tools 通过内部 `core-tools` 网络通信，子服务均不发布宿主机端口。Core 通过 Docker socket 调度 Applio；各 worker 不挂载 Docker socket、宿主机全盘或全部用户目录。

动态 Applio 创建时设置 Compose 项目 `open-service` 和服务 `open-service-applio` 标签，本轮已由生产 Core 重建并核对生效，六个正式服务共用项目标签。顶层同名服务以未启用的 `core-managed` profile 声明，防止被孤儿清理误认；误用 profile 会直接退出并提示从门户启动。普通启动和工作区重建由 Core 处理，不能为归组把 Applio 放进 Core 容器或绕过个人挂载。

宿主机 `21021` 由 Caddy 发布。Core 使用 `DRIVE_INTERNAL_URL`、`APPLIO_INTERNAL_URL`、`CONVERTX_INTERNAL_URL`、`IT_TOOLS_INTERNAL_URL` 访问容器服务名，浏览器始终访问门户同源地址。

三个应用均从项目 `services/*/upstream` 的固定版本源码构建，保留许可与锁文件，不在构建时另取远程应用源码覆盖修改。Applio 初始提交为官方 3.7.1 的 `6f69726b140c615c8cc6831a7db8b7c5e48ba8af`；初始 224 个文件已核对，当前源码包含本项目适配。`Dockerfile.adapt` 在已有本项目镜像、依赖清单一致时快速复制源码及字体；依赖/系统包/Torch/CUDA 变化仍需完整构建。

## 3. 账号、会话与邮件

- 邮箱是唯一登录账号；管理员首次初始化来自环境配置，好友由管理员邀请创建。
- 新好友初始密码固定为 `123456`，密码使用 Argon2 哈希；重复邀请已有邮箱返回 409，不重置其密码、配额或启用状态。登录生成随机会话 Token，数据库仅保存其 SHA-256；Cookie 为 HttpOnly，接口也支持 Bearer Token。
- 会话有效期 7 天；鉴权从用户表读取当前角色、配额及启用状态，不仅信任会话中的旧快照。
- 改密或找回使用 6 位邮箱验证码，10 分钟有效。成功改密在事务内消费验证码、撤销该账号全部会话与验证码，前端返回登录页。
- SMTP 未配置或发信失败时，验证码接口返回错误并清理本次验证码，不返回调试验证码。邀请发信失败由管理界面明确显示，不应当作邮件已送达。
- 监控与放映室 WebSocket 在握手阶段鉴权；房间身份取已认证账号，不接受查询参数伪造邮箱。

本轮未修改实际 `.env` 或任何密钥。邮件中的门户地址来自 `PUBLIC_BASE_URL`；Compose 通过启动进程的环境覆盖使用 `https://mashiro.tail13585c.ts.net`，`manage.ps1 -PublicBaseUrl` 提供相同入口。Funnel 开启本身不会自动修改该配置。

邀请及验证码邮件使用 `gateway/core/templates` 下的同源 HTML 模板，通过 `include_str!` 在生产发送与无发送预览中复用。动态字段统一 HTML 转义、门户链接只接受 HTTP(S)，纯文本 alternative 保留。模板使用 table 布局和内联样式，账号邮件直接展示邮箱、初始密码、50 GB 默认配额及登录按钮。邮件不请求外部字体，使用收件客户端可用的字体及系统后备字体；浏览器预览从项目加载字体，不能代表所有邮箱客户端的字体支持。

主题、纯文本与 HTML 按操作时语言生成，邀请邮件与账号哈希复用同一初始密码值。中英文模板及假账号预览已验证，本轮未进行真实 SMTP 投递验证，也不为语言偏好增加数据库列。

## 4. 网盘、上传及统一提交

个人文件位于 `storage/users/<storage_dir>`；公共区为 `storage/public`，普通好友只读，管理员管理。默认好友配额 50 GB，管理界面允许 1–700 GB 整数配额。

上传流程：

1. 浏览器分块计算完整 SHA-256；取消或退出登录时停止后续读取和请求。
2. `upload/init` 根据用户、区域、目标和内容识别上传会话，预留配额与最终文件名，并返回已完成分片。
3. 8 MB 分片落入 Drive 的 `chunks_tmp`；会话、分片大小、归属和有效期均在服务端检查。
4. `upload/complete` 流式合并并检查总字节数与 SHA-256，通过后提交最终文件。并发操作由存储及上传会话锁协调。
5. 同名文件依次分配 `file(1).ext`、`file(2).ext`，不覆盖原文件；续传保留预留名称。

媒体下载与工具箱先写 `storage/jobs_tmp/<job_id>`，再调用 Drive 的内部提交接口。Drive 统一处理目标路径、配额和重名规则；该接口不对公网代理开放。

目录内容实时读取；列表中的个人已用容量使用按账号隔离的 2 秒展示缓存，并发请求复用一次扫描。Drive 文件变更会在写入前清缓存，外部进程直接写入最多等待缓存到期；所有配额检查和上传预留仍实时计算。网盘活动由 Core 在已鉴权代理收到成功响应后记录，失败、目录轮询和匿名分享不记录为好友操作；下载只记“开始下载”，不将响应头到达当成传输完成。Drive 不再向 Core 发送无鉴权回调。

下载支持单段 HTTP Range、音视频内联响应和 MIME 类型。前端文本预览设置 Range 并对实际流读取设置 256 KiB 硬上限，即使服务端忽略 Range 也不整文件读取。目录请求使用取消与请求代次检查，上传完成不会覆盖当前正在浏览的其他目录。

分享使用 `/s/<token>`，最长 7 天。`share_links` 保存 SHA-256 与文件版本；删除、重命名以及同路径文件替换会使旧链接失效。旧库缺少版本列时启动会补列，已有记录先校验内容再绑定版本。

## 5. 放映室与后台任务

放映室保存在 Core 内存中，房间号用于定位，邀请 Token 用于授权。房主获得 `/watch/<code>#invite=<token>` 邀请链接；受邀账号通过加入接口兑换成员资格。房间列表、详情、片源、切集及 WebSocket 都检查成员资格，普通成员不会取得房主邀请 Token。

网盘片源由 Core 按片源所有者向 Drive 拉流并透传 Range。播放、暂停、进度、倍速和聊天通过 broadcast / WebSocket 同步；状态快照按经过时间推进播放位置。外部片源使用浏览器可访问的 HTTP(S) URL。

媒体下载优先调用 yt-dlp，必要时尝试 Python 模块或直链回退；下载后由 FFprobe 校验真实音视频，再交 FFmpeg 转码。下载失败、伪装 HTML、转码失败或 Drive 拒绝提交均返回失败，不记录为成功产物。Node 26 为 yt-dlp 提供 JS 运行能力，无常驻 Node 服务。

房间、成员资格、聊天、下载任务列表和最近活动目前使用内存结构，Core 重启后丢失；已经落盘的文件保留。下载站点实际兼容性与完整任务进度/取消仍需持续联调。

## 6. 工具箱与门户交互

工具箱源码按“格式转换、音频编辑、图片处理、数据工具”组织，默认格式转换；访问过的面板切换时保留状态，离开音频页暂停试听。ConvertX 和 IT-Tools 以同源 iframe 嵌入，页面离开/账号退出时卸载；局部健康探测失败提供手动重试，不自动刷新输入。布局遵循“避免不必要的辅助标签和说明，让布局本身发挥解释作用”。

- 音频：Core 使用 FFmpeg 解码音频生成真实波形峰值，前端绘制波形、拖动边界或输入秒数裁剪。混音通过 Web Audio 双轨同步播放与 GainNode 调节音量，导出由 FFmpeg 执行。可选择现有个人音频，或复用 App 分片上传队列从电脑添加到 `applio/audios`；导出仍通过 Drive 提交。响度标准化使用 -16 LUFS。
- 图片：浏览器 Canvas 完成 WebP / JPEG / PNG 转换、等比例缩小与画质调整，显示输出大小和前后对比滑块，不上传原图。JPEG 使用白色背景，导出不保留 EXIF；动图仅保存首帧。输入限制 50 MiB、6400 万像素。
- 格式转换：ConvertX 保留上游服务端页面和五个引擎，提供 Word/PDF/Markdown、JPEG/PNG/WebP、MP4 压缩及常用音频转换，开放方向以服务 README 和真实样例为准。单文件 512 MiB、每任务最多 100 个文件、全局并发 2；压缩预设/分辨率/质量按任务保存。支持成功、部分成功、失败、取消与中断，不以子程序 exit 0 代替有效产物检查。
- 数据工具：IT-Tools 编译入口明确导入 19 个工具目录，运行时配置只能在其中筛选。JSON 与 YAML/TOML/CSV、编码、时间戳、哈希、UUID/密码和 JWT 生成/解析/验签在浏览器执行；第一版 HS256、RS256 的密钥、算法和签名均验证，错误签名不显示成功。

Core 在 `/toolbox/convert/`、`/toolbox/data/` 及其无尾斜杠入口执行门户权限检查，保留完整子路径转发；ConvertX 只接收 Core 注入的用户 ID 与安全单级目录名，页面/API 每次检查任务归属，无独立账号/Cookie/JWT。worker 唯一挂载为 `services/toolbox/convertx/data`→`/workspace`，SQLite/WAL、服务和各任务的 cwd/HOME/TMP/XDG/LibreOffice profile 均在其中，命令使用固定 argv、禁用 shell 与自由用户参数。输入/输出逐级拒绝链接与越界，产物以任务/文件 ID 访问。

LibreOffice 固定运行同版本 `soffice.bin`，避开只检查硬编码 `/tmp` 的 oosplash 启动器；官方 `-env:OSL_SOCKET_PATH` 指向 `/workspace/.ipc/<全局任务ID>`，短目录 owner 记录绑定原任务 root，并检查祖先、链接和归属。HOME/TMP/profile 原布局保留，正常首启重启码 81 仅允许重试一次，其他错误不重试。只读非 root、118 字符用户目录、五个文档方向及 IPC 边界已单独回归。

“保存到网盘”由 `toolbox_conversion.rs` 读取已归属产物元数据与流式下载，写 `storage/jobs_tmp` 后通过现有 Drive 提交，复用配额、同名与版本规则，不给 worker 挂整块网盘。转换和下载不依赖网盘写入；保存需同时通过 toolbox 与 drive 可用性检查。

IT-Tools 是只读、非 root `101:101` Nginx 静态容器，唯一可写 `/tmp` 绑定项目 runtime 目录。`BASE_URL=/toolbox/data/` 与端口在镜像构建时渲染，不能只改运行时环境替换前缀。三份配置并行请求并各设 10 秒超时，失败回退且可手动重试；分包不自动 reload，PWA/SW 和统计关闭。内容与密钥只保留组件内存，不进入 URL/history/localStorage/sessionStorage；仅收藏等无内容偏好可以持久化。HTML/配置 `no-cache`，哈希资源/字体 immutable，gzip 与 Range 206 分别保持正确字节。

JSON 的高级选项与 Schema 默认收起，输入区在手机首屏可见；真实门户 390px、iframe 314px 下无横向溢出，约 218px 输入高度可直接使用。真实浏览器已验证 JSON 切 tab 保留输入、退出卸载和换账号清空；门户、ConvertX、IT-Tools 共 9 个本地字体 face 均加载，276 个请求无公网依赖或脚本错误。

旧 DocumentTools、DataTools 和 Core Python 六向转换接口暂保留，后续删除另列依赖/文件清单；旧接口的 32 MiB 输入等限制仅适用于旧实现。真实联合分别通过非文档 221、中文文档 133、最终 IT-Tools 代理 20 项 HTTP 检查；覆盖实际 Core→worker→Drive 哈希、同名 `(1)`、两用户并发/归属、伪造身份、Origin、网盘停用及配额。基线 IT-Tools 83 项单测和完整类型检查已通过；最终 JSON 布局的 SFC/生产构建和手机回归通过，最后完整类型复核进度见交接文档。扫描 OCR、PDF→Word 未开放。

门户的 Google Sans、Google Sans Code 与 Noto Sans SC 以项目内 OFL 字体子集按 unicode-range 加载，不请求在线字体服务；字体验证检查真实加载的 FontFace。桌面保留侧栏，窄屏改为折叠菜单。管理员服务卡依据 `runtime_kind`、`container_exists` 和真实 `running` 展示一个启停状态按钮：container 调用真实启停接口，builtin/native 切换服务可用状态；只有运行中的容器提供次级重启，普通好友不提供管理员操作。未知资源值显示 `—`。

业务页面和工具箱子页按访问加载，加载失败有局部提示和刷新重试。Vite 构建预生成 `.br/.gz`；Core 的 `web_assets` 仅对静态路由协商压缩和缓存，HTML/SPA 为 `no-cache`，版本化 assets/WOFF2 为一年 immutable。API、Drive 下载及 Gradio 不经过该静态中间件；Range 保留原始字节。Docker 观测使用 2 秒共享缓存与并发合并，无运行中托管容器时跳过 `docker stats`，管理操作成功后使缓存失效；账号权限、启停开关与 GPU 占用仍实时读取数据库。

## 7. Applio 与模型可见性

Core 使用独占锁协调 `open-service-applio`。当前用户的 `applio` 工作区挂载到 `/workspace`，模型目录另挂 `/app/logs`，公共区挂 `/public:ro`，启动脚本与 bootstrap 只读挂载。切换占用用户时，容器绑定对应工作区；停止和闲置回收只释放运行时，不删除个人文件。

镜像准备在生命周期锁之外执行，同一 Core 内合并重复构建；停止或新的启动请求使旧请求失效，构建结束后重新核对请求、账号和占用状态再创建容器。停止等待不会启动已取消的工作区，镜像准备可继续作为共享缓存。模型下载在短锁内核对所有者并绑定容器 ID，执行期间释放启停锁，避免长期阻塞停止或原生界面；同名容器被替换后，旧下载不会写入新工作区。

`bootstrap.py` 将音频、输出、数据集、模型、Gradio 临时文件以及 Hugging Face、Torch、CUDA 等缓存重定向到个人工作区，并复用 Applio 原版 `model_download_pipeline`。下载解压在写入前检查成员路径与链接，返回模型路径还须位于个人模型目录。

业务子命令使用工作区 `.runtime/work` 及受控目录别名，原生训练、推理、预处理、提取、TTS、模型合并及下载路径均接工作区校验。bootstrap 记录的可信链接与用户自建链接区分，公开池只读。Gradio 只允许返回个人 models/audios/outputs/datasets 与公共模型目录，不将整个工作区或 `.runtime/home` 加入 allowed_paths。原生运行时插件安装关闭，插件随镜像维护；管理模式不生成实时麦克风和 TensorBoard 的导航及页面。

15 项校验官方 revision、大小和 SHA-256 的公共基础权重位于 `storage/public/applio_pretrained`，总计约 1.91 GB，供工作区只读复用，个人训练权重仍私有。批量取消使用任务事件，在当前音频处理结束后停止后续文件，不杀掉 Gradio 服务。

HTTP 代理用请求读租约保护已验证工作区直到上游响应头到达，启停用写租约，短生命周期锁在网络等待前释放，SSE 响应体不占锁；长上传期间配置与取消可并行。代理保留压缩字节、Content-Length、Range 和外部重定向，不转发门户凭据。前端按容器 ID 与启动时间识别运行实例，暂时健康失败保留 iframe 输入。

下载来源保存在 `applio/.downloaded_models.json`，内容绑定 SHA-256。模型条目包含 `origin`、`published`、`can_publish`、`model_id`；只有有来源记录且内容一致的下载模型可主动发布。训练、上传、来源未知或下载后被替换的模型保持私有。发布副本位于 `storage/public/applio_models/<storage_dir>/<model_id>`，发布者可以撤回；公共模型供其他用户只读使用。

模型选择以 `scope:rel_path` 标识，避免个人和公共同名文件混淆。门户的“在 Applio 中使用”跳转原生界面，由用户在原生界面选择对应模型和索引。

门户已移除轻量中置提取、变调工作台及其 `/api/applio/uvr`、`/api/applio/infer` 处理路由。侧栏直接连接原生 Applio，保留薄工具栏和折叠的模型共享入口；主动释放后不会被状态轮询重新启动。工作区初始化只建目录，不生成测试音频、虚构插件或全局当前用户文件。通用音频裁剪、混音与转格式由独立工具箱提供。

UVR 通过原生 Plugins 页面接入，默认模型为清单固定 revision 的 anvuew BS-RoFormer ft1，约 195 MiB。模型及配置放公共池，只读复用；输出写当前用户的 `audios/uvr_vocals` 与 `audios/uvr_instrumentals`。`audio-separator==0.48.0` 运行在独立 `/app/.venv-uvr`，共享只读 RVC Torch/CUDA，新增包不覆盖 `/app/.venv`。构建核对锁文件和依赖 fingerprint；完整构建与增量构建复用同一安装脚本。

隔离 CUDA 验收中，32 秒连续音乐片段在 RTX 4060 Laptop 上以默认 quality 模式完成，模型处理报告 27.983 秒、峰值已分配显存约 1.62 GiB；取消耗时 0.694 秒，之后 RVC 推理仍通过。输出音频、下载 Range、匿名访问拒绝及目录边界均有实际检查，来源和验证限制见 [Applio README](../services/applio/README.md)。

## 8. 语言与消息

统一偏好为 localStorage `open-service:locale` 与非敏感 Cookie `os_locale`，对外仅 `zh-CN`、`en`。Core 按有效 Cookie、`Accept-Language`、中文的顺序解析，每个请求进入 Tokio task-local 范围；客户端伪造的内部语言头不参与选择。Core 向 Drive、ConvertX、IT-Tools、Applio 的内部请求注入规范 `x-open-service-locale`，原 Cookie/Authorization 隔离保持。不存在可变的全局当前语言，也不修改业务库结构。

`shared/i18n.rs` 与 `shared/i18n/messages.json` 为 Core/Drive 共用消息实现。错误保留 HTTP 状态和 `error`，增加稳定 `code/params`；成功通知、下载进度、监控活动、系统聊天和容器说明也携带相应代码/参数。后台保存可重译消息，监控缓存仅存运行观测，响应时按当前请求显示。上游 Drive 拒绝提交的错误代码和参数保留；技术详情、用户内容、路径、文件名和标识不改写。Core 的语言代理逻辑不缓冲或改写下载、Range、压缩及 SSE 的响应体。

门户入口 `LocaleProvider` 包住整个 App，i18next 词条与后端 `api` namespace 在本地打包，覆盖未登录和公开分享页面。选择语言通过同文档事件及同源 `storage` 事件同步，不以语言重建 iframe、任务或工具组件；登录退出仍按原逻辑清理业务输入。

ConvertX 以可信请求头渲染 SSR，与客户端共用本地消息目录。客户端只更新显式绑定的文字/属性；Core 错误目录内嵌 JSON 并转义 `<`，保存状态独立于轮询 DOM，失败后的重试清除旧通知。IT-Tools 复用 Vue i18n，外部 `zh-CN` 映射内部 `zh`，同时切换 Naive UI 的组件/日期语言；异步语言加载用代次检查保留最新偏好。

Applio 静态显示使用 Gradio 6.20.0 的 I18nData 和固定哈希资源小补丁。后台 `Message` 是保留词条/格式参数的字符串，按 Gradio `session_hash` 隔离语言与已显示消息。普通输入和原始日志不参与自动匹配；动态模型/音频/数据集列表不由语言刷新恢复旧快照。版本与具体检查边界见 [语言契约](I18N_CONTRACT.md) 和 Applio 服务文档。

## 9. 数据与代码索引

| 数据 | 位置 / 结构 | 持久化内容 |
| --- | --- | --- |
| 主库 | `gateway/data/core.db`，SQLite WAL | `users`、`verification_codes`、`sessions`、`managed_services` |
| 网盘库 | `services/drive/data/drive.db`，SQLite WAL | `upload_sessions`、`share_links`（含 `file_version`） |
| 分片 | `services/drive/data/chunks_tmp` | 未完成上传，默认 24 小时有效 |
| 暂存与缓存 | `storage/jobs_tmp`、`storage/runtime` | 任务产物、命令及 SQLite 临时文件和缓存 |
| 模型来源与公开记录 | 个人 `.downloaded_models.json`、公共 `publication.json` | 下载哈希、发布者、来源路径与公开副本 |
| ConvertX | `services/toolbox/convertx/data/service` 与 `users/<storage_dir>/jobs/<id>` | 独立任务库、输入/输出及任务运行时，不迁移 Core 主库 |
| IT-Tools | `services/toolbox/it-tools/runtime` | Nginx PID/临时目录；用户工具内容不在服务端落盘 |
| 房间与下载记录 | Core 内存 | 进程重启后清空 |

数据库字段以两个入口文件的 `init_core_db` / `init_drive_db` 为准，避免在文档复制易失配的整份 SQL。

| 代码 | 职责 |
| --- | --- |
| `gateway/core/src/main.rs` | 启动、账号、管理、代理、监控 WS |
| `gateway/core/src/storage.rs` | 项目边界、运行时命令与 Drive 提交 |
| `gateway/core/src/features.rs` | 放映室、下载、工具箱、原生 Applio 状态 |
| `gateway/core/src/audio_preview.rs`、`document_tools.rs` | 波形生成、文档能力检查、暂存与统一提交 |
| `gateway/core/src/toolbox_proxy.rs`、`toolbox_conversion.rs` | 工具子路径鉴权代理、可信身份、转换结果保存到 Drive |
| `tools/document_convert.py`、`requirements-documents.txt` | DOCX/PDF/Markdown 基本结构转换与固定依赖 |
| `gateway/core/templates/*`、`tools/preview-emails.mjs` | 生产邮件模板与不发送邮件的截图预览 |
| `gateway/core/src/applio.rs`、`model_library.rs` | 独占容器调度、模型下载与公开 |
| `services/applio/bootstrap.py` | 个人工作区绑定、下载来源与解压边界 |
| `services/applio/upstream/tabs/plugins/installed/UVR`、`services/applio/uvr*` | 原生分离插件、独立 SDK 环境、默认模型固定清单 |
| `shared/i18n.rs`、`shared/i18n/messages.json` | Core/Drive 请求语言范围与双语消息契约 |
| `services/drive/src/main.rs` | 文件、上传、配额、分享与内部提交 |
| `gateway/web/src/App.tsx`、`components/*` | 门户、网盘及各功能界面 |
| `gateway/web/src/components/toolbox/*` | 音频、图片、第三方嵌入入口；旧文档/数据面板保留待替代验收 |
| `services/toolbox/{convertx,it-tools}/upstream`、各自 Dockerfile | 本地可编辑上游源码、适配与自建镜像 |
| `gateway/web/src/fonts.css`、`gateway/web/public/fonts` | 本地 Google Sans / Noto Sans SC 子集及许可 |
| `gateway/web/src/i18n`、各应用本地 i18n 模块 | 语言偏好同步、静态词条及状态重译 |

当前为开发阶段，数据库不设强制备份审批流程；不因开发重启自动删除用户数据。完整 Linux 容器、NVIDIA GPU、真实网站下载及 SMTP 投递结果以实机验证记录为准。
