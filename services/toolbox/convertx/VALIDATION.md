# ConvertX 验证记录

日期：2026-11-13。所有运行时、构建和浏览器工具均在 Docker 内执行。

- 最终 release：`open-service-convertx:0.20.0`，本机 image ID `sha256:5cb929bd6ca37f03a59caa6e5c6ab80b6e7c95acc4a0feb9204f51ed1768ae10`。
- release 构建实际执行 Tailwind CSS 和 `tsc --noEmit --composite false --incremental false`，通过。
- IPC 修复前的基线合并测试：42 pass、0 fail、242 次断言，104.10 秒。证据：`F:\open-service\target\convertx-tests\final-all\test-output.log`；后续改动的定向验证见下方补充。
- 随后补充格式选择的对象自有属性检查，避免把继承属性当转换器；最新源码定向执行上传竞态/元数据/原型转换器用例：1 pass、0 fail、5 次断言。证据：`F:\open-service\target\convertx-tests\final-prototype\test-output.log`。
- 独立运行时回归：16 pass、0 fail、53 次断言。证据：`F:\open-service\target\convertx-tests\runtime-boundaries-20261113.log`。
- IPC 修复前的基线 release 容器启用只读根文件系统、cap_drop ALL，仅添加 CHOWN/SETUID/SETGID；Bun 实际 UID 1000。启动、图片转换及下载通过。服务和任务数据全部在唯一 bind 内。
- Docker 内 Chromium 实测 11 项检查通过：原页上传、格式搜索和选择、任务选项、提交和轮询、ID 下载、保存按钮请求契约、页面任务编号独立、本地字体、390px 手机无溢出、无外网资源、无 JavaScript 异常。
- 浏览器报告：`F:\open-service\target\convertx-browser\evidence\browser-report.json`。截图：同目录 `desktop-result.png`、`mobile-upload.png`。

接口回归覆盖 DOC/DOCX→PDF、Markdown→DOCX/PDF、DOCX/PDF→Markdown、JPEG/PNG/WebP 六个互转方向、MP4 压缩、WAV→MP3/FLAC/M4A，以及真实字节数、UTF-8 下载文件名、跨用户拒绝、两个任务页面、同名上传、失败/部分成功、全局并发 2 和任务取消。运行时回归覆盖中文 Word 表格、隔离 HOME/TMP/XDG/cwd、不继承自由参数、取消含 SIGTERM 忽略孙进程、hardlink/symlink/覆盖/路径拒绝及八类恶意 DOCX。

浏览器使用私有测试代理注入合成用户，保存接口为请求契约验证。该报告本身不将模拟保存算作真实网盘保存；后续实际 Core 文档联合结果见下方 IPC 修复补充。

本轮发现并修复的真实问题：LibreOffice X11 环境变量导致 exit 0 无产物；ImageMagick 列表资源阈值误拒单图；Debian Pandoc 沙箱缺 DOCX 内置模板；MD/Markdown 别名预校验不一致；浏览器 multipart 表单字段被解析为数组。修复后分别以真实产物或浏览器闭环验证。

所有本次测试容器采用 --rm，浏览器 worker 及专用网络在核对名称、镜像、target 挂载后已停止并移除。没有停止其他项目或生产容器，没有删除文件或镜像，没有修改 .env、密钥、主库或 Git 历史。

保留项（用户可自行处理；大小为核对时实际文件字节，不代表镜像独占磁盘）：

| 路径/镜像 | 大小 | 用途与保留建议 |
| --- | ---: | --- |
| `F:\open-service\target\convertx-browser` | 20,972,902 字节，1086 文件 | 合成 worker 数据、隔离浏览器 profile、截图与 JSON。可保留截图/JSON/日志后自行删临时 profile 和 worker-data |
| `F:\open-service\target\convertx-tests` | 57,317,883 字节，3135 文件 | 合成格式样例、任务产物、LO profile 和验证日志。可保留日志后自行删样例数据 |
| `open-service-convertx:0.20.0` | 2.44 GB | 正式源码镜像，保留 |
| `open-service-convertx-test:0.20.0` | 2.43 GB | 可重复测试镜像，按需保留 |
| `open-service-convertx-runtime:0.20.0` | 2.27 GB | 本轮引擎隔离验证基础镜像，正式 Compose 不引用，可按需处理 |

以上镜像大量共享基础层，不能将展示大小直接相加作为可释放空间。正式 `services/toolbox/convertx/upstream` 和 `data` 不在删除清单。

## 点号用户目录兼容补充

Core 的 `sanitize_email_to_dir` 保留点号。worker 身份与工作区改为共用 `isSafeStorageDir`，保留 `admin_qq.com`、`754515922_qq.com` 的原名；任务 ID 的原正则未放宽。单独的 `.`/`..`、分隔符、冒号和控制字符仍拒绝。

定向回归使用 Docker 容器内真实 loopback HTTP：两个目录均完成页面建任务、WAV 上传、FFmpeg 转 FLAC、元数据与字节下载；运行时目录读写也保留原名，替换为下划线目录不能访问同任务。5 项通过、0 失败、63 次断言，3.07 秒；容器上限 384 MiB、1 CPU，网络 none，结束自动移除。

证据：`F:\open-service\target\convertx-tests\dotted-storage-20261113\test-output.log`、`build-output.log`；合成文件位于同目录 `users\admin_qq.com` 与 `users\754515922_qq.com`。随后串行缓存重建最终 release，Tailwind 和 TypeScript 检查通过；未启动生产实例，没有遗留本次测试容器或新网络。
## LibreOffice 只读根与 IPC 补充

联合验收发现原 `/usr/bin/soffice` 经 oosplash 启动，LibreOffice 7.4 启动器仅检查硬编码的 `/tmp`、`/var/tmp`，在只读根下先报 `no valid pipe path found`；仅修改 TMPDIR 不能解决。现在固定调用同版本 `/usr/lib/libreoffice/program/soffice.bin`，以官方 `-env:OSL_SOCKET_PATH` 使用 `/workspace/.ipc/<全局任务ID>`。短目录校验全部祖先，owner 普通文件绑定原任务 root；不同归属、链接和越界均拒绝。HOME/TMP/XDG 和任务 LO profile 原布局不变，只有官方正常重启码 81 允许一次重新启动。

实际验证使用固定合成用户名 `admin_qq.com` 和 118 字符点号用户名；UID/GID 1000、只读容器根、cap_drop ALL、512 MiB、1 CPU、network none，源 DOCX 复用联合验收失败样例，未接触真实数据库：

- DOCX→PDF 在两个用户名下均通过，产物 18,595 字节。
- 长用户名 DOC→PDF 通过，19,001 字节。
- 长用户名 Markdown→DOCX/PDF 均通过，分别 5,552 / 22,494 字节。
- IPC owner 不符、symlink 和越界三项均拒绝，socket 最坏长度低于 Linux 的 108 字节限制。
- 公共包装器的环境隔离、进程组 SIGKILL 取消和中文 GFM 表格相关回归：3 pass、0 fail、26 断言。
- 最终镜像重新构建，Tailwind 与 TypeScript 检查通过；本次所有独立测试容器均 --rm 结束，没有创建网络或停止联合验收的 worker。

专用回归脚本：`tests/libreoffice-readonly.ts`，需以 UID 1000 和只读根运行，并只读提供 `/fixtures/中文文档.docx`、`/legacy-fixtures/中文文档.doc`。它使用合成任务目录，应给每次运行一个新的空 `/workspace` 测试挂载。

证据：`F:\open-service\target\convertx-tests\libreoffice-readonly-20261113-fixed\test-output.log`、同目录 `build-output.log`，以及 `F:\open-service\target\convertx-tests\libreoffice-related-20261113\test-output.log`。

新镜像随后由集成流程替换专用测试 worker：133 项真实 HTTP 检查通过，DOCX→PDF、Markdown→DOCX 均经 Core 上传、worker 转换、下载、Core 保存至 Drive，并通过文件哈希以及 PDF/DOCX 中文内容验证。证据：`F:\open-service\target\toolbox-integration-toolbox-1794573001820\client-output\documents\integration-report.json`。这部分为真实 Core→Drive 联合验收，不是浏览器按钮模拟。
