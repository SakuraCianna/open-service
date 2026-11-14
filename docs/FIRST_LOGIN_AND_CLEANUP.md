# 首次改密与旧工具清理

好友初始密码保持 `123456`。仍使用初始密码的好友登录后，门户先展示改密弹窗；刷新页面会重新判断，Esc 和遮罩不能跳过，也可以明确退出。新密码与确认密码一致、至少六位且不能仍为初始密码。管理员和已改过密码的好友直接进入门户。

改密使用已登录会话，不需要 SMTP 验证码。成功后保留当前 Cookie 会话，撤销该账号的其他会话；并发改密不能覆盖已经更新的密码，旧密码验证与会话创建之间发生改密时也不能新增旧会话。普通验证码改密流程继续保留。

## 接口

- `POST /api/auth/login` 的 `user` 和 `GET /api/auth/me` 增加 `must_change_password`。
- `POST /api/auth/initial-password` 接收 `{"new_password":"..."}`，成功返回 `{"user":{...}}`，标志为 `false`。仅允许启用且仍用初始密码的当前好友操作。
- 状态由现有密码哈希识别，不新增数据库字段，不批量重置已有密码。标志供门户引导使用，不宣称为所有 API 新增统一改密权限层。

## 清理范围

旧 `DocumentTools`、`DataTools`、Core 自写文档接口及 Python 转换器、对应测试与依赖清单已删除；三个不再使用的子目录 Compose 模板也已删除，统一使用根 Compose。旧文档接口返回 404/405，格式转换和数据工具由现有 ConvertX、IT-Tools 承担。

Core 不再安装旧文档虚拟环境；Rust multipart 特性及五个仅为旧实现使用的依赖已从锁文件移除，没有升级其他依赖。项目内旧 Windows 文档虚拟环境的 861 个文件、约 12 MB 已清理。

真实 ConvertX 验收需要的 `python-docx` 和 `PyMuPDF` 仅保留于 Docker 工具镜像的 `.venv-fixtures`，用于生成 DOCX 和检查 PDF，原有中文文档、网盘保存与哈希断言保留。音频、图片、网盘、模型、字体、数据库及应用上游源码继续使用。

## 验证

2026-11-14 已实际完成：

- Docker Rust 完整回归 136 项通过：Core 96、Drive 40。
- Python 双语目录 2 项、Applio bootstrap 51 项通过。
- TypeScript/Vite 构建和完整前端回归 38 项通过，0 失败、0 跳过。语言资源检查按当前功能命名空间与实际调用验证，废弃词条不再用数量门槛保留。
- 真实 Core→Drive 105 次 HTTP 检查通过，含首次改密、当前 Cookie 保留、其他会话失效及旧文档接口下线。
- 独立 Core、Drive、ConvertX、IT-Tools 与工具 SDK 联调通过 142 次 HTTP 检查，实际完成中文 DOCX→PDF、Markdown→DOCX 及网盘保存/下载校验。
- 新 Core 运行镜像中旧文档环境不存在，`yt-dlp 2026.10.26` 和 Node `26.13.1` 仍可执行。

日志与报告位于 `target/first-login-cleanup`；生产部署的状态核对另记录于交接文档。

## 部署核对

本批代码已更新现有 Core、Drive。公网首页及健康接口为 200，新前端入口 `/assets/index-BhzOBD2v.js` 实际包含首次改密界面；匿名账号及两工具入口为 401，旧文档能力接口为 404。

部署前后的 Core schema 和完整账号行摘要相同，3 个账号均启用，实际 `.env` 摘要相同。Drive 以只读方式执行 `quick_check` 为 `ok`，分享版本字段保留。Caddy、ConvertX、IT-Tools 容器身份未变；Applio 镜像保留。Core 镜像为 `c184bd23d71e…`，Drive 为 `6e534fa59a69…`。

部署状态在 `target/first-login-cleanup/deployment.json`、`core-after.json`、`drive-db-after.json`。验证栈、工具容器及本轮工具/候选标签已清理，替换下来的旧 Core/Drive 镜像已移除。
