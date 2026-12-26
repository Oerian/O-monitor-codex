# Contributing to O-monitor for Codex

Thank you for your interest in contributing to **O-monitor for Codex**!

## Core Engineering Principles

1. **Zero External npm Dependencies**: All runtime backend code and build/test tooling rely strictly on Node.js 22.15+ built-ins (`node:http`, `node:fs`, `node:crypto`, `node:sqlite`, `node:zlib`, native `WebSocket`). Please do not introduce third-party npm dependencies.
2. **Read-Only & Non-Invasive**: Never modify Codex Desktop installation binaries (`app.asar`), and treat `~/.codex/` logs as strictly read-only except for explicit user-initiated actions (e.g., session cleanup or confirmed account switching).
3. **Pixel-Faithful UI Parity**: Maintain full compatibility with the O-monitor 4-tab design system, Shadow DOM isolation, and light/dark host theming.
4. **Full 9-Locale Parity**: When adding or editing any UI string in `sidecars/panel/src/i18n/`, update all 9 locale files (`en-US`, `zh-CN`, `zh-TW`, `ja-JP`, `ko-KR`, `de-DE`, `fr-FR`, `ru-RU`, `vi-VN`) and avoid legacy Antigravity/Google brand strings.

## Local Workflow

```bash
cd sidecars/panel

# Rebuild bundled frontend assets (app.js & styles.css) after editing src/
npm run build

# Run full unit, i18n, UI, and end-to-end test suite
npm test
```

## Pull Requests

- Keep commits focused and descriptive.
- Include unit tests in `sidecars/panel/test/` for any scanner, pricing, quota, i18n, or bridge changes.
- Verify `npm run build && npm test` passes with 0 failures before opening a PR.
- By contributing, you agree that your contributions will be licensed under the **GNU General Public License v3.0 (GPLv3)**.
