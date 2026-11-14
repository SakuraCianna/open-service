param(
    [ValidateSet("up", "run", "down", "status", "funnel", "build", "build-web", "test", "test-web", "test-rust", "test-python", "test-drive", "update-applio", "download-uvr-model")]
    [string]$Action = "status",
    [string]$ApplioImage = "open-service-applio:3.7.1",
    [string]$PublicBaseUrl
)

$ErrorActionPreference = "Stop"

function Invoke-Checked {
    param(
        [string]$Executable,
        [Parameter(ValueFromRemainingArguments = $true)]
        [string[]]$Arguments
    )
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Executable 执行失败，退出码: $LASTEXITCODE"
    }
}

function Assert-ProjectPath {
    param([string]$Path)
    $ProjectRoot = [System.IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\', '/')
    $Candidate = [System.IO.Path]::GetFullPath($Path)
    if ($Candidate -ne $ProjectRoot -and -not $Candidate.StartsWith("$ProjectRoot\", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "路径必须位于项目目录: $Candidate"
    }
    $Current = $Candidate
    while ($Current) {
        try {
            $Attributes = [System.IO.File]::GetAttributes($Current)
            if (($Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "项目路径不可包含符号链接或目录联接: $Current"
            }
        }
        catch [System.IO.FileNotFoundException] { }
        catch [System.IO.DirectoryNotFoundException] { }
        $Parent = [System.IO.Path]::GetDirectoryName($Current)
        if ($Parent -eq $Current) { break }
        $Current = $Parent
    }
}

function Invoke-Compose {
    param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments)
    $HadPublicBaseUrl = Test-Path Env:PUBLIC_BASE_URL
    $PreviousPublicBaseUrl = $env:PUBLIC_BASE_URL
    try {
        if ($PublicBaseUrl) { $env:PUBLIC_BASE_URL = $PublicBaseUrl }
        Invoke-Checked docker compose --project-directory $PSScriptRoot -f "$PSScriptRoot\docker-compose.yml" @Arguments
    }
    finally {
        if ($HadPublicBaseUrl) { $env:PUBLIC_BASE_URL = $PreviousPublicBaseUrl }
        else { Remove-Item Env:PUBLIC_BASE_URL -ErrorAction SilentlyContinue }
    }
}

function Assert-OutputTree {
    param([string]$Path)
    Assert-ProjectPath $Path
    if (Test-Path -LiteralPath $Path) {
        foreach ($Item in Get-ChildItem -LiteralPath $Path -Force) {
            Assert-ProjectPath $Item.FullName
            if ($Item.PSIsContainer) { Assert-OutputTree $Item.FullName }
        }
    }
}

function Build-Web {
    Write-Host "==> 在 Docker Node 26 镜像中构建前端并导出 dist..." -ForegroundColor Cyan
    $Dist = Join-Path $PSScriptRoot 'gateway\web\dist'
    Assert-ProjectPath "$PSScriptRoot\gateway\Dockerfile"
    Assert-OutputTree $Dist
    Invoke-Checked docker build --file "$PSScriptRoot\gateway\Dockerfile" --target web-builder --tag open-service-web-builder:local $PSScriptRoot
    $ExportContainer = 'open-service-web-export-' + [guid]::NewGuid().ToString('N')
    $Created = $false
    try {
        $null = Invoke-Checked docker create --name $ExportContainer open-service-web-builder:local
        $Created = $true
        $null = [System.IO.Directory]::CreateDirectory($Dist)
        Assert-OutputTree $Dist
        # Retain older hashed assets so already-open pages can finish their lazy imports.
        Invoke-Checked docker cp "${ExportContainer}:/web/dist/." $Dist
    }
    finally {
        if ($Created) { $null = Invoke-Checked docker rm $ExportContainer }
    }
}

function Invoke-ToolTests {
    param([string[]]$Suites)
    Assert-ProjectPath "$PSScriptRoot\docker-compose.tools.yml"
    Assert-ProjectPath "$PSScriptRoot\tools\docker\compose.env"
    $Variables = @('OPEN_SERVICE_TOOLS_OUTPUT_DIR', 'OPEN_SERVICE_TOOLS_DIST_DIR')
    $Previous = @{}
    foreach ($Name in $Variables) { $Previous[$Name] = [Environment]::GetEnvironmentVariable($Name, 'Process') }
    try {
        foreach ($Suite in $Suites) {
            $Job = Join-Path $PSScriptRoot ('target\docker-tools\' + $Suite + '-' + [guid]::NewGuid().ToString('N'))
            $Dist = Join-Path $Job 'dist'
            Assert-ProjectPath $Job
            $null = [System.IO.Directory]::CreateDirectory($Dist)
            Assert-ProjectPath $Dist
            $env:OPEN_SERVICE_TOOLS_OUTPUT_DIR = $Job
            $env:OPEN_SERVICE_TOOLS_DIST_DIR = $Dist
            Write-Host "==> Docker $Suite；产物目录: $Job" -ForegroundColor Cyan
            Invoke-Checked docker compose --project-directory $PSScriptRoot --env-file "$PSScriptRoot\tools\docker\compose.env" -f "$PSScriptRoot\docker-compose.tools.yml" run --rm --no-deps --build $Suite
        }
    }
    finally {
        foreach ($Name in $Variables) { [Environment]::SetEnvironmentVariable($Name, $Previous[$Name], 'Process') }
    }
}

function Download-UvrModel {
    $ModelDirectory = Join-Path $PSScriptRoot 'storage\public\uvr5_models'
    $DownloadDirectory = Join-Path $PSScriptRoot 'target\uvr-model-download'
    $Downloader = Join-Path $PSScriptRoot 'tools\fetch_uvr_models.py'
    $Manifest = Join-Path $PSScriptRoot 'services\applio\uvr_models.json'
    foreach ($Path in @($Downloader, $Manifest, $ModelDirectory, $DownloadDirectory)) { Assert-ProjectPath $Path }
    foreach ($Path in @($ModelDirectory, $DownloadDirectory, "$DownloadDirectory\home", "$DownloadDirectory\tmp")) {
        Assert-ProjectPath $Path
        $null = [System.IO.Directory]::CreateDirectory($Path)
        Assert-ProjectPath $Path
    }
    $DownloadContainer = 'open-service-uvr-model-' + [guid]::NewGuid().ToString('N')
    Invoke-Checked -Executable docker -Arguments @(
        'run', '--rm', '--name', $DownloadContainer, '--label', 'open-service.task=uvr-model-download',
        '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '256m', '--cpus', '1', '--workdir', '/workspace',
        '-e', 'HOME=/workspace/cache/home', '-e', 'TMPDIR=/workspace/cache/tmp', '-e', 'PYTHONDONTWRITEBYTECODE=1',
        '--mount', "type=bind,source=$Downloader,target=/workspace/fetch.py,readonly",
        '--mount', "type=bind,source=$Manifest,target=/workspace/manifest.json,readonly",
        '--mount', "type=bind,source=$ModelDirectory,target=/workspace/models",
        '--mount', "type=bind,source=$DownloadDirectory,target=/workspace/cache",
        '--entrypoint', 'python3', 'open-service-open-service-core:latest', '-B', '/workspace/fetch.py',
        '--manifest', '/workspace/manifest.json', '--destination', '/workspace/models', '--stage', '/workspace/cache'
    )
}

function Start-Stack {
    Write-Host "==> 启动 Open-Service 全容器编排栈 (端口 21021)..." -ForegroundColor Green
    foreach ($RelativePath in @('storage', 'storage\public', 'gateway\data', 'gateway\data\caddy\config', 'gateway\data\caddy\data', 'services\drive\data', 'gateway\Caddyfile', 'services\applio\entrypoint-sandbox.sh', 'services\applio\bootstrap.py')) {
        Assert-ProjectPath "$PSScriptRoot\$RelativePath"
    }
    foreach ($RelativePath in @('services\toolbox\convertx\data', 'services\toolbox\it-tools\runtime')) {
        $RuntimePath = Join-Path $PSScriptRoot $RelativePath
        Assert-ProjectPath $RuntimePath
        $null = [System.IO.Directory]::CreateDirectory($RuntimePath)
        Assert-ProjectPath $RuntimePath
    }
    $Networks = @(Invoke-Checked docker network ls --format '{{.Name}}')
    if ($Networks -notcontains 'open-service-net') {
        Invoke-Checked docker network create open-service-net
    }
    Invoke-Compose up -d --build
    Invoke-Compose ps
}

function Stop-Applio {
    param([switch]$Remove)
    $Containers = @(Invoke-Checked docker container ls -a --filter 'name=^/open-service-applio$' --format '{{.Names}}')
    if ($Containers -contains 'open-service-applio') {
        Invoke-Checked docker stop open-service-applio
        if ($Remove) { Invoke-Checked docker rm open-service-applio }
    }
}

Assert-ProjectPath $PSScriptRoot
if ($PublicBaseUrl) {
    $PublicUri = $null
    if (-not [uri]::TryCreate($PublicBaseUrl, [UriKind]::Absolute, [ref]$PublicUri) -or $PublicUri.Scheme -notin @('http', 'https') -or $PublicUri.UserInfo -or $PublicUri.Fragment) {
        throw 'PublicBaseUrl 必须是无凭据、无片段的 HTTP/HTTPS 地址。'
    }
}
Push-Location -LiteralPath $PSScriptRoot
try {
switch ($Action) {
    "build-web" {
        Build-Web
    }
    "build" { Invoke-Compose build }
    "up" { Start-Stack }
    "run" { Start-Stack }
    "test" { Invoke-ToolTests @('test-web', 'test-rust', 'test-python') }
    "test-web" { Invoke-ToolTests @('test-web') }
    "test-rust" { Invoke-ToolTests @('test-rust') }
    "test-python" { Invoke-ToolTests @('test-python') }
    "test-drive" { Invoke-ToolTests @('test-drive') }
    "download-uvr-model" { Download-UvrModel }
    "down" {
        Write-Host "==> 停止 Open-Service 容器编排栈..." -ForegroundColor Yellow
        Stop-Applio
        Invoke-Compose down
    }
    "funnel" {
        Write-Host "==> 开启 Tailscale Funnel 公网映射 (将本地 21021 端口映射至公网 HTTPS)..." -ForegroundColor Magenta
        Invoke-Checked tailscale funnel --bg 21021
        Invoke-Checked tailscale funnel status
    }
    "update-applio" {
        Write-Host "==> 从固定的官方 Applio 3.7.1 源码构建镜像；成功后停止当前工坊，个人文件保留..." -ForegroundColor Cyan
        if (-not $PSBoundParameters.ContainsKey('ApplioImage') -and $env:APPLIO_IMAGE) {
            $ApplioImage = $env:APPLIO_IMAGE
        }
        if ($ApplioImage -eq 'iahispano/applio:latest') { $ApplioImage = 'open-service-applio:3.7.1' }
        Assert-ProjectPath "$PSScriptRoot\services\applio\Dockerfile"
        Invoke-Checked docker build --file "$PSScriptRoot\services\applio\Dockerfile" --tag $ApplioImage $PSScriptRoot
        Stop-Applio -Remove
        Write-Host "==> 更新完成；下次启动将由主服务为使用者创建独立容器。" -ForegroundColor Green
    }
    "status" {
        Write-Host "==> Open-Service 容器状态:" -ForegroundColor Cyan
        Invoke-Compose ps
    }
}
}
finally { Pop-Location }
