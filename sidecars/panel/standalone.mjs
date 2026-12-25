#!/usr/bin/env node
/**
 * @fileoverview O-monitor for Codex 独立启动入口 (`standalone.mjs`)。
 *
 * 默认启动：
 * 1. 本地 Web 监控面板服务 (`http://127.0.0.1:8788`)；
 * 2. Codex CDP 窗口注入桥接守护（自动发现 Codex Desktop / VS Code CDP 窗口并注入像素级胶囊）；
 * 3. 可选 `--overlay` 在 Codex Desktop 未开 CDP 时自动拉起 Windows 透明贴窗胶囊宿主；
 * 4. 可选 `--open` 自动在浏览器打开监控面板。
 */

import { execFile } from 'node:child_process';
import { createCodexMonitorServer } from './backend/codex-server.mjs';
import { startCodexWindowBridgeDaemon } from './backend/codex-window-bridge.mjs';
import { setBridgeRelaunchHandler } from './backend/codex-api-actions.mjs';
import { setWindowBridgeStatusGetter } from './backend/codex-telemetry-builder.mjs';

function parseArgs(argv) {
  const opts = {
    host: process.env.O_MONITOR_CODEX_HOST || '127.0.0.1',
    port: Number(process.env.O_MONITOR_CODEX_PORT || 8788),
    token: process.env.O_MONITOR_CODEX_TOKEN || '',
    open: false,
    bridge: true,
    overlay: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--open') opts.open = true;
    else if (arg === '--no-bridge') opts.bridge = false;
    else if (arg === '--overlay') opts.overlay = true;
    else if (arg === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === '--token' && argv[i + 1]) opts.token = argv[++i];
  }
  return opts;
}

function openBrowserUrl(url) {
  if (process.platform === 'win32') {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process '${url}'`], { windowsHide: true });
  } else if (process.platform === 'darwin') {
    execFile('open', [url]);
  } else {
    execFile('xdg-open', [url]);
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(`O-monitor for Codex
Usage: node standalone.mjs [options]
  --port <number>   HTTP listen port (default: 8788)
  --host <addr>     Bind host (default: 127.0.0.1)
  --token <secret>  Required when binding non-loopback host
  --open            Open panel in default browser
  --overlay         Start Windows transparent docked capsule overlay for Codex Desktop
  --no-bridge       Disable CDP window bridge discovery
`);
  process.exit(0);
}

const monitor = createCodexMonitorServer({
  host: opts.host,
  port: opts.port,
  token: opts.token,
});

const info = await monitor.listen();
const url = `http://${info.host === '0.0.0.0' ? '127.0.0.1' : info.host}:${info.port}/`;
console.log(`[O-monitor for Codex] Running at ${url}`);

let bridgeDaemon = null;
if (opts.bridge) {
  bridgeDaemon = startCodexWindowBridgeDaemon({
    port: info.port,
    bridgeToken: info.bridgeToken,
    enableNativeOverlay: opts.overlay,
  });
  setWindowBridgeStatusGetter(() => bridgeDaemon.getStatus());
  setBridgeRelaunchHandler((req) => bridgeDaemon.relaunchWithDebugging(req));
}

if (opts.open) {
  openBrowserUrl(url);
}

const shutdown = async () => {
  try {
    bridgeDaemon?.stop?.();
  } catch {
    // ignore
  }
  await monitor.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
