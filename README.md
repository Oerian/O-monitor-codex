<div align="center">

<img src="assets/logo.svg" alt="O-monitor for Codex Logo" width="84" />

# O-monitor for Codex

Pixel-faithful replica of [`Oerian/O-monitor`](https://github.com/Oerian/O-monitor) built for **OpenAI Codex Desktop**, **Codex VS Code Extension**, and **Codex CLI** — **zero external npm dependencies**.

[简体中文](README.zh-CN.md) · English

</div>

---

## Highlights

- **Real-time Telemetry & Bento Layout**: Output speed (`tok/s`), native `TTFT`, session average speed, step/session API-equivalent cost, cache hit rate & cache savings, 10-channel context window breakdown, and draggable metric ordering.
- **5h & Weekly Quota Pools**: Reads native Codex `rate_limits` (`primary` 5h + `secondary` 7d + `credits` + `plan_type`) with reset countdowns, cycle spending, and low-quota switch alerts.
- **Step Details & Compaction Diagnostics**: Parses every `token_usage_record` (preventing double-billing of cached input tokens) and `compacted` event, with LOESS throughput/TTFT curves, customizable 2–14 columns, and anomaly filters.
- **Historical Analytics & Export**: 9 time ranges, trend lines / calendar heatmap (`>90d`), model/workspace/session leaderboards, client source breakdown, monthly stacked bars, native multi-sheet `.xlsx` export, and Markdown summary copy.
- **Encrypted Multi-Account Manager**: AES-256-GCM vault with optional passphrase lock, capture current `~/.codex/auth.json`, batch import (`auth.json` / JWT / Refresh Token / API Key), aliases, groups, pinning, smart switch recommendation, one-click switch & restart, quota history trend, and Markdown export.
- **Dual-Mode Mounting (Parity with Antigravity O-monitor)**:
  - **CDP Memory Injection (no `app.asar` modification)** for Codex Desktop and VS Code (`--remote-debugging-port=0`, with one-click relaunch).
  - **Windows Native Transparent Docked Capsule (`--overlay`)** for default MSIX Codex Desktop launches without CDP.
  - **Codex CLI 24-bit ANSI `statusLine`** and **Codex Plugin / MCP** manifest included.

## Quick Start

Requires Node.js 22.5+ (zero `npm install` needed):

```powershell
# Launch Web panel + CDP bridge + Windows docked capsule overlay
.\start-o-monitor-codex.ps1

# Or run directly via Node.js
node sidecars/panel/standalone.mjs --open --overlay

# Codex CLI statusLine
node sidecars/panel/cli-statusline.mjs --style pill --preset full
```

## Development

```bash
cd sidecars/panel
npm run build
npm test
```
