# Open-Service

基于 **Rust (`Axum` + `Tokio` + `SQLx`)** 与 **React + TypeScript (Node 26, Google Material Design 3)** 构建的个人云与 AI 子服务总控平台，专为 Windows 宿主机 + Docker + Tailscale Funnel 场景设计。

详细架构设计与数据库表结构请查阅 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 核心特性

1. **主从解耦双 Rust 引擎（防 OOM 与极致低内存）**
   * **大服务 (`gateway/core`)**：统一邮箱鉴权、唯一管理员输入好友邮箱生成 **6 位随机初始密码**并通过 **QQ 邮箱 SMTP** 自动发信、6 位邮箱验证码修改/找回密码、宿主机硬件（CPU / 32GB 内存 / 700GB 磁盘 / NVIDIA RTX 4060 8GB 显卡）与子服务容器实时监控、在线用户任务追踪、子服务一键启停开关。
   * **独立网盘子服务 (`services/drive`)**：按用户邮箱物理隔离目录（默认每人 **50GB 配额**，管理员可动态调整）+ 全员只读公共资源区、多级文件夹、**8MB 分片断点续传上传**、**流式 SHA-256 完整性校验**、**HTTP `Range` (`206 Partial Content`) 断点下载**、以及**免登录公开分享链接（最晚 7 天过期）**。
2. **单人 GPU 应用沙盒隔离（如 `services/applio`）**
   * 采用“先到先得独占锁 + 动态挂载个人网盘 `applio/` 子目录 + **连续 30 分钟无操作自动关停容器释放 8GB 显存** + 管理员一键强制踢出/启停”机制。
3. **Google Material Design 3 前端**
   * 基于 **Node `26.13.1` + React 19 + TypeScript + Tailwind CSS** 开发，全局采用 **Google Sans / Google Sans Mono** 字体体系，编译后由后端直接静态托管，零 Node 运行时内存开销。

## 快速开始

1. 检查并修改 `.env` 中的配置（特别是唯一管理员邮箱 `ADMIN_EMAIL`、初始密码 `ADMIN_INITIAL_PASSWORD` 以及 QQ 邮箱 16 位授权码 `SMTP_AUTH_CODE`）。
2. 一键构建并启动全套 Docker 服务：
   ```powershell
   .\manage.ps1 up
   ```
3. 开启 Tailscale Funnel 映射至公网供好友访问：
   ```powershell
   .\manage.ps1 funnel
   ```
