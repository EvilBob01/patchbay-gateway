# Patchbay Gateway - Claude Desktop client installer
# Self-contained: bundles its own Node + mcp-remote, so nothing is downloaded and
# nothing needs to be on PATH. Merges a single server entry into the user's existing
# Claude Desktop config without disturbing anything else.

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Fail($msg) {
    Write-Host ""
    Write-Host "ERROR: $msg" -ForegroundColor Red
    Write-Host ""
    Read-Host "Press Enter to close"
    exit 1
}

# The config files to change. Claude Desktop keeps its data in one of:
#   %LOCALAPPDATA%\Claude-Data\<package>                       Store version, moved profile
#   %LOCALAPPDATA%\Packages\<package>\LocalCache\Roaming\Claude  Store version, private copy
#   %APPDATA%\Claude                                           normal version, or Store not moved
# The first folder found is used, plus any other that is in use too, so the entry
# reaches the app whichever one it reads. An old folder without a config is left alone.
function Get-ClaudeConfigPaths {
    $roaming = Join-Path $env:APPDATA 'Claude'
    $dirs = @()
    $dirs += Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Claude-Data') -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^(anthropicpbc\.)?claude_[a-z0-9]{13}$' } | ForEach-Object { $_.FullName }
    $dirs += 'Claude_pzs8sxrjxfjjc', 'AnthropicPBC.Claude_fnn82j28hfe8t' |
        ForEach-Object { Join-Path $env:LOCALAPPDATA "Packages\$_\LocalCache\Roaming\Claude" } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Container }
    $dirs += $roaming

    $normalInstalled = Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'AnthropicClaude')
    foreach ($dir in $dirs) {
        $cfgPath = Join-Path $dir 'claude_desktop_config.json'
        if ($dir -eq $dirs[0] -or (Test-Path -LiteralPath $cfgPath) -or ($dir -eq $roaming -and $normalInstalled)) { $cfgPath }
    }
}

try {
    Write-Host "==============================================" -ForegroundColor Cyan
    Write-Host " Patchbay Gateway - Claude Desktop setup" -ForegroundColor Cyan
    Write-Host "==============================================" -ForegroundColor Cyan
    Write-Host ""

    $paramsPath = Join-Path $scriptDir 'params.json'
    if (-not (Test-Path $paramsPath)) { Fail "params.json not found next to this script." }
    $params = Get-Content $paramsPath -Raw | ConvertFrom-Json
    $serverName = $params.serverName
    $url = $params.url
    if ([string]::IsNullOrWhiteSpace($serverName)) { $serverName = 'patchbay' }
    if ([string]::IsNullOrWhiteSpace($url)) { Fail "No gateway URL in params.json." }

    # 1. Copy the bundled runtime into a stable per-user location.
    $dest = Join-Path $env:LOCALAPPDATA 'patchbay-gateway'
    Write-Host "Installing runtime to: $dest"
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Copy-Item (Join-Path $scriptDir 'node')       $dest -Recurse -Force
    Copy-Item (Join-Path $scriptDir 'mcp-remote') $dest -Recurse -Force

    $nodeExe = Join-Path $dest 'node\node.exe'
    $proxyJs = Join-Path $dest 'mcp-remote\node_modules\mcp-remote\dist\proxy.js'
    if (-not (Test-Path $nodeExe)) { Fail "Bundled node.exe missing after copy." }
    if (-not (Test-Path $proxyJs)) { Fail "Bundled mcp-remote missing after copy." }

    $entry = [pscustomobject]@{
        command = $nodeExe
        args    = @($proxyJs, $url, '--allow-http')
    }

    # 2. Add the server entry to each Claude Desktop config (created if absent). All of
    # them are read first, so one that can't be read stops the setup before any change.
    # ReadAllText reads UTF-8; Get-Content would garble non-ASCII text without a BOM.
    $updates = @(foreach ($cfgPath in Get-ClaudeConfigPaths) {
        $raw = ''
        if (Test-Path -LiteralPath $cfgPath) { $raw = [System.IO.File]::ReadAllText($cfgPath) }
        try {
            if ([string]::IsNullOrWhiteSpace($raw)) { $cfg = [pscustomobject]@{} }
            else { $cfg = $raw | ConvertFrom-Json }
            if ($null -eq $cfg.mcpServers) {
                $cfg | Add-Member -NotePropertyName 'mcpServers' -NotePropertyValue ([pscustomobject]@{}) -Force
            }
            $cfg.mcpServers | Add-Member -NotePropertyName $serverName -NotePropertyValue $entry -Force
            $json = $cfg | ConvertTo-Json -Depth 100
        } catch {
            Fail "Could not read $cfgPath. Nothing was changed. $($_.Exception.Message)"
        }
        [pscustomobject]@{ Path = $cfgPath; Json = $json }
    })

    # 3. Back up, then write as UTF-8 without BOM (Claude Desktop dislikes a BOM).
    # Backups are dated so running this again keeps the earlier ones.
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    foreach ($u in $updates) {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $u.Path) | Out-Null
        if (Test-Path -LiteralPath $u.Path) {
            Copy-Item -LiteralPath $u.Path "$($u.Path).$stamp.bak"
            Write-Host "Backed up: $($u.Path).$stamp.bak"
        }
        [System.IO.File]::WriteAllText($u.Path, $u.Json, (New-Object System.Text.UTF8Encoding($false)))
        Write-Host "Changed:   $($u.Path)"
    }

    Write-Host ""
    Write-Host "Success!" -ForegroundColor Green
    Write-Host "Added MCP server '$serverName' to Claude Desktop."
    Write-Host ""
    Write-Host "LAST STEP: fully quit and restart Claude Desktop" -ForegroundColor Yellow
    Write-Host "(right-click the tray icon -> Quit, then reopen)."
    Write-Host ""
    Read-Host "Press Enter to close"
}
catch {
    Fail $_.Exception.Message
}
