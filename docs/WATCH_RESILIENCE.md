# 放映室重连、控制权限与字幕

## 使用方式

放映室仍需受邀加入。短暂断线时保留房间、视频节点与本地播放进度，顶部显示连接状态；收到新连接的房间快照后再按房间进度对齐。重试从约 1 秒开始，指数增长并加最多 20% 抖动，上限 30 秒。离房、换房或换账号会取消旧连接及重试，离线操作不会在重连后补发。身份失效、失去成员资格或房间不存在时结束重连。

每条 WebSocket 消息发送前重新采样当前房间状态，积压的操作提示不会携带旧视频、控制策略、播放进度或字幕覆盖新状态。客户端同时拒收较小的媒体版本，并隔离迟到的建房、入房和离房响应。字幕加载使用当前轨道的原生事件和 10 秒超时；失败后可重试，成功加载前保留失败反馈。

新房间默认共同控制。房主可切换“仅房主控制”，限制其他成员的播放、暂停、跳转、倍速、更换视频及字幕选择；聊天、音量、全屏仍可使用。服务端在修改状态前校验权限，管理员身份不代替房主资格。

网盘视频可手动挂载同目录的 `.srt` / `.vtt`，字幕随房间同步。关闭字幕或更换视频会清除旧轨道。仅支持 UTF-8（可带 BOM），单文件最多 2 MiB；SRT 在 Core 中转为 [WebVTT](https://www.w3.org/TR/webvtt1/)，浏览器通过原生 `<track>` 加载。不自动选择字幕，不从外部链接取字幕，也不直接读取 MKV 内嵌字幕。视频本身仍受浏览器解码能力限制。

## 接口

以下路径以 `/api/watch/rooms/:code` 为前缀，均要求登录和房间成员资格：

| 方法与后缀 | 请求 / 返回 |
| --- | --- |
| `PATCH /settings` | 房主提交 `{host_only: boolean}`，返回房间快照并广播 |
| `GET /subtitles` | 返回 `{media_revision, items: [{name, rel_path}]}` |
| `PUT /subtitles` | 提交 `{media_revision, path: string \| null}`，校验控制权限及当前视频版本 |
| `GET /subtitle?revision=N&subtitle_revision=M` | 读取当前选定字幕，返回 `text/vtt; charset=utf-8` |

房间快照增加 `host_only`、`media_revision`、`subtitle_path`、`subtitle_url`。更换视频递增版本；更换字幕递增字幕版本，旧 URL 返回 409。字幕候选从当前视频实际所有者的 Drive 目录读取，不能借换片读取房主或其他用户的文件。已有路径、链接、账号停用与邀请权限检查继续生效。响应使用 `private, no-store` 和 `nosniff`。

## 下载与音频选择

下载页默认“原音频”：选择来源可用的最佳音轨，用 FFmpeg `-c:a copy` 封装，保留来源音频编码及码率，不强制改采样率或声道。MP3 保留为 MP3，AAC / ALAC 使用 M4A，Opus 使用 Opus，其他编码按固定映射选择容器。容器封装与元数据可能变化，不承诺整个文件逐字节相同，也不将有损来源变成更高音质。

显式选择 MP3 才按 128 / 192 / 256 / 320 kbps 转码；WAV、FLAC 仍为格式转换。`format_mode` 新增 `audio_original`、`mp3_128k`、`mp3_192k`、`mp3_256k`，兼容原有 `mp3_320k`、`wav_applio`、`flac`、`mp4_best`。原音频和普通下载仍存入个人 `downloads`；显式 WAV 继续存入 `applio/audios`，不移动已有文件。格式卡片不再显示这些内部路径。

工具箱音频列表及 Applio 推理音频初始为空，刷新候选不会自动选择首个文件；主动上传、选择或网盘送入保留原交互。Applio 受管样式针对实际 Gradio 下拉、文本及数字控件补充边框、背景和聚焦状态。

## Docker 验证与边界

- 门户 TypeScript / Vite 构建与完整前端 61 项、Rust Core 103 项、Drive 40 项、共享消息目录 2 项及 Applio bootstrap 51 项回归通过。暂存变更的 Gitleaks 扫描没有发现凭据。
- 隔离的真实 Core / Drive HTTP、WebSocket 联调通过 156 次 HTTP 检查，覆盖邀请、房主锁、重连接替、字幕所有者、目录越界、链接、2 MiB 限制、SRT 转换及旧版本失效。
- 最后使用待发布 Core 的 release 程序、正式 Drive 程序及生产 yt-dlp 依赖，在与正式容器一致的 `/app` 根目录重新执行，297 次 HTTP 检查和 9 个音频产物通过。版本查询禁止生成依赖字节码，实际下载仍走正常受管命令环境；没有放宽项目路径边界。
- 首轮实际导出 8 个音频，覆盖直链回退、受控代理、封装和 Drive 提交；随后复用生产 Docker 镜像内的 yt-dlp 2026.10.26，增加只能经网页解析成功的 HTML 音频页，共导出 9 个产物。MP3、AAC、Opus、PCM 的原音轨包哈希与来源一致；四档 MP3 的 FFprobe 码率分别为 128000、192000、256000、320000。来源为容器内生成的受控音频，不代表第三方网站已实测。
- 真实 Gradio 6.20 / Chromium 检查双语、314 / 1360px、边框聚焦、初始空选择、真实上传、清空、刷新及切语言保留主动选择。没有重新运行 GPU 训练或推理。
- UVR 门户在候选镜像样式下重新验证真实中文重名音频送入，以及伪造来源、穿越、不存在和链接输入的拒绝；保留已有选择，没有启动 GPU 分离。

本批报告位于忽略的 `target/watch-resilience/reports/`。常规构建及测试仍通过 `manage.ps1` 的 Docker 环境运行。`tools/test_watch_resilience.py` 的完整下载联调用隔离网络中的测试地址：容器必须 `--network none --cap-add NET_ADMIN`，脚本先检查无默认路由，只给容器自身的 loopback 添加测试别名；不改变宿主机网络或生产 URL 校验规则。测试账号、数据库、临时文件和业务命令 cwd 均位于测试容器的 `/workspace`。设置 `WATCH_TEST_REQUIRE_YTDLP=1` 时要求已安装 yt-dlp，并额外验证 HTML 解析；未设置时不将直链成功算作网页解析成功。

房间、聊天和下载任务历史仍在 Core 内存中，重启 Core 会清空；已保存网盘文件不受影响。字幕服务不提供视频转码。真实跨公网多人观看、第三方站点和真实 SMTP 仍需按实际使用另测。

## 2026-11-14 部署

Core 已更新为 `63e927c42bfd…`，Applio 正式标签更新为 `d981da3b92a1…`。Applio 当时已经停止，下一次从门户进入时由 Core 按新镜像重建；没有为发布启动 GPU。已测试原生容器与最终镜像的两处修改源码 SHA-256 一致。

部署前后数据库结构与 3 个账号的稳定字段摘要、实际 `.env` 哈希和 HTTPS `PUBLIC_BASE_URL` 一致；Drive、Caddy、ConvertX、IT-Tools 的容器 ID 和镜像未变。本地健康为 200；公网使用公共 DNS 地址并保留正常 TLS 主机名，首页、健康、新版脚本均为 200，匿名账号、两工具、Gradio 及两个字幕入口均为 401。报告为 `target/watch-resilience/deploy-result.json`、`local-verify.json`、`public-head-after.txt`。

本轮隔离测试容器、内部网络、SDK 镜像与候选标签已清理，保留正式镜像、上一版回退镜像和测试报告。没有进行全局 Docker prune，没有改动其他项目。
