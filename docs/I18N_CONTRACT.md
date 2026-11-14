# 中英文界面接入契约

状态：2026-11-14，门户、Rust 后端、工具箱和 Applio 原生界面的语言接入已实现并完成隔离检查。UVR 已通过真实 CUDA 分离、取消及 RVC 回归。本文记录源码契约，实际运行镜像与部署进度以 [HANDOFF.md](HANDOFF.md) 为准。

## 语言和偏好

- 对外仅 `zh-CN`、`en`。浏览器选择顺序：有效的已保存偏好、有效的语言 Cookie、浏览器语言、简体中文。
- localStorage 键：`open-service:locale`。非敏感 Cookie：`os_locale`，`Path=/; SameSite=Lax; Max-Age=31536000`，HTTPS 下增加 `Secure`。不修改 `os_session`。
- 语言偏好跨账号保留；文件、JSON、JWT 密钥等输入仍按原退出/换号逻辑清空。
- 同文档通知使用 `CustomEvent('open-service:locale', {detail:{locale}})`；跨同源文档监听 `storage`。接收事件时同步当前框架，不反复回写触发循环。
- 初始载入及独立窗口均读取相同偏好。组件、iframe、任务的 key/src 不因语言变化而改变。

## 请求与消息

- Core 只信有效 `os_locale`，否则解析 `Accept-Language`，最后中文；客户端提交的 `x-open-service-locale` 不能覆盖这一选择。
- Core 向 Drive、ConvertX、Applio 注入规范 `x-open-service-locale`（仅上述两个值），过滤浏览器同名头。原登录 Cookie/Token 隔离规则保持。
- API 保留 `error`、HTTP 状态和原业务字段，增加稳定语义 `code` 与 `params`。成功通知可增加 `message_code`、`message_params`，保留 `message`。
- 下载任务提供 `progress_code/progress_params`，活动提供 `task_code/task_params`，系统聊天提供 `text_code/text_params`。容器和 Applio 工作区提供对应的状态/说明代码；原显示字符串保留，门户依据代码重译已完成状态。用户聊天和引擎原始输出保留原文。
- 共用后端消息目录为 `shared/i18n/messages.json`：`{ "code": { "zh-CN": "...{{name}}...", "en": "...{{name}}..." } }`。同名参数含义相同，值为普通 JSON 数据；不翻译 ID、路径、邮箱和文件名。
- 共用 Rust 代码放 `shared/i18n.rs`。请求 locale 使用 task-local 范围，缺省中文；后台任务显式携带语言或保存稳定 code/params，不使用可变全局语言。
- 技术错误可以保留独立 `detail`；用户可见摘要按当前语言显示。代理不缓冲、解压或遍历改写响应体。
- 门户将消息目录按 locale 转换为 i18next 的 `api` namespace，用于已完成任务切换语言后的显示；资源本地打包，不增加在线翻译请求。
- 邮件按操作时语言渲染主题、纯文本、HTML；本轮验证只生成测试预览，未发送真实邮件。不新增语言数据库字段。
- 新好友初始密码固定为 `123456`，哈希与邀请邮件使用同一值。重复邀请已有邮箱返回 `409 auth.account_exists`，不更改原密码、配额或启用状态；邮箱验证码仍随机生成。该行为已通过隔离账号测试，不涉及现有账号迁移。

## 界面实现

- 门户：i18next/react-i18next；入口 `LocaleProvider` 包住整个 App，覆盖登录和公开分享的提前返回分支。各功能文案按 namespace 维护，词条和插值参数做一致性检查。语言不是组件或 iframe 的 key；Applio 仍按真实运行实例决定是否重建 iframe。
- Applio：静态 UI 用 Gradio 6.20.0 的 I18nData，HTML 从同一模板生成两种语言。构建时对已固定 SHA-256 的 canonical i18n、AppTree、Tabs/Stepper 三份资源应用精确、可重复的补丁，使既有组件及未挂载 tab 保留翻译元数据并订阅同一语言 store；未知资源拒绝构建。后台 `Message` 是普通 `str` 的子类，另保留词条与参数；以 `session_hash` 隔离语言和可刷新消息。普通输入、模型/音频/数据集动态列表及原始日志不按字典猜测翻译。实现和校验边界见 [Applio README](../services/applio/README.md)。
- ConvertX：只读取 Core 校验后注入的请求语言。SSR 与客户端共用 `public/i18n.js`；客户端只修改显式 `data-i18n*` 绑定的文字、属性和日期，不替换文件输入或新建任务。Core 错误目录从共享 JSON 筛选后内嵌在页面的 `application/json` 脚本中，`<` 转为 `\u003c`，无额外目录请求；保存失败的 `code/params` 可随语言重译。
- IT-Tools：外部 `zh-CN` 对应现有内部 `zh`，`en` 对应 `en`；复用 Vue i18n，Naive UI locale/date-locale 同步。先监听偏好变化再等待初次语言包，异步加载以请求代次抑制旧结果，保留原输入与收藏。
- 技术名称、用户内容及引擎原始日志保持原样。语言按钮紧凑，不增加重复的辅助标签或说明。

## 验证

中英文桌面/手机、缺失词条、错误参数、401/403/配额/分享失效、双用户并发语言隔离、邮件转义、无外部字体/CDN；重点检查语言切换期间的上传、音频输入、JSON/JWT、ConvertX job ID、Gradio session/正在运行的 GPU 任务和结果仍保留。

2026-11-14 已完成的后端检查包括 Core 94 项回归、Drive 26 项回归，以及邀请路径、任务结果重译、请求中间件和真实代理的针对性复测。检查覆盖 Cookie 优先级、伪造语言头、双请求语言隔离、上游错误代码/参数保留、固定初始密码和双语邮件转义；邮件只生成假数据预览。`shared/i18n/test_catalog.py` 的两项检查按 token 与括号栈扫描静态/条件错误，覆盖多行和嵌套状态码表达式；技术原文保留在 `detail`，`error` 摘要与 `code/params` 对应词条保持一致。

ConvertX/IT-Tools 八组 Chromium 报告见 `target/toolbox-i18n-20261114/reports/report.json`，其中保存失败与重试为 Core 响应契约模拟，实际 Core→Drive 保存与配额的既有联合证据另见工具箱文档。Applio 的 14 项 i18n、9 项 UVR 运行时测试与 51 项边界回归通过，完整原生浏览器覆盖 Audio/Batch 即时切换、同任务内快速切换最后选择生效、有模型和 `/app/logs` 双 bind 的 session/模型值保留；报告见 `target/applio-i18n-poc/{poc-report.json,native-with-model.json,native-audit.json}`。
