# 架构与接口

本文描述当前源码的职责、数据与接口契约。构建部署见 [运维](OPERATIONS.md)，测试入口见 [测试](TESTING.md)，当前交接状态和未完成事项见 [交接](HANDOFF.md)。不以历史镜像、截图或一次验收结果代替源码契约。

## 运行结构

```mermaid
flowchart LR
    Browser[浏览器] --> Funnel[Tailscale Funnel HTTPS]
    Funnel --> Caddy[Caddy :21021]
    Caddy --> Core[Core :3000]
    Core --> Drive[Drive :3001]
    Core --> Applio[按需 Applio :7860]
    Core --> ConvertX[ConvertX :3000]
    Core --> IT[IT-Tools :8080]
    Core --> SMTP[SMTP]
    Core --> Docker[Docker socket]
    Drive --> Storage[项目 storage]
    Applio --> Personal[当前用户工作区]
    Applio -.只读.-> Public[公共模型池]
    ConvertX --> Jobs[独立转换工作区]
```

根 `docker-compose.yml` 维护 Caddy、Core、Drive、ConvertX 和 IT-Tools。Applio 由 Core 按当前占用者创建为独立容器，标签归属同一个 `open-service` Compose 项目；`core-managed` profile 只是受管声明，不能替代门户调度。所有应用的构建、测试和运行环境均由 Docker 提供。

| 组件 | 职责与源码 |
| --- | --- |
| Core | Rust/Axum 门户、认证、服务开关、监控、放映室、媒体下载、子应用代理；`gateway/core/src` |
| Drive | Rust/Axum 文件、分片、配额、分享与内部提交；`services/drive/src` |
| 门户 | React 19、TypeScript、Tailwind CSS 4；`gateway/web/src` |
| Applio | 本地适配的 3.7.1 源码、Gradio 6.20、RVC 与 UVR；`services/applio/upstream` |
| ConvertX | 本地适配的 0.20.0 源码，Bun/Elysia 和转换引擎；`services/toolbox/convertx/upstream` |
| IT-Tools | 本地适配的 Vue/Naive UI 静态应用；`services/toolbox/it-tools/upstream` |
| 共享消息 | Core/Drive 的 `shared/i18n.rs`、`shared/i18n/messages.json` |

Caddy 只反代 Core，并拒绝 `/internal/*`、`/api/drive/internal/*`。浏览器始终使用门户同源地址；Core 在代理前鉴权并生成内部身份头，不采用浏览器伪造的身份或语言头，也不把门户 Cookie/Bearer 转发给 worker。

只有 Caddy 发布宿主机端口，默认 `21021`。Core/Drive 通过内部 `core-drive` 网络通信，ConvertX/IT-Tools 通过内部 `core-tools` 网络通信；Applio 接入 `open-service-net`。只有 Core 挂 Docker socket，worker 不挂整块用户目录或宿主机全盘。Core 与 Drive 仍使用 `CorsLayer::permissive()`，不能将内部网络和具体路由鉴权描述为全站 CORS 白名单。

## 代码与数据边界

Core 的主要模块：

- `main.rs`：AppState、账号、服务、路由及 Drive/Gradio 代理。
- `storage.rs`：项目路径、受控命令环境、暂存及 Drive 单文件提交。
- `features.rs`：放映室和媒体/音频操作；配套 `watch_subtitles.rs`、`download_jobs.rs`、`download_modes.rs`、`media_proxy.rs`。
- `applio.rs`、`applio_import.rs`、`model_library.rs`：独占生命周期、文件导入与模型来源/公开规则。
- `toolbox_proxy.rs`、`toolbox_conversion.rs`：子应用代理及转换产物回存。
- `initial_password.rs`、`mail.rs`、`drive_activity.rs`、`monitor.rs`、`web_assets.rs`：首次改密、邮件、活动、监控与静态资源。
- `runtime_busy.rs`：供管理脚本读取的活动下载数和工坊启动状态，不返回账号或任务内容。

Drive 的 `main.rs` 提供分片、配额和分享，`import_directory.rs` 提交完整目录，`search_archive.rs` 提供递归搜索和流式 ZIP，`trash.rs` 管理回收站。Cargo workspace 当前仅包含 Core、Drive 两个二进制项目。Rust 工具链固定在 `rust-toolchain.toml`，依赖版本由各应用锁文件和镜像构建文件维护。

宿主机持久化目录如下；容器内相应挂载路径由 Compose 和 Core 创建逻辑决定。

| 项目路径 | 内容 |
| --- | --- |
| `gateway/data/core.db` | Core SQLite/WAL：账号、验证码、会话、服务开关及占用记录 |
| `services/drive/data/drive.db` | Drive SQLite/WAL：上传会话、分享记录；同目录 `chunks_tmp` 保存分片 |
| `storage/users/<storage_dir>` | 当前用户网盘；包含 `downloads` 与 `applio` |
| 个人根或公共根下 `.trash/<24位hex>` | 回收站元数据 `meta.json` 和原文件/目录 `payload`；公共回收站只对管理员开放 |
| `storage/users/<storage_dir>/applio` | `models`、`audios`、`outputs`、`datasets` 与 `.runtime` |
| `storage/public` | 公共网盘及 `applio_models`、`applio_pretrained`、`uvr5_models` 资源池 |
| `storage/jobs_tmp/<job_id>` | Core 处理和提交前的随机任务暂存 |
| `storage/backups/<UTC时间-随机值>` | 手动导出的两份独立 SQLite 快照和校验清单，不提交 Git |
| `services/toolbox/convertx/data` | `/workspace`：转换 SQLite、用户任务、输入、产物及运行时目录 |
| `services/toolbox/it-tools/runtime` | IT-Tools 容器的唯一可写 `/tmp` 挂载 |
| `target` | 忽略提交的隔离测试数据、报告与构建输出 |

业务文件、数据库辅助文件、命令 cwd、HOME/TMP/XDG 及缓存必须留在项目或相应用户工作区。系统可执行文件和只读代码由镜像提供。路径入口拒绝穿越、绝对路径、盘符/UNC/ADS、非法文件名及用户链接/reparse；Applio bootstrap 登记的受控代码/公共资源链接单独校验，不据此允许用户自建链接。

Core 的受管 FFmpeg/FFprobe 只接受固定本地协议/格式及独立 argv；下载 URL 经过 `media_proxy.rs` 的协议、目标地址和代理限制，不能将其当作任意本地读取或任意 shell 执行入口。ConvertX 同样使用固定命令表和参数，不提供自由 shell/FFmpeg 参数。

### 持久化范围

| 位置 | 当前保存的状态 | 重启语义 |
| --- | --- | --- |
| Core SQLite | `users`、`verification_codes`、`sessions`、`managed_services` | 保存账号、会话与服务设置；启动核对 Applio 实际运行状态 |
| Drive SQLite/分片 | `upload_sessions`、`share_links`、已写分片 | 支持有效上传会话续传及分享；过期会话由清理逻辑回收 |
| Core 内存 | 房间、邀请成员资格、聊天、下载任务/进度、最近活动、登录限流计数 | Core 重启丢失；已保存网盘文件保留 |
| ConvertX SQLite | `jobs`、`file_names` | 重启把遗留排队/运行任务标为中断，不自动继续转换 |
| 浏览器内存 | IT-Tools 内容与密钥、当前编辑输入、已访问 iframe | 工具页切换保留；退出、换账号或页面卸载清空 |

没有 `audit_logs`、房间/下载任务持久化表，也没有 `users.must_change_password` 列。修改这些状态的持久化方式需要同步接口与重启语义。

## 账号、会话与服务权限

邮箱是唯一账号；管理员由环境初始化，好友由管理员邀请。新好友初始密码固定 `123456`，Argon2 哈希入库；重复邀请返回 409，不重置原密码、配额或启用状态。默认好友配额 50 GB，可由管理员设置为 1–700 GB。

登录生成随机 32 字节 Token，`sessions` 只保存其 SHA-256。响应提供 Token，并设置有效期 7 天的 `os_session`：`Path=/; HttpOnly; SameSite=Lax`，`PUBLIC_BASE_URL` 为 HTTPS 时增加 `Secure`。接口同时接受 `Bearer`。鉴权每次联查当前用户角色、配额、启用状态与会话有效期。

| 接口 | 行为 |
| --- | --- |
| `POST /api/auth/login`、`POST /api/auth/logout`、`GET /api/auth/me` | 登录、注销、当前账号 |
| `POST /api/auth/initial-password` | 好友提交 `{new_password}`，只在当前密码仍为初始密码时接受；保留当前会话，撤销其它会话 |
| `POST /api/auth/send-code`、`POST /api/auth/reset-password` | 随机 6 位大写字母/数字邮箱码，10 分钟有效；重置事务消费验证码并撤销该账号会话/验证码 |
| `/api/admin/users*` | 管理员邀请、配额、启用状态及账号管理 |
| `GET /api/services`、`POST /api/services/:id/acquire`、`.../release` | 服务状态、占用与释放 |
| `POST /api/admin/services/:id/control` | 管理员控制服务 |
| `GET /api/monitor/snapshot`、`GET /api/monitor/ws` | 受鉴权的监控快照与 WebSocket |

登录及 `/auth/me` 根据当前密码是否仍匹配初始密码返回 `must_change_password`，门户显示不可跳过的改密弹窗。这是现有门户流程，并非全体业务 API 的独立首次改密中间件。初始改密要求新密码至少 6 字节且不同于 `123456`；邮箱验证码重置与首次改密的会话保留规则不同。

普通好友使用服务需该服务启用；管理员沿用 `require_service` 的停用绕过规则。管理员管理入口和监控展示分离，非容器服务不显示虚构资源读数。放映室的邀请/播放控制另行检查；管理员可以关闭房间，但不据此取得房主的播放控制资格。

邮件由 `gateway/core/templates` 与 `mail.rs` 生成主题、纯文本和 HTML；动态字段转义，链接只接受 HTTP(S)，登录地址来自 `PUBLIC_BASE_URL`。验证码发信失败会清理本次验证码并返回错误；邀请创建账号与邮件送达是不同结果。邮件采用客户端字体后备，不请求在线字体。

## 网盘与统一提交

所有网盘路由先经 Core 鉴权，再向 Drive 注入 `X-Auth-Email/Role/Storage-Dir/Quota-GB`。Drive 信任内部网络上的这些头；公开分享不注入个人身份。个人根目录由账号的 `storage_dir` 决定，公共区好友只读、管理员可写。

| Drive 路径（`/api/drive` 前缀） | 契约 |
| --- | --- |
| `GET /files?scope=&path=`、`POST /mkdir` | 当前目录列表与新建目录 |
| `GET /search?scope=&q=&kind=` | 当前区域全树文件名搜索和类型筛选，返回 `items/truncated/scanned_entries` |
| `GET /archive?scope=&paths=` | `paths` 是 URL 编码后的 JSON 路径数组；原生流式 ZIP 下载 |
| `POST /rename`、`POST /move`、`POST /copy` | 同级改名、同区域跨目录移动、复制到个人网盘 |
| `DELETE /item?scope=&path=` | 移入当前区域回收站，返回 `trash_id`；参数在 query，不在 JSON body |
| `GET/DELETE /trash?scope=` | 回收站列表/清空；列表包含保留期限、原路径、删除及到期时间 |
| `POST /trash/:id/restore`、`DELETE /trash/:id?scope=` | 提交 `{scope}` 恢复原位置/永久删除一项；恢复返回实际 `filename/rel_path` |
| `POST /upload/init` | 校验用户/目标/内容，预留配额和实际名称，返回已完成分片 |
| `PUT /upload/chunk/:upload_id/:chunk_index` | 按上传会话归属、索引与大小写入分片 |
| `POST /upload/complete/:upload_id` | 流式合并，核对大小和 SHA-256，提交最终文件 |
| `GET /download?scope=&path=&inline=1` | 流式下载/内联预览，支持单段 HTTP Range |
| `GET/POST /shares`、`DELETE /shares/:token` | 管理本人分享 |
| `POST /internal/commit`、`POST /internal/commit-directory` | Core 内部提交；Core/Caddy 不向门户开放 |

分片默认 8 MiB。浏览器分块计算完整 SHA-256；Drive 会话预留最终名称，续传不重新抢名。同名按 `file(1).ext`、`file(2).ext` 分配，不覆盖旧文件。配额计算包含有效上传预留；列表容量展示另用按账号隔离的 2 秒缓存，不用于放行配额。

移动提交 `{scope, paths, target_dir}`，先拒绝父子重叠、含糊别名、移入自身和活动上传源，再逐项处理，返回 `succeeded/failed/results`；不是整批事务。Linux 优先无覆盖 `renameat2`，Windows Docker bind 不支持相关 flags 时使用独占目标树回退，失败撤回新目标；若完整目标已发布但源清理失败，保留完整目标并明确返回冲突，不冒充成功。移动前撤销相关分享，失败也不会恢复已撤销链接。

分享仅针对单文件，入口 `/s/<token>`，匿名 API 为 `/api/public/share/:token/{info,download}`，有效期最多 7 天。分享保存内容 SHA-256 与文件版本，删除、改名、移动或同路径替换后旧链接失效；旧库 `file_version` 为空时先核对内容再绑定版本。Drive 启动仅为兼容旧库补可空的版本列。

Core 媒体处理与 ConvertX 保存先写 `storage/jobs_tmp`，由 Drive 统一检查配额和命名。网盘活动只在已鉴权代理成功响应后记录；目录/搜索/回收站轮询、失败和匿名分享不计为好友操作，“开始下载”不代表完整传输成功。文本预览的实际读取硬上限为 256 KiB；PDF、音视频和图片走各自预览组件。

搜索只遍历当前 `personal` 或 `public` 区域，不跨账号、不读取文件正文。按名称大小写不敏感匹配，可筛选音频、视频、图片、模型、文档或文件夹。最多返回 200 项，遍历 10000 个条目、32 层；到达上限或无法完整读取时标记 `truncated`，门户提示缩小范围。隐藏目录、`.assembling`、链接及特殊文件不进入结果。

ZIP 一次接受 1–100 个文件/目录，保留区域根相对层级和空目录，以 STORE 模式流式输出，并使用 Zip64。响应前检查重复/父子包含、链接和路径边界，最多遍历 10000 项、32 层；隐藏内容和 `.assembling` 不打包。每次只打开当前文件，缓冲固定，不把完整 ZIP 写入磁盘或读入内存。慢下载不长期持有修改锁；中途修改源文件会使流失败，客户端断开会停止生成，不能据此视为完整下载。

回收站在文件系统持久化，不增加数据库表。先独占写入元数据，再以无覆盖移动保存原内容；进程重启后仍可恢复。个人回收站及元数据计入配额，清空或过期清理后才释放。保留 7 天，列表访问和每 30 分钟后台检查执行到期清理。恢复安全重建原父目录，同名自动编号，不恢复旧分享；活动上传涉及的路径不能移入回收站。普通文件/上传/媒体/Applio 导入入口保留 `.trash` 名称，不能直接访问其内部内容；公共回收站仅管理员可管理。

电脑导入生成的个人临时目录 `.applio-imports/<标准UUID>` 是清理例外：仅这个完整目录沿用直接清理，取消其中本人的未完成上传并清理分片，返回 `{ok:true}`，不送入回收站。父目录、目录内单文件、其他隐藏路径、公共区或恰好同名的普通文件不使用此例外；已导入的正式副本保留。清理不提供任意文件的永久删除参数。

## 受邀放映室

房间、授权成员、连接、播放快照与聊天存于 Core 内存。房间号仅用于定位；首次加入必须持有房主链接中的邀请 Token，已经授权的成员可用房间号再入。链接为 `/watch/<code>#invite=<token>`，只规范化房间号大小写，不能改写 Token；仅房主取得邀请链接。

| 接口 | 行为 |
| --- | --- |
| `GET/POST /api/watch/rooms` | 成员可见列表/创建房间 |
| `GET/DELETE /api/watch/rooms/:code` | 成员详情/房主或管理员关闭房间 |
| `POST .../:code/join`、`POST .../:code/video` | 邀请兑换资格/切换片源 |
| `GET .../:code/stream`、`GET /api/watch/ws/:code` | 受成员检查的视频流和同步连接 |
| `PATCH .../:code/settings` | 房主设置 `{host_only}` |
| `GET/PUT .../:code/subtitles` | 同目录字幕候选/提交 `{media_revision,path}`，`null` 关闭字幕 |
| `GET .../:code/subtitle?revision=&subtitle_revision=` | 当前字幕 WebVTT；旧媒体或字幕版本返回 409 |

新房间默认共同控制。仅房主模式限制成员的播放、暂停、跳转、倍速、换片与字幕选择；聊天、音量、全屏仍可用。房间详情、片源/字幕、WebSocket 与流媒体均验证账号和成员资格；Drive 片源及字幕按片源实际所有者访问，不按观看者拼路径。

前端短暂断线保留视频节点与本地进度，以指数退避和抖动重连，最大约 30 秒；新连接快照重新对齐，离线操作不补发。离房、换账号、401/403/404 终止旧连接，迟到响应和旧媒体版本不能覆盖新房间。不能跨 Core 重启恢复房间。

字幕只支持 Drive 视频同目录 UTF-8（可带 BOM）的 SRT/VTT，最大 2 MiB，SRT 在 Core 转 WebVTT。切片或关闭字幕清除旧轨道，不自动选择、不取外部字幕、不读取 MKV 内嵌字幕；视频解码能力仍取决于浏览器，字幕功能不提供视频转码。

## 媒体下载与音频处理

`GET/POST /api/downloader/tasks` 列表/建任务，`DELETE /api/downloader/tasks/:id` 请求取消；普通好友只见自己任务，管理员可管理全部任务。每人最多 4 个活动任务、全局队列最多 32 个、实际并发 2。

默认 `audio_original` 选择最佳可用音轨，FFmpeg `-c:a copy` 保留音频编码和码率，按编码选容器（如 AAC/ALAC→M4A、Opus→Opus、MP3→MP3）；容器和元数据可能变化，不承诺整个文件逐字节相同。显式 MP3 才使用 128/192/256/320 kbps。模式白名单为 `audio_original`、`wav_applio`、`flac`、`mp4_best` 与四档 `mp3_*k`。WAV 进入 `applio/audios`，其余进入 `downloads`；格式卡不展示内部目录标签。

yt-dlp 负责网页解析并读取受控进度行，失败时按代码支持的条件尝试模块或直链回退；FFprobe 检查真实媒体，FFmpeg 做封装/转码，再提交 Drive。Node 是 yt-dlp 的 JS 运行时，不是常驻应用服务。

任务 `status` 为 `queued/running/cancelling/cancelled/completed/error`，`phase` 区分解析、下载、转换及保存。响应包含下载字节、可选总量/百分比/速度/ETA、可取消状态和稳定消息代码。未知总量不伪造百分比，字节下载完仍需转换/保存；只有 Drive 提交后才完成。保存阶段不可取消，返回 409；取消中/已取消重复请求返回当前状态。运行子命令具有独立进程组，取消需结束并回收自己的子进程与任务暂存，不能将清理失败报告为已成功取消。

门户的 `useDownloadTasks` 在登录并完成首次改密后统一轮询，下载页和全局任务面板共享请求；换页面不重建轮询，换账号会中止旧请求。普通好友停用下载服务后不再轮询，管理员仍可管理任务。全局面板只展示本人下载和本页会话的上传，提供上传暂停/继续、下载取消及完成后的目录/放映室/UVR 入口，路径采用 Drive 实际返回值。Applio 电脑导入的中间上传只显示进行中的进度，不提供已清理临时文件的快捷入口。上传队列和“已清除”偏好只在浏览器内存中，Core 下载历史仍不能跨重启保存。

`POST /api/toolbox/media` 提供受控 FFmpeg 音频处理，`GET /api/toolbox/audio/preview` 生成真实波形峰值。门户支持波形选区、双轨预听和 −16 LUFS 响度处理；导出创建新文件并展示 Drive 实际返回的名称。工具箱及 Applio 音频初始为空，刷新候选不自动选第一项。

## 工具箱子应用

门户顺序为格式转换、音频编辑、图片处理、数据工具。ConvertX 和 IT-Tools 分别嵌入 `/toolbox/convert/` 与 `/toolbox/data/`，由 Core 的 `toolbox_proxy.rs` 统一鉴权；`/api/toolbox/apps` 提供可用性。访问过的面板切换时保留 iframe 和输入，离开门户/换号卸载，局部失败提供手动重试。嵌入页按剩余高度伸缩，仅 iframe 内滚动；音频/图片使用单一面板滚动区域。

ConvertX 接收 Core 注入的用户 ID 和安全 `storage_dir`，没有独立账号或 job Cookie。每个任务显式 ID，同时检查用户 ID、目录、文件归属；命令、输入、输出和 SQLite 均留在唯一 `/workspace` 挂载。运行进程降权为 UID/GID 1000，根文件系统只读。取消终止自身命令组；命令上限 15 分钟，不以 exit 0 代替非空有效产物检查。任务全局并发 2，单任务文件依次处理；单文件 512 MiB、每任务最多 100 个文件，目录不会自动过期。

开放方向为 DOC/DOCX→PDF、DOCX→Markdown、Markdown→DOCX/PDF、PDF→Markdown，JPEG/PNG/WebP 互转/压缩、MP4 压缩及 WAV/MP3/FLAC/M4A 互转。五个引擎为 LibreOffice、Pandoc、MarkItDown、ImageMagick、FFmpeg；扫描 OCR、PDF→Word 和归档转换未开放。Markdown 文档输出不读取本地/远程图片；DOCX 校验 ZIP 和外部引用，图片只处理首帧。LibreOffice 使用同安装的 `soffice.bin` 与挂载内短 IPC 目录，profile 首次退出码 81 仅重试一次。

结果页向 `POST /api/toolbox/convert/save` 提交 `{job_id,file_id}`。Core 经内部元数据/下载端点核验归属、流式拉取，再走 Drive 提交；worker 不挂整块网盘，转换/下载与“保存到网盘”是独立动作。保存同时要求 toolbox 与 drive 可用。

IT-Tools 编译入口仅导入 19 个工具目录，覆盖 JSON/CSV/YAML/TOML、编码、时间戳、哈希、UUID/密码及 JWT 等；配置只能在编译集合内筛选。复用 Vue i18n/Naive UI，以非 root Nginx 静态容器运行，只读根、唯一可写 runtime 挂载；配置和 HTML `no-cache`，哈希资源/字体长期缓存。输入与密钥只在组件内存，不进入 URL、history 或浏览器持久存储；收藏等无内容偏好可保留。PWA、Service Worker 和统计关闭。

门户图片工具在 Canvas 内转换/等比缩小并做前后对比，不上传原图；JPEG 白底、导出移除 EXIF、动图只处理首帧。限制为 50 MiB、6400 万像素。原有自写文档/数据页面与旧 Core 文档转换接口已经移除，不与两个子应用并存。

工具页顶栏的返回链接在当前 iframe 内导航到目录并重置列表筛选，首页标题也可键盘访问。独立关于页面、入口与专用资源已删除，旧 `/toolbox/data/about` 由 Vue Router 重定向到首页；不改变工具算法和输入隐私规则。

## Applio 独占工作区与导入

`GET /api/applio/workspace` 返回所有者、运行实例、原生入口与模型列表；`POST /api/applio/runtime` 控制申请/释放。进入页面先展示模型库和离线导入，仅显式点击启动才申请工坊，待处理 UVR 音频也等待该操作。模型链接下载仍需本人运行容器。状态按容器 ID 与启动时间识别，暂时健康异常保留 iframe；新窗口入口仍为门户 `/applio`，以保留文件桥接。

Core 创建的五个挂载固定为当前用户 `applio`→`/workspace`、其 `models`→`/app/logs`、公共池→`/public:ro`、启动脚本与 bootstrap 只读挂载。切换用户重建运行时，不更改文件归属。镜像准备不长期持有生命周期锁；停止/新申请使旧请求失效，构建完成后重验账号和占用。原生 HTTP/SSE/WS 代理先核对所有者；请求读租约保护到上游响应头，SSE 响应体不持有启停锁。模型下载绑定已检查的容器 ID，旧请求不能借同名容器写入新工作区。

闲置回收默认 30 分钟，依据服务活动时间；回收前检查实际训练/推理标记，状态无法确认时保留运行工坊。停止只释放容器，不删除个人文件。bootstrap 将代码目录别名、Gradio 临时目录和 Hugging Face/Torch/CUDA 等缓存绑定到 `.runtime`，运行时插件安装关闭，实时变声和 TensorBoard 页面不建立。Gradio 结果白名单只含业务目录，不暴露整个 `.runtime/home`。

`POST /api/applio/import` 接收 `{kind,path}`，path 是本人网盘相对路径；kind 为 `voice-model/index/audio/dataset/batch-input`，后两者必须是目录。无需启动 GPU 容器即可准备导入，须同时具备 Applio 和 Drive 使用权限。

| 原生目标 | 输入及落点 |
| --- | --- |
| 声音模型 | PTH/ONNX→`applio/models`，拒绝 G_/D_ 训练检查点 |
| 索引 | INDEX→`applio/models` |
| 单个音频 | 音频→`applio/audios` |
| 融合 A / B | 两个独立 PTH 目标→`applio/models` |
| 批处理目录 | 音频目录→`applio/audios` |
| 训练数据集 | 音频目录→`applio/datasets` |

电脑导入复用现有分片上传，先写本人 `.applio-imports/<请求ID>`，经相同导入流程后清理本次临时副本。Core 用不跟随链接的目录描述符把源快照到 `jobs_tmp`，整树预检音频扩展名与 FFprobe 真实音轨，拒绝混入文档、伪音频、真实视频和链接；内嵌封面允许。最多 4096 个条目、32 层，至少一个音频；校验完整后才由 Drive 在个人锁及配额检查下发布，已有正确落点可校验后直接使用。

返回 `ok/kind/rel_path/path/is_dir/file_count/size`；`rel_path` 是包含重名编号的实际网盘路径，`path` 是 `/workspace/...`。支持 WAV、MP3、FLAC、Ogg、Opus、M4A、MP4、AAC、ALAC、WMA、AIFF、WebM、AC3 音频容器。目录保留层级；批处理递归输出避开原输入并编号避重，训练按顶层数字目录保留 speaker ID，其余归默认 speaker。

原生控件仍是 Gradio Dropdown/Textbox 等，只修实体边线、外层圆角裁切和空库提示。固定七目标通过 `open-service:pick-file` / `file-picked` / `file-selected` 交接；两端校验同源、真实父子窗口、请求 ID 和目标，原生确认对应字段回填后才关闭。取消/账号/运行实例变化使旧请求失效，失败可重新选择；选文件不会启动训练或推理。

### 模型与 UVR

模型下载复用原版下载器；`applio/.downloaded_models.json` 记录来源并绑定内容 SHA-256。`POST /api/applio/models/{download,publish,unpublish}` 维护模型；只有来源记录与当前内容一致的个人下载模型可由本人公开。训练、上传、来源未知或已改动模型仍私有；公开副本在 `storage/public/applio_models/<storage_dir>/<model_id>`，发布者可撤回。公共与个人同名条目用 `scope:rel_path` 区分。解压在写入前检查成员路径和链接。

公共基础资源池 `applio_pretrained` 以固定 revision、大小和 SHA-256 校验，供工作区只读复用。UVR 插件随本地源码镜像提供，默认模型为清单固定的 anvuew BS-RoFormer ft1；权重、配置和来源在 `uvr5_models`。`audio-separator` 在独立 `.venv-uvr` 中执行，共享只读 RVC Torch/CUDA，不覆盖 RVC 包清单。输出进入个人 `audios/uvr_vocals` 与 `audios/uvr_instrumentals`。门户音频送入 UVR 使用同源、请求 ID 和原生确认桥，不自动开始分离。

## 语言、控件与静态资源

对外语言只有 `zh-CN`、`en`。浏览器按有效的保存偏好、`os_locale` Cookie、浏览器语言、中文顺序选择；localStorage 键为 `open-service:locale`，同文档用 `CustomEvent('open-service:locale')`、同源跨文档用 `storage` 同步。语言跨账号保留，文件、密钥和编辑输入仍按退出/换号逻辑清空；语言不作为任务、iframe 或组件的重建 key。

Core 请求语言只取有效 Cookie、`Accept-Language` 和中文回退，覆盖客户端伪造的 `x-open-service-locale` 后向 worker 注入。Core/Drive 使用请求 task-local，后台保存稳定代码/参数；API 保留 HTTP 状态与原业务字段，错误增加 `code/params`，通知使用对应 `*_code/*_params`，技术细节放 `detail`。用户内容、路径、ID、邮箱、原始引擎日志不翻译。

门户复用 i18next 和共享后端消息目录重译已有结果。Applio 使用原生 Gradio I18nData 与按 session 隔离的后台消息；固定 6.20 前端资源经过版本/哈希精确补丁，未知资源拒绝构建。ConvertX 复用服务器/浏览器词条和显式 `data-i18n*` 更新，不替换输入 DOM；IT-Tools 的外部 `zh-CN` 映射内部 `zh`，语言异步加载按代次生效，Naive UI 同步 locale。

门户共享 `Select` 自绘 listbox，通过 Portal 避免滚动容器裁切，提供键盘、焦点和窄屏定位；隐藏原生 select 只兼容表单。功能页及工具箱子页按需加载，局部加载失败提供恢复入口；服务管理仅管理员可见，监控使用紧凑状态行。

Google Sans、Google Sans Code、Noto Sans SC 字体子集由项目内资源提供。Vite 预生成 Brotli/Gzip；`web_assets.rs` 对静态路由协商压缩，HTML/SPA `no-cache`、哈希 assets/WOFF2 一年 immutable，Range 保留原始字节；API、Drive 和 Gradio 不进入该静态改写。Docker 观测使用 2 秒共享缓存并合并并发请求，管理操作使缓存失效；用户权限、服务开关和占用仍实时读取。
