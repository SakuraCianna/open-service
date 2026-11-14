# ConvertX 门户适配

基于本目录 `upstream/` 的完整 ConvertX v0.20.0 源码，自行构建，不拉取成品应用镜像。保留上游 Elysia、服务端页面、上传/格式搜索/结果/历史及五个转换器；许可见 `upstream/LICENSE`，上游为 [C4illin/ConvertX](https://github.com/C4illin/ConvertX)。

## 构建与运行

从项目根目录使用 PowerShell 和 Docker：

```powershell
docker build --target release -f services/toolbox/convertx/Dockerfile -t open-service-convertx:0.20.0 .
```

Compose 服务由项目顶层维护。worker 只在专用内部网络监听 3000，不发布宿主端口；只有 Core 可以注入身份。默认 `WEBROOT=/toolbox/convert`，`WORKSPACE_ROOT=/workspace`。唯一 bind 为本目录 `data/` → `/workspace`。

入口脚本只为挂载根及已有 service 目录设置 UID 1000，随后立即降权；Bun 和转换子进程以 UID/GID 1000 运行。兼容只读容器根，初始化仅需 CHOWN/SETUID/SETGID 三项能力，应用降权后无有效 capability。健康检查 `GET /toolbox/convert/healthcheck` 不要求身份，其余页面/API/静态资源要求以下可信头：

- `x-open-service-user-id`：正十进制 Core 用户 ID。
- `x-open-service-storage-dir`：Core 已验证的单级用户目录名，保留 `admin_qq.com` 等点号；身份与工作区共用校验，仍拒绝单独的 `.`、`..`、路径分隔符、冒号及控制字符。

没有独立账号、密码、JWT、匿名或注册入口。新库 `/workspace/service/convertx.sqlite` 直接记录 Core 用户 ID；不读取或迁移主库。SQLite/WAL/SHM、服务 HOME/TMP/XDG 均在 `/workspace/service`。

每个任务位于 `/workspace/users/<storage_dir>/jobs/<id>/{input,output,runtime}`。请求显式携带任务 ID，任务归属同时校验 user_id 和 storage_dir，不使用 job Cookie。上传内部 UUID 文件名防止重名覆盖，单文件最大 512 MiB、每任务最多 100 个文件。转换过程中不允许增删输入；每用户的两标签页互不借用任务。

部署须保持只读根文件系统。LibreOffice 使用同安装内的 `soffice.bin` 和官方 `-env:OSL_SOCKET_PATH`，把 IPC socket 放到挂载内的短目录 `/workspace/.ipc/<全局任务ID>`；该目录的 owner 文件绑定原任务 root，拒绝链接、越界和归属不符。HOME/TMP/XDG、文档和每任务 LO profile 均保持原布局。直接二进制首次初始化 profile 时只允许一次官方正常重启码 81，其他失败不重试。这样避开启动器硬编码 `/tmp` 的限制，也避免长用户名超过 Unix socket 路径上限。实现依据为 LibreOffice 7.4 的 [启动器](https://github.com/LibreOffice/core/blob/libreoffice-7-4/desktop/unx/source/start.c)、[管道实现](https://github.com/LibreOffice/core/blob/libreoffice-7-4/sal/osl/unx/pipe.cxx)及[退出码](https://github.com/LibreOffice/core/blob/libreoffice-7-4/include/desktop/exithelper.h)。

## 已开放格式

| 方向 | 引擎 |
| --- | --- |
| DOC/DOCX → PDF | LibreOffice Writer |
| DOCX → Markdown；Markdown → DOCX/PDF | Pandoc；Markdown 输出文档时经净化 HTML 与 LibreOffice |
| PDF → Markdown | MarkItDown 0.1.9 |
| JPEG/PNG/WebP 互转和原格式压缩 | ImageMagick |
| MP4 → MP4 压缩 | FFmpeg |
| WAV/MP3/FLAC/M4A 互转 | FFmpeg |

压缩选项按任务保存并以固定 argv 传入：体积优先、均衡、画质优先；原始尺寸/1080p/720p/480p；图像质量 1–100。不会写进程全局 FFmpeg 环境变量。文档转换不展示无关压缩选项。

任务共用全局上限 2，每任务文件顺序执行。状态包括排队、转换中、完成、部分完成、失败、取消和中断。只有输出为任务目录内的非空普通文件才成功；服务重启会把遗留运行中任务标为中断。

统一命令包装器固定可执行文件、argv、cwd、HOME/TMP/XDG；不启用 shell，不使用全局 chdir，不继承凭据或自由 FFmpeg 参数。取消仅终止该命令进程组，先 SIGTERM、2 秒后 SIGKILL；每条命令最多 15 分钟。输入/输出检查全部祖先并拒绝链接、越界和覆盖。DOCX 在引擎读入前检查 ZIP 成员与引用；ImageMagick 禁用所有 delegate，仅允许三种图片 coder；FFmpeg 固定 demuxer，禁外部数据引用。

限制：PDF→Markdown 只提取已有文本，没有 OCR。Markdown→DOCX/PDF 移除引用图片，不读取本地或远程资源；GFM 管道表格保留为实际表格。图片只处理第一帧，最大 8192×8192。DOCX 最多 4096 个 ZIP 成员，总展开 128 MiB，单成员 32 MiB，XML 8 MiB；宏、OLE 和外部资源拒绝。PDF→Word、冷门格式及归档转换未开放。任务目录当前不自动过期，以免静默删除用户文件。

## Core 文件契约

两个内部只读端点均使用上述身份头，并验证用户、任务、文件归属和有效产物：

```text
GET /toolbox/convert/api/jobs/<job_id>/files/<file_id>
→ { "job_id": 1, "file_id": 2, "filename": "中文文档.pdf", "size": 1234, "content_type": "application/pdf" }

GET /toolbox/convert/api/jobs/<job_id>/files/<file_id>/download
→ 流式文件，Content-Length 为真实大小，UTF-8 Content-Disposition
```

客户端不能传绝对路径；元数据不返回内部路径。文件不属于当前身份或没有成功产物时返回 404。结果页“保存到网盘”同源调用 `POST /api/toolbox/convert/save`，JSON 为 `{job_id, file_id}`。Core 负责源站校验、会话、拉取、配额、重名规则与 Drive 提交，worker 不挂整块网盘。

## 验证

2026-11-13：基线合并测试 42 项通过、0 失败，浏览器 11 项检查通过；后续 IPC 修复另通过非 root/只读根实际转换及真实 Core→Drive 文档联合。详细证据、真实限制与保留清单见 [VALIDATION.md](VALIDATION.md)。

专用测试配置覆盖上游独立账号模式的 preload；不运行已不适用的账号测试来冒充门户验收。

```powershell
docker build --target test -f services/toolbox/convertx/Dockerfile -t open-service-convertx-test:0.20.0 .
New-Item -ItemType Directory -Force target/convertx-tests/recheck | Out-Null
docker run --rm --network none --mount "type=bind,source=$($PWD.Path)\target\convertx-tests\recheck,target=/workspace" open-service-convertx-test:0.20.0
```

构建 release 会真实执行 Tailwind CSS 构建和 TypeScript 检查。专用集成覆盖首批方向的真实中文文档/图片/音视频、HTTP 上传/转换/下载、归属、多标签、同名、上传竞态、失败/部分成功、并发与取消。安全回归另覆盖环境隔离和进程组终止。全部工具链在 Docker。

浏览器脚本为 `tests/browser-smoke.mjs`，使用项目 `open-service-tools:local` 内 Chromium，测试私有网络中的真实 worker，由专用测试代理注入合成用户身份；此脚本的保存按钮只验证请求契约。另有真实 Core→Drive 文档定向联合通过，详情见 `VALIDATION.md`。截图与报告保留在 `target/convertx-browser`；接口日志和合成产物保留在 `target/convertx-tests`，不删除既有用户文件或镜像。

构建使用固定 Bun 1.4.4 与 Debian bookworm 镜像 digest、本地 COPY、锁文件安装；APT 使用中科大 HTTP 镜像并保留 Debian GPG 验证（基础镜像尚未安装 CA），PyPI 使用中科大 HTTPS，npm 使用国内镜像。未修改 Docker 全局镜像配置。

## 统一中英文

Core 注入经过验证的 `x-open-service-locale`（`zh-CN` / `en`），服务器 JSX 和客户端脚本共用 `public/i18n.js` 词条。浏览器使用门户的 `open-service:locale`、`os_locale` 和语言事件；只更新明确标记的文案与属性，不重建上传页、任务或文件输入。独立窗口显示语言按钮，嵌入时跟随门户。

Core 保存错误从 `shared/i18n/messages.json` 选取并作为纯 JSON 内嵌页面，不重复维护配额等错误翻译，也不额外请求翻译接口。JSON 中 `<` 转义为 `\u003c`，消息以 `textContent` 更新；文件名、文件内容和引擎原始详情不参加翻译。请求级语言不使用进程全局状态。结果轮询保留每个文件的“保存中 / 已保存”；重试会清除旧错误，网络或 JSON 异常显示保存失败。

2026-11-14：Docker 只读根、项目内工作区和临时目录下，51 项回归、733 次断言通过，覆盖真实文档/图片/音视频转换及目录、链接、子进程组边界。最终词条与 Core 消息接线另通过 4 项定向检查、444 次断言；release 实际执行 TypeScript 和 CSS 构建。日志分别为 `target/convertx-i18n/full-regression.log`、`catalog-final.log`、`release-final-feedback.log`。

与 IT-Tools 的真实 Chromium 共通过 8 组检查：已上传文件/格式/job ID 保留、实际 FFmpeg 转换中双语切换、保存状态与配额错误重译、失败重试和手机布局；脚本错误与外网请求均为 0。报告为 `target/toolbox-i18n-20261114/reports/report.json`。此浏览器脚本中的保存服务是响应契约模拟，实际 Core→Drive 的保存验收单独记录，不混为同一检查。测试容器和网络已清理，数据及报告留给用户按需清理。
