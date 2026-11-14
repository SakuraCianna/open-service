# UVR 插件与中英文界面方案

日期：2026-11-13，完成更新：2026-11-14。状态：UVR、默认模型、全项目中英文和工具箱适配已完成并部署。

进度：默认模型及配置/来源已下载并通过 SHA-256；隔离 UVR 依赖与插件已完成。32 秒连续音乐的真实 Core→Gradio CUDA 分离、两路下载/Range、取消/忙碌/目录边界和后续 RVC 推理已通过，记录位于 `target/uvr-validation-prep-e9bb2ccb8073476486c399b99719f098/stack-uvr-c29859b5887a4364839f46104569b2c7/client-output/verified-summary.json`。第一阶段已部署：Core `8888e446778a…`、Applio `cd7e38d3c6d4…`，生产插件可见、接口和两个启用账号完整性检查通过。后续多应用语言约定见 [I18N_CONTRACT.md](I18N_CONTRACT.md)。

最终运行镜像与当前状态见 [HANDOFF.md](HANDOFF.md)。最终 Applio `9b2af4db1cae…` 再次通过真实 GPU 全流程 36 项检查，额外验证处理途中切英文、完成后切中文并重译原结果，任务和会话保留；32 秒音乐分离约 30.15 秒，峰值 allocated 1.62 GiB，取消 0.734 秒。证据为 `target/uvr-validation-prep-e9bb2ccb8073476486c399b99719f098/stack-uvr-74e399d7de0545be95881f27670e6090/client-output/uvr-workflow-report.json`。全项目 i18n、工具箱、固定新好友初始密码 `123456` 及隐藏实时/TensorBoard 已同步；没有更改现有密码、实际 `.env` 或 Tailscale。

## 目标

- 在 Applio 的插件页面使用 UVR，上传或选择个人音频后得到可试听、下载的人声与伴奏。
- 默认提供一个许可明确、公开评测表现靠前的模型；在 RTX 4060 Laptop 8 GB 上实际验证后确定运行参数。
- 门户、Applio/UVR、ConvertX、IT-Tools 统一支持简体中文和 English，切换语言不丢输入、文件选择或正在执行的任务。

所有构建、安装、下载工具及测试均由 Docker 提供。业务文件、缓存、命令工作目录和数据库留在项目内；不改变实际 `.env`、凭据、主库结构或 Tailscale 配置。

## 1. 方案确认时的基线

- `storage/public/uvr5_models` 和 Applio 已安装插件目录目前为空；已有训练/推理依赖不等于已有 UVR。
- Applio 插件入口是 `applio_plugin()`。官方 UVR 包装使用 `audio-separator[gpu]`，但有自由输入/输出路径、初始化在线获取模型列表，且未接入本项目 GPU 忙碌/取消机制。
- 官方包装仓库未声明许可证。本项目将维护一个薄 UVR 插件入口，调用明确 MIT 的分离引擎，并保留引擎与模型的来源、许可。
- 当前 Applio 为 Python 3.12、Torch/Torchaudio 2.11.0、CUDA 12.8、Gradio 6.20.0；这些已验证的版本保持固定。
- Applio 现有 `I18nAuto` 在构建界面时返回字符串，原设置需要重启。中文词典缺少部分现有词条和新增导航词条，因此截图出现中英混杂。
- Gradio 6.20 实际提供 `gr.I18n`、`launch(i18n=...)` 和前端实时语言切换。其前端规范 i18n 模块可供固定版本适配，不能假定存在未定义的 `window.Gradio.setLanguage`。
- 门户尚无 i18n 依赖；ConvertX 页面和脚本目前固定中文。IT-Tools 已有中英文资源，但语言偏好独立，部分适配界面及组件库未跟随语言。

## 2. 默认模型

默认选择 **anvuew BS-RoFormer ft1**，作者标记 GPL-3.0。仅预装这一份权重，不默认下载多套大模型。

| 文件 | 大小 | SHA-256 |
| --- | ---: | --- |
| `bs_roformer_ft1_anvuew_sdr_12.55.ckpt` | 204,493,312 B | `60347271e8493fdff28ef558c3b2297afb869a1f4462594ed548038264bec395` |
| `config.yaml` | 1,969 B | `033e57abee226a480ef410e0631b9fe00e8b7bc9a3bb5fe55659d0b43a238701` |
| 作者 `README.md` | 78 B | `b58264c1896d6e22972579a3a5ab6139ca6e40c74d6c777428e5280531ca6379` |

合计 **204,495,359 B，约 195 MiB**，不含构建时缺失的 Python 依赖。模型仓库固定 revision：`24988f47270cb3529b62c4f3bbb8234f4586de9b`。

[作者仓库及许可](https://huggingface.co/anvuew/BS-RoFormer)、[固定权重](https://huggingface.co/anvuew/BS-RoFormer/resolve/24988f47270cb3529b62c4f3bbb8234f4586de9b/bs_roformer_ft1_anvuew_sdr_12.55.ckpt)、[Multisong 评测 entry 10845](https://sg.mvsep.com/quality_checker/entry/10845)。该公开测试的人声/伴奏 SDR 为 11.5378/17.8452，原设置为 960000 样本块、overlap 4、batch 2、FP32、无 TTA。它是已核对的高质量开源候选，不承诺每首歌、所有听感都第一；文件名中的 12.55 不作为本项目实测分数。

先以原块长、batch 1、autocast、关闭 `torch.compile` 实测；若显存不足，再验证低显存预设。该引擎 `segment_size` 使用 STFT 帧数，例如 801 对应该配置的 409600 样本，约 9.29 秒。改变块长或精度后，不沿用原评测分数。至少使用 30 秒音乐验证，避免不足 10 秒时自动缩块掩盖显存问题。

Kimberley MelBand 可作为后续兼容备选，首版不额外下载其约 913 MB 权重。未找到公开权重的在线榜首不列为可用本地模型。

## 3. UVR 接入

### U1：固定来源与公共模型

涉及新模型清单、Docker 内下载工具及说明文档，单项控制在 3–4 个文件。

- 下载到项目内暂存目录，逐项核对长度和 SHA-256 后提交到 `storage/public/uvr5_models`；保留来源、revision 和许可。
- Applio 复用已有公共池只读映射及个人 `.runtime/uvr5` 缓存，不覆盖个人模型或把训练模型放入公共池。
- 验证断点/失败恢复、错误哈希拒绝和公共模型不可写；初始化页面不依赖运行时公网查询。

### U2：引擎依赖与受控执行

涉及插件引擎入口、锁定依赖及 Docker 构建文件，分为不超过 5 文件的独立改动。

- 固定 `audio-separator==0.48.0`，源码 commit `4dd3477c0a8f5bfb0fb053c6ed444bb935cb150e`；wheel SHA-256 为 `c97b3bedcd54b401c22df7d518284a9ed143f66071496347e9f8da9d32ca7aec`。
- 先在隔离 Docker 环境解析依赖并检查模块覆盖。UVR 使用独立子进程及隔离依赖入口，复用固定 Torch/CUDA，不将 UVR 的 ONNX 依赖写进 RVC 环境；具体复用路径由实际解释器定义和 `pip check` 验证。
- ft1 尚未登记在该引擎模型表。按固定版本真实 `download_model_files()` 扩展点登记一项本地模型，校验权重和配置后交给原生加载/推理；不编造 `custom_yaml` 参数。
- 受控子进程仅接固定参数，cwd/HOME/temp/cache 都落在个人工作区；取消只终止对应进程组。首次依赖变更使用完整或明确的插件增量构建，同时维护从零构建入口；普通源码快速构建不得跳过依赖变化检查。

验证：新旧环境分别 `pip check`，断网加载固定模型、CUDA 分离、取消后 App 存活，并复核 RVC 推理及训练依赖未被更换。

### U3：插件界面与 GPU 生命周期

涉及插件 UI、工作区活动标记、音频列表及定向检查，分项实施。

- Applio 插件页提供音频输入、开始/取消，以及人声/伴奏两路试听和下载。结果进入本人 `audios/uvr_vocals`、`audios/uvr_instrumentals`，人声可从原生音频列表继续用于推理。
- 输入、输出及各级目录复用工作区校验；不提供自由命令、公共目录写入或网页在线安装依赖。输出重名保留原文件，按 `(1)`、`(2)` 分配新名。
- UVR 接入现有 `.active_jobs`、`workspace_operation` 和 GPU 锁，与 RVC 训练/推理串行，分离期间不会因页面闲置被回收。

验证：真实 Core→Gradio 上传/SSE/分离/两份下载；记录 GPU、峰值显存、时长、音频采样与有效性。覆盖越界/链接、公共只读、取消、忙碌状态和后续 RVC 操作。测试音频独立放在项目内测试目录，不使用好友私人文件。

## 4. 统一语言契约

- 仅支持 `zh-CN` 和 `en`。首次按浏览器语言选择，不匹配时回退简体中文；手动选择优先并保存在浏览器。
- 顶层提供紧凑的“中文 / English”入口，登录及公开分享页同样可用。子应用内嵌时跟随门户，独立窗口读取相同偏好。
- 使用非敏感语言偏好键及 Cookie；不修改或转发登录 Cookie。Core 验证语言值后向需要服务端渲染的子应用传递语言，不能把浏览器语言值当文件路径。
- 语言变化不作为 App、iframe 或任务的 key，不重新请求 ConvertX 新任务页，不自动重载页面或重启 Applio。
- 文件名、模型名、用户输入、技术标识与引擎原始日志不翻译。固定选择值与显示标签分离，训练参数、任务 ID 和路径保持原语义。

## 5. i18n 分阶段实施

### L1：门户基础与公共入口

门户采用 `i18next`/`react-i18next` 和本地类型化词条；依赖仅在 Docker 内安装并锁定。先完成 provider、词条、语言入口及登录/公开页面，每个子任务 3–5 个文件。

验收：中文/英文首次打开、手动切换和刷新偏好一致，登录/分享可使用；词条键及占位参数检查通过，缺失词条有可观察的开发检查，不依赖在线翻译服务。

### L2：门户各功能与后台消息

按导航/网盘与上传、管理/监控、放映室/下载、工具箱/Applio 外壳分批，避免多个 Agent 同时改 `App.tsx`。覆盖按钮、表单、aria/title、确认框、通知、状态、日期与数字格式。

Core/Drive 用户可见错误增加稳定错误码及插值参数，保留现有 `error` 兼容字段，界面按词条显示；两服务的语言传递单独做 3–5 文件的小批次。状态和邀请/验证码模板跟随请求语言；服务名依稳定 service ID 翻译，不改数据库中的业务标识。邮件预览验证两种语言，不发送真实邮件，不为语言偏好新增主库字段。

验收：上传和媒体任务进行中切语言仍可继续；英文错误和邮件不夹杂中文界面词条。原始引擎日志、用户内容不被改写。

### L3：Applio 与 UVR

分成独立批次：语言 token/后台消息基础与桥接、外壳与词典、推理/训练、模型/下载、设置/其他工具、UVR 插件。每批最多修改 5 个文件；共用词典由同一负责人串行合并。先用少量 HTML/label/choice 和活动队列验证语言桥接，再迁移其余页面。

复用 Gradio 6.20 的 `I18nData` 和双语资源，补齐现有中文缺项及新增导航词条。静态 UI token 与后台纯字符串消息分开，不全局替换 `I18nAuto.__call__`；HTML 从同一模板生成完整双语资源，不对 token 使用 `html.escape()`。

语言桥接复用固定版本实际 canonical 前端 i18n 模块与原生 Settings 相同的 locale store；构建时验证 Gradio 版本、模块 hash/导出关系，升级不匹配时明确失败。已从当前镜像核对 `i18n-DhLovEFo.js` 为 119644 B、SHA-256 `643e2db13a8b028508278d214314b5e68d417d57535c6b552d73b3b9157f8fd8`，`Q` 导出对应原生 Settings 使用的 `changeLocale`。这是固定版本内部适配，不能称为通用公开 window API。安装一次语言偏好监听，切换不重建 iframe。用户可编辑值不作为翻译模板，以免覆盖输入。

验收：导航、训练、推理、模型、插件、设置和后台通知两种语言；切换时输入/模型选择/结果仍在，GPU 任务不停止，组件/API 参数的稳定值不随翻译变化。

### L4：ConvertX

服务器 JSX、进度片段与客户端脚本共用本地词条。Core 注入经过验证的语言；已打开页面用明确词条绑定更新标签和状态，不遍历替换任意文本，也不重新创建任务或替换文件输入框。

验收：上传后、转换中、完成后均可切换；文件、job ID、下载及已保存状态不变；两用户不同语言互不影响。

### L5：IT-Tools

复用现有 Vue i18n 和 19 工具中英文资源，接统一语言偏好，补齐适配布局与 JSON“格式选项”，Naive UI 的语言和日期组件同步。仅保存语言/收藏等偏好，不把输入或 JWT 密钥加入持久化。

验收：JSON、JWT、时间戳等主要页面两种语言；切换保留当前输入，退出/换号清空内容，手机布局正常。

## 6. 最终验证与更新

1. GPU 与路径相关检查先在隔离 Docker 环境完成；使用有来源记录的至少 30 秒音乐，实际试听并检查两路音频，而非仅验证文件存在。
2. Docker 内进行相关 Rust/Python/React/各子应用检查与构建；受内存限制的检查如实记录，不能通过缩掉校验冒充通过。
3. Chromium 检查中文/英文桌面与手机、语言切换保留输入、上传/转换/GPU 任务、独立窗口与退出换号；运行时不请求外部字体或在线翻译。
4. 准备可运行镜像、确认没有训练/分离任务后再更新当前服务，保留 HTTPS `PUBLIC_BASE_URL`、账号和数据。更新文档，结束后清理本轮测试容器/网络，文件和旧镜像仍列清单供用户删除。

参考：[Applio 插件文档](https://docs.applio.org/getting-started/plugins/)、[固定版本分离引擎](https://github.com/nomadkaraoke/python-audio-separator/tree/4dd3477c0a8f5bfb0fb053c6ed444bb935cb150e)、[Gradio i18n](https://gradio.app/guides/internationalization)。
