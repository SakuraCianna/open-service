# Applio 本地源码

完整源码位于 [`upstream/`](upstream/)，可以直接修改，并由本项目 Dockerfile 复制到镜像的 `/app`。

受管界面复用原生 Gradio 控件，网盘文件/目录选择、电脑导入、路径与样本检查见 [文件选择适配](../../docs/APPLIO_FILE_PICKER.md)。

- 官方仓库：https://github.com/IAHispano/Applio
- 版本：3.7.1
- 初始提交：`6f69726b140c615c8cc6831a7db8b7c5e48ba8af`
- 许可证：[`upstream/LICENSE`](upstream/LICENSE)

源码不包含嵌套 Git 仓库；初始 224 个文件均与该提交的 Git blob 一致。应用源码在依赖安装后复制，修改普通代码可复用已有依赖层；修改 `requirements*.txt` 会重新安装相应依赖。构建保留 wheel 与 pip 缓存，实际复用取决于 Docker 是否仍保有对应缓存。

在项目根目录构建本项目镜像：

```powershell
docker build -f services/applio/Dockerfile -t open-service-applio:3.7.1 .
```

构建默认通过 USTC 下载 PyPI 依赖、NJU 下载固定 cu128 wheel，并校验官方 SHA256。可通过 `PIP_INDEX_URL`、`CUDNN_WHEEL_URL`、`TORCH_WHEEL_BASE_URL` 构建参数覆盖来源。构建不再远程获取 Applio 源码。

已有本项目镜像、只改应用源码或字体时，可以复用本地依赖快速构建：

```powershell
docker build -f services/applio/Dockerfile.adapt -t open-service-applio:3.7.1 .
```

该入口使用构建开始时已有的本地 `open-service-applio:3.7.1`，复制当前源码，并核对 `requirements*.txt` 与原依赖清单完全一致；同时检查 UVR 独立环境的安装输入 fingerprint。依赖缺失或不一致时拒绝构建。首次构建、修改系统包/Torch/CUDA 配置时使用完整构建；已有项目镜像仅新增或更新 UVR 依赖时，可先建立插件依赖层：

```powershell
docker build -f services/applio/Dockerfile.uvr -t open-service-applio-uvr-deps:local .
docker build --build-arg APPLIO_BASE_IMAGE=open-service-applio-uvr-deps:local -f services/applio/Dockerfile.adapt -t open-service-applio-uvr-candidate:local .
```

此流程保留原 `/app/.venv` 的 RVC/Torch 环境，UVR 由 `/app/.venv-uvr/bin/python` 执行，新增依赖不覆盖 RVC 包；两个环境分别检查依赖。候选镜像通过实际分离和回归后再更新运行服务。锁定文件、校验和只读检查见 [UVR 依赖环境](uvr/README.md)。源码快速构建不会重新运行依赖安装。

完整构建和源码增量构建还会运行 `upstream/assets/i18n/patch_gradio.py`，核对 Gradio 6.20.0 的三份固定前端资源并应用精确补丁。补丁为既有组件补上语言 store 依赖，保留 tab 的 I18nData 元数据，并使 Tabs/Stepper 标签使用同一个 canonical formatter；不替换输入 DOM，也不创建第二个语言 store。已应用的精确版本可重复执行，未知版本或资源哈希会拒绝构建；不会从在线 CDN 替换前端库。实际运行镜像与部署进度见 [交接文档](../../docs/HANDOFF.md)。

## UVR 默认模型

在 Docker Core 镜像已构建的项目中准备固定模型：

```powershell
.\manage.ps1 download-uvr-model
```

下载器只运行在 Docker 中。清单位于 `uvr_models.json`，默认是 anvuew BS-RoFormer ft1，来源固定为 `anvuew/BS-RoFormer` revision `24988f47270cb3529b62c4f3bbb8234f4586de9b`；权重、配置和作者声明合计 204,495,359 B，约 195 MiB。写入 `storage/public/uvr5_models` 前核对大小和 SHA-256，已有同名资源必须完全一致，不能覆盖其他内容。该模型由作者标记 GPL-3.0，来源与许可随清单保存。

UVR 插件代码位于 `upstream/tabs/plugins/installed/UVR`，使用独立解释器执行；依赖构建见 [uvr/README.md](uvr/README.md)。输出进入当前用户 `audios/uvr_vocals` 和 `audios/uvr_instrumentals`，可从原生音频列表继续选择。原模型目录的双重 bind 按 bootstrap 登记的同一文件系统目标校验，用户创建的链接仍不被接受。

`audio-separator==0.48.0` 与新增依赖使用版本/文件哈希锁定。UVR 环境通过明确的 `.pth` 共享 RVC 已有的只读 Torch/CUDA，`onnx-weekly` 等插件依赖位于自己的 overlay；原 RVC 包清单安装前后不变，两解释器 `pip check` 均通过。模型从固定公共池离线加载，不在分离时自动下载未知模型。

已完成的隔离 GPU 验收使用 32 秒、44.1 kHz 双声道连续音乐片段：RTX 4060 Laptop CUDA 的默认 `quality` 模式生成有效人声和伴奏，模型处理报告 27.983 秒、峰值已分配显存 1,736,808,448 B（约 1.62 GiB）。取消耗时 0.694 秒，服务保持运行，之后 RVC 推理通过；结果下载、Range、匿名访问拒绝、会话取消隔离、公共模型只读和越界音频拒绝均有实际证据。

最终合并报告为项目根下 `target/uvr-validation-prep-e9bb2ccb8073476486c399b99719f098/stack-uvr-c29859b5887a4364839f46104569b2c7/client-output/verified-summary.json`，其中指向取消/边界与 RVC 补充报告。该样例没有对应参考分轨，未计算 SDR；`low_memory` 模式尚未实际跑 GPU，Core 生命周期与 Docker socket 集成也不属于这份无 socket 的隔离报告。

## 中英文界面

管理模式与门户共用 `open-service:locale` localStorage、`os_locale` Cookie 和同名语言事件，对外仅 `zh-CN`、`en`。Core 注入校验后的请求语言，静态界面通过 Gradio I18nData、本地中英目录和同一 HTML 模板渲染；语言切换保持 Gradio session、音频输入、选项值和运行中的任务，不以语言重载 iframe。

构建核对 `i18n-DhLovEFo.js` 的原始 SHA-256 `643e2db13a8b028508278d214314b5e68d417d57535c6b552d73b3b9157f8fd8`，精确补丁后的 SHA-256 为 `4b2c286805138ebc82b4d767dd7b25570c97ce7320b45275da0d50d73dc2d58e`；Settings 资源也独立核对。升级 Gradio 必须重新核实资源和行为，不能直接放宽哈希检查。

另外两份补丁资源为 `index-BlQXYsaG.js`（AppTree，补丁后 `0ba2487980bb8e81303b98e3b596df613a8eda51d6438b42d79de9231247291e`）和 `Walkthrough-DHpk9slc.js`（Tabs/Stepper，补丁后 `05d911fb68bdffeffdae28e3a5072f72a66181dab9c609006badfc23b7262ced`）。原始哈希及每处替换次数均在 `PATCHES` 中固定，语言桥继续加载原 canonical URL。

后台 `Message` 是普通字符串的子类，保留词条和格式参数，回调包装器在 Gradio 丢弃请求上下文前捕获显示结果。缓存按 `session_hash` 隔离，最多保留 256 个会话；语言刷新只重译已知消息与固定选项标签，用户输入、原始终端记录及动态模型/音频/数据集列表保持业务值。普通输出或显式空值清除过期消息，skip 或只改可见性的更新保留原显示；回调签名、同步/异步和生成器类型保持。

实际检查包括真实 Gradio/Chromium 的排队进度中与完成后切换、会话/输入节点/选项值保留，以及完整原生界面的十页导航、UVR 队列缺输入错误中英切换、文字和模型选择保留。补充的 Audio/Batch 即时切换、同一任务内快速 ZH→EN 后最后选择生效、有模型且 `/app/logs` 双 bind 的会话/模型值保留也通过；14 项 i18n（含异步生成器立即关闭与未知资产拒绝）及 9 项 UVR 运行时测试、51 项边界回归通过。证据为项目根下 `target/applio-i18n-poc/{poc-report.json,native-with-model.json,native-audit.json}`。

管理模式不生成实时麦克风和 TensorBoard 的导航或页面，未接入的功能不显示为可用入口；`--client` 仍拒绝启动。生产部署状态继续由交接文档记录。
