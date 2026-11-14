# 工具箱源码与服务

两个应用均在完整固定版本源码上完成项目适配，由本目录 Dockerfile COPY 本地代码构建自有镜像：

- `convertx/upstream`：ConvertX v0.20.0，提交 `42224e3f1f1ad0eb6e6d2bac661a5b3f2b2a2976`。
- `it-tools/upstream`：IT-Tools 扩展版，提交 `b5eace85dbdb247f832b2aa9967b9d570a84d1ce`。

来源分别为 [C4illin/ConvertX](https://github.com/C4illin/ConvertX) 与 [sharevb/it-tools](https://github.com/sharevb/it-tools)。源码从固定 Git 提交导出，不含嵌套 Git 仓库，保留上游许可、锁文件和其余未开放源码，构建时不再另取应用代码覆盖修改。

| 应用 | 门户入口 | 内部服务 | 已通过的独立检查 |
| --- | --- | --- | --- |
| [ConvertX](convertx/README.md) | `/toolbox/convert/` | `open-service-convertx:3000` | 基线 42 测试/11 Chromium，点号目录与只读根 LibreOffice IPC 回归；真实 Core/Drive 非文档 221、文档 133 项 HTTP |
| [IT-Tools](it-tools/README.md) | `/toolbox/data/` | `open-service-it-tools:8080` | 基线 lint/完整 typecheck、83 单测/11 Chromium；最终布局 SFC/构建、UI 4 组、真实 Core HTTP 20 项/手机 3 组 |

ConvertX 使用 Core 注入身份，任务与命令 cwd/HOME/tmp/cache 位于唯一项目挂载 `convertx/data`，转换结果由 Core 拉取后交 Drive 保存；没有第二套账号，不挂整块网盘或 Docker socket。IT-Tools 是只读非 root 静态服务，仅 `it-tools/runtime` 绑定 `/tmp`，工具输入与 JWT 密钥在浏览器内存中处理。两个应用保留完整子路径，统一使用项目本地字体，均不发布宿主端口。

真实门户 Chromium 8 组已通过：实际 UI 上传 PNG→WebP→保存网盘、JSON 切页保留、退出/换号清空与任务隔离、三应用 9 字体 face、本地资源和手机布局。276 请求中公网请求和脚本错误均为 0。Core、ConvertX、IT-Tools 新镜像已运行，生产健康/鉴权和公网入口核对通过，Applio 已与其余五服务使用同一项目标签；镜像及证据见 [交接文档](../../docs/HANDOFF.md)。

最终 JSON 高级选项/Schema 默认收起，真实 Core 390px/iframe 314px 下输入首屏可见。最后完整 vue-tsc 复核在 2 GiB heap/约 2.5 GiB 容器下 OOM exit 134、没有类型诊断，因此不把本轮完整类型检查记为通过；基线检查与本轮 SFC/生产构建/实际浏览器结果分别记录。旧文档和数据接口暂保留，格式、边界和全部证据见 [适配记录](../../docs/TOOLBOX_ADAPTATION.md) 及各服务 README。
