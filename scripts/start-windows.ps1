#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$BunCmd = Get-Command bun -ErrorAction SilentlyContinue
if (-not $BunCmd) {
    Write-Error "Bun was not found on PATH. Install it with: powershell -c `"irm bun.sh/install.ps1 | iex`""
    exit 1
}

$Port = if ($env:VIDECY_PORT) { $env:VIDECY_PORT } else { "3840" }
$HealthUrl = "http://127.0.0.1:$Port/api/health"
$AppUrl = "http://127.0.0.1:$Port"

Push-Location $RepoRoot
$Proc = $null
try {
    if (-not (Test-Path (Join-Path $RepoRoot "dist\web\index.html"))) {
        Write-Host "Building Videcy Web UI..."
        & $BunCmd.Source run build
        if ($LASTEXITCODE -ne 0) {
            throw "Frontend build failed with exit code $LASTEXITCODE"
        }
    }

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
            if ($Resp.StatusCode -eq 200) {
                $Ready = $true
                break
            }
        } catch {
            Start-Sleep -Milliseconds 250
        }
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
        & taskkill /PID $Proc.Id /T /F 2>$null | Out-Null
    }
    Pop-Location
}
