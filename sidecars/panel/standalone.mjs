#!/usr/bin/env node
/**
 * @fileoverview O-monitor for Codex 后台守护入口 (`standalone.mjs`)。
 *
 * 默认行为（与反重力 O-monitor 100% 一致）：
 * 1. 后台静默启动本地 HTTP / API 服务 (`http://127.0.0.1:8788`)，不自动弹外部浏览器；
 * 2. 自动发现 Codex Desktop (`ChatGPT.exe`) 与 VS Code 的 CDP 调试窗口，
 *    在应用内原生注入原版双 Shadow Host 胶囊与原地四标签面板（零修改 app.asar、无外部悬浮窗）。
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
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--open') opts.open = true;
    else if (arg === '--no-bridge') opts.bridge = false;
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
  --open            Optionally open standalone web panel in browser
  --no-bridge       Disable in-app CDP capsule injection
`);
  process.exit(0);
}

const monitor = createCodexMonitorServer({
  host: opts.host,
  port: opts.port,
  token: opts.token,
});

const info = await monitor.listen();
const address = info.host === '0.0.0.0' ? '127.0.0.1' : info.host;
const url = 'http://' + (address.includes(':') ? '[' + address + ']' : address) + ':' + info.port + '/';
console.log(`[O-monitor for Codex] Running at ${url} (in-app CDP bridge ${opts.bridge ? 'enabled' : 'disabled'})`);

let bridgeDaemon = null;
if (opts.bridge) {
  bridgeDaemon = startCodexWindowBridgeDaemon({
    port: info.port,
    bridgeToken: info.bridgeToken,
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
