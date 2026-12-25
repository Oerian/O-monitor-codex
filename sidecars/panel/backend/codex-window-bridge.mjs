/**
 * @fileoverview O-monitor for Codex 窗口挂载桥接守护 (`codex-window-bridge.mjs`)。
 *
 * 与反重力 O-monitor 挂载状态保持 100% 一致：
 * 1. **CDP 内存注入（主路线，不改 `app.asar`）**：
 *    自动发现开启 `DevToolsActivePort` 的 Codex Desktop (`ChatGPT.exe`) 与 VS Code 窗口，
 *    将 `window.__AG_USAGE_MONITOR_BRIDGE__` + `styles.css` + `app.js` 注入宿主页面，
 *    原汁原味挂载顶栏胶囊 / 输入框停靠胶囊 / 悬停速览卡 / 原地四标签面板。
 * 2. **一键带参重拉 (`relaunchWithDebugging`)**：
 *    动态定位本机 `OpenAI.Codex` MSIX 包内的 `ChatGPT.exe`，以 `--remote-debugging-port=0` 重拉，
 *    免手动配参即可启用原生 DOM 内嵌挂载。
 * 3. **Windows 原生透明贴窗胶囊兜底 (`CodexOverlayHost.ps1`)**：
 *    当 Codex Desktop 以默认无 CDP 模式运行时，自动启动贴窗透明胶囊跟随 Codex 主窗口，
 *    支持顶栏/输入框两种停靠位置、悬停速览与点击原地展开完整四标签面板。
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CODEX_DESKTOP_USER_DATA_DIR,
  HERE,
  computeRuntimeCodeVersion,
  loadSettings,
} from './config.mjs';
import { dispatchCodexApiRequest } from './codex-api-actions.mjs';
import { buildTelemetryPayload } from './codex-telemetry-builder.mjs';

const POLL_INTERVAL_MS = 2500;
const RPC_POLL_INTERVAL_MS = 350;

function getCandidateDevToolsPortFiles() {
  const candidates = [
    { kind: 'codex-desktop', file: join(CODEX_DESKTOP_USER_DATA_DIR, 'DevToolsActivePort') },
  ];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    candidates.push(
      { kind: 'codex-desktop', file: join(appData, 'Codex', 'DevToolsActivePort') },
      { kind: 'vscode', file: join(appData, 'Code', 'DevToolsActivePort') },
      { kind: 'vscode-insiders', file: join(appData, 'Code - Insiders', 'DevToolsActivePort') },
      { kind: 'cursor', file: join(appData, 'Cursor', 'DevToolsActivePort') }
    );
  } else if (process.platform === 'darwin') {
    const appSup = join(homedir(), 'Library', 'Application Support');
    candidates.push(
      { kind: 'vscode', file: join(appSup, 'Code', 'DevToolsActivePort') },
      { kind: 'cursor', file: join(appSup, 'Cursor', 'DevToolsActivePort') }
    );
  } else {
    const cfg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
    candidates.push(
      { kind: 'vscode', file: join(cfg, 'Code', 'DevToolsActivePort') },
      { kind: 'cursor', file: join(cfg, 'Cursor', 'DevToolsActivePort') }
    );
  }
  return candidates;
}

export function parseDevToolsPortFile(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8').trim();
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const port = Number(lines[0]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { port, browserPath: lines[1] || '' };
  } catch {
    return null;
  }
}

export function isCodexOrIdeTarget(target, hostKind = 'codex-desktop') {
  if (!target || target.type !== 'page') return false;
  const url = String(target.url || '').trim();
  const title = String(target.title || '').trim();
  const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
  if (!wsUrl) return false;
  if (/^devtools:\/\//i.test(url) || /^chrome-extension:\/\//i.test(url)) return false;

  if (hostKind === 'codex-desktop') {
    return (
      /^app:\/\//i.test(url) ||
      /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/i.test(url) ||
      /^https:\/\/chatgpt\.com/i.test(url) ||
      /\b(?:Codex|ChatGPT)\b/i.test(title)
    );
  }
  // VS Code / Cursor Workbench
  return /workbench(?:\.desktop\.main)?\.html/i.test(url);
}

async function fetchCdpTargets(port) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: controller.signal });
    if (!res.ok) return [];
    const list = await res.json();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 轻量 CDP WebSocket 会话（基于 Node.js 22+ 原生 WebSocket，零依赖）。
 */
function openCdpSession(wsUrl) {
  return new Promise((resolve, reject) => {
    const WS = globalThis.WebSocket;
    if (typeof WS !== 'function') {
      reject(new Error('WebSocket unavailable'));
      return;
    }
    const ws = new WS(wsUrl);
    let seq = 1;
    const pending = new Map();
    let closed = false;

    const cleanup = () => {
      closed = true;
      for (const p of pending.values()) p.reject(new Error('cdp_closed'));
      pending.clear();
    };

    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error('cdp_open_timeout'));
    }, 3000);

    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        isOpen: () => !closed && ws.readyState === 1,
        send(method, params = {}) {
          if (closed || ws.readyState !== 1) return Promise.reject(new Error('cdp_not_open'));
          const id = seq++;
          return new Promise((res, rej) => {
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`cdp_timeout:${method}`));
            }, 6000);
            pending.set(id, {
              resolve: (val) => { clearTimeout(t); res(val); },
              reject: (err) => { clearTimeout(t); rej(err); },
            });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          cleanup();
          try { ws.close(); } catch {}
        },
      });
    });

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ''));
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'cdp_error'));
          else entry.resolve(msg.result);
        }
      } catch {
        // ignore
      }
    });

    ws.addEventListener('close', cleanup);
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      cleanup();
    });
  });
}

function buildInjectedBootstrapScript({ port, bridgeToken, bundleVersion, stylesCss, appJs, hostKind, initialTelemetry }) {
  const bridgeConfig = {
    port,
    token: bridgeToken,
    endpointId: 'local',
    hostKind,
    bundleVersion,
    stylesCss,
    initialTelemetry,
  };
  return `
(function(){
  try {
    var prev = window.__AG_USAGE_MONITOR_BRIDGE__;
    if (prev && prev.bundleVersion === ${JSON.stringify(bundleVersion)} && document.getElementById('ag-usage-monitor-capsule')) {
      return 'already_mounted';
    }
    window.__AG_USAGE_MONITOR_BRIDGE__ = Object.assign(prev || {}, ${JSON.stringify(bridgeConfig)});
    ${appJs}
    return 'mounted';
  } catch (e) {
    return 'err:' + String(e && e.message ? e.message : e);
  }
})();
`;
}

/**
 * 在 Windows 上动态查找 Codex Desktop 可执行文件并以 `--remote-debugging-port=0` 重拉。
 */
export function relaunchCodexWithDebugging() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, error: 'unsupported_platform' });
      return;
    }
    const ps = `
      $pkg = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Select-Object -First 1
      if (-not $pkg) { Write-Output 'ERR:NOT_FOUND'; exit 1 }
      $exe = Join-Path $pkg.InstallLocation 'app\\ChatGPT.exe'
      if (-not (Test-Path $exe)) { $exe = Join-Path $pkg.InstallLocation 'app\\Codex.exe' }
      if (-not (Test-Path $exe)) { Write-Output 'ERR:EXE_NOT_FOUND'; exit 1 }
      Get-Process ChatGPT, codex -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 600
      Start-Process -FilePath $exe -ArgumentList '--remote-debugging-port=0'
      Write-Output "OK:$exe"
    `;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { windowsHide: true, timeout: 15000 },
      (err, stdout) => {
        const out = String(stdout || '').trim();
        if (err || !out.includes('OK:')) {
          resolve({ ok: false, error: out || String(err?.message || 'relaunch_failed') });
          return;
        }
        resolve({ ok: true, exe: out.replace(/^.*OK:/, '').trim() });
      }
    );
  });
}

/**
 * 启动 O-monitor for Codex 窗口桥接守护进程（CDP 注入 + 可选 Windows 原生透明贴窗兜底）。
 */
export function startCodexWindowBridgeDaemon({
  port,
  bridgeToken,
  enableNativeOverlay = false,
} = {}) {
  const attached = new Map(); // wsUrl -> { session, hostKind, title, url, bundleVersion }
  let overlayProc = null;
  let pollTimer = null;
  let rpcTimer = null;
  let stopped = false;

  function ensureNativeOverlayRunning() {
    if (!enableNativeOverlay || process.platform !== 'win32' || stopped) return;
    if (overlayProc && !overlayProc.killed) return;
    const scriptPath = join(HERE, 'windows-overlay', 'CodexOverlayHost.ps1');
    if (!existsSync(scriptPath)) return;
    const settings = loadSettings();
    const mountMode = settings.windowMountMode || 'dual';
    overlayProc = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-STA',
        '-File',
        scriptPath,
        '-Port',
        String(port),
        '-Token',
        String(bridgeToken),
        '-MountMode',
        String(mountMode),
      ],
      { windowsHide: true, stdio: 'ignore' }
    );
    overlayProc.on('exit', () => {
      overlayProc = null;
    });
  }

  function stopNativeOverlay() {
    if (overlayProc && !overlayProc.killed) {
      try { overlayProc.kill(); } catch {}
    }
    overlayProc = null;
  }

  async function scanAndAttachCdp() {
    if (stopped) return;
    const settings = loadSettings();
    if (settings.windowMountMode === 'sidebar') {
      for (const [k, item] of attached.entries()) {
        item.session.close();
        attached.delete(k);
      }
      stopNativeOverlay();
      return;
    }

    const bundleVersion = computeRuntimeCodeVersion();
    const appJsPath = join(HERE, 'app.js');
    const stylesPath = join(HERE, 'styles.css');
    if (!existsSync(appJsPath) || !existsSync(stylesPath)) return;

    const activeWsUrls = new Set();
    let hasCodexCdpAttached = false;

    for (const cand of getCandidateDevToolsPortFiles()) {
      const parsed = parseDevToolsPortFile(cand.file);
      if (!parsed) continue;
      const targets = await fetchCdpTargets(parsed.port);
      for (const target of targets) {
        if (!isCodexOrIdeTarget(target, cand.kind)) continue;
        const wsUrl = String(target.webSocketDebuggerUrl);
        activeWsUrls.add(wsUrl);
        if (cand.kind === 'codex-desktop') hasCodexCdpAttached = true;

        const existing = attached.get(wsUrl);
        if (existing && existing.session.isOpen() && existing.bundleVersion === bundleVersion) {
          continue;
        }
        if (existing) {
          existing.session.close();
          attached.delete(wsUrl);
        }

        try {
          const session = await openCdpSession(wsUrl);
          const stylesCss = readFileSync(stylesPath, 'utf8');
          const appJs = readFileSync(appJsPath, 'utf8');
          const initialTelemetry = await buildTelemetryPayload('', false, { range: 'today' });
          const expr = buildInjectedBootstrapScript({
            port,
            bridgeToken,
            bundleVersion,
            stylesCss,
            appJs,
            hostKind: cand.kind,
            initialTelemetry,
          });
          await session.send('Runtime.evaluate', { expression: expr, awaitPromise: false });
          attached.set(wsUrl, {
            session,
            hostKind: cand.kind,
            title: String(target.title || ''),
            url: String(target.url || ''),
            bundleVersion,
          });
        } catch {
          // 忽略单目标注入失败，下一轮自动重试
        }
      }
    }

    for (const [wsUrl, item] of attached.entries()) {
      if (!activeWsUrls.has(wsUrl) || !item.session.isOpen()) {
        item.session.close();
        attached.delete(wsUrl);
      }
    }

    // 若 Codex Desktop 未通过 CDP 挂载，且开启了原生透明贴窗兜底，则启动贴窗宿主
    if (!hasCodexCdpAttached && enableNativeOverlay) {
      ensureNativeOverlayRunning();
    } else if (hasCodexCdpAttached && overlayProc) {
      stopNativeOverlay();
    }
  }

  /**
   * 处理 CDP 注入页在 CSP 限制无法直连 HTTP 时的 rpcQueue 兜底请求。
   */
  async function pumpCdpRpcQueues() {
    if (stopped || attached.size === 0) return;
    for (const item of attached.values()) {
      if (!item.session.isOpen()) continue;
      try {
        const res = await item.session.send('Runtime.evaluate', {
          expression: `(function(){
            var b = window.__AG_USAGE_MONITOR_BRIDGE__;
            if (!b || !Array.isArray(b.rpcQueue) || b.rpcQueue.length === 0) return '[]';
            var q = b.rpcQueue.splice(0, 8);
            return JSON.stringify(q);
          })()`,
          returnByValue: true,
        });
        const raw = res?.result?.value;
        if (!raw || raw === '[]') continue;
        const queue = JSON.parse(raw);
        if (!Array.isArray(queue) || queue.length === 0) continue;
        const responses = [];
        for (const req of queue) {
          try {
            const urlObj = new URL(req.path || '/', 'http://127.0.0.1');
            const out = await dispatchCodexApiRequest({
              pathname: urlObj.pathname,
              method: req.method || 'GET',
              searchParams: urlObj.searchParams,
              body: req.body ?? null,
            });
            responses.push({ id: req.id, ok: out.status < 400, status: out.status, data: out.data });
          } catch (e) {
            responses.push({ id: req.id, ok: false, status: 500, error: String(e?.message || e) });
          }
        }
        await item.session.send('Runtime.evaluate', {
          expression: `(function(list){
            var ov = window.__AG_USAGE_MONITOR_OVERLAY__;
            if (ov && typeof ov.deliverCdpResponses === 'function') ov.deliverCdpResponses(list);
          })(${JSON.stringify(responses)})`,
        });
      } catch {
        // ignore transient errors
      }
    }
  }

  scanAndAttachCdp();
  pollTimer = setInterval(scanAndAttachCdp, POLL_INTERVAL_MS);
  rpcTimer = setInterval(pumpCdpRpcQueues, RPC_POLL_INTERVAL_MS);

  return {
    getStatus() {
      const settings = loadSettings();
      const targets = Array.from(attached.values()).map((it) => ({
        hostKind: it.hostKind,
        title: it.title,
        url: it.url,
      }));
      const hasCodexCdp = targets.some((t) => t.hostKind === 'codex-desktop');
      return {
        enabled: true,
        activeMode: settings.windowMountMode || 'dual',
        attachedCount: targets.length,
        overlayHostRunning: Boolean(overlayProc && !overlayProc.killed),
        targets,
        launcher: {
          supported: process.platform === 'win32',
          configured: hasCodexCdp,
          needsRelaunch: process.platform === 'win32' && !hasCodexCdp,
          hostLabel: 'Codex Desktop',
        },
      };
    },
    async relaunchWithDebugging() {
      const r = await relaunchCodexWithDebugging();
      if (r.ok) {
        setTimeout(() => scanAndAttachCdp(), 2500);
      }
      return r;
    },
    stop() {
      stopped = true;
      if (pollTimer) clearInterval(pollTimer);
      if (rpcTimer) clearInterval(rpcTimer);
      for (const item of attached.values()) item.session.close();
      attached.clear();
      stopNativeOverlay();
    },
  };
}
