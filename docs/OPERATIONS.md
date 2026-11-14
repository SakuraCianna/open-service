# 构建、部署与运维

项目构建、测试和运行均使用 Docker，Windows 宿主机只使用 PowerShell、Git、Docker Desktop 和 Tailscale。不要另起本机项目工具链操作数据。另见 [架构](ARCHITECTURE.md)、[测试](TESTING.md)、[交接](HANDOFF.md)。

## 运行组成

根 `docker-compose.yml` 是普通部署入口，默认启动五个常驻容器，Applio 由 Core 按使用者动态创建。

| 容器 | 用途与入口 | 项目挂载 |
| --- | --- | --- |
| `open-service-gateway` | Caddy，宿主机默认 `21021`，接收 Funnel 转发 | `gateway/Caddyfile` 只读；`gateway/data/caddy` |
| `open-service-core` | 门户、统一认证、媒体下载、放映室、子服务代理；内部 `3000` | `gateway/data`、`storage`；Docker socket 用于受管容器 |
| `open-service-drive` | 文件、分片上传、配额、分享；内部 `3001` | `services/drive/data`、`storage` |
| `open-service-convertx` | 格式转换，门户 `/toolbox/convert/` | `services/toolbox/convertx/data` → `/workspace` |
| `open-service-it-tools` | 数据工具，门户 `/toolbox/data/` | `services/toolbox/it-tools/runtime` → `/tmp` |
| `open-service-applio` | 单用户 GPU 工坊，门户 `/applio`，原生应用 `/applio/gradio/` | 当前用户的 Applio 目录、只读公共池及启动脚本 |

Caddy 统一反代 Core，内部路径 `/internal/*`、`/api/drive/internal/*` 返回 404。Drive 和工具只使用内部网络，不发布宿主机端口。Applio 使用 `open-service-net`，不挂 Docker socket 或其他好友目录。六个应用是同一项目下的独立容器。

Applio 的 `core-managed` profile 只是声明，直接启动会退出。默认 `build`、`up` 不处理它；默认镜像缺失时，Core 使用自身镜像中打包的源码构建。只改宿主源码不会更新这份副本，应提前构建 Applio，或先重建 Core。

## 日常命令与地址

需要 Docker Desktop 的 Linux 容器和 NVIDIA GPU 支持。已有 `.env` 继续使用，不覆盖；配置说明见 `.env.example`，真实凭据不进入提交。

```powershell
Set-Location F:\open-service

# 构建门户、Core、Drive 和两个工具子服务
.\manage.ps1 build

# 使用实际 Funnel 地址启动；run 是 up 的别名
.\manage.ps1 up -PublicBaseUrl https://mashiro.tail13585c.ts.net
.\manage.ps1 status

# 查看已有公网映射
tailscale funnel status
```

`up` 检查项目路径、准备工具数据目录和网络，再执行默认服务的 `up -d --build`。`down` 先核对 Core 的非终态下载、工坊启动请求和 Applio 活动任务，空闲才停止 Applio 与 Compose 栈，保留数据。忙闲未知同样拒绝；只有显式 `-Force` 才跳过该保护并中止任务。`up` 可能重建容器，仍需先安排更新窗口。

`-PublicBaseUrl` 只对该次 Compose 进程设置 `PUBLIC_BASE_URL`，随后恢复，不改 `.env`。不传时读取现有进程环境和项目 `.env`，均未定义则回退到 `http://localhost:21021`。Funnel 地址不会自动同步到邮件链接，重建 Core 仍应传正确地址。Compose 显式设置 Core `3000`、Drive `3001`，以此为最终容器端口。

现有 Funnel 无须重复配置；改变映射才执行 `.\manage.ps1 funnel`，即宿主机 `tailscale funnel --bg 21021`。旧下载测速不代表当前带宽，本项目不自动调整映射、VPN、系统代理或 Docker 全局镜像源。

## 构建输入与版本

| 部分 | 当前构建约定 |
| --- | --- |
| Core、Drive | Rust `1.99.1`，见 `rust-toolchain.toml` 和对应 Dockerfile；使用 `Cargo.lock` |
| 门户 | React/TypeScript/Tailwind；正式构建镜像 `node:26-bookworm-slim`，使用 `package-lock.json` |
| 常规测试工具镜像 | Node `26.13.1`、Rust `1.99.1`，另含 Chromium、Python、FFmpeg |
| ConvertX | Bun `1.4.4`、上游 `bun.lock`；引擎由自己的镜像提供 |
| IT-Tools | Node 24、pnpm `12.6.0`、上游 `pnpm-lock.yaml` |
| Applio | 本地 `3.7.1` 源码；Python 3.12、Torch `2.11.0+cu128`，Gradio `6.20.0` |
| 媒体下载 | Core 镜像内 yt-dlp `2026.10.26`、FFmpeg、Node、独立 Python venv |

三个适配应用的源码在各自 `services/.../upstream`，Dockerfile 复制本地代码，不再下载另一份应用覆盖适配。来源、许可和依赖见各服务 README 与锁文件。

`build-web` 通过 Docker 导出到宿主机 `gateway/web/dist`，保留旧哈希资源供分包加载。正式门户使用 Core 镜像内前端；仅导出 `dist` 不会更新运行服务，仍需构建并重建 Core 容器。

## Applio 镜像与个人工作区

首次或更改系统包、Torch/CUDA、应用依赖时使用完整 Dockerfile。仅改应用源码或字体，可以在已有项目镜像基础上构建候选：

```powershell
# 完整构建
docker build -f services/applio/Dockerfile -t open-service-applio-candidate:local .

# 已有项目镜像，且只改源码或字体时二选一
docker build -f services/applio/Dockerfile.adapt -t open-service-applio-candidate:local .
```

增量入口核对原应用 `requirements*.txt` 和 UVR 依赖输入 fingerprint，不一致时拒绝构建。新增或更新 UVR 依赖应先建立依赖层，再复制应用源码：

```powershell
docker build -f services/applio/Dockerfile.uvr -t open-service-applio-uvr-deps:local .
docker build --build-arg APPLIO_BASE_IMAGE=open-service-applio-uvr-deps:local -f services/applio/Dockerfile.adapt -t open-service-applio-candidate:local .
```

RVC 使用 `/app/.venv`，UVR 使用独立 `/app/.venv-uvr` 并共享只读 Torch/CUDA，见 [UVR 环境](../services/applio/uvr/README.md)。Gradio 补丁核对固定版本与资产 SHA-256，升级须重新核实，不能放宽校验。

完整构建默认使用 USTC PyPI 和 NJU CUDA wheel。对应构建参数为 `PIP_INDEX_URL`、`CUDNN_WHEEL_URL`、`TORCH_WHEEL_BASE_URL`、`UVR_WHEEL_MIRROR`；换源不改变版本和固定哈希。失败后可复用 BuildKit 完整包及下载分片，不必全局清缓存。

候选构建不更新运行实例。Core 默认使用 `open-service-applio:3.7.1`；自定义 `APPLIO_IMAGE` 须先本地构建，否则当前兼容分支会尝试 pull。验证并确认空闲后更新标签，从门户释放、重新进入。不要挂入整个 `storage/users`。

Core 从自身 `/app/storage` 的 bind source 推导项目位置，保留 Engine 的 Windows 路径形式；复用前核对用户、挂载、标签和镜像。挂载固定为：

| 宿主项目内路径 | Applio 内路径 |
| --- | --- |
| `storage/users/<storage_dir>/applio` | `/workspace`，当前使用者可写 |
| 上述目录的 `models` | `/app/logs`，可写 |
| `storage/public` | `/public`，只读 |
| `services/applio/entrypoint-sandbox.sh` | `/app/entrypoint-sandbox.sh`，只读 |
| `services/applio/bootstrap.py` | `/app/open_service_bootstrap.py`，只读 |

bootstrap 将业务目录、配置与缓存指向当前工作区，拒绝用户链接；只清理已知的 `audios/audio-others/.gitkeep` 零字节普通占位。Compose 标签用于 Docker Desktop 归组，不代表 Applio 在 Core 进程中运行。

Applio 页面先展示模型库和文件准备，不自动申请工坊。用户显式启动后才进入原生应用；他人占用时仍可管理自己的模型及导入文件。Core 每 30 秒检查独占服务，默认闲置 30 分钟回收；有训练/推理或忙闲未知则保留。超时由服务记录及 `GPU_EXCLUSIVE_IDLE_TIMEOUT_MINUTES` 初始化，文件不随回收删除。

`update-applio` 在构建前检查忙闲，先构建独立候选，构建后再次确认空闲才切标签、停止并移除旧工坊；随后由门户显式启动。若期间出现新任务，保留原运行实例。保护读取 Core 内部 `/internal/runtime/busy`，老 Core 缺少该接口或探针失败时拒绝操作；先更新 Core，确需中止时才使用 `-Force`。这些检查是启停前的状态核对，不是暂停接收新任务的维护模式。

## 模型、字体与持久数据

| 目录 | 含义与保留规则 |
| --- | --- |
| `storage/public/applio_pretrained` | 已校验的官方预训练、预测器和嵌入资源，供个人工作区只读复用 |
| `storage/public/uvr5_models` | 固定 UVR 权重、配置和来源声明 |
| `storage/public/applio_models` | 用户显式公开、来源校验通过的模型副本 |
| `storage/users/<storage_dir>` | 个人网盘及 Applio 的模型、数据集、音频和输出 |
| `storage/users/<storage_dir>/.trash`、`storage/public/.trash` | 回收站原内容和元数据，保留 7 天；恢复需要同时保留二者 |
| `gateway/data/core.db` | 账号、会话、服务开关与独占记录等 Core 数据 |
| `services/drive/data/drive.db` | 上传会话、分享和文件版本等 Drive 数据 |
| `services/drive/data/chunks_tmp`、`tmp` | Drive 分片和临时数据 |
| `services/toolbox/convertx/data` | worker 数据库、逐用户任务输入、输出和运行目录 |
| `storage/jobs_tmp`、`storage/runtime` | Core 任务暂存、命令工作目录与缓存 |

`services/applio/uvr_models.json` 固定 UVR 默认 anvuew BS-RoFormer ft1 的 revision、大小和 SHA-256，同名不同内容拒绝覆盖。已有 Core 镜像即可准备或复核：

```powershell
.\manage.ps1 download-uvr-model
```

下载器使用隔离 Docker，暂存在 `target/uvr-model-download`。UVR 离线加载公共池，结果写个人 `audios/uvr_vocals`、`audios/uvr_instrumentals`。

RVC 公共池与来源元数据应一起迁移，bootstrap 只读复用。缺资源仍可回退到 `resolve/main`，只检查文件非零，不能宣称冷下载均有固定 revision/SHA-256。尚无等价的整池重建管理命令。

声音模型先保持私有，仅与已登记下载来源匹配的模型可由本人公开。训练、上传、网盘导入及未知来源模型保持私有。

本地字体在 `gateway/web/public/fonts`、`gateway/web/src/fonts.css`，随应用镜像复制，无在线字体依赖。修改后重建对应镜像并保留许可。邮件依赖收件客户端字体及后备，不能保证与浏览器预览一致。

开发数据库不强制备份，更新不清库。需要在线快照时手动运行 `.\manage.ps1 backup`：使用现有 Core 镜像中的 Python SQLite `Connection.backup`，只读挂载 Core/Drive 数据目录，将两份数据库、大小及 SHA-256 清单写入 `storage/backups/<UTC时间-随机值>/`。WAL 数据库需要可读的 `-wal`、`-shm` 协作文件；停服后缺少它们时命令会提示先启动 Core/Drive，不尝试离线复制或忽略 WAL。每次新建目录，两份快照分别一致，不承诺跨数据库事务同步；失败不会发布完整备份目录。该目录排除 Git，不复制 `.env`，无自动备份、过期删除或 `restore` 命令；不要把运行中的 `.db` 单文件复制当作备份。清测试产物不得连带删除持久数据。

## 更新顺序与恢复边界

网盘删除默认进入回收站，7 天内可恢复，恢复同名项按 `(1)`、`(2)` 编号；永久删除和清空仍需站内确认。回收站继续计入空间，过期后由列表访问和每 30 分钟后台检查清理。需要保留的文件应在到期前恢复；不要手动改写 `.trash` 的元数据或只复制其中一半。格式不完整、路径不安全或外部改动的条目不会被自动删除，需管理员检查原文件。此功能没有新增数据库表，也不迁移现有文件。

ZIP 下载不落盘暂存，长下载中修改源文件可能导致下载失败，应重新打包；ZIP 不包含隐藏内容。全盘搜索指当前个人/公共区域的文件名搜索，达到条目、层级或结果上限时页面会提示缩小范围。

1. 核对改动归属，构建候选并按 [测试](TESTING.md) 检查，保留运行镜像 ID。
2. 确认 Core 无媒体处理，Applio 无训练、推理或分离，再安排中断。忙闲查询失败或未知时保留服务。
3. 保持正确 `PUBLIC_BASE_URL`，重建受影响容器，不与原生旧进程共用数据库。
4. 核对实际镜像、挂载、Core/Drive 健康、Applio `/config` 就绪，以及账号和文件。
5. 检查公网首页、新资源、匿名拒绝及登录后的功能，不能用构建成功代替运行验收。

```powershell
# 运行中的 Applio：只读查询，输出 idle / busy
docker exec open-service-applio python /app/open_service_bootstrap.py --busy

# 核对实际运行镜像，而不是只看同名标签
docker inspect open-service-core --format '{{.Image}}'
docker inspect open-service-drive --format '{{.Image}}'
docker inspect open-service-applio --format '{{.Image}}'
```

Core 的放映室、成员、聊天、下载列表和最近活动仍在内存，重启清空，已保存文件保留；重连不能跨 Core 重启恢复。ConvertX 持久化任务，重启将未完成任务标为中断，不自动续跑。镜像回退不回退数据库和文件。

## 健康检查与排错

```powershell
.\manage.ps1 status
docker exec open-service-core curl --fail http://127.0.0.1:3000/api/health
docker exec open-service-core curl --fail http://open-service-drive:3001/api/drive/health
docker logs --tail 80 open-service-core
docker logs --tail 80 open-service-drive
docker logs --tail 80 open-service-applio
tailscale funnel status
```

| 现象 | 优先核对 |
| --- | --- |
| 本地健康失败 | 容器状态、日志、挂载和配置 |
| 本地正常但公网异常 | Funnel、宿主 `21021` 和 Caddy |
| 无法确定宿主机目录 | Core 的 `/app/storage` 项目 bind 和启动脚本；保留 Engine 原路径，不手写替代挂载 |
| Applio 停止或退出 137 | 区分主动停止、闲置回收与故障，结合 `State.OOMKilled` 和日志；137 不等于 OOM |
| 模型空选或导入失败 | 模型库是否为空、目录有无非音频/伪音频/链接，不绕过检查 |
| 路径边界拒绝 | 修正项目内路径或 junction/reparse，不关闭校验 |
| 工具不可用 | Core 开关、内部 worker 健康、入口前缀；IT-Tools 前缀/端口由构建生成，改运行时环境不生效 |

只清理归属明确、无进程使用的测试容器、镜像及目录，不执行整机 `docker system prune` 或清空卷；个人文件、公共模型、数据库、活跃任务均保留。
