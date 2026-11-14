# Open-Service 交接

更新日期：2026-11-15。本文按当前源码整理，不再逐批追加开发过程、旧镜像哈希和已完成计划。实际提交与运行状态分别用 `git log -1`、`manage.ps1 status` 和 Docker inspect 查询。

## 1. 接手先看

这是给管理员和受邀好友使用的项目。构建、测试、应用依赖和服务运行都由 Docker 提供；宿主机只承担 PowerShell、Git、Docker 和 Tailscale 管理。文件与业务命令的工作目录、临时文件、缓存不能越出项目或分配给该服务/用户的挂载范围。

阅读顺序为本文 → [架构](ARCHITECTURE.md) → 按需查 [运维](OPERATIONS.md)、[测试](TESTING.md)。修改前先检查 Git，核对相关源码、接口和构建入口。不要把旧报告、存在镜像或容器 running 当成当前功能验收。

当前部署形态是一个统一门户与多个平行容器，使用同一 Docker 项目 `open-service`。Core 负责认证、调度和代理，不把 Applio、ConvertX 或 IT-Tools 的运行环境塞入 Core。

## 2. 当前能力

| 模块 | 现有行为 |
| --- | --- |
| 账号 | 管理员邀请好友，固定初始密码 `123456`；使用初始密码登录的好友先看到改密弹窗。首次改密保留当前会话、撤销其他会话；邮箱验证码重置会撤销旧会话。重复邀请不重置原账号。 |
| 网盘 | 个人目录和公共区、配额、8 MiB 分片续传、SHA-256、Range、同名编号、多选移动、全盘文件名/类型搜索、文件夹和多选流式 ZIP、7 天回收站。支持站内确认、图片/音视频/文本/PDF 预览及同目录切换。分享与文件版本绑定，删除/移动/改名/替换会使旧分享失效，恢复不恢复分享。 |
| 一起看 | 只有房主与获邀账号能访问房间、流媒体和 WebSocket。支持短暂断线重连、房主控制开关和同目录 SRT / VTT 字幕；片源所有者的网盘视频由后端以房间成员权限转发。 |
| 媒体下载 | 默认保存来源音频编码与码率；显式提供 WAV、FLAC、四档 MP3、MP4。展示排队、下载、处理、保存、完成/失败/取消阶段，包含实际字节、速度和 ETA；未知总量不伪造百分比。保存阶段不可取消。 |
| Applio | 侧栏先进入模型库，可浏览、公开/撤回和导入；显式点击后才申请独占工坊，待分离音频也不会自动启动 GPU。启动后进入原生 Gradio，支持模型下载、推理、训练、融合、UVR 分离；链接下载需要本人运行工坊。实时麦克风和 TensorBoard 入口隐藏。 |
| Applio 输入 | 声音模型、索引、单音频、两个融合模型、批处理目录、训练数据集共七种目标；支持本人网盘和电脑导入，整树检查样本、路径和配额，使用实际编号路径回填原生控件。失败可重试，换号/运行实例变化使旧请求失效。 |
| 模型共享 | 下载仍先私有，来源记录与当前哈希匹配后才可由本人公开/撤回。训练、上传、来源未知或已修改的模型不能按下载来源公开。公共副本只读。 |
| 工具箱 | ConvertX 接文档、图片和音视频转换；IT-Tools 保留 19 个编译工具目录，工具页顶栏可返回列表，已删除“关于”页面及入口，旧地址回首页。门户提供裁剪、混音、转格式、统一音量和图片编辑，结果可继续用于网盘/Applio/放映室。 |
| 门户 | 中英文、本地字体、按需加载、共享自绘 Select、管理员服务入口和紧凑监控。嵌入工具按剩余高度伸缩，只在 iframe 内滚动；音频/图片页使用各自面板滚动。 |
| 全局任务 | 登录并完成首次改密后跨页面查看本人上传/下载；共享下载轮询、上传暂停/继续、下载取消和完成提醒。结果使用实际编号路径打开目录、放映室或 UVR；电脑导入的临时上传不保留无效结果入口。 |
| 运维 | `down`、`update-applio` 检查活动下载、工坊启动和原生活动任务，忙碌或状态未知时拒绝，可显式 `-Force`；`backup` 手动生成在线只读 SQLite 快照，停机 WAL 缺协作文件时提示先启动服务。 |

上传和导入遵守 `(1)`、`(2)` 编号规则，不覆盖原文件。音频目录必须至少有一份样本，整棵目录拒绝文档、伪音频、带真实画面的视频和用户链接；允许音频内嵌封面，保留嵌套目录。批量推理保留输出层级并避开已有导出；训练保留顶层数字 speaker 目录，普通子目录归默认 speaker。

UVR 默认模型为清单锁定的 anvuew BS-RoFormer ft1。RVC 公共底模池与 UVR 模型池是两套资源，具体准备及缺失回退见运维文档，不承诺所有上游冷下载都已固定 revision/hash。

## 3. 代码地图

| 位置 | 职责 |
| --- | --- |
| `docker-compose.yml`、`manage.ps1` | 正式服务、网络、挂载与管理入口；Applio profile 只声明受管服务 |
| `gateway/Caddyfile` | 唯一 HTTP 入口，转给 Core，外部内部路由返回 404 |
| `gateway/core/src/main.rs` | 账号/会话/管理、路由、Drive/Gradio 代理、启动及闲置检查 |
| `initial_password.rs`、`mail.rs`、`core/templates/` | 首次改密与双语邀请/验证码邮件 |
| `storage.rs` | 项目路径、命令 cwd/环境、任务暂存和统一 Drive 提交 |
| `features.rs`、`watch_subtitles.rs` | 放映室状态/播放控制/成员权限、字幕与媒体任务入口 |
| `download_modes.rs`、`download_jobs.rs`、`media_proxy.rs` | 下载模式、进度解析、取消/进程组、媒体出网 |
| `applio.rs`、`model_library.rs`、`applio_import.rs` | 独占容器生命周期、来源/公开管理、输入快照及导入 |
| `toolbox_proxy.rs`、`toolbox_conversion.rs` | 工具身份转发、结果拉取与保存网盘 |
| `audio_preview.rs`、`drive_activity.rs`、`monitor.rs`、`web_assets.rs` | 波形、已鉴权文件活动、资源监控、压缩静态资源 |
| `services/drive/src/main.rs`、`import_directory.rs`、`search_archive.rs`、`trash.rs` | 分片、配额、文件/分享、目录发布、递归搜索、流式 ZIP、持久化回收站和 Windows 回退 |
| `gateway/web/src/components/DriveTrash.tsx` | 回收站列表、实际路径恢复、永久删除及清空确认 |
| `gateway/web/src/App.tsx` | 门户状态、网盘、上传队列、管理和任务联动 |
| `gateway/web/src/hooks/useDownloadTasks.ts`、`components/TaskDock.tsx` | 共享下载请求、账号隔离与全局任务入口 |
| `components/ApplioImportPanel.tsx` | 不启动工坊的网盘/电脑预导入，复用文件选择器 |
| `gateway/web/src/components/` | 认证、首次改密、网盘预览/操作、放映室、下载、Applio/文件选择、工具箱、Select |
| `gateway/web/src/utils/` | 流式哈希、邀请解析、重连退避、预览限制、剪贴板和 Applio 目标规则 |
| `shared/i18n.rs`、`shared/i18n/messages.json` | Core/Drive 语言和稳定错误代码；门户词条在 `web/src/i18n/` |
| `services/applio/bootstrap.py`、`entrypoint-sandbox.sh` | 单用户工作区、受控别名、缓存/临时目录、忙闲标记与下载来源 |
| `services/applio/upstream/assets/`、`tabs/`、`rvc/` | 原生界面/语言/文件回填、业务页面、实际推理训练；UVR 插件在 `tabs/plugins/installed/UVR/` |
| `services/toolbox/convertx/`、`it-tools/` | 本地上游源码、适配、镜像和组件测试 |
| `tools/`、`gateway/web/tests/`、各服务测试 | Docker 测试入口、常规回归及手动真实引擎验收 |
| `runtime_busy.rs`、`tools/backup_databases.py`、`tools/test_manage.ps1` | 内部忙闲快照、在线备份及隔离管理脚本回归 |

上游完整源码、许可证、锁文件和必要字体许可保留；不要因文件数量多就删未直接导入的上游源码。首次/依赖变化使用完整 Applio Dockerfile，源码/字体变化可用 `Dockerfile.adapt`，它会拒绝不匹配的依赖清单。

## 4. 数据与运行边界

- Core SQLite：`gateway/data/core.db`，存账号、验证码、会话与服务开关/占用。
- Drive SQLite 和分片暂存：`services/drive/data/`，存上传会话、分片及文件分享。
- 个人文件：`storage/users/<storage_dir>/`；Applio 的 `models/audios/outputs/datasets/.runtime` 位于用户自己的 `applio/` 下。
- 回收站：当前区域根内 `.trash/<随机ID>/{meta.json,payload}`，计入个人配额；7 天后由列表访问或每 30 分钟后台检查清理。普通接口不能直接访问其内容，公共回收站仅管理员可用。
- 公共池：`storage/public/`；Core/Drive 任务暂存及命令环境：`storage/jobs_tmp/`、`storage/runtime/`。
- ConvertX：自身 `data/` 挂载内存任务库、输入/输出和进程环境；IT-Tools 仅绑定自己的运行时临时目录。

这些数据、真实 `.env`、依赖缓存、构建产物和报告不提交 Git，也不复制进测试源码上下文。真实凭据不能写入文档或日志。开发数据库不强制备份，但不因此清空账号、分享或文件。

Applio 只挂当前使用者工作区、同用户模型别名、只读公共池和两份启动脚本，不挂整棵用户目录。生命周期和代理读写租约避免旧请求写入下一位用户；普通短暂健康失败不会重建 iframe。30 分钟默认闲置回收会先检查活动任务，无法确认忙闲时保留工坊。

`manage.ps1 down`、`update-applio` 通过内部计数和原生忙闲标记避免停止已知活动任务；镜像构建后再次检查，失败保留旧工坊。它是停机前检查，不是禁止新任务进入的维护锁；`up` 仍可能重建 Core，执行前应安排中断。改 `PUBLIC_BASE_URL` 只传启动进程环境，实际 `.env` 不会被管理脚本自动改写。`build-web` 导出的宿主 dist 不会自动更新正式 Core 镜像。

## 5. 已知缺口

1. **Core 内存状态没有落盘**：房间/成员/聊天/同步快照、媒体下载任务列表、活动任务和登录限流计数重启即失效。重连仅能恢复当前 Core 尚在内存的房间，不能跨 Core 重启恢复；已提交文件保留。
2. **网盘处理上限**：搜索最多 200 个结果、遍历 10000 项和 32 层，达到上限会提示缩小范围。ZIP 最多选择 100 个根路径、遍历 10000 项和 32 层；隐藏内容不打包。回收站不是永久备份，损坏或被外部修改的条目保留供管理员检查，不强行删除。
3. **资源与运维**：Core/Drive 当前未设内存和 PID 上限；媒体命令仍在持有 Docker socket 的 Core 中执行。备份只提供手动在线快照，没有自动保留/恢复或 SMTP 一键测试。是否拆媒体 worker 另行设计。
4. **公网与兼容性**：Funnel 大文件吞吐需要单独实测，保持现有映射；不把历史测速当当前速度。浏览器能否播放特定 H.265/AC3/MKV 取决于实际编解码支持，未提供一键浏览器兼容 MP4 预设。
5. **前端与任务体验**：全局任务入口不会持久化浏览器上传队列，Core 重启仍丢失下载历史。`App.tsx` 仍较大，门户词条仍全量打包；深色模式、网盘全局快捷键和新的字幕生成服务尚未接入。
6. **配置现状**：Core CORS 仍为 permissive，限流仍主要按账号计数；这里记录现状，不把尚未实施的收紧/审计描述为已完成。首次改密弹窗是门户交互约束，不是所有业务 API 的全局改密门禁。
7. **工具限制**：PDF→Markdown 不含 OCR，PDF→Word 未开放，Markdown 文档转换不读取引用图片；ConvertX 任务目录尚无自动过期清理。具体限制保留在服务 README。

后续按用户当前需求排序，继续处理状态持久化和真实使用联调；控制修改范围，避免无关重构、依赖升级或公网方案切换。

## 6. 验证与后续交付

本次网盘验证覆盖全盘搜索、流式 ZIP 的内容/大文件/断开、回收站重启恢复/配额/账号边界，以及 Core/Drive 回归；具体数量见 [测试文档](TESTING.md)。电脑导入的 `.applio-imports/<UUID>` 临时目录继续直接清理，不把重复副本保留 7 天；已完成的正式导入保留。此前的原生 Gradio/GPU/UVR 验收不代表本次重新执行训练、分离或主观音质评估。

网盘搜索、ZIP 和回收站不新增数据库表、不迁移旧文件；发布需要更新 Core 与 Drive，Applio 和工具镜像不变。阶段二剩余 Core 状态持久化、首次改密 API 门禁与 ConvertX 到期清理，本次没有混入这些改动。SMTP 投递、各媒体网站、跨公网大文件和更多复杂文档仍需使用对应环境单独验证。

修改实现时同步附近注释，移除失效流程、写死的配置值和夸张承诺，保留路径边界、兼容回退与竞态处理的原因。

下一次改动应完成相关检查、审视路径与账号边界、同步这四份长期文档，再提交推送并合并 main。测试容器/镜像按确切归属清理，保留需要的报告；不做全局 prune、删卷或停止其他项目。已完成的计划不再另建常驻文档，历史改动从 Git 查阅。
