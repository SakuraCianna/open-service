# UVR 依赖环境

UVR 使用 `/app/.venv-uvr/bin/python`，通过镜像内明确的 `.pth` 引用 `/app/.venv` 中只读的 RVC 包；新增依赖仅进入自己的 site-packages。Torch 2.11.0+cu128、Torchaudio、Torchvision、NumPy、SciPy 和 CPU ONNX Runtime 保持基础环境版本，不另装 GPU ORT。`onnx-weekly` 只在 UVR overlay 可见，RVC 的 `onnx==1.23.1` 不变。

`audio-separator==0.48.0` 及新增依赖由 `requirements.lock`、`requirements.build.lock` 和 `artifacts.lock.json` 固定版本、官方 PyPI 下载地址、大小与 SHA-256。`diffq` 使用锁定 Cython 构建，不启用未锁定的隔离依赖下载。分离引擎主包采用 MIT；`diffq` 采用 CC-BY-NC-4.0，其余包许可证随发行元数据保留。模型的来源与许可证另见 [模型清单](../uvr_models.json)。

完整 Applio Dockerfile 与 `Dockerfile.uvr` 共用这里的安装逻辑；后者只构建依赖层，普通源码随后由 `Dockerfile.adapt` 复制。快速入口检查安装输入 fingerprint，缺失环境或依赖输入变化时必须先重建依赖。模型清单不属于安装 fingerprint，模型仍独立检查大小与 SHA-256。

`UVR_WHEEL_MIRROR` 可选择 PyPI 文件镜像，失败时回退到锁定的官方地址，两种来源使用同一哈希。BuildKit 下载/编译缓存不作为用户工作区；运行时输出、HOME、临时目录和缓存留在个人工作区。

`verify.py` 检查依赖导入与版本，`test_environment.py` 使用无网络、只读镜像及单独 `/checks` 测试挂载，检查两个解释器的包隔离、`pip check` 和依赖变化拒绝。导入成功不能替代 CUDA 分离验收。构建与更新步骤见 [运维](../../../docs/OPERATIONS.md)，全部测试入口及 GPU 验证边界见 [测试](../../../docs/TESTING.md)。
