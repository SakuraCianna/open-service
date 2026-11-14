# 网盘基础体验

本批包含站内确认、多选删除、跨目录移动、PDF 预览及同目录预览切换。搜索、回收站、ZIP 和上传任务持久化另行排期。

## 使用与边界

- 文件列表可多选、全选当前筛选结果或清空选择。单项操作保留其他已选文件；批量操作逐项展示失败，重试只处理失败项。
- 文件和账号删除使用站内确认框；取消不发送删除请求，执行中禁止重复提交。文件删除仍为永久删除，本批没有改成回收站。
- 移动选择器浏览当前区域内已有文件夹，可返回根目录或上一级。好友仅可修改个人区；管理员也可在公共区内移动。本批不提供跨个人/公共区域或跨账号移动。
- 移动路径使用文件列表返回的精确拼写；拒绝 Windows 大小写别名，防止绕过自身子目录检查。既有分享与上传记录中的路径别名仍按实际文件/目录身份处理。
- 文件和目录同名时使用 `(1)`、`(2)` 后缀，兼顾未完成上传的名称预留，不覆盖目标。含未完成上传的源文件或目录暂不移动。
- 移动不重复收取容量；成功后刷新显示统计。源路径及其后代的分享记录在实际修改前撤销，移回原处也不会复活旧链接。同目录操作为空操作，不撤销分享。执行失败可能已撤销分享，不自动恢复。
- PDF 使用已有带鉴权、支持 Range 的内联下载接口。预览可用按钮或左右键切换当前目录的可预览文件，Esc 关闭；音视频切换时停止旧媒体。文本仍限制 256 KiB 并取消过期请求，切换账号/目录关闭旧预览和操作窗口。

## 移动接口

`POST /api/drive/move` 经 Core 原有鉴权代理转给内部 Drive：

```json
{"scope":"personal","paths":["song.wav","album"],"target_dir":"archive"}
```

有效批次返回 HTTP 200，即使个别项目失败；调用方必须检查 `results`、`succeeded` 和 `failed`。

```json
{
  "results": [
    {"path":"song.wav","ok":true,"rel_path":"archive/song(1).wav","filename":"song(1).wav"},
    {"path":"album","ok":false,"error":"...","code":"drive.move_upload_active","params":{}}
  ],
  "succeeded":1,
  "failed":1
}
```

权限、根目录、越界路径、无效目标、重复及父子重叠源在批次开始前拒绝；源不存在、上传占用或文件系统失败作为单项结果返回。所有路径及目录子项拒绝链接、重定向和特殊文件，不新增执行用户命令的入口。

Linux 优先使用 `RENAME_NOREPLACE` 原子移动。Windows Docker 绑定目录实测不支持该标志，兼容方式为独占创建目录、硬链接发布完整目标，再清理身份匹配的源文件。发布失败仅回滚本次创建项；清理源失败保留完整目标，返回 `drive.move_cleanup_incomplete`，`params.path` 指明目标。此时源可能已部分清理，需要检查两处内容；接口不承诺整个批次为原子事务。

## Docker 验证

```powershell
.\manage.ps1 test-rust
.\manage.ps1 test-web
.\manage.ps1 test-drive
```

`test-drive` 在工具容器内编译并启动真实 Core/Drive，使用随机端口、虚构账号、隔离数据库和 `target` 下的文件，通过 HTTP 检查移动、名称预留、分享失效、权限、链接拒绝及 PDF/Range。SMTP 保持未配置，服务进程在结束时退出。编译产物留在临时容器，不复制到宿主机 `target/debug`。

浏览器专项使用生产构建与本地契约模拟 API；真实 Core/Drive HTTP 检查独立运行，两者不混称为完整真实浏览器联合。本批不修改数据库结构或实际 `.env`，不自动更新正在承载入口的容器。

## 2026-11-14 验证结果

- Docker 内完整 Rust 回归 134 项通过：Core 94、Drive 40；包括 14 项新增移动边界测试。双语错误目录检查 2 项通过。
- TypeScript/Vite 构建及完整前端回归 31 项通过，0 失败、0 跳过。包含真实 PDF 显示、音频停止、文本上限与取消、部分失败重试、独立行操作保留选择、双语和 314px 布局。
- 真实 Core→Drive 流程通过 91 次 HTTP 检查。Windows 绑定目录的 Unicode 大小写别名分支实际执行，覆盖自身子目录拒绝、旧别名分享永久失效和旧上传记录保护；没有仅依靠模拟判断文件系统行为。
- 修复测试中的页面导航与异步目录加载等待，保留全部原有断言；没有删测试或跳过失败场景。修改后的前端完整回归重新执行通过。
- `manage.ps1` 语法与工具 Compose 配置检查通过；新增改动的暂存区 Gitleaks 扫描无泄漏命中。

本轮日志在 `target/drive-experience/backend-release.log`、`web-release.log`；真实接口报告在 `backend-final/drive-integration-90458fcf5e6d4866b61e742b5378bcfb/report.json`，314px 截图在 `release-web/frontend-tests/drive-experience-review-314.png`。这些是可清理的本地验证产物，结论保留于本页。
