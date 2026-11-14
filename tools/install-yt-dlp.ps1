$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$Destination = Join-Path $PSScriptRoot 'yt-dlp'
New-Item -ItemType Directory -Path $Destination -Force | Out-Null

$ReleaseBase = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'
Invoke-WebRequest -Uri "$ReleaseBase/yt-dlp.exe" -OutFile "$Destination/yt-dlp.exe.download" -TimeoutSec 180
Invoke-WebRequest -Uri "$ReleaseBase/SHA2-256SUMS" -OutFile "$Destination/SHA2-256SUMS" -TimeoutSec 60
$Checksum = Get-Content -LiteralPath "$Destination/SHA2-256SUMS" |
    Where-Object { $_ -match '\s+\*?yt-dlp\.exe$' } | Select-Object -First 1
if (-not $Checksum) { throw '未找到 yt-dlp.exe 官方 SHA-256 校验值' }
$Expected = ($Checksum -split '\s+')[0]
$Actual = (Get-FileHash -LiteralPath "$Destination/yt-dlp.exe.download" -Algorithm SHA256).Hash
if ($Actual -ne $Expected) { throw 'yt-dlp 下载校验失败，未替换现有程序' }
Move-Item -LiteralPath "$Destination/yt-dlp.exe.download" -Destination "$Destination/yt-dlp.exe" -Force
Push-Location $ProjectRoot
try {
    $RuntimeTemp = Join-Path $ProjectRoot 'storage/runtime/yt-dlp'
    New-Item -ItemType Directory -Path $RuntimeTemp -Force | Out-Null
    $env:TEMP = $RuntimeTemp
    $env:TMP = $RuntimeTemp
    & "$Destination/yt-dlp.exe" --version
    if ($LASTEXITCODE -ne 0) { throw 'yt-dlp 启动失败' }
}
finally { Pop-Location }
