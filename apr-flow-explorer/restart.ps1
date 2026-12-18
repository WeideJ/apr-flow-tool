[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int]$Port = 18765,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$toolDirectory = (Resolve-Path -LiteralPath $PSScriptRoot).ProviderPath
$appPath = Join-Path $toolDirectory 'app.py'
$python = Get-Command python.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
$url = "http://127.0.0.1:$Port"

function Get-ExplorerHealth {
    try {
        Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 1 -ErrorAction Stop
    } catch {
        return $null
    }
}

$hash = [System.Security.Cryptography.SHA256]::Create()
try {
    $identityBytes = [System.Text.Encoding]::UTF8.GetBytes($toolDirectory.ToLowerInvariant())
    $instance = [System.BitConverter]::ToString($hash.ComputeHash($identityBytes)).Replace('-', '').ToLowerInvariant()
} finally {
    $hash.Dispose()
}

$lock = [System.Threading.Mutex]::new($false, "Local\APRFlowExplorer-$instance-$Port")
$locked = $false
try {
    try {
        $locked = $lock.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
        $locked = $true
    }
    if (-not $locked) {
        throw 'APR Flow Explorer is already being restarted.'
    }

    $logDirectory = Join-Path ([System.IO.Path]::GetTempPath()) "apr-flow-explorer-$($instance.Substring(0, 16))-$Port"
    New-Item -Path $logDirectory -ItemType Directory -Force | Out-Null
    $stdout = Join-Path $logDirectory 'stdout.log'
    $stderr = Join-Path $logDirectory 'stderr.log'
    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -in '127.0.0.1', '0.0.0.0' } |
        Select-Object -First 1
    if ($listener) {
        $health = Get-ExplorerHealth
        if ($null -eq $health -or $health.service -ne 'apr-flow-explorer' -or $health.instance -ne $instance -or
            $health.pid -ne $listener.OwningProcess) {
            throw "Port $Port is in use by another service. Run this script with -Port to choose a different port."
        }
        $previous = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
        if ($previous) {
            Stop-Process -InputObject $previous
            if (-not $previous.WaitForExit(5000)) {
                throw "The previous APR Flow Explorer instance did not stop."
            }
        }
    }

    $arguments = @('-B', '-u', ('"{0}"' -f $appPath), '--port', "$Port")
    $process = Start-Process -FilePath $python -ArgumentList $arguments -WorkingDirectory $toolDirectory `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr -WindowStyle Hidden -PassThru

    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
        if ($process.HasExited) {
            $details = Get-Content -LiteralPath $stderr -Raw
            throw "APR Flow Explorer exited with code $($process.ExitCode). $details"
        }
        $health = Get-ExplorerHealth
        if ($health -and $health.instance -eq $instance -and $health.pid -eq $process.Id) {
            Write-Output "APR Flow Explorer is running at $url (PID $($process.Id))."
            if (-not $NoBrowser) {
                Start-Process -FilePath $url
            }
            return
        }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $deadline)

    Stop-Process -InputObject $process -ErrorAction SilentlyContinue
    throw "APR Flow Explorer did not start in time. Check $stderr."
} finally {
    if ($locked) {
        $lock.ReleaseMutex()
    }
    $lock.Dispose()
}
