# Changelog

All notable changes to **O-monitor for Codex** are documented in this file.

## Unreleased

- Require tokens on every HTTP API route and enforce request methods across HTTP and the desktop bridge. See the README for client migration.
- Keep SQLite-only totals separate from measured calls. Deduplicate mixed-format usage by turn, include nested agents and avoid reusing one quota cycle across multiple pools.
- Decode logs line by line, compact the disk cache and remove stale entries on a rescan. Explicit rebuilds ignore stored data.
- Preserve existing files on failed writes. Scope Windows restart requests to the Codex package and stop if its window stays open.
- Resolve launchers relative to their installation folder. Use content-based bundle versions and document the minimum Node.js versions for Zstd.

## [1.6.0] - 2026-12-26

### Added
- **Full OpenAI Codex Telemetry Engine (Zero External npm Dependencies)**:
  - Incremental scanner (`codex-scanner.mjs`) reading `~/.codex/sessions`, `~/.codex/archived_sessions`, `state_5.sqlite`, `sqlite/codex.db`, `session_index.jsonl`, `models_cache.json`, and `auth.json`.
  - Native `.jsonl.zst` zstd archive decoding via Node.js built-in `node:zlib` with persistent disk parse caching (`rollout-parse-cache.json`) for ~20x faster cold scans.
  - Native 5h/7d Codex `rate_limits` mapping, cycle cost/token/call summary footer, and automatic full-week capacity calibration (`rateEstimate` & `weeklyCapacityEstimate`).
- **Native In-App CDP Mounting for Codex Desktop**:
  - Injects the dual Shadow Host capsule (`#ag-usage-monitor-capsule` & `#ag-usage-monitor-portal`) directly into Codex Desktop's titlebar or composer toolbar with zero `app.asar` modification and no external overlay/browser windows.
  - 75ms CDP RPC channel bypassing Codex Desktop CSP cleanly, with live `data-theme` light/dark sync and window-title conversation auto-following.
  - Windows MSIX native launcher (`launch-codex-with-monitor.ps1/.vbs`) via `IApplicationActivationManager` with `--remote-debugging-port=0`.
- **Encrypted Multi-Account Manager**:
  - AES-256-GCM local credential vault with optional secondary passphrase, capture current `auth.json`, single/batch import (`auth.json` / JWT / Refresh Token / API Key), aliases, groups, pinning, smart switch recommendation, quota trends, Markdown export, and MSIX debug-enabled restart on switch.
- **Codex CLI, MCP & Skill**:
  - 24-bit ANSI `cli-statusline.mjs`, MCP server entry `mcp-entry.mjs`, `.codex-plugin/plugin.json`, and `skills/o-monitor/SKILL.md`.
- **9-Locale Native Codex Localization & Documentation**:
  - Localized all 1,350 keys across `en-US`, `zh-CN`, `zh-TW`, `ja-JP`, `ko-KR`, `de-DE`, `fr-FR`, `ru-RU`, and `vi-VN` to native OpenAI Codex terminology.
  - Added English, Simplified Chinese, and Japanese READMEs, authentic Codex Desktop screenshots, `NOTICE` (GPLv3 attribution), `CONTRIBUTING.md`, and GitHub Linguist `.gitattributes` rules.

### Fixed
- Added missing per-step `cacheHitPct`, `inCostUsd`/`cacheCostUsd`/`outCostUsd`, `nativeTtftSec`, and Turn Rail metadata (`isTurnStart`, `isLatestTurn`, `turnPrompt`) so step tables, cache curves, and TTFT averages match raw logs 1:1.
- Reversed `activeConversation.recentSteps` (newest first) to align with `metricRegistry.js` sparklines and step tables.
- Excluded local tool execution wait time from per-step request duration so model TPS reflects true generation throughput.
- Filtered cloud-only ChatGPT web chats from `codex.db` out of local Codex session counts and beautified Codex auto-generated `Documents/Codex/YYYY-MM-DD/*` temporary workspace labels.
- Relocated session cleanup trash to `~/.codex/o-monitor-data/trash` to prevent deleted sessions from being rescanned.
