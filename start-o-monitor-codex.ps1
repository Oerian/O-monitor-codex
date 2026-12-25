<#
.SYNOPSIS
  后台静默启动 O-monitor for Codex 应用内胶囊注入守护（不弹外部浏览器、无黑色全局悬浮窗）
#>
param(
  [int]$Port = 8788,
  [switch]$OpenBrowser
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$entry = Join-Path $scriptDir "sidecars\panel\standalone.mjs"

$argsList = @($entry, "--port", "$Port")
if ($OpenBrowser) { $argsList += "--open" }

Write-Host "[O-monitor for Codex] In-app CDP bridge daemon starting on http://127.0.0.1:$Port ..." -ForegroundColor Cyan
& node @argsList
