# Docker 构建与测试

在项目根目录运行 PowerShell 管理入口；本机不需要 Node、Rust、Python 或 FFmpeg。

```powershell
.\manage.ps1 build-web
.\manage.ps1 build
.\manage.ps1 test-web
.\manage.ps1 test-rust
.\manage.ps1 test-python
# 顺序运行以上三组测试
.\manage.ps1 test
```

`build-web` 使用主 Dockerfile 的 `web-builder` 阶段，将构建结果导出至 `gateway/web/dist`。保留旧哈希资源，供已经打开的页面继续加载；不会调用本机 npm。

测试使用独立的 `docker-compose.tools.yml` 和工具镜像，包含 Node 26.13.1、Rust 1.99.1、Chromium、FFmpeg，以及项目内的 Python 文档转换环境。源码按白名单装入镜像，不读取项目 `.env`，不挂载用户文件、数据库、Docker socket 或本机依赖。每次测试的输出都在 `target/docker-tools/<测试名>-<随机值>`，浏览器使用本地模拟 API；测试不会访问真实账号。

`test-web` 先在容器内执行 TypeScript/Vite 构建，再跑工具函数和三组浏览器回归。产物位于该次测试的 `dist`，不会覆盖部署中的前端。`test-rust` 执行 `cargo test --workspace --locked`；`test-python` 执行 Applio bootstrap 与文档转换测试。测试镜像内的 Chromium launcher 使用 `--no-sandbox`，仅用于这些没有业务挂载的一次性测试容器。

生产启动仍使用主编排；以下命令会启动服务：

```powershell
.\manage.ps1 up -PublicBaseUrl https://mashiro.tail13585c.ts.net
```

`run` 是 `up` 的别名。`-PublicBaseUrl` 只传给该次 Compose 进程，不写入 `.env`；不传时使用现有环境配置。`funnel` 继续调用宿主 Tailscale，保持既有网关与映射。
