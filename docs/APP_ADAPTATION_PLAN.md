# Applio、ConvertX、IT-Tools 适配方案

日期：2026-11-13。状态：三应用核心适配、独立验证、真实 Core/Drive/门户联合验收、生产镜像更新及公网入口检查已完成；Applio 已由生产 Core 创建并使用同一项目标签归组。最终 IT-Tools 完整类型复核因资源 OOM 未完成，作为已知限制如实保留。

目标：从门户登录一次即可使用三个应用；保留现成工具的功能，补齐入口、身份、文件、运行环境和界面适配。先修通 Applio，再接 ConvertX，最后接 IT-Tools，每项均以实际门户流程验收。

## 1. 实施状态与最初故障

| 应用 | 已完成 | 已知限制或本期边界 |
| --- | --- | --- |
| Applio 3.7.1 | 两处启动/入口故障已修；真实 Core 创建子容器、HTTP/SSE GPU 训练与推理、下载/Range、模型公开撤回、批量取消、门户桌面/手机及 Python 48 项通过；生产新实例已同组，按真实公网地址的只读代理最终 24 项通过 | 实时麦克风、TensorBoard、未核验插件不在本期 |
| ConvertX v0.20.0 | 本地源码与自建镜像、可信身份/任务工作区、五引擎、主题；42 项基线测试/11 项 Chromium；点号目录及 LibreOffice 只读根/长路径 IPC 回归；真实 Core→worker→Drive 非文档 221、文档 133 项 HTTP 和门户保存均通过；正式运行和鉴权已核 | 冷门格式、OCR、PDF→Word 不在本期 |
| IT-Tools 扩展版 | 19 工具编译池、配置恢复、输入隔离、本地字体；基线 83 单测、lint/完整类型检查、11 Chromium；最终 JSON 布局 SFC/生产构建、定向 UI 4 组、真实 Core HTTP 20 项/手机 3 组，以及门户换号/输入清空均通过，运行镜像已更新 | 最后完整 vue-tsc 因 2 GiB heap/约 2.5 GiB 容器资源 OOM exit 134 未完成，无类型诊断；保留该限制，不宣称本轮完整检查通过 |

以下是制定方案时确认的故障，现已修复并有真实生产创建及门户验证：

1. 当时前端 iframe 请求 `/applio/gradio/`，Core 只注册 `/applio/gradio` 和 `/applio/gradio/*path`；生产只读检查中，带尾斜杠根路径返回 **404 + 门户 HTML**，不带尾斜杠和 `/config` 则进入鉴权。通配符不会匹配空子路径。
2. 当时 Core inspect 到 storage 宿主来源为 `F:\open-service\storage`，原样返回后却用 `/` 拆分项目目录，导致“无法确定宿主机项目目录”。后续已修正 Windows / Docker Desktop 路径转换，并验证 daemon 成功创建挂载。

当时门户有效路径 `/applio` 直达/刷新也返回 404 + 门户 HTML。现已修正 SPA 路由状态码，未知 API 和缺失 JS/CSS 仍真实返回 404；尾斜杠原生根路由显式注册，无尾斜杠鉴权后 307 并保留 query。故障时门户 JS 分包本来返回 200，并非统一归为旧缓存。

初次排查仅 Caddy、Core、Drive 运行，Applio 无容器、数据库无占用；用户看到“无法确定宿主机项目目录”。现在 Windows 宿主挂载路径已规范化，真实 Core 创建成功，5 个限定挂载和零宿主端口发布均已检查。实施与证据详见 [HANDOFF.md](HANDOFF.md)。

代码证据：`gateway/web/src/components/ApplioView.tsx`、`gateway/core/src/main.rs`、`applio.rs`、`features.rs`、`web_assets.rs`。

## 2. 部署和入口

```mermaid
flowchart LR
    Browser[好友浏览器] --> Entry[Tailscale / Caddy]
    Entry --> Core[Core 登录与权限]
    Core --> Drive[Drive 文件与配额]
    Core --> Applio[按需 Applio GPU 容器]
    Core --> ConvertX[ConvertX 转换容器]
    Core --> IT[IT-Tools 静态容器]
    ConvertX --> Jobs[项目内用户任务目录]
    Applio --> Workspace[当前用户 Applio 工作区]
```

- Caddy 继续只转发 Core。应用子路径的页面、资源、上传、结果和流式请求均经 Core；不单独暴露子服务端口。
- Applio 保持一人独占、按需启动。ConvertX 为一个共享 CPU 转换服务，按用户和任务隔离，初始全局并发 2。IT-Tools 为一个轻量静态服务。
- 确定子路径：Applio `/applio/gradio/`，ConvertX `/toolbox/convert/`，IT-Tools `/toolbox/data/`。ConvertX 使用 `WEBROOT`，IT-Tools 的 `BASE_URL` 和端口在镜像构建时渲染为只读配置，不能仅靠运行时环境改前缀。显式处理带/不带尾斜杠入口。
- ConvertX 保留上游前缀转发；IT-Tools 保留完整前缀交其 Nginx；Applio 继续在 Core 去掉入口前缀，并使用 Gradio root_path。每个应用固定一种方式，逐项验证重定向与资源地址。
- 所有应用镜像 COPY 项目内源码，自行构建；保留上游许可和锁文件，不在构建时获取另一份应用源码覆盖修改。
- 工具链全部在 Docker 内。保留各源码要求的构建版本：门户 Node 26，IT-Tools 自身 Node 24 / pnpm 12.6.0，ConvertX 使用其锁定 Bun 版本；不为统一数字顺手升级依赖。
- Tailscale、公网入口、实际 `.env` 和密钥不在本方案修改范围。没有主库迁移的必要；ConvertX 自有任务库在其项目数据目录初始化，不碰现有账号库。

## 3. 用户看到的界面

侧栏点击 Applio 直接进入原生应用，保留薄工具栏：状态、释放、新窗口和模型共享。原生训练、推理页面继续使用，不重做一套轻量工作台。

工具箱调整为以下用途入口，用户不必判断该选哪个技术组件：

| 入口 | 提供内容 |
| --- | --- |
| 格式转换 | ConvertX 的文档、图片、音频、视频转换及压缩 |
| 音频编辑 | 保留已有波形裁剪、混音、试听 |
| 图片处理 | 保留已有本地压缩、尺寸调整、前后对比 |
| 数据工具 | IT-Tools 的 JSON、JWT、编码、时间戳与校验 |

ConvertX 和 IT-Tools 采用嵌入布局，去掉重复的站点侧栏、登录和冗余顶栏，保留各自有用的搜索、格式选择、结果及任务历史。统一使用项目本地 Google Sans / Google Sans Code / Noto Sans SC、蓝白配色和简短中文提示。上游许可与出处保留在关于/许可入口。

点击启动后显示真实阶段：准备镜像、启动容器、下载必要资源、等待界面、可用或失败。失败显示原因和重试；有实际下载字节时展示下载量，不编造百分比。配置或分包超时提供手动重试，不自动刷新丢输入。

## 4. Applio 适配范围

第一版必须完成：原版模型下载、私有/公开模型选择、批量推理、训练、索引生成、进度与结果获取。

- 修复入口尾斜杠和宿主挂载路径两个阻断问题。保留当前用户 workspace/models、只读公共池和受控启动文件挂载，不挂 Docker socket 或其他用户目录；移除不必要的宿主机 7860 发布。
- 就绪判断包含容器真实状态及 Gradio 页面/配置；容器不存在、退出和 Core 重启后，状态能恢复并显示真实错误。状态读取不反复触发启动或长期持有生命周期锁。
- 核对 Gradio 6.20 的实际 `sse_v3` 队列路径，验证流式进度、取消、断线、文件上传、结果下载与 Range；WS 有实际使用时再验。HTTP 转发头、状态码、Location、压缩和 Range 必须成对检查，不只看根页 200。
- 模型继续默认私有；下载来源与哈希一致时可由本人公开/撤回。训练、上传及未知来源保持私有。公开模型只读，不通过共享全部好友目录实现。
- 所有用户可输入的文件路径、输出路径、数据集和解压入口都核对项目边界；已有 bootstrap 的固定映射保留受控目标检查。插件原生安装包含自由解压与运行时 pip，第一版不向好友开放该入口；需要的插件通过管理员维护源码并随 Docker 镜像构建。
- 实时麦克风变声和 TensorBoard 不混入本期必达项。上游实时 JS 含 `/api/ws-audio` 等绝对根路径，且对应 client 挂载未启用；未适配的入口应隐藏或明确显示未启用，不能把训练/推理验收算成实时功能已可用。

## 5. ConvertX 适配范围

### 登录与任务

Core 删除外来身份头，在内部代理请求中注入已验证的 Core 用户 ID 和 storage_dir。ConvertX 只在专用内部网络提供服务，使用统一的身份读取函数，覆盖中间件以及直接读取 JWT 的 root/convert/user 等页面；门户模式关闭独立注册、登录、密码找回和匿名模式。

复用现有任务的用户归属查询。ConvertX 新任务库的门户模式直接以 Core 用户 ID 记录归属，不依赖上游密码用户表；初始化只作用于新增 worker 数据库，不迁移主库。任务 ID 由服务端生成，请求显式传任务 ID，每次上传、转换、查看、下载和保存均查归属；替换仅靠 `jobId` Cookie 标识当前任务的方式，避免两个标签页串任务。无需再引入一套用户密码或身份服务。

### 文件和命令

只挂 `services/toolbox/convertx/data` 到 `/workspace`。服务数据库及 WAL/SHM、用户任务、运行时文件都在该目录：

```text
services/toolbox/convertx/data/
├── service/                         # 任务数据库与服务运行时
└── users/<storage_dir>/jobs/<id>/
    ├── input/
    ├── output/
    └── runtime/                     # HOME / tmp / cache / config / LO profile
```

增加统一命令包装器，各启用的转换器通过它传固定参数数组、每任务 cwd 和 HOME/TMP/XDG 等环境；不使用全局 chdir。LibreOffice 每任务单独 `UserInstallation`，避免跨任务配置与并发冲突。转换程序使用容器内依赖，不允许网页传自由命令或自由 FFmpeg 参数。

输入、输出和每级目录拒绝用户构造的链接、越界和绝对路径；归档转换在写入前检查成员。上传同名采用内部唯一文件 ID 或 `(1)`、`(2)`，不能直接覆盖。下载只接受任务/产物 ID，不接受客户端绝对路径。仅开放已经过命令包装及边界检查的转换器。

实际联合发现 LibreOffice oosplash 在只读根下仅检查硬编码 `/tmp`，已改固定同版本 `soffice.bin` 加官方 `-env:OSL_SOCKET_PATH=/workspace/.ipc/<全局任务ID>`。短路径 owner 记录绑定原任务 root，拒绝链接和错归属；HOME/TMP/profile 保留原布局，正常重启码 81 仅重启一次。非 root/只读根及 118 字符用户名的五文档方向/IPC 边界已实测。

### 输出和状态

保留“下载”，增加“保存到网盘”，默认个人 `downloads`。Core 检查任务归属后流式拉取产物，写入现有项目任务目录，再调用 `storage::commit_staged`；复用 Drive 配额、重名和分享版本规则，不让 ConvertX 直接写整块网盘。首版接受多一次流式落盘，不先新增复杂共享路径协议。

修复上游错误被转为字符串、随后任务仍标 completed 的行为。分别记录成功、失败、部分成功和中断；成功还需确认产物存在、非空且位于输出目录。全局最多同时转换 2 个任务，跨用户生效；取消应终止对应子进程，重启后的运行中任务标记为中断，不显示假成功。

### 首批格式

- DOC/DOCX → PDF、DOCX ↔ Markdown、Markdown → PDF、PDF → Markdown。
- JPEG/PNG/WebP 等常用图片转换与压缩；MP4 常用转码/压缩；WAV/MP3/FLAC 等音频转换。
- PDF → Word 必须先用中文正文、表格和图文样例实测，再决定开放；不承诺任意格式互转、扫描件 OCR 或复杂版式无损。
- 压缩提供任务级“体积优先 / 均衡 / 画质优先”、分辨率或图片质量。不能修改进程全局 `FFMPEG_OUTPUT_ARGS` 充当单用户选项。
- 首批优先使用 LibreOffice、Pandoc、MarkItDown、FFmpeg 和一个图像引擎。未验收的冷门引擎入口关闭；相应依赖是否裁剪以实际构建和格式探测为准。

## 6. IT-Tools 适配范围

- 独立 Nginx 静态容器，不挂用户文件和 Docker socket，不运行服务器端转换任务；Core 负责入口登录校验，不添加第二套账号。
- 首批开放 JSON 格式化/压缩/比较、JSON 与 YAML/TOML/CSV 互转、JWT 生成/解析/验签、Base64/URL、时间戳、哈希、UUID/密码。先验收 HS256、RS256，其他算法按浏览器能力逐项开放。
- 复用上游 `SignJWT` / `jwtVerify`，输入和密钥在浏览器处理。工具过滤使用“exclude 全部 + include 精确条目”，并实际检查搜索、路由和入口；运行时隐藏不能冒充构建裁剪。
- 三份配置 fetch 增加 10 秒超时和默认配置回退，页面可重试；分包失败或新版本改为手动更新。第一版关闭 PWA/SW，避免自动刷新和门户会话缓存冲突。
- 已将上游 JSON 原文持久化改为当前页面内存，JWT 密钥同样保持内存。退出或切换账号卸载清空输入；收藏、缩进等无内容偏好可本地保存。输入不放入 URL 查询参数、日志或统计。最终 JSON 高级选项/Schema 默认收起，手机首屏输入可见并已实际键入验证。
- 默认关闭统计与外部服务工具，JSON Schema 使用本地或手动输入。字体、JS 和首批工具不依赖运行时公网 CDN；断外网仍可使用已加载的首批工具。
- 重型 FFmpeg WASM、AI 和依赖外部服务的工具不在第一版开放，避免重复 ConvertX 能力和引入 iframe 跨源隔离问题；不为此给整个门户增加 COOP/COEP。

## 7. 实施任务与验收

每个阶段先完成独立可验证的链路，再进入下一阶段。下列新增文件名为本方案指定的实现落点。

| 任务 | 主要文件 | 验收与验证 | 依赖 |
| --- | --- | --- | --- |
| A1：修复 Applio 入口 | `gateway/core/src/main.rs`、`web_assets.rs`；`gateway/web/tests/browser-smoke.test.mjs`、`tools/test_applio_proxy.py` | 真实路由回归：带/不带尾斜杠均进入鉴权；门户有效路径刷新 200；缺失 JS/API 仍 404。Docker Rust/浏览器检查 | 无 |
| A2：修复 Applio 创建与状态 | `gateway/core/src/applio.rs`、`features.rs`、`gateway/web/src/components/ApplioView.tsx` | Windows 反斜杠、正斜杠、Desktop 映射路径测试；由真实 Core 创建容器成功；挂载归属正确；失败、重试、释放可用 | A1 |
| A3：原生完整流程 | `services/applio/bootstrap.py`、`test_bootstrap.py`、原生工作区/插件入口、`tools/test_applio_proxy.py`、`test_applio_browser.mjs` | 实际门户点击/刷新/新窗口；原版下载、一次推理及训练进度 SSE/取消/结果；两账号接管不串数据；核对路径与插件边界 | A2 |
| C1：ConvertX 容器与身份 | 新增 `services/toolbox/convertx/Dockerfile`、`gateway/core/src/toolbox_proxy.rs`；修改 ConvertX `src/services/user.ts`、顶层 Compose、Core `main.rs` | 本地源码构建；内部 health；页面及子路径资源经 Core；匿名拒绝；worker 不接受外部直连 | A3 |
| C2：替换页面中的独立身份 | ConvertX `src/pages/root.tsx`、`convert.tsx`、`user.tsx`、`src/db/db.ts`、`src/services/user.ts` | 门户无二次登录；新库任务归属直接使用 Core ID；两个用户不能读写对方任务。Docker Bun 定向测试 | C1 |
| C3：任务工作区与命令 | 新增 ConvertX `src/services/workspace.ts`、`command.ts`；修改 `entrypoint.sh`、`src/index.tsx`、`src/converters/types.ts` | cwd/HOME/tmp/cache/SQLite 均在绑定目录；路径/链接与重名回归；不使用进程全局目录切换 | C2 |
| C4：逐个接通转换器 | ConvertX `src/converters/libreoffice.ts`、`pandoc.ts`、`markitdown.ts`、`ffmpeg.ts`、选用的图片引擎 | 每个引擎接统一任务上下文后单独通过样例；LO profile 隔离；任务级压缩选项不会影响另一任务 | C3 |
| C5：真实任务状态 | ConvertX `src/converters/main.ts`、`src/pages/convert.tsx`、`results.tsx`、`upload.tsx`、`src/db/types.ts` | 全局并发 2；多标签页不串任务；失败/部分成功/取消/中断明确；产物存在及边界检查通过 | C4 |
| C6：结果进网盘 | 新增 `gateway/core/src/toolbox_conversion.rs`；修改 Core `main.rs`、ConvertX `src/pages/results.tsx`、`src/components/header.tsx`、`base.tsx` | 下载与保存均校验用户；中文文件名正确；同名改名、配额拒绝、结果哈希和 Drive 提交通过 | C5 |
| I1：IT-Tools 登录入口 | 新增 `services/toolbox/it-tools/Dockerfile`；修改 Compose、Core `toolbox_proxy.rs`、IT-Tools `src/layouts/base.layout.vue`、`nginx.conf` | 本地构建，子路径入口/深链接刷新/JS/CSS 均正常；匿名拒绝；无重复导航、无业务挂载 | C6 |
| I2：加载与工具范围 | IT-Tools `src/tools/index.ts`、`src/tools-settings.ts`、`src/main.ts`、配置文件；新增定向浏览器测试 | 配置挂起 10 秒可恢复；更新不自动刷新；选定工具可搜索访问；断外网 JSON/JWT 可运行 | I1 |
| I3：输入不串账号 | IT-Tools `src/composable/queryParams.ts`、`src/tools/json-viewer/json-viewer.vue`、`src/tools/json-editor/json-editor.vue`、门户 `ToolboxView.tsx`、相关测试 | JSON/JWT/密钥不写 URL 或持久内容存储；退出/切账号无残留；HS256/RS256 正确/错误密钥及篡改验证通过 | I2 |
| U1：Applio 主题 | `services/applio/bootstrap.py`、`services/applio/upstream/assets/app_shell.py`、局部主题文件 | 原生布局保留；本地字体、浅色主题与手机内容可用；不增加运行时在线字体请求 | A3 |
| U2：ConvertX 主题 | ConvertX `src/components/base.tsx`、`header.tsx`、`src/main.css`、`src/theme/theme.css` | 嵌入布局、本地字体、任务级压缩控件与中文提示通过桌面/手机检查 | C6 |
| U3：IT-Tools 主题 | IT-Tools `src/layouts/base.layout.vue`、局部主题文件 | 搜索和工具内容保留；无重复站点导航；本地字体和桌面/手机输入可用 | I3 |
| U4：门户与运维 | 门户 `ToolboxView.tsx`、`manage.ps1`、`docker-compose.tools.yml`、`tools/docker/run-tests.sh` | 四个用途入口及加载状态一致；各应用从源码可重复构建；新增检查在 Docker 运行 | U1、U2、U3 |
| V1：交付记录 | `docs/HANDOFF.md`、`ARCHITECTURE.md`、`TAILSCALE_AND_APPLIO.md`、`TOOLBOX_ADAPTATION.md`、应用 README | 记录实际镜像/验证结果；未通过功能明确列出；提交给用户的删除清单含绝对路径、大小、用途和保留替代物 | U4 |

涉及 C3/C4 的全转换器上下文传递按引擎分批完成工作区变更，不做一次性全仓重构。界面样式按应用分别完成；U4 负责一致性检查，不重复大改。

检查点：

1. A3 后先演示真实门户中的 Applio 训练/推理和下载，不以 CLI GPU 结果替代。
2. C6 后用中文文档、图片、短视频及两个用户的并发任务演示“上传→转换→下载/保存网盘”；只有已通过方向显示可用。
3. I3/U4 后检查 JSON/JWT、加载恢复、账号切换、手机、无外部字体/CDN请求及缺失资源行为，再准备更新运行服务。

上述检查点已有实际结果：隔离 Core/Drive 非文档 221、中文文档 133、最终 IT-Tools 20 项 HTTP；真实门户 8 组、最终手机 3 组通过，276 浏览器请求无公网请求或脚本错误。证据在 `target/toolbox-integration-toolbox-1794573001820` 的各成功子目录；根目录早期失败报告不作为最终结果。详细范围和最终类型复核 OOM 限制见 [HANDOFF.md](HANDOFF.md)。

已有检查继续在 Docker 执行：`./manage.ps1 test-rust`、`test-web`、`test-python`，前端构建使用 `build-web`。ConvertX/IT-Tools 各自的新增定向测试也由 Docker 构建阶段或隔离测试镜像运行，不调用宿主机 Bun/Node/Python。仅运行与本阶段相关的检查；实际部署前再做必要联合回归。

实施过程不擅自修改 `.env`、凭据，不清空现有数据库，不覆盖未提交的其他改动；代码、配置、镜像均准备并验证后，再按现有用户授权范围安排运行更新。需要新的数据库变更或额外不可逆操作时先说明具体影响。

## 8. 删除与保留

用户要求后续磁盘文件和镜像删除交由本人处理，本方案不自动删除这些内容。既有用户文件、模型、数据集、数据库、当前镜像及现有源码均保留；旧自写文档/数据工具先保留到替代项验收后，再列出可删文件和依赖。自建临时测试容器和网络则在结束后核对归属并清理，避免继续占用运行资源。

当前可交给用户的明确可选项：

- `F:\open-service\target\applio-native-smoke\1794563240505\native-client.py`：仅用于上轮原生 HTTP 只读测试，不被项目运行或构建使用。删除不会影响应用；建议保留同目录 JSON 报告作为验证记录。
- 已生成本机 [手动清理候选清单](../target/diagnostics/cleanup-candidates-20261113.md)，含旧宿主 Rust 产物、GPU 合成产物、测试缓存、4 个无容器引用的测试镜像及保留替代证据。清单为核对时快照，实际清理前重新核对引用；正式 `services/*/upstream`、生产目录和当前检查目录保留。

临时测试容器和网络的生命周期与磁盘文件清理分开记录，不使用全局 prune 或批量删除卷。遇到自动审批拦截时如实报告，不以改名或拆命令绕过。

## 9. 本期边界

本期完成以上三项源码接入，不更换框架或数据库，不继续扩大手写格式转换器，不改公网映射方案。实时麦克风变声、TensorBoard、未核验插件、OCR、复杂 PDF→Word 与冷门引擎按真实需求另排；界面不把这些显示成已经可用。

方案已获得实施确认，后续验证使用明确隔离的数据与容器。早期自动审批拦截属于历史；之后已在确认范围内完成隔离 Core→Gradio 的实际工作流，不能继续作为当前阻断。既有用户文件和镜像不在自动清理范围，自建临时容器/网络测试完及时清理。
