# IT-Tools 门户适配

工具页顶栏提供“返回工具列表”，在当前 iframe 内回到目录；首页标题也可返回首页。关于页面、入口、命令面板条目和专用文案已移除，旧 `/toolbox/data/about` 深链重定向到目录，不保留独立页面。

基于 [sharevb/it-tools](https://github.com/sharevb/it-tools)，初始提交 `b5eace85dbdb247f832b2aa9967b9d570a84d1ce`。保留完整 `upstream/`、[GPL-3.0 许可证](upstream/LICENSE)、Node 24、pnpm 12.6.0 和上游锁文件，算法与工具界面沿用 Vue 实现。Dockerfile 复制本地源码构建，不再从远程覆盖应用代码。

## 入口与静态服务

Core 鉴权后将 `/toolbox/data/` 全路径转发给 `open-service-it-tools:8080`，没有第二套账号。无斜杠入口重定向，深链刷新返回应用，缺失静态文件返回 404；`/healthz` 为内部健康检查。不发布宿主端口，不挂用户文件或 Docker socket。

Nginx 以 `101:101` 运行，容器根只读；唯一可写路径 `/tmp` 绑定项目 `runtime/`，保存 PID 和请求/代理临时文件。日志到 stdout/stderr，访问日志不记录 query、Referer 或 Cookie。HTML/配置采用 `no-cache`，哈希代码和字体采用一年 immutable 缓存，gzip 携带 `Vary: Accept-Encoding`，Range 206 返回原始未压缩字节。

`BASE_URL=/toolbox/data/`、`PORT=8080` 在构建时生成 Nginx 配置，运行时直接启动 Nginx，不执行修改 `/etc/nginx` 的初始化脚本。更换前缀或端口需要重新构建。构建固定官方基础镜像摘要，允许通过 `NODE_IMAGE`、`NGINX_IMAGE` 指向同一摘要的镜像站，依赖使用 `pnpm install --ignore-scripts --frozen-lockfile`。

## 工具与隐私

`upstream/src/tools/index.ts` 明确编译 19 个目录：JSON 格式化、编辑、压缩、比较；JSON 与 YAML/TOML/CSV 双向转换；JWT 生成、解析验签；Base64 文本和十六进制；URL 编码；时间戳；哈希；UUID；随机密码。

`public/tools-filter.json` 以精确 include 和全量 exclude 筛选；按上游约定 include 优先。运行时配置只能选择编译池内工具，隐藏不等于构建裁剪，未选源码与锁定依赖仍保留。AI、FFmpeg、OCR 和外部服务工具不在编译入口。

JWT 使用 `jose.SignJWT`、`jose.jwtVerify`，仅开放 HS256、RS256。验签限定算法与密钥类型，拒绝错误密钥、篡改和 RSA 公钥充当 HMAC 密钥；验证完成才显示成功。

输入和密钥默认只保留在组件内存，不写入 URL、history 或浏览器存储。`queryParams.ts` 只允许收藏、缩进和显示等非内容偏好使用命名空间 localStorage；JSON/Schema 原文、JWT token/载荷/密钥不在白名单。启动清理已知旧 JSON 内容存储键，统计强制关闭，默认不请求公网 Schema 目录。Schema 可由用户手动粘贴或显式提供地址。父门户退出/换号销毁 iframe，新文档不恢复上一账号输入，子应用不向父页发送输入或密钥。

三份配置并行读取，各自 10 秒超时，失败回退到安全内置配置；“重试配置”在当前页面应用结果并保留输入。分包失败提供手动重试或“刷新并清空输入”，不自动 reload。PWA/SW 注册关闭，仅注销本应用 scope 的旧注册。

## 界面与构建检查

保留搜索、分类、收藏和关于/许可证入口，移除重复站点导航。Google Sans、Google Sans Code、Noto Sans SC 随镜像复制；`portal-fonts.css` 使用相对 `./fonts/`，在 `/toolbox/data/fonts/` 同源加载。许可证同时以 `LICENSE.txt` 从关于入口提供。

Vue i18n 共用门户语言偏好，外部 `zh-CN` 映射为内部 `zh`。偏好监听先于语言资源加载，Naive UI 文案与日期语言一同切换。只有独立窗口显示自己的语言按钮，嵌入时跟随门户；工具分类使用稳定 ID，切换语言保留输入、JWT、收藏、展开状态与 iframe。JSON 高级格式/Schema 选项默认收起，手机时间戳控件可以换行。

Dockerfile 的 `checks` 阶段运行完整 lint、vue-tsc 和指定算法单测，生产阶段构建静态应用。浏览器测试另覆盖 JWT、存储隐私、配置/分包失败、静态 Range/缓存和窄屏布局；它与 Core 门户鉴权联调分开记录。构建和更新见 [运维](../../../docs/OPERATIONS.md)，验证入口见 [测试](../../../docs/TESTING.md)。
