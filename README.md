# Open-Service

给管理员和受邀好友使用的个人服务平台：网盘、一起看放映室、媒体下载、Applio 语音工坊和工具箱。门户采用 React / TypeScript，Core 与 Drive 使用 Rust，所有构建、测试和应用运行环境由 Docker 提供。

## 主要功能

- **网盘**：个人目录、公共资源、分片续传、多选移动、全盘文件名/类型搜索、文件夹与多选 ZIP 下载、预览和限时分享。删除进入保留 7 天的回收站，恢复同名项自动编号；删除、移动、改名或替换后旧分享失效。
- **一起看**：邀请加入、同步播放与聊天、断线重连、房主控制开关、SRT / VTT 字幕。
- **媒体下载**：默认保留来源音频编码和码率，也可转换 WAV、FLAC、MP3 或下载 MP4；提供实时进度、速度和任务取消，结果保存到个人网盘。
- **Applio**：先浏览模型库、准备文件，点击后才启动原生 Gradio 工坊，进行模型下载、推理、训练、融合或 UVR 人声/伴奏分离。模型、索引、音频和训练目录可从本人网盘选择或从电脑导入，目录先检查全部样本；上传和训练模型保持私有，符合下载来源校验的模型可主动公开。
- **工具箱**：ConvertX 负责文档、图片、音视频转换；IT-Tools 提供 JSON、JWT、编码、时间戳等工具；门户提供波形裁剪、混音和图片编辑。

账号由管理员邀请，好友初始密码为 `123456`，首次登录显示改密弹窗。门户及子应用支持中英文切换，使用本地字体。

右下角任务入口汇总本人上传和媒体下载，切换页面后仍能查看进度、暂停/继续上传或取消下载。完成后可打开实际保存目录，或送入放映室、UVR；历史状态和上传文件对象的刷新恢复另见交接文档。

## 启动

宿主机使用 PowerShell、Docker Desktop 和已有 Tailscale 配置，不需要安装项目用的 Node、Rust、Python 或 FFmpeg。首次部署先按 [运维说明](docs/OPERATIONS.md) 准备 `.env` 和需要的模型资源，不要覆盖已有配置或数据库。

```powershell
Set-Location F:\open-service
.\manage.ps1 build
.\manage.ps1 up -PublicBaseUrl https://mashiro.tail13585c.ts.net
.\manage.ps1 status
```

顶层 Compose 管理 Caddy、Core、Drive、ConvertX 和 IT-Tools。Applio 由 Core 按当前使用者单独创建，仍归属同一 `open-service` Docker 项目。它只挂载该用户的工作区和只读公共池；不要手工用 Compose profile 代替门户的占用调度。

公网链路为 Tailscale Funnel → Caddy → Core → 子服务。业务文件、工作目录、临时文件和缓存必须留在项目目录中，拒绝路径穿越和用户创建的链接。

## 开发

```powershell
.\manage.ps1 test          # 前端、Rust、Python 常规回归
.\manage.ps1 test-drive    # 隔离的真实 Core/Drive HTTP 流程
.\manage.ps1 build-web     # 仅导出前端产物；正式门户需重建 Core
```

Rust 固定为 `1.99.1`。门户使用 React 19、Vite 6、Tailwind CSS 4；各应用及测试工具链的准确镜像版本见 Dockerfile 和锁文件。Applio、ConvertX、IT-Tools 的可编辑源码位于各服务的 `upstream/`，从本地适配代码构建镜像，保留各自许可证。

| 文档 | 内容 |
| --- | --- |
| [交接](docs/HANDOFF.md) | 当前能力、代码地图、已知缺口和接手顺序 |
| [架构](docs/ARCHITECTURE.md) | 服务边界、数据模型、接口与文件契约 |
| [运维](docs/OPERATIONS.md) | 构建、启动、模型准备、更新和排错 |
| [测试](docs/TESTING.md) | 常规回归、实际引擎验收和验证边界 |

房间和下载任务列表目前仍在 Core 内存中，重启会清空；已保存的文件和账号数据库保留。更多限制见交接文档。
