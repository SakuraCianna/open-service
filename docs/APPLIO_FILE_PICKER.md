# Applio 文件与目录选择

Applio 保留自己的 Gradio 6.20 控件。受管界面为声音模型、索引、单个音频、两个融合模型、批处理音频目录及训练数据集增加网盘选择和电脑导入；未受管的上游用法保持原样。

## 输入与路径

网盘选择仅浏览当前账号的个人目录。电脑文件经现有分片上传接口存入该账号的临时导入目录，再调用同一个导入接口。整批检查通过后进入 `applio/models`、`applio/audios` 或 `applio/datasets`；返回实际重名路径，保留 `(1)` 后缀。上传模型仍为私有，不登记为官方模型下载。

目录保留子目录和文件名，必须至少有一个音频文件。检查覆盖整棵目录，拒绝 PDF、Word、其他非音频文件、伪装音频、包含真实画面的视频、链接及越界路径。音频容器允许内嵌封面；支持 WAV、MP3、FLAC、Ogg、Opus、M4A、MP4、AAC、ALAC、WMA、AIFF、WebM、AC3，由实际 FFprobe 检查音轨。副本完成检查前不发布目标目录。

Core 使用不跟随链接的目录描述符读取个人源文件，将其快照到受控 `jobs_tmp`。Drive 在个人目录锁和配额校验下发布，沿用已有的 Windows Docker 目录移动回退。已有文件不覆盖，失败时撤回本次新建的目标。Applio 仍只挂载当前使用者的工作区和只读公共池。

批处理递归读取音频并保留相对子目录；同名输出和已存在的最终导出使用编号避免覆盖。训练识别顶层数字 speaker 目录，其他子目录归默认 speaker，受管模式检查全部样本。整个流程不因选文件而启动训练或推理。

## 接口与回填

`POST /api/applio/import` 接受：

```json
{"kind":"dataset","path":"录音/训练素材"}
```

`kind` 为 `voice-model`、`index`、`audio`、`dataset` 或 `batch-input`。后两种必须是目录，其他必须是相应类型的文件。需要有效账号，以及 Drive 和 Applio 使用权限。成功返回 `ok`、`kind`、`rel_path`、`path`、`is_dir`、`file_count`、`size`；`path` 为原生应用内的 `/workspace/...` 路径。

`/api/drive/internal/commit-directory` 只供 Core 发布已检查的目录，门户不代理此内部路由。分片上传和原有单文件提交契约不变。

iframe 与门户仅接受同源、实际父子窗口之间的消息。固定的七种目标映射到已有 Gradio 组件；消息携带请求 ID，原生路径校验和回填确认成功后关闭选择窗。取消、账号或运行实例变更使旧请求失效。新窗口入口进入 `/applio` 门户，以保留网盘桥接。

空模型库和空索引库会显示空选项提示。边框调整仅作用于原生输入控件，修复外层圆角裁切并加深实体边线，继续使用 Gradio 自带的展开、选择及滚动逻辑。

## 门户控件与滚动

门户的比特率、字幕、视频、音频、图片尺寸和分享期限复用一个项目 Select，菜单由项目渲染，支持键盘和窄屏定位。嵌入的 ConvertX、IT-Tools 使用工具箱剩余高度，内容只在 iframe 内滚动；音频和图片编辑使用各自面板的单一滚动区域。切换工具保留已加载的 iframe 和输入。

## 验证入口

所有运行与检查在 Docker 中进行，隔离测试不挂真实数据库、个人文件、`.env`、Docker socket 或 GPU。

- `tools/test_applio_import.py`：实际 Core/Drive HTTP、分片上传、目录内容检查、配额、私有来源和越界拒绝。
- `gateway/web/tests/applio-picker-browser.test.mjs`：真实 Chromium 门户，Core 和 iframe 契约使用模拟响应；覆盖电脑文件/目录输入、回填确认及过期请求。
- `tools/test_applio_file_picker.mjs`、`services/applio/test_file_picker_native.py`：实际 Gradio 回填及目录枚举。
- `tools/test_applio_dropdowns.mjs`：实际 Gradio 非空/空下拉和边框截图检查。
- `gateway/web/tests/select-browser.test.mjs`、`toolbox-loading.test.mjs`：门户选择器与嵌入滚动回归。

本批不重新运行 GPU 训练、推理或 UVR 模型质量评测；历史 GPU 验证见交接文档。

2026-11-15 验证：前端构建及完整 84 项回归、Core 115 项、Drive 43 项、共享消息 2 项、bootstrap 55 项均通过。最终 Core/Drive 发布镜像完成 152 次真实 HTTP 检查（10 次导入、29 项拒绝），电脑临时上传清理后没有重复文件占用。最终 Applio 镜像完成 10 项输入检查、七类目标的实际 Gradio 回填和原生控件兼容回归，无 JavaScript 异常；控件和工具箱滚动覆盖中英文、314px/1360px 及矮窗口。

启动时还会精确移除旧镜像产生的 `audios/audio-others/.gitkeep` 零字节普通文件，避免其被当作训练样本；不扫描其他位置，非空文件与链接保留。镜像默认目录复制不再产生此占位文件。
