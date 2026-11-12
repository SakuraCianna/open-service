# Tailscale Funnel 公网映射与 Applio 数据隔离落地指南

---

## 一、 Tailscale Funnel 配置指南（把本地网关映射到公网）

在我们的架构中，所有服务统一由 `open-service-gateway`（Caddy 容器，默认映射在宿主机 `127.0.0.1:52114`）对外提供入口，因此 Tailscale Funnel **只需要将本地 52114 端口映射到公网 HTTPS (443)** 即可把门户、网盘、免密分享链接和 Applio 全部安全暴露出去。

### 第 1 步：在 Tailscale 网页控制台开启 HTTPS 与 Funnel 权限（仅需操作一次）
1. 打开 [Tailscale Admin Console - DNS](https://login.tailscale.com/admin/dns)：
   * 确保开启了 **MagicDNS**。
   * 滑到底部点击 **Enable HTTPS**（Tailscale 会自动为你的 `<机器名>.<后缀>.ts.net` 申请免费 Let's Encrypt 证书）。
2. 打开 [Tailscale Admin Console - Access Controls (ACL)](https://login.tailscale.com/admin/acls)：
   * 确保 `nodeAttrs` 中包含 `"funnel"` 属性（默认新账号自带，如果没有则添加 `"attr": ["funnel"]`）。

### 第 2 步：在 Windows 终端一键开启公网映射
启动服务后，直接在项目根目录执行：
```powershell
.\manage.ps1 funnel
```
或者直接运行原生命令（将本机 `52114` 端口映射到公网标准 HTTPS 端口）：
```powershell
tailscale funnel --bg 52114
```
执行后终端会输出你的专属公网地址，例如：
`https://my-windows.tail12345.ts.net/`

### 第 3 步：将该域名填入 `.env`
将拿到的地址填入 `f:\open-service\.env` 的 `PUBLIC_BASE_URL` 中：
```env
PUBLIC_BASE_URL=https://my-windows.tail12345.ts.net
```
这样当你在管理员后台输入好友邮箱发号时，QQ 邮箱发出的欢迎邮件里就会自动带上这个公网直达链接！

---

## 二、 Applio 子服务部署与多好友数据物理隔离机制

### 1. 为什么原版 Applio 不能直接给多人共用？
原版 Applio（基于 Gradio 的单人 WebUI）没有用户系统，所有音频和模型都写死读取容器内的：
* `/app/logs`（存放训练日志、`.pth` 和 `.index` 声音模型）
* `/app/assets/audios` 或 `/app/audios`（存放待转换的干音文件）
* `/app/outputs`（存放推理导出的成品音频）
* `/app/datasets`（存放训练数据集）

如果直接暴露，好友 A 上传的私人干音和训练的模型会被好友 B 全部看到甚至误删。

### 2. 我们是如何做到 100% 物理数据隔离的？（三层联动机制）

```mermaid
sequenceDiagram
    participant FriendA as 好友 A (a@qq.com)
    participant Core as 主服务 (open-service-core)
    participant Sandbox as Applio 容器 (entrypoint-sandbox.sh)
    participant Storage as 宿主机 700G 存储池

    FriendA->>Storage: 1. 在【我的私人网盘】中将干音/模型上传至 applio/audios 或 applio/models
    FriendA->>Core: 2. 在【子服务工坊】点击“申请独占并启动 Applio”
    Core->>Storage: 3. 写入锁标识 active_applio_user.txt = "a_qq.com"
    Core->>Sandbox: 4. 启动/重启 open-service-applio 容器
    Sandbox->>Storage: 5. entrypoint-sandbox.sh 自动将 /app/logs、/app/audios、/app/outputs 软链指向 storage/users/a_qq.com/applio/*
    FriendA->>Sandbox: 6. 打开 /applio/，下拉框里只有好友 A 自己的模型和干音！
    Note over Core,Sandbox: 7. 好友 A 主动点击“结束使用”或连续 30 分钟无操作 -> 自动 stop 容器释放 8GB 显存
```

#### 第一层：主服务沙盒锁与状态切换（[main.rs](file:///f:/open-service/gateway/core/src/main.rs)）
* 当好友 A 点击【申请独占并启动服务】时：
  1. 主服务检查当前是否有人占用：如果好友 B 正在使用且未满 30 分钟，则拒绝并提示谁在使用。
  2. 如果空闲：主服务将好友 A 的专属目录名写入 `f:\open-service\storage\active_applio_user.txt`，并自动调用 Docker 启动/重启 `open-service-applio` 容器。

#### 第二层：容器启动时动态软链重定向（[entrypoint-sandbox.sh](file:///f:/open-service/services/applio/entrypoint-sandbox.sh)）
* 每次 `open-service-applio` 启动时，[entrypoint-sandbox.sh](file:///f:/open-service/services/applio/entrypoint-sandbox.sh) 会读取 `active_applio_user.txt` 中的当前用户目录名（例如 `friend_qq.com`），并在启动 Python 进程前执行符号链接替换：
  * `/app/logs` $\rightarrow$ `/app/storage/users/friend_qq.com/applio/models`
  * `/app/assets/audios` $\rightarrow$ `/app/storage/users/friend_qq.com/applio/audios`
  * `/app/outputs` $\rightarrow$ `/app/storage/users/friend_qq.com/applio/outputs`
  * `/app/datasets` $\rightarrow$ `/app/storage/users/friend_qq.com/applio/datasets`
  * 同时，几 GB 的公共预训练底模（`pretraineds`）从 `storage/public/applio_pretrained` **只读共享挂载**，不重复占用你的 700G 硬盘。

#### 第三层：Caddy 网关 `forward_auth` 实时拦截图谋越权访问（[Caddyfile](file:///f:/open-service/gateway/Caddyfile)）
* 当有人直接访问 `https://.../applio/` 时，Caddy 会先向主服务 `/api/auth/verify` 验票：
  * 只有**当前持有独占锁的好友本人**（或唯一管理员）才会被放行进入 WebUI；
  * 其他好友即使知道 `/applio/` 网址直接输入，也会被网关拦截并返回 `409 Conflict（当前某某正在独占使用）`。
  * 每次正常操作 `/applio/` 都会自动刷新 `last_active_at` 时间戳；一旦连续 **30 分钟无操作**，主服务后台守护协程会自动执行 `docker stop open-service-applio`，立刻腾出你 RTX 4060 的 8GB 显存。

### 3. 如何首次创建 Applio 容器？
当你准备好运行 Applio 时，只需在 `services/applio` 目录下创建容器（创建后交给主服务网页按钮按需启停即可）：
```powershell
cd f:\open-service\services\applio
docker compose up --no-start
```
之后无论是你在管理员控制台点【启动容器 / 停止容器】，还是好友在网页上点【申请独占并启动服务】，主服务都会自动接管该容器的启停与用户目录隔离。

### 4. 如果 Applio 官方发布了新版本，怎么更新？
因为我们把**所有好友的模型 (`models`)、干音 (`audios`)、输出成品 (`outputs`)、数据集 (`datasets`) 以及公共底模 (`applio_pretrained`) 全部存放在宿主机的 `f:\open-service\storage\` 物理磁盘上**，所以 **`open-service-applio` 容器本身是 100% 无状态的**！

当 Applio 更新时，你只需要在项目根目录执行一行命令：
```powershell
.\manage.ps1 update-applio
```
该命令会自动完成：
1. `docker compose pull` 拉取最新版 Applio 镜像；
2. `docker compose up --no-start --force-recreate` 用新镜像替换旧容器；
3. **所有好友网盘里的模型、干音与你的公共底模 100% 原封不动保留**，下次任何人点击启动时直接就是最新版 Applio！
