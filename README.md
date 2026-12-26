<div align="center">

<img src="assets/logo.svg" alt="O-monitor for Codex Logo" width="84" />

# O-monitor for Codex

**Real-time usage, speed, TTFT, 10-channel context breakdown, 5h/7d quota pools, cost analytics, and encrypted multi-account manager for OpenAI Codex Desktop, VS Code, and CLI.**

*Zero external npm dependencies · Native in-app CDP capsule & 4-tab popover · 9 UI languages*

<p>
  <a href="https://github.com/Oerian/O-monitor-codex/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg" alt="License: GPLv3" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.15%2B-339933.svg" alt="Node.js 22.15+" />
  <img src="https://img.shields.io/badge/Dependencies-0%20external%20npm-brightgreen.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/Languages-9%20locales-6366f1.svg" alt="9 UI Languages" />
  <img src="https://img.shields.io/badge/Host-Codex%20Desktop%20%7C%20VS%20Code%20%7C%20CLI-0ea5e9.svg" alt="Supported Hosts" />
</p>

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja-JP.md">日本語</a>
</p>

</div>

---

## Live Preview (Codex Desktop In-App Mounting)

O-monitor injects a native dual Shadow Host capsule directly into **Codex Desktop's titlebar or composer toolbar** over local CDP — **no `app.asar` patching, no black floating overlay window, and no external browser popup**. Hover to preview; click to expand the full 4-tab monitor right inside Codex Desktop.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/codex-inapp-capsule.png" alt="In-App Titlebar Capsule in Codex Desktop" /><br/>
      <sub><strong>Native In-App Titlebar Capsule</strong> (running state, live TPS, TTFT, context ring)</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/codex-inapp-popover.png" alt="In-App 4-Tab Popover in Codex Desktop" /><br/>
      <sub><strong>In-App 4-Tab Popover</strong> (Live Overview, Analytics, Step Details, Control Center)</sub>
    </td>
  </tr>
</table>

---

## Key Features

### 1. Real-Time Telemetry & Bento Layout
- **9 Draggable Live Metrics**: Output throughput (`tok/s`, excluding local tool execution wait), native `TTFT` (from Codex `task_complete.time_to_first_token_ms`), session average TPS & TTFT, per-step & session API-equivalent cost, prompt cache hit rate & cache savings, tightest quota pool, and total session tokens.
- **10-Channel Calibrated Context Breakdown**: Assistant replies, tool outputs, user messages, subagents, compaction checkpoints, system prompt, system tools, MCP tools, skills, and rules — calibrated against actual prompt tokens.
- **Adaptive In-App Host Sync**: Automatically tracks Codex Desktop's active conversation via window title and follows light/dark `data-theme` polarity in real time.

### 2. Official 5-Hour & Weekly Quota Pools
- Reads Codex native `rate_limits` (`primary` 5h + `secondary` 7d + `credits` + `plan_type`) straight from local rollout logs with zero network polling risk by default.
- Displays remaining/used percentages, live reset countdowns, cycle token/cost/call footers, and automatic **full-week capacity calibration** (estimated equivalent USD & tokens per 100% weekly quota).

### 3. Step Details, Compaction & Cost Diagnostics
- Parses both `.jsonl` and **native zstd-compressed `.jsonl.zst` archives** (using Node.js built-in `node:zlib` with disk-level incremental parse cache).
- Prevents double-billing of `cached_input_tokens`, splits per-step costs (`inCostUsd` / `cacheCostUsd` / `outCostUsd`), computes accurate per-step `cacheHitPct`, highlights `compacted` steps, renders Turn Rail prompt tooltips, and plots LOESS throughput / TTFT / cache curves.

### 4. Historical Analytics & Native Export
- **9 Time Ranges**: Current cycle, 5h, Today, 24h, Week, 7d, 14d, 30d, All time, plus custom ranges.
- **Rich Charts**: Smooth area trends (auto-switching to calendar heatmap for ranges `>90d`), model / workspace / session leaderboards (auto-beautifying Codex temporary `Documents/Codex/YYYY-MM-DD/*` sandboxes), client source breakdown, and monthly stacked bars.
- **Native Export**: Multi-sheet `.xlsx` workbook export (zero external Excel libraries) and one-click Markdown summary copy.

### 5. Encrypted Multi-Account Manager
- **AES-256-GCM Local Vault** (`~/.codex/o-monitor-data/accounts-vault.enc.json`) with optional secondary passphrase lock and cooldown protection.
- Capture current `~/.codex/auth.json`, single or batch import (`auth.json` / JWT / Refresh Token / OpenAI API Key), aliases, groups, pinning, search/sort, smart switch recommendation, quota history trends, Markdown quota table export, and **atomic one-click switch & MSIX debug-enabled restart** with rollback safety.

### 6. Native In-App Mounting, CLI StatusLine & MCP
- **In-App CDP Bridge**: 75ms CDP RPC channel bypasses Codex Desktop CSP with zero console errors; skips process probing while stably attached for near-zero idle overhead.
- **Windows MSIX Native Launcher**: `launch-codex-with-monitor.ps1` / `.vbs` invokes Windows `IApplicationActivationManager` to launch Codex Desktop with full MSIX identity and `--remote-debugging-port=0`.
- **Codex CLI 24-bit ANSI `statusLine`**: Supports `--style pill|bar|compact`, `--preset compact|balanced|full`, `--json`, and `--no-color`.
- **Codex MCP Server & Skill**: Registers under `~/.codex/config.toml` (`[mcp_servers.o_monitor_codex]`) and ships with `skills/o-monitor/SKILL.md`.

---

## Supported UI Languages (9 Locales)

All **1,350 UI strings** are localized to native OpenAI Codex terminology across **9 languages**:

| Code | Language | Code | Language | Code | Language |
|---|---|---|---|---|---|
| `en-US` | English | `zh-CN` | 简体中文 | `zh-TW` | 繁體中文 |
| `ja-JP` | 日本語 | `ko-KR` | 한국어 | `de-DE` | Deutsch |
| `fr-FR` | Français | `ru-RU` | Русский | `vi-VN` | Tiếng Việt |

---

## Requirements & Quick Start

Node.js 24 is recommended. Minimum versions are 22.15 on the 22.x line and 23.8 on the 23.x line for [native Zstd support](https://nodejs.org/api/zlib.html#zlibzstddecompresssyncbuffer-options).

**HTTP clients** All `/api/` requests require a token. The default loopback dashboard and in-app capsule handle this automatically. For custom clients, set `O_MONITOR_CODEX_TOKEN` and send `Authorization: Bearer <token>`. The standalone page prompts on each load when a fixed token is configured. Keep the HTTP service on loopback.

**Usage totals** Costs are API-equivalent estimates. Sessions with SQLite totals alone retain their recorded totals in the session list and contribute no inferred token split or cost. Expired quota readings stay unknown until refreshed.

- **Node.js 22.15+** (uses native `node:sqlite`, `node:zlib` zstd, and global `WebSocket` — **no `npm install` required**).
- **OpenAI Codex Desktop**, **Codex VS Code Extension**, or **Codex CLI**.

### 1. Launch Codex Desktop with In-App Capsule (Windows)

```powershell
# Launches Codex Desktop via native MSIX activation with --remote-debugging-port=0
# and ensures the local O-monitor CDP bridge daemon (127.0.0.1:8788) is running
.\launch-codex-with-monitor.ps1
```

Or double-click `launch-codex-with-monitor.vbs` (silent, no console window).

### 2. Run the Background Daemon Standalone

```bash
node sidecars/panel/standalone.mjs --port 8788
```

You can also open the full standalone web dashboard at `http://127.0.0.1:8788/` anytime.

### 3. Codex CLI StatusLine

```bash
node sidecars/panel/cli-statusline.mjs --style pill --preset full
node sidecars/panel/cli-statusline.mjs --style bar --preset balanced
node sidecars/panel/cli-statusline.mjs --json
```

### 4. Register as Codex MCP Server (`~/.codex/config.toml`)

```toml
[mcp_servers.o_monitor_codex]
command = "node"
args = ["C:/path/to/O-monitor-codex/sidecars/panel/mcp-entry.mjs"]
```

---

## Architecture Overview

```text
~/.codex/
 ├── sessions/**/*.jsonl(.zst)       ──┐
 ├── archived_sessions/*.jsonl(.zst) ──┤  codex-scanner.mjs (incremental + zstd + disk cache)
 ├── state_5.sqlite & codex.db       ──┼─▶ codex-telemetry-builder.mjs + usage-aggregator.mjs
 ├── session_index.jsonl             ──┤        │
 ├── models_cache.json & auth.json   ──┘        ├──▶ codex-server.mjs (HTTP 127.0.0.1:8788)
                                                ├──▶ codex-window-bridge.mjs (In-App CDP Shadow DOM + 75ms RPC)
                                                ├──▶ cli-statusline.mjs (24-bit ANSI CLI bar)
                                                └──▶ mcp-entry.mjs (Codex MCP tools)
```

---

## Development & Testing

```bash
cd sidecars/panel
npm run build   # Rebuild bundled app.js & styles.css
npm test        # Run all 31 unit, i18n, UI, and end-to-end tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md) for contribution guidelines and release history.

---

## Privacy & Security

- **Local-First & Read-Only**: Reads only your local `~/.codex/` telemetry files and never modifies `app.asar` or sends session prompts to third-party servers.
- **Loopback Only**: The HTTP daemon binds to `127.0.0.1` by default (non-loopback bindings require an explicit `--token`).
- **Encrypted Credentials**: Multi-account credentials are stored exclusively on-device with AES-256-GCM encryption and an optional user passphrase.

---

## Credits, Upstream Attribution & License

This project is an independent, unofficial open-source port for OpenAI Codex derived from:
- **[`Oerian/O-monitor`](https://github.com/Oerian/O-monitor)** (multi-account enhancements, grouping/aliases/pinning, batch import, smart recommendation, Markdown export)
- **[`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor)** (original UI/UX architecture, metric engine, and usage aggregator)

Not affiliated with, endorsed by, or sponsored by OpenAI.  
Licensed under the **GNU General Public License v3.0 (GPLv3)** — see [LICENSE](LICENSE) and [NOTICE](NOTICE) for full copyright and modification notices.
