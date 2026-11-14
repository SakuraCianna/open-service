# ConvertX 门户适配

基于 [C4illin/ConvertX](https://github.com/C4illin/ConvertX) v0.20.0，初始提交 `42224e3f1f1ad0eb6e6d2bac661a5b3f2b2a2976`，保留 [AGPL-3.0 许可证](upstream/LICENSE)。完整源码在 `upstream/`，Dockerfile 从本地构建自有镜像，使用 Bun 1.4.4 与锁文件；`release` 阶段执行 CSS 和 TypeScript 检查，`test` 阶段运行项目适配测试。构建和部署命令见 [运维](../../../docs/OPERATIONS.md)。

## 身份与任务

内部服务监听 3000，门户前缀 `/toolbox/convert`，不发布宿主端口。除内部健康检查外，页面、API 和资源均要求 Core 注入的 `x-open-service-user-id`、`x-open-service-storage-dir`；没有第二套注册、登录或匿名账号。

唯一 bind 为本目录 `data/` → `/workspace`。入口仅用 CHOWN/SETUID/SETGID 初始化服务目录，随后以 UID/GID 1000 运行；容器根只读。服务 SQLite/WAL/SHM 和 HOME/TMP/XDG 位于 `/workspace/service`，任务位于 `/workspace/users/<storage_dir>/jobs/<id>/{input,output,runtime}`。任务同时核对 Core 用户 ID 和存储目录，页面显式传任务 ID，不依赖 job Cookie，两个标签页保持独立任务。

单文件须非空且不超过 512 MiB，每任务最多 100 个文件，上传用内部 UUID 文件名。转换期间不能增删输入。全局同时执行最多 2 个任务，每个任务按文件顺序转换，单条命令最多 15 分钟。重启将未结束任务标为中断；任务目录暂不自动过期。

## 格式与限制

| 方向 | 引擎 |
| --- | --- |
| DOC/DOCX → PDF | LibreOffice Writer |
| DOCX → Markdown；Markdown → DOCX/PDF | Pandoc；Markdown 输出经净化 HTML 与 LibreOffice |
| PDF → Markdown | MarkItDown 0.1.9，仅提取已有文本，无 OCR |
| JPEG/PNG/WebP 互转及原格式压缩 | ImageMagick，仅第一帧，最大 8192×8192 |
| MP4 → MP4 压缩 | FFmpeg |
| WAV/MP3/FLAC/M4A 互转 | FFmpeg |

任务选项包含体积/画质取舍、原尺寸或 1080p/720p/480p、图片质量 1–100。文档不展示无关压缩选项。Markdown 转文档不读取引用图片或本地/远程资源，GFM 管道表格保留为表格。DOCX 上限为 4096 个 ZIP 成员、总展开 128 MiB、单成员 32 MiB、XML 8 MiB；宏、OLE 和外部资源拒绝。PDF→Word、归档及其他未列格式不开放。

命令包装器固定可执行文件、argv、cwd 和 HOME/TMP/XDG，不使用 shell、全局 chdir 或自由 FFmpeg 参数。取消仅终止本命令进程组，先 SIGTERM，2 秒后 SIGKILL。输入输出检查祖先、链接和覆盖；只有任务内的非空普通产物才算成功。DOCX 先检查包成员与引用；ImageMagick 禁用 delegate，FFmpeg 限定 demuxer 和外部数据引用。

## LibreOffice IPC

只读容器不能依赖启动器硬编码的 `/tmp`。固定调用同安装的 `soffice.bin`，以官方 `-env:OSL_SOCKET_PATH` 把 socket 放在短目录 `/workspace/.ipc/<全局任务ID>`，避免长用户名超过 Unix socket 路径限制。目录 owner 文件绑定原任务 root，拒绝链接、越界和归属不符；文档、HOME/TMP/XDG 与任务 LO profile 保持原布局。首次初始化 profile 只允许一次官方正常重启码 81，其他失败不重试。相关实现为 `upstream/src/services/{workspace,command}.ts`、`upstream/src/converters/libreoffice.ts`。

## 网盘保存与语言

Core 通过 `GET /toolbox/convert/api/jobs/<job_id>/files/<file_id>` 读取元数据，并经其 `/download` 端点流式拉取。两端点均核对身份、任务和产物归属，不返回内部路径；不存在或不属于当前身份时为 404。下载携带实际 Content-Length 和 UTF-8 文件名。

结果页以 `{job_id,file_id}` 调用同源 `POST /api/toolbox/convert/save`。Core 校验来源和会话，拉取到受控暂存目录，再由 Drive 检查配额、分配重名编号并提交个人网盘；worker 不挂整块网盘。

Core 注入校验后的 `x-open-service-locale`；页面和脚本共用 `public/i18n.js`，跟随门户的 `open-service:locale`、`os_locale` 和事件。切换只更新标记文案，不重建输入或任务，保存状态保持。Core 错误共用 `shared/i18n/messages.json`，内嵌 JSON 转义 `<`，以 `textContent` 显示；用户文件名、内容和引擎详情不翻译。本地字体随镜像提供。

引擎、只读 IPC、浏览器和真实 Core→Drive 联调的区别与入口统一见 [测试](../../../docs/TESTING.md)。
