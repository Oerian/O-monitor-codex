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
- **Native In-App Mounting (100% Parity with Antigravity O-monitor)**:
  - **Zero `app.asar` modification, no external black overlay, no external browser popup**: Injects the original dual Shadow Host capsule & in-app 4-tab popover directly into Codex Desktop's titlebar or composer toolbar over CDP, using a 75ms CDP RPC channel to cleanly bypass page CSP.
  - **MSIX Native Launcher**: Includes `launch-codex-with-monitor.ps1/.vbs` using Windows `IApplicationActivationManager` to launch Codex Desktop with `--remote-debugging-port=0` and full MSIX package identity.
  - **Codex CLI 24-bit ANSI `statusLine`** and **Codex Plugin / MCP** auto-start entry included.

## Quick Start

Requires Node.js 22.5+ (zero `npm install` needed):

```powershell
# Launch Codex Desktop with native in-app capsule & popover
.\launch-codex-with-monitor.ps1

# Or run the background in-app CDP bridge daemon directly
node sidecars/panel/standalone.mjs --port 8788

# Codex CLI statusLine
node sidecars/panel/cli-statusline.mjs --style pill --preset full
```

## Development

```bash
cd sidecars/panel
npm run build
npm test
```
