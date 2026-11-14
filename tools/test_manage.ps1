$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath '/.dockerenv')) { throw 'Use the isolated PowerShell Docker test container' }
$Project = Split-Path -Parent $PSScriptRoot
$Manage = Join-Path $Project 'manage.ps1'
$script:Checks = 0

function Assert-Test {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
    $script:Checks++
}

function Reset-FakeDocker {
    $script:Calls = [Collections.Generic.List[object]]::new()
    $script:CoreRunning = $true
    $script:ApplioRunning = $true
    $script:CoreOutput = '{"active_downloads":0,"applio_start_pending":false}'
    $script:CoreProbeFailure = $false
    $script:NativeOutput = 'idle'
    $script:NativeProbeFailure = $false
    $script:BusyAfterBuild = $false
    $script:BuildFailure = $false
}

# Only Docker is simulated. The actual script, path checks, branch dispatch and
# busy decisions run under PowerShell; no production socket is mounted.
function docker {
    $Arguments = @($args)
    $script:Calls.Add(@($Arguments))
    $global:LASTEXITCODE = 0
    switch ($Arguments[0]) {
        'container' {
            if ($Arguments -contains 'name=^/open-service-core$' -and $script:CoreRunning) { return 'open-service-core' }
            if ($Arguments -contains 'name=^/open-service-applio$' -and $script:ApplioRunning) { return 'open-service-applio' }
            return
        }
        'inspect' {
            if ($Arguments -contains '{{.Image}}') { return 'sha256:fixture-local-core' }
            return 'true'
        }
        'exec' {
            if ($Arguments[1] -eq 'open-service-core') {
                if ($script:CoreProbeFailure) { $global:LASTEXITCODE = 1; return }
                return $script:CoreOutput
            }
            if ($script:NativeProbeFailure) { $global:LASTEXITCODE = 1; return }
            return $script:NativeOutput
        }
        'build' {
            if ($script:BuildFailure) { $global:LASTEXITCODE = 1; return }
            if ($script:BusyAfterBuild) { $script:CoreOutput = '{"active_downloads":1,"applio_start_pending":false}' }
            return 'fixture image built'
        }
        { $_ -in @('compose', 'stop', 'rm', 'image', 'run') } { return }
        default { throw ('Unexpected Docker command: ' + ($Arguments -join ' ')) }
    }
}

function Invoke-Case {
    param([string]$Action, [switch]$ForceStop, [switch]$ExpectFailure)
    $failed = $false
    try { . $Manage -Action $Action -Force:$ForceStop | Out-Null }
    catch { $failed = $true; if (-not $ExpectFailure) { throw } }
    Assert-Test ($failed -eq [bool]$ExpectFailure) "Unexpected outcome for $Action"
}

function Has-Call {
    param([string]$Command, [string]$Argument = '')
    return @($script:Calls | Where-Object { $_[0] -eq $Command -and (-not $Argument -or $_ -contains $Argument) }).Count -gt 0
}

Reset-FakeDocker
. $Manage -Action status | Out-Null

Reset-FakeDocker
Invoke-Case down
Assert-Test (Has-Call stop) 'Idle down must stop Applio'
Assert-Test (Has-Call compose down) 'Idle down must stop Compose'

foreach ($output in @('{"active_downloads":1,"applio_start_pending":false}',
                     '{"active_downloads":0,"applio_start_pending":true}', 'not-json', '{}',
                     '{"active_downloads":-1,"applio_start_pending":false}')) {
    Reset-FakeDocker
    $script:CoreOutput = $output
    Invoke-Case down -ExpectFailure
    Assert-Test (-not (Has-Call stop) -and -not (Has-Call compose down)) 'Unknown or busy Core must preserve services'
}

Reset-FakeDocker
$script:CoreProbeFailure = $true
Invoke-Case down -ExpectFailure
Assert-Test (-not (Has-Call stop)) 'Core probe failure must preserve Applio'

foreach ($native in @('busy', '', "idle`nbusy")) {
    Reset-FakeDocker
    $script:NativeOutput = $native
    Invoke-Case down -ExpectFailure
    Assert-Test (-not (Has-Call stop) -and -not (Has-Call compose down)) 'Only a confirmed idle native may stop'
}

Reset-FakeDocker
$script:NativeProbeFailure = $true
Invoke-Case down -ExpectFailure
Assert-Test (-not (Has-Call stop)) 'Native probe failure must preserve its runtime'

Reset-FakeDocker
$script:CoreOutput = '{"active_downloads":7,"applio_start_pending":true}'
$script:NativeOutput = 'busy'
Invoke-Case down -ForceStop
Assert-Test (Has-Call compose down) 'Explicit Force must permit stopping'
Assert-Test (-not (Has-Call exec)) 'Force must not require an unavailable probe'

Reset-FakeDocker
$script:CoreRunning = $false
$script:ApplioRunning = $false
Invoke-Case down
Assert-Test (-not (Has-Call exec) -and (Has-Call compose down)) 'An already stopped stack needs no probe'

Reset-FakeDocker
Invoke-Case update-applio
Assert-Test (Has-Call build) 'Update must build a candidate'
Assert-Test (Has-Call image tag) 'Idle update must publish its candidate tag'
Assert-Test (Has-Call stop) 'Idle update must stop old native'
Assert-Test (@($script:Calls | Where-Object { $_[0] -eq 'exec' -and $_[1] -eq 'open-service-core' }).Count -eq 2) 'Update must check before build and before stop'

Reset-FakeDocker
$script:BusyAfterBuild = $true
Invoke-Case update-applio -ExpectFailure
Assert-Test ((Has-Call build) -and -not (Has-Call stop) -and -not (Has-Call image tag)) 'A job starting during build must prevent tag publication and stop'
Assert-Test (Has-Call image rm) 'Deferred update must release only its candidate tag'

Reset-FakeDocker
$script:BuildFailure = $true
Invoke-Case update-applio -ExpectFailure
Assert-Test (-not (Has-Call stop) -and -not (Has-Call image tag)) 'Failed build must preserve runtime and formal tag'

# Exercise the real path guard without creating anything outside the project.
$escaped = Join-Path ([System.IO.Path]::GetDirectoryName($Project)) 'outside-project'
$rejected = $false
try { Assert-ProjectPath $escaped } catch { $rejected = $true }
Assert-Test $rejected 'Sibling path must be rejected'
$safe = Join-Path $Project 'target/path-check'
$null = New-Item -ItemType Directory -Path $safe -Force
Assert-ProjectPath $safe
$link = Join-Path $Project 'target/linked-path'
$null = New-Item -ItemType SymbolicLink -Path $link -Target $safe
$rejected = $false
try { Assert-ProjectPath (Join-Path $link 'nested') } catch { $rejected = $true }
Assert-Test $rejected 'A linked ancestor must be rejected'

foreach ($relative in @('gateway/data/core.db', 'services/drive/data/drive.db')) {
    $database = Join-Path $Project $relative
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $database) -Force
    'synthetic path-only fixture' | Set-Content -LiteralPath $database
}
Reset-FakeDocker
Invoke-Case backup
$run = @($script:Calls | Where-Object { $_[0] -eq 'run' })[0]
Assert-Test ($run -contains '--pull=never' -and $run -contains '--read-only') 'Backup must use a local read-only runtime'
Assert-Test ($run -contains 'none' -and $run -contains 'python3') 'Backup must use isolated container Python'
Assert-Test (@($run | Where-Object { $_ -match '^type=bind,.*target=/source/.*readonly$' }).Count -eq 2) 'Both source database directories must be read-only mounts'
Assert-Test (-not ($run -contains '--env-file') -and -not (($run -join ' ') -match '\.env')) 'Backup must not copy real credentials'

Write-Output (ConvertTo-Json @{ok=$true;assertions=$script:Checks;production_docker_calls=0})
