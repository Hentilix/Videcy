#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")
$BunCmd = Get-Command bun -ErrorAction SilentlyContinue
if (-not $BunCmd) {
    Write-Error "Bun was not found on PATH. Install it with: powershell -c `"irm bun.sh/install.ps1 | iex`""
    exit 1
}

$Port = if ($env:VIDECY_PORT) { $env:VIDECY_PORT } else { "3840" }
if ($Port -notmatch '^[0-9]+$' -or [int]$Port -lt 1 -or [int]$Port -gt 65535) {
    throw "VIDECY_PORT must be an integer from 1 to 65535."
}
$Port = [int]$Port
$HealthUrl = "http://127.0.0.1:$Port/api/health"
$AppUrl = "http://127.0.0.1:$Port"

Push-Location -LiteralPath $RepoRoot.Path
$Proc = $null
try {
    if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot "dist\web\index.html"))) {
        if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot "node_modules") -PathType Container)) {
            throw "Missing dist/web/index.html. Extract the complete portable ZIP or run bun install in the source checkout."
        }
        Write-Host "Building Videcy Web UI..."
        & $BunCmd.Source run build
        if ($LASTEXITCODE -ne 0) {
            throw "Frontend build failed with exit code $LASTEXITCODE"
        }
    }

    $env:VIDECY_INSTANCE_TOKEN = [guid]::NewGuid().ToString("N")
    $env:PORT = $Port
    $env:VIDECY_PORT = $Port
    $env:VIDECY_CWD = $RepoRoot.Path

    Write-Host "Starting Videcy daemon on $AppUrl ..."
    $Proc = Start-Process -FilePath $BunCmd.Source `
        -ArgumentList @("run", "src/server/index.ts") `
        -WorkingDirectory $RepoRoot.Path `
        -NoNewWindow -PassThru

    $Deadline = (Get-Date).AddSeconds(20)
    $Ready = $false
    while ((Get-Date) -lt $Deadline) {
        if ($Proc.HasExited) {
            throw "Videcy daemon exited early with code $($Proc.ExitCode)"
        }
        try {
            $Resp = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 2
        } catch [System.Net.WebException], [System.Net.Http.HttpRequestException], [System.Threading.Tasks.TaskCanceledException] {
            Start-Sleep -Milliseconds 250
            continue
        }
        $Health = $Resp.Content | ConvertFrom-Json
        if ($Resp.StatusCode -eq 200 -and $Health.ok -is [bool] -and $Health.ok -eq $true -and
            $Health.PSObject.Properties["instanceToken"] -and $Health.instanceToken -ceq $env:VIDECY_INSTANCE_TOKEN) {
            $Ready = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }

    if (-not $Ready) {
        throw "Timed out waiting for Videcy daemon at $HealthUrl"
    }

    Write-Host "Opening $AppUrl (press Ctrl+C to stop)..."
    Start-Process $AppUrl
    while (-not $Proc.WaitForExit(250)) {}
} finally {
    if ($Proc -and -not $Proc.HasExited) {
        Write-Host "Stopping Videcy daemon (PID $($Proc.Id))..."
        if (-not $Proc.WaitForExit(1500)) {
            & taskkill /PID $Proc.Id /T /F
            if ($LASTEXITCODE -ne 0 -and -not $Proc.HasExited) {
                Write-Warning "taskkill failed with exit code $LASTEXITCODE"
            }
        }
    }
    Pop-Location
}
