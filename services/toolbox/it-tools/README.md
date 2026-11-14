# IT-Tools 门户适配

基线为 [sharevb/it-tools](https://github.com/sharevb/it-tools/tree/b5eace85dbdb247f832b2aa9967b9d570a84d1ce)，提交 `b5eace85dbdb247f832b2aa9967b9d570a84d1ce`。保留完整 `upstream` 源码、GPL-3.0 许可、Node 24、pnpm 12.6.0 和上游锁文件；算法与工具界面继续使用 Vue 实现。

## 接入约定

- 内部服务 `open-service-it-tools:8080`，Core 对 `/toolbox/data/` 全路径鉴权后保留前缀转发。没有第二套用户账号。
- `/toolbox/data` 重定向至带斜杠入口；工具深链刷新返回应用；缺失静态文件真实返回 404。`/healthz` 为内部健康检查。
- 服务不发布宿主端口，不挂用户文件或 Docker socket。镜像以 `101:101` 运行，支持 `read_only: true`；唯一可写路径为 `/tmp`，可绑定项目 `services/toolbox/it-tools/runtime`。Nginx PID、请求及代理临时目录都在 `/tmp`，日志到 stdout/stderr，访问日志不记录 query、Referer 或 Cookie。HTML 和配置使用 `no-cache` 校验，带哈希代码与字体使用一年 immutable 缓存；动态 gzip 携带 `Vary: Accept-Encoding`，Range 206 保持原始未压缩字节。
- `BASE_URL=/toolbox/data/`、`PORT=8080` 在镜像构建时生成固定 Nginx 配置。启动直接执行 Nginx，不运行基础镜像的配置修改脚本，不要求 `/etc/nginx` 可写。更换前缀或端口需要重新构建并验证，不通过运行时环境覆盖。
- 父门户退出或切换账号时销毁 iframe；新文档不恢复上一文档输入。子应用不向父页面发送 token、密钥或数据。

## 工具范围和隐私

编译入口 `upstream/src/tools/index.ts` 明确导入 19 个上游工具目录：JSON 格式化、编辑、压缩、比较；JSON 与 YAML/TOML/CSV 双向转换；JWT 生成和解析验签；Base64 文本及十六进制；URL 编码；时间戳；哈希；UUID；随机密码。

`public/tools-filter.json` 另外使用 `excludeToolsFilterRegex: ".*"` 与带首尾锚点的精确 include。include 按上游规则优先于 exclude。运行时配置只能在编译池内筛选；运行时隐藏并不等于构建裁剪。未选源码和全部锁定依赖仍保留；工具级语言消息单独限定在这 19 个目录和中英文，基础语言文件及公共静态资源未声称全部裁剪。AI、FFmpeg、OCR 和外部服务工具不在编译入口。

JWT 使用上游 `jose.SignJWT`、`jose.jwtVerify`，第一版仅开放 HS256、RS256。验签限制算法和密钥类型，拒绝错误密钥、篡改和 RSA 公钥充当 HMAC 密钥的混淆；只有完成验证才显示成功。

工具输入默认只存当前组件内存，不写 URL、history、localStorage、sessionStorage 或统计。`queryParams.ts` 仅允许收藏、缩进、显示选项等非内容偏好写入带命名空间的 localStorage；JSON 原文、Schema 内容、JWT token/载荷/密钥均不在此白名单。启动时清理上游已知的旧 JSON 内容存储键。统计插件强制关闭，默认不请求公网 JSON Schema 目录；Schema 可手动粘贴或显式提供地址。

三份配置并行读取，各自 10 秒超时，HTTP/JSON/结构异常也回退到内置安全配置。失败时显示“重试配置”，点击后在当前页面应用结果，不刷新或丢弃输入。分包失败显示手动重试与明确的“刷新并清空输入”；不自动 reload。PWA 构建和 SW 注册已关闭，只注销本应用 scope 的旧注册。

## 主题和字体

布局去掉重复站点侧栏、赞助和冗余顶栏，保留搜索、分类、收藏与关于/许可入口。蓝白浅色使用本地 Google Sans、Google Sans Code、Noto Sans SC。

根目录构建时 Dockerfile 执行以下本地 COPY：

```dockerfile
COPY gateway/web/public/fonts ./public/fonts
COPY gateway/web/src/fonts.css ./public/portal-fonts.css
```

随后将 CSS 的 `url(/fonts/` 改为 `url(./fonts/`，HTML 通过同源 `portal-fonts.css` 加载；字体最终在 `/toolbox/data/fonts/`。没有字体 data URL，也不需要门户 `/fonts` 路由或公网字体 CDN。上游许可复制为 `LICENSE.txt` 并从关于入口提供。

## Docker 构建与检查

从项目根目录执行，宿主机不需要 Node、npm 或 pnpm：

```powershell
docker build --pull=false --target checks -f services/toolbox/it-tools/Dockerfile -t open-service-it-tools-checks:local .
docker build --pull=false -f services/toolbox/it-tools/Dockerfile -t open-service-it-tools:local .
```

实际默认基础镜像：

- Node：`node:24-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1`。
- Nginx：`nginx:alpine@sha256:4a73073bd557c65b759505da037898b61f1be6cbcc3c2c3aeac22d2a470c1752`。这是本次明确替换的运行层；上游原固定摘要为 `nginxinc/nginx-unprivileged:stable-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03`。现有官方镜像的 RepoDigest 已核对，运行用户与可写目录由本项目配置。

构建只 COPY 项目内应用源码，不从 GitHub 重新获取另一份应用。`NODE_IMAGE`、`NGINX_IMAGE` 构建参数可用于相同官方摘要的镜像站来源，不改全局代理。依赖安装仍为 `pnpm install --ignore-scripts --frozen-lockfile`。

`checks` 执行完整 lint、完整 vue-tsc，以及 JSON、Schema、CSV、哈希、随机密码的 7 组定向测试；JWT 的签名与验签通过下面的真实 Chromium 检查覆盖。

## Chromium 验证

`tests/browser-smoke.mjs` 使用现有 Docker 测试镜像中的 Chromium 和 Node 标准库 CDP，不安装宿主依赖。测试服务不发布端口，根文件系统只读，仅绑定临时运行目录；测试脚本通过临时本地代理挂起三份配置，并阻断、记录任何公网请求。

测试容器与静态服务加入同一隔离 Docker 网络后，运行：

```powershell
docker run --rm --network open-service-it-tools-smoke --entrypoint node `
  --mount 'type=bind,source=F:/open-service/services/toolbox/it-tools/tests,target=/test,readonly' `
  --mount 'type=bind,source=F:/open-service/services/toolbox/it-tools/tests/results,target=/reports' `
  -e IT_TOOLS_URL=http://it-tools-smoke-20261113:8080 `
  open-service-tools:local /test/browser-smoke.mjs
```

脚本验证子路径深链、静态 404、资源缓存、gzip 原始字节与 Range、本地字体、配置超时和手动重试、分包错误不自动刷新、输入不持久化、HS256/RS256 正确签名和错误密钥/篡改/算法混淆拒绝、全部 19 个工具入口、搜索分类收藏、手机宽度和无公网请求。验证结果写入 `tests/results/report.json`，截图保存在同目录。门户登录鉴权和真实账号切换仍由 Core/门户联合验收覆盖。

2026-11-13 已完成：Docker 完整 lint 为 0 错误（保留上游 52 条 warning），vue-tsc 通过，定向单元测试 83/83，Chromium 检查 11/11。三配置同时挂起约 10.99 秒后可使用默认工具，手动重试保留输入；iframe 卸载重建没有旧 JSON。实际主 JS 为 331,651 字节，gzip 后 106,760 字节，解码与未压缩内容完全一致，Range 返回 206 原始片段。运行验证使用只读根文件系统、`101:101`、唯一 `/tmp` 绑定与零端口发布。临时服务容器和隔离网络已清理，文件与镜像保留。

### JSON 手机布局复验

JSON 格式化页的排序、反转义、修复、缩进和 Schema 选项改为默认收起的原生“格式选项”，展开后紧凑排布；原文初始高度为 12 行。修改只涉及 `json-viewer.vue` 的模板、样式和初始行数，格式化、校验和隐私脚本未变。

修正后的生产镜像为 `sha256:479dc21531748a3742f328063e91f0f99df563880ab3e546c479daa5484ad2ab`。`tests/json-layout.mjs` 在真实生产产物上通过 4 组针对性 Chromium 检查：314px iframe 首屏、原生键盘展开及紧凑布局、4 个开关/真实键盘缩进/自定义 Schema、桌面布局。报告与四张截图位于 `tests/results/json-layout/`。同条件旧版输入顶部约 905px，不在首屏；新版约 541px，首屏可见约 218px。

经隔离 Core 登录后的真实 390px 门户另通过 3 组手机检查：内嵌宽度 314px，格式选项默认闭合、Schema 隐藏，输入顶部约 540px，首屏可见约 218px；实际键盘输入成功，内外层均无横向溢出，零外网请求和脚本错误。早期 Node 1GB 堆的完整 vue-tsc 未完成，历史日志保留为 `tests/json-layout-typecheck.log`；后续以 4GB Node 堆、6GB 容器完整检查通过，证据见 `target/it-tools-final-typecheck/typecheck-4096.log`。未重复运行不受布局影响的旧 83 项算法与 11 组浏览器检查。

## 统一中英文

2026-11-14：复用 Vue i18n，统一读取 `open-service:locale` 和 `os_locale`；外部 `zh-CN` 映射为内部 `zh`。Naive UI 的文案、日期语言同时切换。先注册偏好监听，再等待语言资源，防止首次加载期间漏掉门户切换。只有独立窗口显示自己的语言按钮，嵌入时跟随门户。

导航、校验反馈、复制/下载、JWT 说明与错误、时间戳格式名称使用当前语言。分类以稳定 ID 保存，输入、密钥、JWT 签名、收藏、展开状态和 iframe 均保留。手机时间戳输入与格式选择自动换行，不扩大页面宽度。

完整 lint 与 vue-tsc 再次通过，保留上游 52 条 lint warning、0 error，见 `target/it-tools-i18n/checks-final.log`；生产构建通过。`tools/test_toolbox_i18n.mjs` 在 Docker Chromium 中与 ConvertX 共通过 8 组检查，包括挂起首个中文分包时切英文、JSON 非法反馈、JWT 密钥和结果保留、314px 双语布局。报告：`target/toolbox-i18n-20261114/reports/report.json`，脚本错误和外网请求均为 0。测试 worker 和网络已清理，证据文件保留。
