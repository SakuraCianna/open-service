# Tailscale Funnel 与 Applio 运维

## 1. 当前入口与目标入口

截至 2026-11-13，公网预览地址为 [https://mashiro.tail13585c.ts.net](https://mashiro.tail13585c.ts.net)，Funnel 已实际开启。公网首页和健康接口已获得 200，受保护 API 的匿名请求返回 401。

当前链路为 Funnel → 宿主机 `21021` → Docker Caddy → Core → Drive / 按需 Applio。旧 Windows 原生 Core 与 Drive 已停止。Caddy 对所有门户、API、公开分享及 Gradio HTTP/WS 请求统一反代 Core，不直接绕过 Core 访问 Drive 或 Applio。

```powershell
Set-Location F:\open-service
tailscale funnel status
docker exec open-service-core curl --fail http://127.0.0.1:3000/api/health
```

需要重新配置映射时可执行 `tailscale funnel --bg 21021`，或 `.\manage.ps1 funnel`。该操作修改 Tailscale 的对外映射，日常查看状态只需 `tailscale funnel status`。

新节点首次配置时，按 Tailscale 控制台要求开启 MagicDNS、HTTPS 与 Funnel 权限；当前节点无需重复把“尚未开通 Funnel”当作待办。

邮件链接使用 `PUBLIC_BASE_URL`。当前 Core 容器使用 `https://mashiro.tail13585c.ts.net`，由 Compose 启动环境传入，未改写实际 `.env` 或密钥；Funnel 开启本身不会自动修改该变量。使用 `manage.ps1 up -PublicBaseUrl` 可保持该设置。文档不记录真实 SMTP 授权码、管理员密码或会话凭据。

## 2. Docker 运行与更新

当前 Core、Drive 与 Caddy 已在 Docker 运行，首次切换的 49 项 HTTP 验证及数据库完整性检查通过。Applio 后续已由真实 Core 创建、完成原生代理工作流和生产门户检查，具体镜像见 [交接文档](HANDOFF.md)。构建、测试与运行均使用容器，宿主机项目工具链不再参与。用户数据仍挂载在项目目录，Caddy 的 `/config` 和 `/data` 绑定到 `gateway/data/caddy`。

```powershell
Set-Location F:\open-service
.\manage.ps1 build
.\manage.ps1 up -PublicBaseUrl https://mashiro.tail13585c.ts.net
.\manage.ps1 status
docker exec open-service-core curl --fail http://127.0.0.1:3000/api/health
```

`manage.ps1 up` 检查项目路径、准备两个工具子服务的项目数据目录、按需创建 `open-service-net`，随后构建并启动顶层默认服务。Compose 中的 ConvertX 与 IT-Tools 已通过隔离真实 Core/Drive/门户联合验收，当前部署状态以交接文档为准。Compose 为容器设置内部路径及服务 URL，不需要改写原生 `.env`。

Drive 仅加入内部网络，不映射公网端口；Core 代理文件访问。`/internal/*` 与 `/api/drive/internal/*` 不对入口开放。

ConvertX/IT-Tools 与 Core 共用内部 `core-tools` 网络，不发布宿主端口，浏览器入口分别为 `/toolbox/convert/`、`/toolbox/data/`。Core 读取 `CONVERTX_INTERNAL_URL` 和 `IT_TOOLS_INTERNAL_URL`，默认指向 Compose 服务名。ConvertX 唯一业务挂载为项目 `services/toolbox/convertx/data`；IT-Tools 唯一可写挂载为项目 `services/toolbox/it-tools/runtime`。两者从本地源码构建，具体运行限制见各自 README。

开发数据库无需强制备份流程，但切换模式不是清库操作，不应顺带删除已有数据库或用户文件。

## 3. Applio 镜像与启动

旧 `iahispano/applio:latest` 已实际拉取失败，不能继续使用“拉取该镜像即可运行”的旧流程。当前从 Applio 官方 **3.7.1** 源码构建自有镜像 `open-service-applio:3.7.1`，固定初始源码提交 `6f69726b140c615c8cc6831a7db8b7c5e48ba8af`。完整可编辑源码在 `services/applio/upstream`；Dockerfile 使用 `COPY` 复制这份本地代码，不在构建中另取远程源码覆盖修改。来源及操作见 [Applio 本地源码说明](../services/applio/README.md)。

旧构建在 cuDNN 下载中 SSL EOF 失败；当前 Dockerfile 使用中科大 PyPI 镜像与南大 PyTorch 镜像，四个大型 wheel 的 SHA-256 固定为官方值，保持 Torch 2.11.0 / CUDA 12.8 版本。本地 `COPY` 镜像已构建，初始 224 个源码文件核对后进行了项目适配；当前代码不应再声称与初始 Git blob 全部一致。`pip check`、CUDA、预处理、GPU 特征提取、一轮训练及推理均已实测，后续通过真实 Core→Gradio SSE 完成完整工作流。

已有本项目镜像、仅改源码/字体时可使用 `services/applio/Dockerfile.adapt` 快速构建。该入口核对 `requirements*.txt` 与镜像中的清单，不一致即拒绝；首次、依赖、系统包或 Torch/CUDA 配置变化仍须完整构建。完整操作见 [Applio README](../services/applio/README.md)。

下载使用独立 BuildKit pip 和 wheelhouse 缓存。大型 wheel 的 `.part` 文件由 curl 续传，完整下载通过 SHA-256 后才安装，可跨失败重建保留；旧 pip 进程的未完成临时片段不能保证被新方式复用。`PIP_INDEX_URL`、`CUDNN_WHEEL_URL`、`TORCH_WHEEL_BASE_URL` 均可通过 `docker build --build-arg` 覆写；URL 可以换源，固定文件版本和哈希不随之改变。

本机 Docker 网络内对相同 cuDNN 文件的 1 MiB Range 实测：官方 PyPI 约 77.4 KiB/s，显式经宿主机 Clash/Mihomo 代理约 78.7 KiB/s，中科大约 1386.5 KiB/s；中科大另一次 8 MiB 完整 Range 约 5.85 MiB/s。南大 Torch 同版本文件的 1 MiB Range 约 2.22 MiB/s。这些是小样本下载测试，不是整次构建的平均速度或时长保证；本轮未修改系统代理、VPN、Docker Desktop 全局设置或实际 `.env`。

正常使用流程：

1. 登录门户，点击侧栏 Applio，主区域直接连接原生应用；不再经过轻量工作台。
2. 无人占用时页面自动请求启动一次，Core 按当前用户准备镜像并创建或启动子容器；已有他人占用时等待释放，不自动抢占。
3. 状态每 5 秒刷新。首次镜像准备可能较久，页面原位显示状态，失败可重试；主动释放不会被下一次轮询重新启动。
4. 容器可用后，在 `/applio/gradio/` 使用原生模型下载、RVC 推理与训练。公开入口必须经过 Core 鉴权和占用检查。
5. 完成后释放占用；后台保留闲置回收逻辑，并在识别到训练/推理任务时避免按单纯页面闲置停止工作。

常规流程由 Core 动态创建容器，不再依靠 `active_applio_user.txt` 绑定全部用户存储。`services/applio/docker-compose.yml` 是需明确指定 `APPLIO_USER_STORAGE_DIR` 的手工模板，不作为普通多人切换入口。

Docker Desktop 按 Compose 标签归组，原来的平行显示源于动态创建时没有项目标签。本轮已由生产 Core 在空闲后创建新实例，实际核对 `project=open-service`、`service=open-service-applio`，与其余五个正式服务共用项目标签，原生配置及 ready 状态正常。标签不能原地添加，后续沿 Core 受管流程处理。顶层 `core-managed` profile 仅作声明，不绕过个人挂载启动。Applio 仍是同项目的独立子容器。

| 宿主机项目路径 | 容器用途 |
| --- | --- |
| `storage/users/<storage_dir>/applio` | `/workspace`，当前用户工作区 |
| `storage/users/<storage_dir>/applio/models` | `/app/logs`，原生模型与训练目录 |
| `storage/public` | `/public:ro`，公共模型与资源 |
| `services/applio/entrypoint-sandbox.sh` | 只读启动入口 |
| `services/applio/bootstrap.py` | 只读工作区、下载与解压适配 |

子容器不挂 Docker socket、宿主机全盘或其他好友工作区。业务输出、数据集、Gradio 临时文件及模型缓存进入当前个人工作区的 `.runtime` 等目录；工具链和镜像自身依赖由运行环境提供。

15 项官方预训练/预测器/嵌入资源已按固定 revision、大小与 SHA-256 校验，约 1.91 GB，存放在 `storage/public/applio_pretrained` 并由工作区只读复用，避免每个用户重新下载。个人训练模型不进入该公共资源池。Gradio 文件响应仅允许个人模型/音频/输出/数据集及公共模型目录，不开放整个工作区或运行时目录。

## 4. 下载模型与公开范围

优先使用原生界面下载模型；门户“模型共享”折叠区保留下载与公开/撤回操作，后端调用 Applio 原版下载流程。下载要求本人持有独占工作区且容器可用。错误会显示在页面，不将失败下载标为完成。

下载模型记录来源 SHA-256，首次保持个人可见。用户点击“设为公开”后，公共模型库出现只读副本；点击“撤回公开”保留个人原件。训练、上传或来源未知的模型保持私有，下载后内容被修改也不能沿用旧来源记录公开。

`.pth` 与 `.index` 可以在个人模型目录中配套使用。个人与公共同名模型以区域和完整相对路径区分。门户模型按钮用于转到原生界面选择对应文件，不会把 FFmpeg 变调冒充为 RVC 模型推理。

旧轻量人声处理和变调工作台已移除，也不再生成测试音频或虚构插件描述。推理和训练使用原生应用；通用裁剪、混音仍在工具箱。AI 分离能力取决于原生应用实际安装的插件和权重，不能仅凭插件名称认定可用。

## 5. 门户、工具箱与邮件检查

管理页依实际运行方式提供一个主状态按钮：容器执行真实启动/停止，仅在运行时提供次级重启；内置功能及原生服务切换逻辑可用状态。普通好友不能操作管理员按钮。小屏使用折叠菜单；Google Sans、Google Sans Code 与 Noto Sans SC 全部从项目字体子集加载，运行时不依赖在线字体服务。

工具箱源码调整为格式转换、音频编辑、图片处理、数据工具。音频真实波形、拖动裁剪和双轨预听及浏览器 Canvas 图片对比保留。ConvertX 提供文档、图片、音视频方向和任务级压缩选项；真实 Core→worker→Drive 的中文文件内容、下载/保存哈希、重名、配额、网盘停用与两账号隔离已验证。IT-Tools 提供 19 个工具目录，含 HS256/RS256 JWT 生成与验签，最终 Core 子路径 HTTP、gzip/Range、真实门户登录/换号及手机输入均通过。最终类型检查及运行更新进度见交接文档。旧 Python 接口和面板暂保留；扫描件 OCR、PDF→Word 未开放。

邀请及验证码使用同一套蓝白邮件模板，文案直接说明账号和验证码。已有浏览器预览位于 `target/previews`，全部为虚构样例且不发送邮件；后续生成也应使用容器工具链。邮件使用收件客户端已安装字体及系统后备，不请求外部字体；浏览器预览从项目加载字体，不能代表所有收件客户端的显示。

Applio 最终 Python 48/48、真实 Core→Gradio HTTP 24 项和工作流 31 项通过：SSE 训练进度、推理/结果哈希与 Range、下载来源公开撤回及批量取消均实际执行。生产门户桌面/重载/356px 手机和本地字体检查通过。完整报告、Rust 与工具箱新增检查见交接文档；真实 SMTP 投递和各媒体网站仍需单独验证。

## 6. 更新与排查

```powershell
Set-Location F:\open-service
.\manage.ps1 update-applio
```

该入口改为构建本地源码镜像，而非拉取旧的第三方镜像；成功后停止并移除当前 Applio 容器，下次由 Core 按使用者创建。操作会中断当前工坊任务，个人数据留在宿主机目录中。不要在朋友训练或推理期间无提示执行。

排查顺序：

1. 用本地 `/api/health` 和 `tailscale funnel status` 区分入口、服务进程与公网映射问题。
2. 查看门户容器状态和错误；确认 Docker Desktop、GPU 驱动与源码镜像构建依赖可用。
3. 检查当前占用者和个人工作区路径；不要通过挂载整个 `storage/users` 来绕过启动问题。
4. 路径拒绝错误先排查项目外配置、符号链接、junction/reparse；不要关闭边界检查。
5. 镜像 manifest 或构建依赖可用，不代表 CUDA、原生 Gradio 路由、模型下载和推理已联调成功；逐项验证后更新交接状态。
