# Open-Service

面向管理员与受邀好友的个人服务平台：隔离网盘、一起看放映室、媒体下载、Applio 语音工坊及常用工具箱。项目位于 `F:\open-service`，前端使用 React 19、TypeScript、Tailwind CSS v4，后端为独立的 Rust Core 与 Drive。

当前公网入口：[mashiro.tail13585c.ts.net](https://mashiro.tail13585c.ts.net)。Tailscale Funnel → Caddy → Core / Drive 在 Docker 中运行，旧 Windows 调试进程已关闭。Applio 从项目内可编辑源码构建，真实 Core 已成功创建子容器；Core→Gradio SSE 的训练、推理、结果下载、模型公开/撤回和生产门户界面检查通过。ConvertX、IT-Tools 已完成独立适配及隔离环境的真实 Core/Drive 联合验收，包含门户上传、转换、保存网盘、两账号隔离和手机输入；实际运行镜像与收尾进度见 [交接文档](docs/HANDOFF.md)。

## 已实现能力

- 邮箱登录、管理员邀请账号、SMTP 初始密码通知和邮箱验证码改密；改密后撤销原有会话。新邀请账号的初始密码固定为 `123456`，重复邀请已有邮箱不会重置其密码或设置。验证码仍随机生成，发信失败不向浏览器泄露验证码。
- 个人目录隔离、公共资源区、默认 50 GB 配额及管理员 1–700 GB 调整；8 MB 分片续传、流式 SHA-256、Range 下载。同名文件保存为 `名称(1).扩展名`、`名称(2).扩展名`。
- 最长 7 天的免登录分享，分享绑定文件版本；原文件删除、重命名或同路径替换后，旧分享失效。
- 放映室只允许房主与通过邀请加入的账号访问，HTTP、流媒体与 WebSocket 均校验身份和成员资格；支持短暂断线重连、房主控制开关及同目录 SRT / VTT 字幕。
- 媒体下载默认保留来源音频编码及码率，也可显式转换为 WAV、FLAC 或四档码率 MP3；支持真实下载进度、速度、剩余时间和任务取消。音频处理先写项目内暂存目录，再经 Drive 统一提交、检查配额并分配文件名。
- 工具箱提供格式转换、音频编辑、图片处理、数据工具：保留波形裁剪、双轨预听、Canvas 图片转换与前后对比；ConvertX 接 Word/PDF/Markdown、图片/音视频转换及压缩，IT-Tools 接 JSON、JWT 生成/验签、编码、时间戳和哈希等 19 个工具目录。首批格式和真实限制见各服务 README；扫描 OCR、PDF→Word 未开放。旧自写文档、数据界面及 Core 文档转换接口已移除。
- 侧栏 Applio 直接进入原生应用；空闲时自动请求启动，被占用时等候。模型共享收在折叠入口，复用原版下载器并记录来源哈希，用户可显式公开或撤回；训练、上传及来源未知的模型保持私有。旧轻量工作台及自动测试音频已移除，通用裁剪、混音仍在工具箱。

门户使用项目内 Google Sans、Google Sans Code 与 Noto Sans SC 字体子集，运行时无需在线字体服务。功能页按需加载，构建生成 Brotli/Gzip 静态资源；哈希资源与字体使用长期缓存，HTML 每次验证更新。管理页每项服务使用一个状态按钮，容器启停与内置功能开关按实际运行方式处理；手机使用折叠菜单。邀请与验证码邮件复用同一套蓝白模板，文案直接说明账号、初始密码及登录入口；邮件使用客户端可用字体及系统后备字体。

门户、Applio/UVR、ConvertX 和 IT-Tools 统一支持简体中文与 English。语言偏好共享，切换时保留输入、文件、模型及正在处理的任务；后台错误和邮件也提供双语。Applio 已内置 UVR 插件和 BS-RoFormer ft1 默认模型，上传或选择个人音频后可试听、下载人声与伴奏。实时变声和 TensorBoard 入口暂时隐藏。

业务数据、命令工作目录、运行时临时文件与缓存必须位于项目目录内。路径检查拒绝盘符、UNC、ADS、路径穿越及链接/reparse 重定向。系统工具链及安装依赖与业务数据分开管理。

## 开发与运行

构建、测试及运行环境均由 Docker 提供。Rust/Cargo 固定 **1.99.1**（2026-10-15，`rust-toolchain.toml`），门户 Node 为 **26.13.1**；IT-Tools 保留 Node 24 / pnpm 12.6.0，ConvertX 使用 Bun 1.4.4 和上游锁文件。Core 镜像包含 FFmpeg、yt-dlp 2026.10.26、Node 与 Python；文档转换依赖由 ConvertX 提供。yt-dlp 由校验官方 SHA-256 的 wheel 安装到独立 venv，构建镜像源参数为 `YTDLP_PIP_INDEX_URL`。宿主机只用 PowerShell 管理 Docker，已有 Tailscale 映射继续作为入口。

```powershell
Set-Location F:\open-service

# 在 Docker 中构建门户、Core、Drive 和工具子服务
.\manage.ps1 build

# 启动容器并为邮件链接设置本次运行地址，不改写 .env
.\manage.ps1 up -PublicBaseUrl https://mashiro.tail13585c.ts.net
.\manage.ps1 status

# 在 Docker 内下载或核验 UVR 默认模型；已有正确文件不会重复下载
.\manage.ps1 download-uvr-model

# 在隔离的 Docker 工具环境中运行测试
.\manage.ps1 test
```

顶层 Compose 定义 Caddy、Core、Drive、ConvertX、IT-Tools；Applio 由 Core 按当前用户创建，新实例已与其余五个正式服务使用同一 `open-service` 项目标签。顶层 `core-managed` profile 只作受管声明，误用会直接退出并提示从门户启动，不代替用户工作区调度。数据库与用户文件挂载到项目目录；不要同时运行旧原生进程与容器操作同一数据库。`-PublicBaseUrl` 仅传入 Compose 进程环境，未写入实际 `.env`，后续启动应继续带正确地址。

工具入口 `/toolbox/convert/`、`/toolbox/data/` 经 Core 统一鉴权，不单独发布子服务端口。ConvertX 文件与命令运行目录仅在自身项目挂载内，结果由 Core 流式拉取后提交 Drive；图片、音视频和中文文档的真实下载/保存哈希、重名、配额及停用开关已验证。IT-Tools 为只读非 root 静态容器，输入和密钥在浏览器内存中处理；退出/换号清空、切页保留和本地字体均经真实门户验证。Core 不安装旧 Python 文档 SDK，中文文档验收依赖仅安装在测试镜像的专用环境中。

常用管理入口：

```powershell
.\manage.ps1 down
.\manage.ps1 test-web
.\manage.ps1 test-rust
.\manage.ps1 test-python
.\manage.ps1 build-web
```

`build-web` 通过 Docker 的前端阶段导出静态文件；运行门户使用 Core 镜像内的前端，更新需重新构建并启动 Core。Applio 完整源码位于 `services/applio/upstream`；首次/依赖变化用完整 Dockerfile，已有本项目镜像且只改源码/字体可用 `Dockerfile.adapt`，它会拒绝不一致的依赖清单。ConvertX/IT-Tools 完整源码位于 `services/toolbox/*/upstream`，都从本地代码构建自有镜像。

普通部署统一使用根 `docker-compose.yml`。旧 MeTube、SyncTV、Stirling-PDF 子目录模板已移除；媒体下载和一起看由 Core 提供，工具箱运行本地适配的 ConvertX 与 IT-Tools。

## 文档与检查

- [架构与数据流](docs/ARCHITECTURE.md)
- [Funnel 与 Applio 运维](docs/TAILSCALE_AND_APPLIO.md)
- [交接状态、验证边界及待办](docs/HANDOFF.md)
- [工具箱本地源码与适配范围](docs/TOOLBOX_ADAPTATION.md)
- [放映室重连、控制权限、字幕与原音频下载](docs/WATCH_RESILIENCE.md)
- [媒体下载进度、取消与执行边界](docs/DOWNLOAD_PROGRESS.md)

```powershell
.\manage.ps1 test
```

测试镜像提供 Chromium、Node、Rust、Python、FFmpeg 与依赖，常规回归不挂真实账号配置、业务数据库或 Docker socket。模拟浏览器回归与隔离 Core/真实 worker 联调分别记录；Applio 实际 SSE/GPU 与生产门户结果见交接文档。真实 SMTP 投递和各媒体网站仍需单独验证。
