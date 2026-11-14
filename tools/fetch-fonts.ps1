param([ValidateSet('google-sans', 'noto-sans-sc', 'google-sans-code')][string[]]$Only = @())

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$FontRoot = Join-Path $ProjectRoot 'gateway/web/public/fonts'
$StylePath = Join-Path $ProjectRoot 'gateway/web/src/fonts.css'
function Assert-ProjectPath([string]$Path) {
    $Root = [System.IO.Path]::GetFullPath($ProjectRoot).TrimEnd('\', '/')
    $Current = [System.IO.Path]::GetFullPath($Path)
    if ($Current -ne $Root -and -not $Current.StartsWith("$Root\", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Font files must remain inside the project'
    }
    while ($Current) {
        try {
            if (([System.IO.File]::GetAttributes($Current) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Font paths cannot pass through links or reparse points: $Current"
            }
        }
        catch [System.IO.FileNotFoundException] { }
        catch [System.IO.DirectoryNotFoundException] { }
        $Current = [System.IO.Path]::GetDirectoryName($Current)
    }
}
Assert-ProjectPath $FontRoot
Assert-ProjectPath $StylePath
$Agent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
$Families = @(
    @{ Query = 'Google+Sans:wght@400..700'; Folder = 'google-sans'; Repository = 'googlesans' },
    @{ Query = 'Noto+Sans+SC:wght@400..700'; Folder = 'noto-sans-sc'; Repository = 'notosanssc' },
    @{ Query = 'Google+Sans+Code:wght@400..700'; Folder = 'google-sans-code'; Repository = 'googlesanscode' }
)
$Downloads = @()
$Styles = @('/* Official Google Fonts distributions; each family license is in public/fonts. */')
if ($Only.Count -gt 0) {
    $Families = @($Families | Where-Object { $_.Folder -in $Only })
    if (Test-Path -LiteralPath $StylePath) {
        $Existing = [System.IO.File]::ReadAllText($StylePath)
        foreach ($Folder in $Only) {
            $Pattern = '(?s)/\* ' + [regex]::Escape($Folder) + ': https://fonts\.googleapis\.com/.*?(?=/\* (?:google-sans|noto-sans-sc|google-sans-code): https://fonts\.googleapis\.com/|\z)'
            $Existing = [regex]::Replace($Existing, $Pattern, '')
        }
        $Styles = @($Existing.TrimEnd())
    }
}
foreach ($Family in $Families) {
    $Directory = Join-Path $FontRoot $Family.Folder
    Assert-ProjectPath $Directory
    New-Item -ItemType Directory -Path $Directory -Force | Out-Null
    $Css = (Invoke-WebRequest -Uri "https://fonts.googleapis.com/css2?family=$($Family.Query)&display=swap" -UserAgent $Agent -TimeoutSec 60).Content
    $Urls = @([regex]::Matches($Css, 'https://fonts\.gstatic\.com/[^)]+\.woff2') | ForEach-Object Value | Select-Object -Unique)
    if (-not $Urls.Count) { throw "No WOFF2 fonts returned for $($Family.Folder)" }
    foreach ($Url in $Urls) {
        $Name = [System.IO.Path]::GetFileName(([uri]$Url).AbsolutePath)
        $Destination = Join-Path $Directory $Name
        Assert-ProjectPath $Destination
        $Downloads += [pscustomobject]@{ Url = $Url; Path = $Destination }
        $Css = $Css.Replace($Url, "/fonts/$($Family.Folder)/$Name")
    }
    Invoke-WebRequest -Uri "https://raw.githubusercontent.com/google/fonts/main/ofl/$($Family.Repository)/OFL.txt" -OutFile (Join-Path $Directory 'OFL.txt') -TimeoutSec 60
    $Styles += "/* $($Family.Folder): https://fonts.googleapis.com/css2?family=$($Family.Query)&display=swap */`n$Css"
}
$Downloads | ForEach-Object -Parallel {
    if (-not (Test-Path -LiteralPath $_.Path)) {
        Invoke-WebRequest -Uri $_.Url -OutFile $_.Path -TimeoutSec 90 -ErrorAction Stop
    }
} -ThrottleLimit 12
Set-Content -LiteralPath $StylePath -Value ($Styles -join "`n") -Encoding utf8
Write-Output "Saved $($Downloads.Count) official WOFF2 font subsets and OFL licenses."
