# 测试与验证

## 常规回归

在项目根目录用 PowerShell 调用 Docker 工具环境：

```powershell
.\manage.ps1 test-web
.\manage.ps1 test-rust
.\manage.ps1 test-python
.\manage.ps1 test-drive
# 顺序运行 web、rust、python，不包含完整 worker/GPU 联合验收
.\manage.ps1 test
```

`docker-compose.tools.yml`、`tools/docker/Dockerfile` 和 `tools/docker/run-tests.sh` 是入口定义。测试镜像包含 Node 26.13.1、Rust 1.99.1、Chromium、Python、FFmpeg 与文档验收依赖，按白名单复制源码，不复制真实 `.env`、业务数据库、宿主依赖或用户文件，不挂 Docker socket。临时服务只使用合成账号和文件，未配置真实 SMTP。

每次输出位于 `target/docker-tools/<suite>-<随机值>`。`test-web` 在容器内构建并生成自己的 dist，不覆盖正式 Core 的前端。Chromium launcher 的 `--no-sandbox` 仅适用于这些隔离测试容器。测试通过不能推导出宿主工具链可用、外网站点可下载或生产账号验收完成。

| 套件 | 内容 | 最近一次完整验证基线 |
| --- | --- | --- |
| `test-web` | 工具函数、邀请解析、重连退避、双语词条及实际 Chromium 门户交互 | 整套 102 项通过；最后 ZIP 去重改动另跑网盘 20 项全过 |
| `test-rust` | Core 与 Drive 的内存数据库、路由、路径、权限、配额及进程控制回归 | Core 117 + Drive 66 项 |
| `test-python` | 共享消息目录、Applio bootstrap 边界、SQLite 备份 helper | 2 + 55 + 6 项；bootstrap 补齐 fixture 后完整复跑 |
| `test-drive` | 真正启动隔离 Core/Drive，验证上传、移动、分享、预览与文件字节 | 独立 HTTP 流程，不计入上面单元测试数 |

以上为截至 2026-11-15 各套件最近一次实际执行记录，不代替后续修改后的输出。网盘批次重跑了 Core/Drive、完整门户及共享消息目录；未改动的 bootstrap 和备份 helper 沿用上一批记录，GPU 与工具转换引擎没有在本批重跑。

## 门户测试分工

所有默认文件列在 `run-tests.sh`，不依靠文件名通配来决定是否运行：

| 文件组（`gateway/web/tests/`） | 主要覆盖 |
| --- | --- |
| `frontend-utils`、`room-entry`、`i18n-resources` | 工具函数、邀请不透明 token、翻译键与参数 |
| `browser-smoke`、`i18n-entry-browser` | 登录/退出、语言偏好、公共分享及基础页面 |
| `initial-password-browser` | 首次改密弹窗、当前会话保留、换号/旧响应隔离 |
| `drive-experience-browser` | 全盘搜索/类型筛选/旧响应隔离、多选、原生 ZIP 链接及父子去重、回收站确认/恢复/失败重试、移动和预览 |
| `interface-flow-browser` | 房间控制、字幕 TextTrack、断线状态、下载结果联动 |
| `downloader-progress-browser` | 真实浏览器中的进度展示、未知总量、取消竞态和账号切换 |
| `task-dock-browser` | 跨页面共用轮询、一次完成提醒、实际结果路径、暂停/继续/取消、临时上传和换号隔离 |
| `applio-picker-browser` | 网盘浏览、电脑 File/目录输入、类型预检、原生确认、离线导入、显式启动和过期请求 |
| `select-browser` | 自绘菜单、键盘/焦点、禁用态、定位及 MP3 请求参数 |
| `toolbox-browser`、`toolbox-loading` | 实际音频/Canvas 导出、懒加载、超时重试、iframe 保留和单层滚动 |

这些测试使用真正的 Chromium 和项目 UI；大量 Core/子应用响应由受控 fixture 模拟。它们证明界面交互与契约，不证明真实下载网站、转换引擎或 GPU 工作流。

## 真实 Core/Drive 流程

`tools/test_drive_experience.py`、`test_applio_import.py` 使用隔离账号、数据库和实际文件。后者涵盖真实分片上传、目录整树预检、FFprobe、配额、编号、私有来源和电脑临时副本清理。最近发布镜像验收为 152 次 HTTP 检查、10 次成功导入、29 项拒绝；模型/index 样例只验证传输和私有属性，从不加载为推理模型。

网盘联合流程已扩展到真实搜索、ZIP CRC/UTF-8/空目录/STORE 解码、回收站跨 Drive 重启恢复、撞名编号、配额、旧分享不可复活、账号/公共区权限、ZIP 中断后继续写入，以及电脑导入临时目录和未完成上传的清理。使用实际 Core/Drive 二进制和合成文件，不通过写入真实账号数据验证。

最终 Core/Drive 候选镜像完成网盘 170 次 HTTP 检查、Applio 导入 152 次检查（10 次成功、29 项拒绝）；同时将候选镜像的前端产物用于网盘 Chromium 回归，20 项通过。未启动真实 GPU 工坊，也未对正式网盘执行测试写入。

`search_archive.rs` 的 7 项专项包含超过 4 GiB 稀疏文件的 Zip64 大小提示、背压和断开文件句柄回收；没有完整传输 4 GiB。`trash.rs` 的 16 项专项检查损坏记录、目录链接、过期清理、上传锁顺序、部分失败及临时导入例外。清空失败必须返回错误并保留不可信内容，不能靠删除这些断言来通过。

工具镜像入口另有 `applio-import-integration` 和 `watch-integration`，并非 `manage.ps1` 新增子命令。手动运行时复用工具 Compose 的输出变量和目录设置；`test-drive` 服务的命令可以覆写为 `applio-import-integration`，保留独立输出目录。

`test_watch_resilience.py` 与 `test_download_progress.py` 包含本地媒体来源、实际下载/转码及进程取消。它们要求 Linux 容器 **`--network none --cap-add NET_ADMIN`**，在该容器的 loopback 上设置专用地址，以保持生产公网 IP 过滤逻辑；不能直接拿普通带默认路由的工具容器冒充验收。下载取消测试使用 `--init` 回收子进程，检查进程组终止、暂存清理和最终文件；不访问真实视频站。

下载进度专项要求真实 yt-dlp，应使用含它的发布运行时，常规工具镜像没有安装 yt-dlp。watch 的网页提取分支仅在 `WATCH_TEST_REQUIRE_YTDLP=1` 时执行。两份脚本目前即使设置 `WATCH_TEST_BIN_DIR=/app` 仍需要 `CARGO_TARGET_DIR` 环境变量；Applio import 脚本没有这个默认表达式限制。

本批最终 Core 候选镜像的下载专项完成 182 次 HTTP 检查、142 次进度采样和 4 个真实任务取消，检查进程组回收、暂存清空及原始音轨哈希。新增的内部忙闲接口在空闲、两个运行任务加一个排队任务、排队取消及最终清空时，分别返回 0、3、2、0；它不返回账号或任务详情。

发布镜像中二进制以 `/app` 为项目根；测试数据、脚本与输出也必须位于该根的测试子目录内。把数据放到另一个根后被拒是正确的路径保护，不应放宽业务边界来让 fixture 通过。

## Applio 原生与 GPU

原生测试使用当前项目 Applio 镜像、独立工作区、独立只读公共池，以及 Docker Chromium。只复制/只读挂测试 fixture，不挂真实个人目录；需要底模时只能复用已核验的官方公共底模池。非 GPU 界面回归不分配 GPU，不启动训练/推理。

| fixture / 客户端 | 条件与覆盖 |
| --- | --- |
| `services/applio/test_dropdown_styles.py` / `tools/test_applio_dropdowns.mjs` | `APPLIO_STYLE_FIXTURE=1`；客户端 `APPLIO_DROPDOWN_ORIGIN`、`CHROME_PATH`。真实 Gradio 空/非空下拉、滚动选择、四边实体边框和聚焦状态。 |
| `test_file_picker_native.py` / `tools/test_applio_file_picker.mjs` | `APPLIO_PICKER_FIXTURE=1`；客户端 `APPLIO_PICKER_ORIGIN`、`CHROME_PATH`。10 项目录/路径输入检查，七目标回填、重试、取消、重播、伪造消息和输出路径联动。 |
| `test_managed_controls_native.py` / `tools/test_managed_controls.mjs` | `MANAGED_CONTROLS_FIXTURE=1`；客户端 `MANAGED_CONTROLS_ORIGIN`、`CHROME_PATH`。旧原始上传入口隐藏、已有音频初始空、清空/刷新/重载、中英边框和原生 receiver。 |
| `test_managed_i18n_native.py` / `test_managed_i18n_browser.mjs` | 客户端显式指定 `APPLIO_I18N_ORIGIN`，可设 `I18N_REPORT_PATH`；完整原生页面、会话/输入节点、UVR 状态翻译和快速切语言。小型 PoC 已删除。 |
| `test_uvr_portal.py` / `tools/test_uvr_portal.mjs` | 门户送入分离、返回确认与账号/运行实例隔离，不等于实际模型分离。 |
| `tools/test_applio_proxy.py`、`test_applio_browser.mjs` | 隔离 Core→原生代理、SSE、资源与门户浏览器；按脚本配置提供独立测试身份。 |
| `tools/test_applio_workflow.py`、`test_uvr_fixture.py`、`test_uvr_workflow.py` | 专门的隔离 GPU/训练/分离流程，需要合成素材、受控底模、候选 Core/Applio 与独立测试账号，不属于常规套件。 |

原生 fixture 使用 `/workspace` 等指定挂载以及 `/app/open_service_bootstrap.py`，其所需环境和启动流程见各 fixture 文件开头。浏览器脚本必须指向对应的测试实例；不能把生产 URL 或真实口令填入写测试。

GPU 工作流修改后再运行对应实际验收：确认 CUDA、输出时长/采样率/有限非零内容、训练步数与导出、取消、结果下载/Range、来源公开规则及后续任务可用。历史合成训练只验证流程，不评价音色；UVR 没有主观试听或本地 SDR 评分结论。

## 工具箱实际引擎

- ConvertX：`services/toolbox/convertx/tests/` 验证真实引擎、归属、并发/取消、点号用户目录、ZIP/文档引用和进程边界；Dockerfile 的 `test` 阶段提供测试环境。`libreoffice-readonly.ts` 另要求 UID 1000、只读根、新的空 `/workspace` 以及只读合成 DOCX/DOC fixture，不使用用户文档。
- IT-Tools：Dockerfile 检查构建；保留上游定向单元测试以及组件级 `tests/browser-smoke.mjs`、`json-layout.mjs`。浏览器回归包含工具页返回列表、历史前进/后退、旧关于地址重定向和中英窄屏；后者仍有 JSON 手机布局独立覆盖，不作为一次性截图脚本删除。具体编译目录和隐私契约见服务 README。
- `tools/test_toolbox_integration.py`、`test_toolbox_browser.mjs` 与 `gateway/web/tests/i18n-live.mjs` 提供实际候选 Core/Drive/工具子应用联合验收。需要独立候选栈、合成账号、适用的文档 fixture，按各脚本显式隔离开关运行。
- `tools/test_toolbox_i18n.mjs` 使用真实 worker 和转换引擎，但父页面及保存接口是契约模拟；不证明实际 Core/Drive 保存或配额。不能用它或门户 mock 用例替代真实保存哈希检查。

涉及不同引擎时检查真正的文件内容、下载/保存哈希、两账号隔离和手机输入，不只检查扩展名或按钮。

## 诊断与维护

`tools/test_manage.ps1` 在官方 PowerShell Docker 环境中，用隔离项目和 Docker 命令替身执行真实 `manage.ps1`，本批 45 项断言覆盖空闲/忙碌/未知、`-Force`、构建前后复查、失败保留旧工坊、候选标签清理、路径链接拒绝及备份挂载；它不停止正式服务。Core 的忙闲计数另有真实 Rust 测试，`/internal/runtime/busy` 只返回活动下载数和工坊启动布尔值。

`tools/test_backup_databases.py` 的 6 项测试检查 SQLite 快照、每次独立目录、失败撤回、路径/旁文件链接、停机 WAL 错误提示及 DELETE 模式。另用实际只读 Docker bind 验证活动 WAL、缺协作文件的停机 WAL 和 DELETE 三种场景，核对源数据库/WAL 哈希没有变化。所有数据库为合成数据；没有执行正式 `manage.ps1 backup`，也没有验证自动恢复或跨库事务一致性。

保留的性能测量 `gateway/web/tests/measure-performance.mjs` 可输出 LCP/CLS/TTFB/节流场景；公网下载测量 `measure-public-download.mjs` 使用 `target` 下的私有 URL 配置，支持 HTTP/1.1/2 对比，正文不落入网盘。它们是手动诊断，不属于默认回归；在 Docker 中提供 `CHROME_PATH`，不要调用宿主浏览器或把配置中的分享地址写入报告。

`tools/preview-emails.mjs` 只生成本地邮件预览，不发邮件。`tools/fetch-fonts.ps1`、`fetch_uvr_models.py` 与 `seed_applio_prerequisites.py` 属于资源准备；后者需要外部核验清单，不是开箱即用的公共池下载器。准备方式见 [运维](OPERATIONS.md)。

按变更选择检查：业务/权限改动运行对应单元与实际 HTTP；界面交互改动运行相关 Chromium；依赖/镜像改动在最终镜像复验；纯文档与废弃辅助文件清理检查链接、引用、语法和测试入口完整性即可，不宣称重新跑过 GPU 或全部引擎。

测试脚本按实际覆盖保留，不按文件新旧删除。完成的 PoC、历史部署探针和重复 wrapper 不再常驻；新增默认测试须同步 `run-tests.sh` 与 Dockerfile 白名单。输出留在项目测试目录，结束时关闭 fixture 子进程和 Chromium，按确切 ID 清理自建容器/网络/无用镜像；不触碰正式文件、数据库、公共模型或其他项目。
