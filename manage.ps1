param(
    [ValidateSet("up", "run", "down", "status", "funnel", "build", "build-web", "test", "test-web", "test-rust", "test-python", "test-drive", "update-applio", "download-uvr-model", "backup")]
    [string]$Action = "status",
    [string]$ApplioImage = "open-service-applio:3.7.1",
    [string]$PublicBaseUrl,
    [switch]$Force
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
    $Comparison = if ([System.IO.Path]::DirectorySeparatorChar -eq '\') { [System.StringComparison]::OrdinalIgnoreCase } else { [System.StringComparison]::Ordinal }
    $Prefix = $ProjectRoot + [System.IO.Path]::DirectorySeparatorChar
    if (-not $Candidate.Equals($ProjectRoot, $Comparison) -and -not $Candidate.StartsWith($Prefix, $Comparison)) {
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
        Invoke-Checked docker compose --project-directory $PSScriptRoot -f (Join-Path $PSScriptRoot 'docker-compose.yml') @Arguments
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
    $Containers = @(Invoke-Checked -Executable docker -Arguments @('container', 'ls', '-a', '--filter', 'name=^/open-service-applio$', '--format', '{{.Names}}'))
    if ($Containers -contains 'open-service-applio') {
        Invoke-Checked docker stop open-service-applio
        if ($Remove) { Invoke-Checked docker rm open-service-applio }
    }
}

function Test-ContainerRunning {
    param([string]$Name)
    $Containers = @(Invoke-Checked -Executable docker -Arguments @('container', 'ls', '-a', '--filter', "name=^/$Name`$", '--format', '{{.Names}}'))
    if ($Containers -notcontains $Name) { return $false }
    $Running = (Invoke-Checked docker inspect $Name --format '{{.State.Running}}') -join ''
    if ($Running.Trim() -notin @('true', 'false')) { throw "无法确认 $Name 的运行状态。" }
    return $Running.Trim() -eq 'true'
}

function Assert-ServicesIdle {
    param([switch]$ForceStop)
    if ($ForceStop) { return }
    if (Test-ContainerRunning 'open-service-core') {
        $Probe = "import json,urllib.request; print(json.dumps(json.load(urllib.request.urlopen('http://127.0.0.1:3000/internal/runtime/busy', timeout=5))))"
        $Output = @(& docker exec open-service-core python3 -B -c $Probe 2>$null)
        if ($LASTEXITCODE -ne 0) { throw '无法确认 Core 的任务状态，服务未停止。确认需要中止任务后可使用 -Force。' }
        try { $Status = ($Output -join "`n") | ConvertFrom-Json }
        catch { throw 'Core 任务状态无效，服务未停止。确认需要中止任务后可使用 -Force。' }
        if (($Status.active_downloads -isnot [int] -and $Status.active_downloads -isnot [long]) -or $Status.active_downloads -lt 0 -or $Status.applio_start_pending -isnot [bool]) {
            throw 'Core 任务状态不完整，服务未停止。确认需要中止任务后可使用 -Force。'
        }
        if ($Status.active_downloads -gt 0 -or $Status.applio_start_pending) {
            throw '还有媒体任务或工坊启动请求，服务未停止。请等待结束，或用 -Force 明确中止。'
        }
    }
    if (Test-ContainerRunning 'open-service-applio') {
        $Output = @(& docker exec open-service-applio python /app/open_service_bootstrap.py --busy 2>$null)
        if ($LASTEXITCODE -ne 0 -or $Output.Count -ne 1 -or $Output[0].Trim() -ne 'idle') {
            throw '工坊仍在处理任务或无法确认状态，服务未停止。请等待结束，或用 -Force 明确中止。'
        }
    }
}

function Stop-Stack {
    param([switch]$ForceStop)
    Assert-ServicesIdle -ForceStop:$ForceStop
    Stop-Applio
    Invoke-Compose down
}

function Update-ApplioImage {
    param([string]$Image, [switch]$ForceStop)
    Assert-ServicesIdle -ForceStop:$ForceStop
    $Dockerfile = Join-Path $PSScriptRoot 'services/applio/Dockerfile'
    Assert-ProjectPath $Dockerfile
    $Candidate = 'open-service-applio-update:' + [guid]::NewGuid().ToString('N')
    $Built = $false
    try {
        Invoke-Checked docker build --file $Dockerfile --tag $Candidate $PSScriptRoot
        $Built = $true
        # A job may have started while the candidate image was building.
        Assert-ServicesIdle -ForceStop:$ForceStop
        Invoke-Checked docker image tag $Candidate $Image
        Stop-Applio -Remove
    }
    finally {
        if ($Built) {
            & docker image rm $Candidate | Out-Null
            if ($LASTEXITCODE -ne 0) { Write-Warning "临时候选镜像未清理: $Candidate" }
        }
    }
}

function Backup-Databases {
    $CoreData = Join-Path $PSScriptRoot 'gateway\data'
    $DriveData = Join-Path $PSScriptRoot 'services\drive\data'
    $Backups = Join-Path $PSScriptRoot 'storage\backups'
    $Helper = Join-Path $PSScriptRoot 'tools\backup_databases.py'
    foreach ($Path in @($CoreData, $DriveData, $Backups, $Helper, (Join-Path $CoreData 'core.db'), (Join-Path $DriveData 'drive.db'))) { Assert-ProjectPath $Path }
    foreach ($Database in @((Join-Path $CoreData 'core.db'), (Join-Path $DriveData 'drive.db'))) {
        if (-not (Test-Path -LiteralPath $Database -PathType Leaf)) { throw '数据库文件不存在，未创建备份。' }
    }
    $null = [System.IO.Directory]::CreateDirectory($Backups)
    Assert-ProjectPath $Backups
    $CoreContainers = @(Invoke-Checked -Executable docker -Arguments @('container', 'ls', '-a', '--filter', 'name=^/open-service-core$', '--format', '{{.Names}}'))
    $RuntimeImage = if ($CoreContainers -contains 'open-service-core') {
        (Invoke-Checked docker inspect open-service-core --format '{{.Image}}') -join ''
    } else { 'open-service-open-service-core:latest' }
    Invoke-Checked -Executable docker -Arguments @(
        'run', '--rm', '--pull=never', '--name', ('open-service-backup-' + [guid]::NewGuid().ToString('N')),
        '--read-only', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
        '--workdir', '/backups', '--entrypoint', 'python3',
        '--env', 'HOME=/backups', '--env', 'TMPDIR=/backups', '--env', 'TMP=/backups', '--env', 'TEMP=/backups',
        '--env', 'SQLITE_TMPDIR=/backups', '--env', 'PYTHONDONTWRITEBYTECODE=1',
        '--mount', "type=bind,source=$CoreData,target=/source/core,readonly",
        '--mount', "type=bind,source=$DriveData,target=/source/drive,readonly",
        '--mount', "type=bind,source=$Backups,target=/backups",
        '--mount', "type=bind,source=$Helper,target=/backup-tools/backup_databases.py,readonly",
        $RuntimeImage, '-B', '/backup-tools/backup_databases.py'
    )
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
    "backup" { Backup-Databases }
    "down" {
        Write-Host "==> 停止 Open-Service 容器编排栈..." -ForegroundColor Yellow
        Stop-Stack -ForceStop:$Force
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
        Update-ApplioImage -Image $ApplioImage -ForceStop:$Force
        Write-Host "==> 更新完成；下次启动将由主服务为使用者创建独立容器。" -ForegroundColor Green
    }
    "status" {
        Write-Host "==> Open-Service 容器状态:" -ForegroundColor Cyan
        Invoke-Compose ps
    }
}
}
finally { Pop-Location }
