# 工具箱源码适配

2026-11-14：ConvertX 与 IT-Tools 已有本地源码、自建镜像及隔离真实 Core/Drive/门户联合验收；本轮中英文候选又完成引擎、边界和浏览器回归。源码与候选检查不代表已更新生产服务，实际运行镜像与部署进度见 [HANDOFF.md](HANDOFF.md)。

## 已取到本地的源码

| 用途 | 上游与版本 | 固定提交 | 本地源码目录 |
| --- | --- | --- | --- |
| 文档、图片、音视频格式转换 | [ConvertX v0.20.0](https://github.com/C4illin/ConvertX/tree/v0.20.0) | `42224e3f1f1ad0eb6e6d2bac661a5b3f2b2a2976` | `services/toolbox/convertx/upstream` |
| JSON、JWT、编码及日常数据工具 | [IT-Tools 扩展版](https://github.com/sharevb/it-tools/tree/b5eace85dbdb247f832b2aa9967b9d570a84d1ce) | `b5eace85dbdb247f832b2aa9967b9d570a84d1ce` | `services/toolbox/it-tools/upstream` |

完整源码从固定提交导出到上述目录，可直接编辑；没有嵌套 `.git` 或 gitlink，保留上游许可文件与锁文件。`target/upstream` 的独立 Git checkout 只是获取/核对缓存，正式修改位于 `services/toolbox`。两个 Dockerfile 均 COPY 本地源码，不在构建时另取应用代码覆盖修改。

## 入口与部署

仍为主 Core 加横向子容器。Caddy 只反代 Core；Core 对工具页面、资源、上传和下载鉴权，保留完整前缀转发。新增 Compose 服务仅加入内部 `core-tools` 网络，不发布宿主端口或挂 Docker socket：

| 门户入口 | 内部服务 | 唯一可写项目挂载 |
| --- | --- | --- |
| `/toolbox/convert/` | `open-service-convertx:3000` | `services/toolbox/convertx/data` → `/workspace` |
| `/toolbox/data/` | `open-service-it-tools:8080` | `services/toolbox/it-tools/runtime` → `/tmp` |

Core 环境变量为 `CONVERTX_INTERNAL_URL`、`IT_TOOLS_INTERNAL_URL`。ConvertX 固定 `WEBROOT=/toolbox/convert`；IT-Tools 的 `BASE_URL=/toolbox/data/` 和端口在构建时渲染到只读 Nginx 配置，更改前缀需重新构建，运行时只改环境变量不会生效。无尾斜杠入口跳转到带斜杠入口。

门户四个入口为格式转换、音频编辑、图片处理、数据工具，音频波形编辑和本地图片对比保留。两个第三方应用去掉重复站点导航和登录，统一蓝白主题及本地 Google Sans / Google Sans Code / Noto Sans SC；保留格式搜索、任务、分类、收藏、关于/许可入口。避免不必要的辅助标签和说明，让布局本身发挥解释作用。

语言偏好与门户共用 `open-service:locale`、`os_locale` 和 `open-service:locale` 事件，取值仅 `zh-CN`、`en`；独立窗口与 iframe 使用同一偏好。Core 校验 Cookie/请求语言后注入 `x-open-service-locale`，浏览器同名头不能覆盖，门户 Cookie/Token 不透传。语言切换不改变 iframe src、job/file ID 或工具输入，也不迁移业务数据库。

## ConvertX

Core 丢弃客户端伪造的身份头后，注入 `x-open-service-user-id` 和 `x-open-service-storage-dir`。worker 除内部 health 外每次检查身份，任务归属同时绑定用户 ID 和目录名，没有第二套账号、Cookie 或 JWT，也不以 Cookie 隐式选择任务。新增 worker 数据库位于 `/workspace/service/convertx.sqlite`，不迁移 Core 主库。

每任务为 `/workspace/users/<storage_dir>/jobs/<id>/{input,output,runtime}`，数据库及 WAL/SHM、输入/输出、命令 cwd、HOME/TMP/XDG 和 LibreOffice profile 均位于唯一项目挂载。转换器统一使用固定可执行文件和 argv，不接受 shell 或自由 FFmpeg 参数；检查各级路径、链接、归档成员和有效产物。单文件上限 512 MiB，每任务最多 100 个文件，全局并发 2。取消终止对应命令进程组；任务区分成功、部分成功、失败、取消和重启中断。

LibreOffice 只读根下的启动器硬编码 `/tmp` 问题已通过真实联合发现并修复：固定调用同版本 `soffice.bin`，用官方 `-env:OSL_SOCKET_PATH=/workspace/.ipc/<全局任务ID>` 设置短 IPC 目录。owner 记录绑定原任务 root，拒绝祖先链接、归属不符和越界；HOME/TMP/profile 保持原布局，正常首启重启码 81 仅允许一次重试，其他失败不重试。非 root/只读根、118 字符用户目录的五文档方向、IPC 边界及环境/取消/GFM 回归均有实际产物验证。

首批实际验证的方向：

- DOC/DOCX → PDF；DOCX → Markdown；Markdown → DOCX/PDF；PDF → Markdown。
- JPEG/PNG/WebP 互转及原格式压缩；MP4 → MP4 压缩；WAV/MP3/FLAC/M4A 互转。
- 压缩选项按任务保存，支持体积/画质预设、分辨率及图片质量，不写全局进程参数。

引擎为 LibreOffice Writer、Pandoc、MarkItDown 0.1.9、ImageMagick、FFmpeg。Markdown 输出文档时不读取本地或远程图片；扫描 PDF 无 OCR，PDF→Word、复杂版式无损和冷门转换器未开放。

下载接受任务/产物 ID，不接受绝对路径。结果元数据与下载内部接口均核对归属；“保存到网盘”同源调用 `POST /api/toolbox/convert/save`，Core 再流式读取结果、写项目任务暂存并调用 Drive，复用配额、同名 `(1)/(2)` 与版本规则。worker 不直接写整块网盘。

中英文 SSR 只使用可信请求头。`public/i18n.js` 同时供服务器和浏览器使用，客户端只修改 `data-i18n*` 绑定的文字、占位符、按钮文字和无障碍标签；文件名、文件 ID、已选目标格式值和压缩参数不改写。日期按所选语言及上海时区显示。

`src/helpers/coreMessages.ts` 从共享 Rust 消息目录筛选保存相关的 Core 错误，作为转义 `<` 的 `application/json` 内嵌页面，不增加在线请求。配额、权限和 `conversion.*` 等错误保留 `code/params`，切换语言后仍显示同一语义。保存的 `saving/saved` 状态由文件 ID 记录，每次轮询替换结果区域后重新应用；重试清旧错误，网络异常使用保存失败提示。现有 SSR 对文件名和引擎详情转义，动态翻译使用 `textContent`。

构建保留 Bun 1.4.4 和锁文件，运行根只读，启动脚本仅初始化项目挂载后降至 UID/GID 1000，转换子进程也以该用户运行。详情、接口和限制见 [ConvertX README](../services/toolbox/convertx/README.md)。

## IT-Tools

编译入口明确导入 19 个上游工具目录，工具级语言消息也限制在这些目录和中英文；保留其余上游源码和锁定依赖供后续维护。运行时 `exclude=.*` 加带首尾锚点的精确 include，只能在编译池内筛选，不能把运行时隐藏当作构建裁剪。

首批包含 JSON 格式化/编辑/压缩/比较、JSON↔YAML/TOML/CSV、JWT 生成与解析验签、Base64/十六进制、URL、时间戳、哈希、UUID 和密码。JWT 使用上游 jose，第一版仅 HS256/RS256，限制算法与密钥类型，错误密钥、篡改及 RSA/HMAC 混淆均拒绝。

输入只存当前组件内存，不写 URL、history、localStorage/sessionStorage、日志或统计；收藏、缩进等无内容偏好可以持久化。退出或切账号由门户卸载 iframe，重新进入不恢复旧文档。三份配置并行请求并各设 10 秒超时，错误回退到内置配置；手动重试保留输入，分包更新不自动 reload。PWA/SW、统计和默认公网 Schema 请求关闭。

语言继续使用 Vue i18n，外部 `zh-CN` 对应上游内部 `zh`。Naive UI 的 locale 与 date-locale 随语言更新，路由和输入组件不以语言为 key。偏好事件先于首次异步语言加载注册，加载代次使较早请求不能覆盖最后一次选择；普通工具内容与 JWT 密钥不会写入语言偏好。

JSON 高级选项与 Schema 默认收起，格式输入区直接可用，保留展开后的原生控件。真实 Core 手机检查中，390px 门户内 iframe 为 314px、无横向溢出，输入首屏可见约 218px，真实键入正常。

Node 24 / pnpm 12.6.0 构建，Nginx 以非 root `101:101`、只读根运行，PID 和请求临时目录在 `/tmp`。HTML/配置 `no-cache`，哈希资源和字体一年 immutable；gzip 携带 Vary，Range 206 保留未压缩原始字节。详情见 [IT-Tools README](../services/toolbox/it-tools/README.md)。

## 已完成与待验

| 层次 | 已完成的实际检查 | 后续或限制 |
| --- | --- | --- |
| ConvertX worker | 基线 42 项测试/242 次断言与独立 Chromium 11 项；点号目录 HTTP/runtime 5 项/63 断言；最终 LibreOffice IPC 回归及 TypeScript/CSS 构建。真实 Core/Drive 非文档 221、文档 133 项 HTTP 通过 | 更复杂文档按样例验证；OCR、PDF→Word、冷门转换器未开放 |
| IT-Tools 静态应用 | 基线 lint 0 错误（52 条上游 warning）、完整 vue-tsc、83 项单测与独立 Chromium 11 组；最终 JSON 布局的 SFC/生产构建、4 组定向 UI、真实 Core HTTP 20 项及手机 3 组通过；后续完整 vue-tsc 以 4 GiB heap、6 GiB 容器通过，本轮 i18n 的完整 lint/typecheck/生产构建也通过 | 早期 2 GiB heap/约 2.5 GiB 容器的 OOM 已由后续完整检查补齐，无需跳过类型检查 |
| 门户与编排 | 既有真实 Chromium 8 组：登录默认转换、PNG→WebP→保存 Drive、JSON 切页保留、三应用 9 本地字体 face、390/314px 布局、退出卸载/换号隔离；276 请求无公网/脚本错误。既有运行镜像、生产健康/鉴权/公网入口及 Applio 同项目归组已核对 | 本轮 i18n 候选的生产部署另以运行镜像表为准；更多设备/特殊文件按需补样例 |
| 本轮中英文候选 | ConvertX 51 项真实引擎/目录边界回归；Chromium 8 组覆盖首次语言包请求中切换、JSON 输入与错误、JWT 输入/验签、ConvertX 上传/已选格式/job 保留、真实 FFmpeg 转换中切换、保存错误重译/重试及 314px 布局，报告无脚本异常或公网请求 | 本轮浏览器的保存错误/重试为 Core 响应契约模拟；实际保存、哈希及配额沿用下面分别列出的真实 Core→Drive 联合证据 |

报告见 [ConvertX VALIDATION](../services/toolbox/convertx/VALIDATION.md) 及 IT-Tools README。真实联合证据位于 `target/toolbox-integration-toolbox-1794573001820` 下 `client-output/{non-documents,documents,it-final}/integration-report.json`、`browser-output/toolbox-browser/report.json` 和 `browser-output/toolbox-mobile-final/report.json`。早期 OOM 日志为 `target/it-tools-final-typecheck/typecheck.log`，后续成功的完整复核为同目录 `typecheck-4096.log`；本轮 i18n 检查为 `target/it-tools-i18n/checks-final.log`，八组浏览器报告为 `target/toolbox-i18n-20261114/reports/report.json`。

非文档联合覆盖真实转换/Drive 下载哈希、中文同名 `(1)`、伪造身份、匿名 401、跨 Origin 403、两用户并发视频、Drive 停用 403，以及真实 1 GiB 配额预留后保存 413，临时提交目录清空。文档联合检查 DOCX→PDF、Markdown→DOCX 的真实下载、保存哈希及中文正文/表格。IT-Tools 最终代理包含健康/鉴权、深链、缺失文件 404、gzip 原文及 Range 206。

早期独立浏览器的模拟保存契约与上述真实 Core→Drive 结果分别记录。旧自写 DocumentTools、DataTools、Core 文档接口及其转换器已移除；门户保留音频、图片工具和两个子应用入口。独立浏览器测试继续覆盖音频裁剪、混音、图片转换及下载；ConvertX、IT-Tools 的真实联合检查单独保留。

中文文档联合验收客户端 `tools/test_toolbox_integration.py` 从 Docker 测试镜像运行，使用 `/workspace/tools/.venv-fixtures/bin/python -B /workspace/tools/test_toolbox_integration.py`。该环境仅安装 `requirements-test-fixtures.txt` 中的 python-docx 与 PyMuPDF，分别用于生成 DOCX 样本和检查转换后 PDF 的中文内容，生产 Core 不包含这些包。普通语言目录、Applio bootstrap 和 Drive 回归仍使用系统 `python3`。

运行该客户端时，将独立测试栈的根目录挂载至 `/app`，使其访问隔离的 `gateway/data/core.db`、`storage` 和 `test-output`；`TOOLBOX_TEST_BASE_URL` 指向该栈的 Core 容器地址，并显式设置 `TOOLBOX_TEST_ISOLATED=1`、`TOOLBOX_TEST_RUN_ID` 和该栈的测试账号环境。客户端会修改测试账号及配额，因此这个挂载不能指向实际服务目录。默认用启动客户端的 `sys.executable` 处理文档样本；如从其他 Python 启动，可通过 `TOOLBOX_FIXTURE_PYTHON` 指向测试 SDK 的解释器。

## 候选取舍

[OmniTools](https://github.com/iib0011/omni-tools) 有客户端图片、视频、JSON 和 PDF 小工具，但当前源码的 PDF 转换入口主要接受图片，未提供完整 Office/Markdown 转换链路。FFmpeg 和 Ghostscript WASM 默认从外部 CDN 加载，首次使用受网络和浏览器性能影响，因此本轮优先评估 ConvertX 与 IT-Tools 的组合。

后续继续基于本地源码适配，功能按已通过的格式和浏览器能力开放，不按上游标称工具数量承诺任意互转。

## 2026-11-14 最终双语联合与部署

最终源码镜像 Core `349fb5dc6019…`、Drive `6014479fdd1a…`、ConvertX `d7b0ed5dea53…`、IT-Tools `5f65d29bde2b…` 已完成真实联合并部署。独立新栈使用三个浏览器上下文，64 次 API 与 20 项浏览器检查通过；代码/参数/摘要/Content-Language 一致，未伪造保存接口。覆盖真实配额预留 413→提高隔离配额→同 job/file 保存→Drive 下载哈希、分享替换失效、身份/语言头防伪、输入及 iframe 保留。结果页手机状态不拆单词，完整文件名正常分行，314px 无横溢、无脚本错误和外网请求。

最终报告：`target/frontend-i18n-2fe5b3d4f72f45d5bcdcc557ab65dbcc/reports/verified-summary.json`；字体加载完成后的手机截图：同目录 `real-core-convert-save-en-mobile-font-ready.png`。该栈 6 个容器与网络均已清理，记录 `cleanup.json`。生产运行镜像、健康及匿名权限检查见 `target/i18n-release/after-images.json`、`production-verify.log`、`public-verify.log`；`.env`、SMTP 和用户数据未改。
