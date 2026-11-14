# 媒体下载进度与取消

下载任务区分排队、解析、下载、处理、保存及终态。下载中显示实际已下载量、总大小、速度和剩余时间；只有已知精确总大小时才显示百分比，只有估算总量时不将它作为精确进度。下载完成后切换“正在处理”“正在保存”，不把音轨下载的 100% 当成整个任务完成。

门户复用任务列表接口，有活跃任务时约每秒刷新，空闲时约每三秒刷新。列表请求不重叠；手动刷新、取消及换账号会使旧响应失效。取消请求期间按钮禁用，已经观察到的终态不会被迟到的取消响应回退。

## API

`GET /api/downloader/tasks` 保持原有列表和权限，管理员可查看全部任务，好友只看自己的任务。每个任务在原字段之外增加：

| 字段 | 含义 |
| --- | --- |
| `phase` | `queued` / `resolving` / `downloading` / `processing` / `saving` / `cancelling` / `cancelled` / `completed` / `error` |
| `progress_percent` | 当前下载的真实百分比，未知为 `null` |
| `downloaded_bytes` | 当前下载已收到的字节数 |
| `total_bytes` | 精确总大小，未知为 `null` |
| `speed_bytes_per_sec` | 字节/秒，未知为 `null` |
| `eta_seconds` | 剩余秒数，未知为 `null` |
| `cancellable` | 当前是否接受取消 |

`status` 增加 `cancelling`、`cancelled`，保留 `queued`、`running`、`completed`、`error`。多轨视频分别下载各条轨道，单条轨道的百分比不代表整个视频任务的总进度。现有中英文 `progress_code` / `progress_params` 保留。

`DELETE /api/downloader/tasks/:id` 需要有效登录，本人或管理员可取消任务。返回 200 和任务快照，可能处于 `cancelling`；清理完成后才成为 `cancelled`。重复取消已取消的任务仍返回 200。匿名返回 401，他人的任务或不存在的 ID 返回 404，已保存、失败或正在保存的任务返回 409。关闭下载服务后，已经登录的任务所有者仍可请求取消。

取消与进入保存阶段共用任务写锁，只有一方先取得执行资格。进入保存阶段即设 `cancellable=false`；该阶段正常完成 Drive 提交，取消不回删用户文件。取消记录留在下载历史中，不是删除历史接口。

## 执行与目录

yt-dlp 使用固定前缀的 JSON [进度模板](https://github.com/yt-dlp/yt-dlp#verbosity-and-simulation-options)，仅解析字节数、精确总大小、速度与 ETA，不解析普通控制台文案。直链回退按实际接收字节计算。输出解析限制单行和捕获大小，并持续读取两个管道，避免日志堵住任务。

排队等待、HTTP 请求、yt-dlp、FFprobe、FFmpeg 均接收取消信号；媒体子进程使用独立 Unix 进程组，终止并等待整组退出后再清理该任务的 `storage/jobs_tmp`。不能确认进程退出时保留暂存目录并报告错误，不假报“已取消”。命令继续通过既有受管构造器设置项目内 cwd、临时目录与缓存，URL 代理、HTTP/HLS 限制、路径、配额及 Drive 提交检查保留。

Core 和测试工具的 Compose 配置启用 [`init: true`](https://docs.docker.com/reference/compose-file/services/#init)，回收取消时产生的孤儿子进程。仅给 Core 增加已锁定 `libc` 的直接依赖，其他依赖版本保持原样。

任务记录仍在 Core 内存中，重启会清空；已保存文件保留。这批没有数据库迁移，也不改变默认原音频和可选 MP3 码率。

## 验证

Docker 内门户构建、68 项完整前端回归、Core 111 项、Drive 40 项及消息目录 2 项检查通过。涵盖双语与 314/1360px、未知总量、慢列表、取消去重/重试、晚响应/换号隔离、保存与取消次序。真实 FFmpeg 转码在输出开始写入后取消，父子进程组回收、探测超时和取消后的排队资源释放也有专项检查。暂存凭据扫描通过。

待发布 Core release 程序、正式 Drive 程序和生产 yt-dlp 2026.10.26 在隔离容器完成 189 次 HTTP 检查、155 个进度样本和 4 个取消任务：HTML 页面实际提取、精确/未知总量、速度/ETA、权限、取消幂等、进程组全部退出、暂存目录清空及后续任务完成均通过；原音轨包哈希一致。真实 CLI 曾发现缺失模板字段输出裸 `NA`，现为每个可空数值设置 `|null`，并重新执行 Core 全量与真实联调。

同一最终镜像另通过原放映室与音频联调的 303 次 HTTP 检查和 9 个真实音频产物，保留原音轨与四档 MP3 码率。门户浏览器回归使用受控 API，真实 Core / Drive 联调单独记录。

报告在忽略的 `target/download-progress/reports/`。新脚本 `tools/test_download_progress.py` 需要实际 yt-dlp，并复用 `test_watch_resilience.py` 的隔离地址辅助函数；以 `--init --network none --cap-add NET_ADMIN` 运行最终 Core 镜像，只在容器 loopback 配置测试地址。`WATCH_TEST_BIN_DIR` 指向测试项目内的 Core / Drive 程序目录；缺省使用 `CARGO_TARGET_DIR/debug`。测试账号、数据库、源音频和临时文件均在测试容器项目目录，没有使用正式好友数据、外部站点或真实邮件。

## 2026-11-14 部署与清理

正式 Core 已更新为 `4422d814516b…` 并确认 `init=true`。部署前后数据库结构、3 个账号的稳定字段、实际 `.env` 哈希和 HTTPS `PUBLIC_BASE_URL` 一致，Drive、Caddy、ConvertX、IT-Tools 的容器 ID 与镜像未变。公网首页、健康及新版入口脚本均为 200；匿名下载列表、账号、Gradio 和两工具入口为 401，本地匿名取消接口为 401。

部署结果与网络检查在 `target/download-progress/deploy-result.json`、`local-verify.json`、`public-head-after.txt`。本轮 SDK / HTTP 测试容器、SDK 镜像与候选标签已清理；正式镜像、上一版 Core 回退镜像和测试报告保留，没有全局 prune 或删除其他项目数据。
