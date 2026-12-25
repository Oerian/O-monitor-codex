<#
.SYNOPSIS
  一键启动 O-monitor for Codex（本地监控看板 + CDP 窗口桥接 + Windows 透明贴窗胶囊）
#>
param(
  [int]$Port = 8788,
  [switch]$NoBrowser,
  [switch]$NoOverlay
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$entry = Join-Path $scriptDir "sidecars\panel\standalone.mjs"

$argsList = @($entry, "--port", "$Port")
if (-not $NoBrowser) { $argsList += "--open" }
if (-not $NoOverlay) { $argsList += "--overlay" }

Write-Host "[O-monitor for Codex] Starting on http://127.0.0.1:$Port ..." -ForegroundColor Cyan
& node @argsList
