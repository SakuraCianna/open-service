param(
    [ValidateSet("up", "down", "status", "funnel", "build-web", "update-applio")]
    [string]$Action = "status"
)

$ErrorActionPreference = "Stop"

switch ($Action) {
    "build-web" {
        Write-Host "==> 使用 Node 26 构建 Google Material 3 前端 (React + TypeScript)..." -ForegroundColor Cyan
        Push-Location "$PSScriptRoot\gateway\web"
        npm install
        npm run build
        Pop-Location
    }
    "up" {
        Write-Host "==> 启动 Open-Service 全容器编排栈 (端口 52114)..." -ForegroundColor Green
        docker compose up -d --build
        docker compose ps
    }
    "down" {
        Write-Host "==> 停止 Open-Service 容器编排栈..." -ForegroundColor Yellow
        docker compose down
    }
    "funnel" {
        Write-Host "==> 开启 Tailscale Funnel 公网映射 (将本地 52114 端口映射至公网 HTTPS)..." -ForegroundColor Magenta
        tailscale funnel --bg 52114
        tailscale funnel status
    }
    "update-applio" {
        Write-Host "==> 正在拉取最新 Applio 镜像并重建无状态容器 (所有好友网盘里的模型与干音 100% 保留)..." -ForegroundColor Cyan
        Push-Location "$PSScriptRoot\services\applio"
        docker compose pull
        docker compose up --no-start --force-recreate
        Pop-Location
        Write-Host "==> Applio 更新完成！下次好友或管理员点击启动时将直接运行新版本。" -ForegroundColor Green
    }
    "status" {
        Write-Host "==> Open-Service 容器状态:" -ForegroundColor Cyan
        docker compose ps
    }
}
