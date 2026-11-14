# Applio 源码适配

本项目基于 [IAHispano/Applio](https://github.com/IAHispano/Applio) 3.7.1，固定初始提交 `6f69726b140c615c8cc6831a7db8b7c5e48ba8af`，保留 [MIT 许可证](upstream/LICENSE)。完整可编辑源码在 `upstream/`，没有嵌套 Git 仓库；镜像复制本地修改，不重新拉取应用代码覆盖适配。

## 构建入口

| 文件 | 用途 |
| --- | --- |
| `Dockerfile` | 首次构建，或系统包、Torch/CUDA、RVC 依赖变化 |
| `Dockerfile.adapt` | 复用本项目依赖镜像，更新普通源码和本地字体 |
| `Dockerfile.uvr` | 为已有项目镜像安装或更新独立 UVR 依赖层 |

增量入口逐文件核对 RVC `requirements*.txt`，并检查 UVR 安装输入 fingerprint；不一致时拒绝构建。构建通过固定 SHA-256 核对 cu128 wheel；下载源参数为 `PIP_INDEX_URL`、`CUDNN_WHEEL_URL`、`TORCH_WHEEL_BASE_URL`，不修改 Docker 全局镜像配置。命令和镜像更新流程统一见 [运维](../../docs/OPERATIONS.md)。

## 受管工作区

从门户进入原生 Gradio 界面，Core 为占用者创建独立子容器；不用手工 Compose 启动。容器仅挂当前用户的 `applio` 工作区和只读公共池。`bootstrap.py` 将模型、音频、数据集、输出及 HOME/TMP/cache 绑定到工作区，保留闲置回收和活动任务检查。

模型、索引、单个音频、两个融合模型、批处理目录和训练数据集均可从本人网盘选择或从电脑导入。保留原生控件，门户桥只映射固定目标。目录整树检查通过后才发布，保留层级和重名编号；批处理输出防止覆盖已有文件。上传与训练模型保持私有；只有来源和内容哈希匹配的下载模型可以由本人公开或撤回。完整接口和执行边界见 [架构](../../docs/ARCHITECTURE.md)。

## UVR 与语言

插件位于 `upstream/tabs/plugins/installed/UVR/`，使用独立解释器，依赖及许可见 [UVR 环境](uvr/README.md)。默认 BS-RoFormer ft1 来自 `anvuew/BS-RoFormer` revision `24988f47270cb3529b62c4f3bbb8234f4586de9b`；[模型清单](uvr_models.json) 固定文件、大小、SHA-256 与 GPL-3.0 作者声明。公共模型只读复用，人声和伴奏分别进入个人 `audios/uvr_vocals`、`audios/uvr_instrumentals`。模型准备入口为 `manage.ps1 download-uvr-model`。

受管界面与门户共用 `open-service:locale`、`os_locale` 和语言事件，支持 `zh-CN`、`en`。Gradio 6.20.0 的精确前端补丁位于 `upstream/assets/i18n/patch_gradio.py`，检查固定资产与替换次数，未知版本拒绝构建。语言切换保留 session、用户输入、模型和运行任务；后台消息按 session 重译，动态文件名与原始终端记录保持原值。实时变声和 TensorBoard 暂不创建受管页面，`--client` 仍拒绝启动。

常规边界、实际 Gradio、依赖隔离及 GPU 验证的入口与边界统一见 [测试](../../docs/TESTING.md)，当前项目状态见 [交接](../../docs/HANDOFF.md)。
