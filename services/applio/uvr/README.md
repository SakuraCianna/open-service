# UVR 依赖环境

UVR 使用 `/app/.venv-uvr/bin/python`，通过镜像内明确的 `.pth` 继承 `/app/.venv` 的只读 RVC 包；新依赖安装在 UVR 自己的 site-packages。Torch 2.11.0+cu128、Torchaudio、Torchvision、NumPy、SciPy 和 CPU ONNX Runtime 保留已验证版本，不安装额外的 GPU ORT。UVR 的 `onnx-weekly` 模块只存在于该 overlay，RVC 的 `onnx==1.23.1` 保持原样。

`audio-separator==0.48.0` 及新增依赖由 `requirements.lock`、`requirements.build.lock` 和 `artifacts.lock.json` 固定版本、官方 PyPI SHA-256、原始下载地址及大小。本次 11 个运行依赖加 1 个构建包合计 18,103,318 B，约 17.3 MiB。`diffq` 由锁定 Cython 编译；构建不启用未锁定的隔离依赖下载。各包许可证保留在其发行元数据中；分离引擎主包为 MIT，`diffq` 自身为 CC-BY-NC-4.0。

已有项目镜像时增加或更新 UVR 依赖：

```powershell
docker build --resource memory=3g --resource cpu-quota=200000 -f services/applio/Dockerfile.uvr -t open-service-applio-uvr-deps:local .
```

该入口只建立依赖层，不覆盖正式 `open-service-applio:3.7.1`。再以该依赖镜像构建当前应用源码：

```powershell
docker build --build-arg APPLIO_BASE_IMAGE=open-service-applio-uvr-deps:local -f services/applio/Dockerfile.adapt -t open-service-applio-uvr-candidate:local .
```

完整 `services/applio/Dockerfile` 使用同一套安装逻辑，支持从源码和基础工具链重新构建。源码快速入口会核对原 App 的 requirements 和 UVR 安装输入 fingerprint；缺失 UVR 或依赖清单、安装代码变化时明确拒绝，必须先执行依赖构建。模型清单不包含在依赖 fingerprint 中，模型文件仍由固定清单与 SHA-256 校验。

Dockerfile 的 `UVR_WHEEL_MIRROR` 默认中科大 PyPI 文件镜像，失败时回退到清单中的官方 PyPI URL；两种来源均使用同一官方文件哈希。BuildKit wheel/cache 仅用于下载与编译依赖，不作为用户工作区。

已完成的依赖检查：固定 99a179 基础镜像上的 RVC 包清单安装前后完全相同；两解释器 `pip check` 通过；隔离解释器可离线导入 Separator、BSRoformer 并运行 samplerate。构建环境不附带 GPU，因此 CUDA 硬件可用性与模型分离需由后续实际 GPU 流程验证，不能以导入成功代替。

`test_environment.py` 用于本地依赖镜像的只读、无网络 smoke，测试目录需绑定到 `/checks`。输出、HOME、临时目录及缓存均放在该项目测试挂载内，检查包隔离和依赖变化拒绝。
