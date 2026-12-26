/**
 * @fileoverview O-monitor for Codex 应用内原生 CDP 内存注入桥接守护 (`codex-window-bridge.mjs`)。
 *
 * 与 Antigravity O-monitor 100% 保持一致：
 * - 不修改 `app.asar`、不弹出外部黑色全局悬浮条、不额外拉起浏览器窗口；
 * - 通过本地 CDP 内存注入将原版双 Shadow Host（`#ag-usage-monitor-capsule` + `#ag-usage-monitor-portal`）
 *   直接内嵌到 Codex Desktop（`ChatGPT.exe`）顶栏右侧或输入框工具栏中；
 * - 悬停胶囊在 Codex 应用内原地弹出速览卡，左键在 Codex 应用内原地展开完整四标签监控面板，右键强制刷新；
 * - 自动探测 `DevToolsActivePort` 及运行中 `ChatGPT.exe` 主进程真实监听的回环 CDP 端口；
 * - 全程通过 `transportMode: 'cdp'`（75ms 高频 RPC 通道）绕过 Codex Desktop 的 `connect-src` CSP 限制，0 报错；
 * - 支持通过 Windows 官方 `IApplicationActivationManager` 以完整 MSIX 身份一键带参重拉 `--remote-debugging-port=0`。
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  WINDOW_BRIDGE_KEY,
  WINDOW_OVERLAY_KEY,
  WINDOW_OVERLAY_METHODS,
} from '../shared/window-bridge-protocol.mjs';
import {
  CODEX_DESKTOP_USER_DATA_DIR,
  HERE,
  computeRuntimeCodeVersion,
  loadSettings,
} from './config.mjs';
import { dispatchCodexApiRequest } from './codex-api-actions.mjs';
import { buildTelemetryPayload } from './codex-telemetry-builder.mjs';
import { recordLiveCdpHostTheme } from './host-theme-store.mjs';

const POLL_INTERVAL_MS = 2500;
const RPC_POLL_INTERVAL_MS = 75;
const CODEX_AUMID = 'OpenAI.Codex_2p2nqsd0c76g0!App';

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

/**
 * 在 Windows 上自动探测正在运行的 `ChatGPT.exe` 主进程真实监听的回环 CDP 端口，
 * 避免 MSIX 环境下 `DevToolsActivePort` 缓存旧端口导致漏连。
 */
function probeLiveCodexCdpPortsWindows() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve([]);
      return;
    }
    execFile(
      'tasklist.exe',
      ['/FI', 'IMAGENAME eq ChatGPT.exe', '/FO', 'CSV', '/NH'],
      { windowsHide: true, timeout: 2500 },
      (err1, out1) => {
        if (err1 || !out1) {
          resolve([]);
          return;
        }
        const pids = new Set();
        for (const line of String(out1).split(/\r?\n/)) {
          const m = line.match(/^"[^"]+","(\d+)"/);
          if (m) pids.add(m[1]);
        }
        if (pids.size === 0) {
          resolve([]);
          return;
        }
        execFile(
          'netstat.exe',
          ['-ano', '-p', 'TCP'],
          { windowsHide: true, timeout: 2500 },
          (err2, out2) => {
            if (err2 || !out2) {
              resolve([]);
              return;
            }
            const ports = new Set();
            for (const line of String(out2).split(/\r?\n/)) {
              if (!line.includes('LISTENING')) continue;
              const parts = line.trim().split(/\s+/);
              if (parts.length < 5) continue;
              const localAddr = parts[1] || '';
              const pid = parts[parts.length - 1] || '';
              if (!pids.has(pid)) continue;
              const pm = localAddr.match(/^(?:127\.0\.0\.1|\[::1\]):(\d+)$/);
              if (pm) {
                const p = Number(pm[1]);
                if (Number.isInteger(p) && p > 1024 && p <= 65535) ports.add(p);
              }
            }
            resolve(Array.from(ports));
          }
        );
      }
    );
  });
}

export function isCodexOrIdeTarget(target, hostKind = 'codex-desktop') {
  if (!target || target.type !== 'page') return false;
  const url = String(target.url || '').trim();
  const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
  if (!wsUrl) return false;
  if (/^(?:devtools|chrome-extension|data|about):/i.test(url)) return false;

  if (hostKind === 'codex-desktop') {
    // 严格锁定 Codex Desktop 主渲染窗口 app://-/index.html，排除内嵌浏览器的错误页与外部 webview
    return /^app:\/\/[^/]+\/index\.html/i.test(url) || /^app:\/\//i.test(url);
  }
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
 * 轻量 CDP WebSocket 会话（基于 Node.js 22+ 原生 WebSocket，零外部依赖）。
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
            }, 15000);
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

/**
 * 探测 Codex Desktop 当前浅色/深色主题与原生设计 Token，映射到 O-monitor 标准 CSS 变量。
 */
const CODEX_THEME_PROBE_EXPR = `(() => {
  try {
    const html = document.documentElement;
    const body = document.body;
    const themeAttr = String(html.getAttribute('data-theme') || '').toLowerCase();
    const colorScheme = themeAttr === 'dark' ? 'dark' : 'light';
    const rootCs = getComputedStyle(html);
    const bodyCs = getComputedStyle(body);
    const vars = {};
    const fontSans = rootCs.getPropertyValue('--font-openai-sans').trim() || bodyCs.fontFamily || '';
    if (fontSans) vars['--font-sans'] = fontSans;
    if (colorScheme === 'dark') {
      vars['--background'] = '#181818';
      vars['--card'] = '#212121';
      vars['--foreground'] = '#dfdfdf';
      vars['--muted-foreground'] = 'rgba(255,255,255,0.62)';
      vars['--border'] = 'rgba(255,255,255,0.12)';
      vars['--primary'] = '#339cff';
    } else {
      vars['--background'] = '#ffffff';
      vars['--card'] = '#f9f9f9';
      vars['--foreground'] = '#1a1c1f';
      vars['--muted-foreground'] = 'rgba(26,28,31,0.58)';
      vars['--border'] = 'rgba(26,28,31,0.12)';
      vars['--primary'] = '#0169cc';
    }
    return { colorScheme, vars, source: 'cdp' };
  } catch {
    return null;
  }
})()`;

function buildInjectedBootstrapScript({
  port,
  bridgeToken,
  bundleVersion,
  stylesCss,
  appJs,
  hostKind,
  initialTelemetry,
}) {
  const isCodexDesktop = hostKind === 'codex-desktop';
  const bridgeConfig = {
    port,
    token: bridgeToken,
    endpointId: 'local',
    hostKind,
    bundleVersion,
    stylesCss,
    initialTelemetry,
    ...(isCodexDesktop ? { transportMode: 'cdp', forceCdp: true } : {}),
  };
  return `
(function(){
  try {
    // 跳过仍在启动加载页中的 Codex 窗口，等待主界面渲染完成后再挂载
    if (document.querySelector('.startup-loader') && !document.querySelector('[class*="@container/app-shell-header-toolbar"]')) {
      return 'waiting_app_ready';
    }
    var bridgeKey = ${JSON.stringify(WINDOW_BRIDGE_KEY)};
    var prev = window[bridgeKey];
    if (prev && prev.bundleVersion === ${JSON.stringify(bundleVersion)} && document.getElementById('ag-usage-monitor-capsule')) {
      return 'already_mounted';
    }
    // 将 Codex 原生主题变量桥接到 :root，确保 Shadow DOM 胶囊与原版 UI 100% 融合
    (function syncCodexRootTheme(){
      try {
        var html = document.documentElement;
        var dark = String(html.getAttribute('data-theme') || '').toLowerCase() === 'dark';
        html.style.setProperty('--background', dark ? '#181818' : '#ffffff');
        html.style.setProperty('--card', dark ? '#212121' : '#f9f9f9');
        html.style.setProperty('--foreground', dark ? '#dfdfdf' : '#1a1c1f');
        html.style.setProperty('--muted-foreground', dark ? 'rgba(255,255,255,0.62)' : 'rgba(26,28,31,0.58)');
        html.style.setProperty('--border', dark ? 'rgba(255,255,255,0.12)' : 'rgba(26,28,31,0.12)');
      } catch (e) {}
    })();
    window[bridgeKey] = Object.assign(prev || {}, ${JSON.stringify(bridgeConfig)});
    ${appJs}
    // 保证内嵌在 Codex 顶部拖拽栏里的胶囊具备 no-drag，点击/悬停 100% 灵敏
    setTimeout(function(){
      var cap = document.getElementById('ag-usage-monitor-capsule');
      if (cap) {
        cap.classList.add('no-drag');
        cap.style.webkitAppRegion = 'no-drag';
        cap.style.appRegion = 'no-drag';
      }
      var por = document.getElementById('ag-usage-monitor-portal');
      if (por) {
        por.classList.add('no-drag');
        por.style.webkitAppRegion = 'no-drag';
      }
    }, 120);
    return document.getElementById('ag-usage-monitor-capsule') ? 'mounted' : 'mount_pending';
  } catch (e) {
    return 'err:' + String(e && e.message ? e.message : e);
  }
})();
`;
}

/**
 * 通过 Windows 官方 `IApplicationActivationManager` 以完整 MSIX 身份带 `--remote-debugging-port=0` 重启 Codex Desktop。
 */
export function relaunchCodexWithDebugging() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, error: 'unsupported_platform' });
      return;
    }
    const ps = `
      $ErrorActionPreference = 'Stop'
      $package = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
      if (!$package.InstallLocation) { throw 'codex_package_missing' }
      $exe = Join-Path $package.InstallLocation 'app\\ChatGPT.exe'
      $windows = @(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 })
      foreach ($window in $windows) {
        if (!$window.CloseMainWindow() -or !$window.WaitForExit(8000)) { throw 'codex_still_running' }
      }
      Add-Type @"
using System;
using System.Runtime.InteropServices;
public enum CodexActivateOptions { None = 0x00000000 }
[ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ICodexAppActivationManager {
    IntPtr ActivateApplication([In] String appUserModelId, [In] String arguments, [In] CodexActivateOptions options, [Out] out UInt32 processId);
}
[ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
public class CodexAppActivationManager {}
public static class CodexMsixLauncher {
    public static uint Launch(string aumid, string args) {
        var mgr = (ICodexAppActivationManager)(new CodexAppActivationManager());
        uint pid;
        mgr.ActivateApplication(aumid, args, CodexActivateOptions.None, out pid);
        return pid;
    }
}
"@
      $pidOut = [CodexMsixLauncher]::Launch('${CODEX_AUMID}', '--remote-debugging-port=0')
      if (!$pidOut) { throw 'activation_failed' }
      Write-Output "OK:$pidOut"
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
        resolve({ ok: true, pid: Number(out.replace(/^.*OK:/, '').trim()) || 0 });
      }
    );
  });
}

/**
 * 启动 O-monitor for Codex 应用内原生 CDP 注入桥接守护进程（纯应用内挂载，无任何外部悬浮窗）。
 */
export function startCodexWindowBridgeDaemon({ port, bridgeToken } = {}) {
  const attached = new Map(); // wsUrl -> { session, hostKind, title, url, bundleVersion, lastThemeScheme }
  let bundleAssetsCache = { version: '', stylesCss: '', appJs: '' };
  let pollTimer = null;
  let rpcTimer = null;
  let scanning = false;
  let pumping = false;
  let stopped = false;

  function loadBundleAssets(bundleVersion, stylesPath, appJsPath) {
    if (bundleAssetsCache.version === bundleVersion && bundleAssetsCache.appJs) {
      return bundleAssetsCache;
    }
    bundleAssetsCache = {
      version: bundleVersion,
      stylesCss: readFileSync(stylesPath, 'utf8'),
      appJs: readFileSync(appJsPath, 'utf8'),
    };
    return bundleAssetsCache;
  }

  async function scanAndAttachCdp() {
    if (stopped || scanning) return;
    scanning = true;
    try {
      const settings = loadSettings();
      if (settings.windowMountMode === 'sidebar') {
        for (const [k, item] of attached.entries()) {
          try {
            await item.session.send('Runtime.evaluate', {
              expression: `window[${JSON.stringify(WINDOW_OVERLAY_KEY)}]?.[${JSON.stringify(WINDOW_OVERLAY_METHODS.dispose)}]?.(); document.getElementById('ag-usage-monitor-capsule')?.remove(); document.getElementById('ag-usage-monitor-portal')?.remove();`,
            });
          } catch {}
          item.session.close();
          attached.delete(k);
        }
        return;
      }

      const bundleVersion = computeRuntimeCodeVersion();
      const appJsPath = join(HERE, 'app.js');
      const stylesPath = join(HERE, 'styles.css');
      if (!existsSync(appJsPath) || !existsSync(stylesPath)) return;

      // 收集所有候选 CDP 端口：
      // 若当前已稳定附着 codex-desktop 目标，则直接复用已知端口，跳过每轮 tasklist/netstat 子进程开销
      const portEntries = [];
      const seenPort = new Set();

      let hasLiveCodexAttached = false;
      for (const [wsUrl, item] of attached.entries()) {
        if (item.hostKind === 'codex-desktop' && item.session.isOpen()) {
          hasLiveCodexAttached = true;
          const m = wsUrl.match(/^ws:\/\/(?:127\.0\.0\.1|localhost):(\d+)\//i);
          if (m) {
            const p = Number(m[1]);
            if (p > 0 && !seenPort.has(p)) {
              seenPort.add(p);
              portEntries.push({ kind: 'codex-desktop', port: p });
            }
          }
        }
      }

      if (!hasLiveCodexAttached) {
        const liveCodexPorts = await probeLiveCodexCdpPortsWindows();
        for (const p of liveCodexPorts) {
          if (!seenPort.has(p)) {
            seenPort.add(p);
            portEntries.push({ kind: 'codex-desktop', port: p });
          }
        }
      }

      for (const cand of getCandidateDevToolsPortFiles()) {
        const parsed = parseDevToolsPortFile(cand.file);
        if (parsed && !seenPort.has(parsed.port)) {
          seenPort.add(parsed.port);
          portEntries.push({ kind: cand.kind, port: parsed.port });
        }
      }

      const activeWsUrls = new Set();

      for (const entry of portEntries) {
        const targets = await fetchCdpTargets(entry.port);
        for (const target of targets) {
          if (!isCodexOrIdeTarget(target, entry.kind)) continue;
          const wsUrl = String(target.webSocketDebuggerUrl);
          activeWsUrls.add(wsUrl);

          const existing = attached.get(wsUrl);
          if (existing && existing.session.isOpen() && existing.bundleVersion === bundleVersion) {
            // 定期确认胶囊仍在 DOM 中（防止路由切换或热重载清除），同时实时同步宿主主题与窗口标题
            try {
              const check = await existing.session.send('Runtime.evaluate', {
                expression: `(function(){
                  var cap = document.getElementById('ag-usage-monitor-capsule');
                  if (!cap) return { status: 'missing' };
                  cap.classList.add('no-drag');
                  cap.style.webkitAppRegion = 'no-drag';
                  var html = document.documentElement;
                  var dark = String(html.getAttribute('data-theme') || '').toLowerCase() === 'dark';
                  html.style.setProperty('--background', dark ? '#181818' : '#ffffff');
                  html.style.setProperty('--card', dark ? '#212121' : '#f9f9f9');
                  html.style.setProperty('--foreground', dark ? '#dfdfdf' : '#1a1c1f');
                  html.style.setProperty('--muted-foreground', dark ? 'rgba(255,255,255,0.62)' : 'rgba(26,28,31,0.58)');
                  html.style.setProperty('--border', dark ? 'rgba(255,255,255,0.12)' : 'rgba(26,28,31,0.12)');
                  return { status: 'ok', scheme: dark ? 'dark' : 'light', title: String(document.title || '') };
                })()`,
                returnByValue: true,
              });
              const val = check?.result?.value;
              if (val && val.status === 'ok') {
                if (val.title) existing.title = val.title;
                if (val.scheme && val.scheme !== existing.lastThemeScheme) {
                  existing.lastThemeScheme = val.scheme;
                  try {
                    const themeRes = await existing.session.send('Runtime.evaluate', {
                      expression: CODEX_THEME_PROBE_EXPR,
                      returnByValue: true,
                    });
                    if (themeRes?.result?.value) {
                      recordLiveCdpHostTheme(themeRes.result.value);
                    }
                  } catch {
                    // ignore
                  }
                }
                continue;
              }
            } catch {
              // 断线则重连
            }
          }

          if (existing) {
            existing.session.close();
            attached.delete(wsUrl);
          }

          try {
            const session = await openCdpSession(wsUrl);
            // 先探测并记录 Codex 宿主主题
            let detectedScheme = 'light';
            try {
              const themeRes = await session.send('Runtime.evaluate', {
                expression: CODEX_THEME_PROBE_EXPR,
                returnByValue: true,
              });
              if (themeRes?.result?.value) {
                detectedScheme = themeRes.result.value.colorScheme || 'light';
                recordLiveCdpHostTheme(themeRes.result.value);
              }
            } catch {
              // ignore
            }

            const { stylesCss, appJs } = loadBundleAssets(bundleVersion, stylesPath, appJsPath);
            const expr = buildInjectedBootstrapScript({
              port,
              bridgeToken,
              bundleVersion,
              stylesCss,
              appJs,
              hostKind: entry.kind,
              initialTelemetry: null,
            });
            const evalRes = await session.send('Runtime.evaluate', {
              expression: expr,
              awaitPromise: false,
              returnByValue: true,
            });
            const statusVal = String(evalRes?.result?.value || '');
            if (statusVal === 'mounted' || statusVal === 'already_mounted' || statusVal === 'mount_pending') {
              attached.set(wsUrl, {
                session,
                hostKind: entry.kind,
                title: String(target.title || ''),
                url: String(target.url || ''),
                bundleVersion,
                lastThemeScheme: detectedScheme,
              });
            } else {
              session.close();
            }
          } catch {
            // 忽略单目标瞬时错误，下一轮重试
          }
        }
      }

      for (const [wsUrl, item] of attached.entries()) {
        if (!activeWsUrls.has(wsUrl) || !item.session.isOpen()) {
          item.session.close();
          attached.delete(wsUrl);
        }
      }
    } finally {
      scanning = false;
    }
  }

  /**
   * 75ms 高频处理 Codex 应用内 CDP RPC 队列（彻底绕过 CSP，保证悬停/点击/切标签丝滑零报错）。
   */
  async function pumpCdpRpcQueues() {
    if (stopped || pumping || attached.size === 0) return;
    pumping = true;
    try {
      for (const item of attached.values()) {
        if (!item.session.isOpen()) continue;
        try {
          const res = await item.session.send('Runtime.evaluate', {
            expression: `(function(){
              var b = window[${JSON.stringify(WINDOW_BRIDGE_KEY)}];
              if (!b || !Array.isArray(b.rpcQueue) || b.rpcQueue.length === 0) return '[]';
              var q = b.rpcQueue.splice(0, 12);
              return JSON.stringify(q);
            })()`,
            returnByValue: true,
          });
          const raw = res?.result?.value;
          if (!raw || raw === '[]') continue;
          const queue = JSON.parse(raw);
          if (!Array.isArray(queue) || queue.length === 0) continue;
          const responses = await Promise.all(
            queue.map(async (req) => {
              try {
                const urlObj = new URL(req.path || '/', 'http://127.0.0.1');
                const out = await dispatchCodexApiRequest({
                  pathname: urlObj.pathname,
                  method: req.method || 'GET',
                  searchParams: urlObj.searchParams,
                  body: req.body ?? null,
                });
                return { id: req.id, ok: out.status < 400, status: out.status, data: out.data };
              } catch (e) {
                return { id: req.id, ok: false, status: 500, error: String(e?.message || e) };
              }
            })
          );
          await item.session.send('Runtime.evaluate', {
            expression: `(function(list){
              var ov = window[${JSON.stringify(WINDOW_OVERLAY_KEY)}];
              if (ov && typeof ov[${JSON.stringify(WINDOW_OVERLAY_METHODS.deliverRpc)}] === 'function') {
                ov[${JSON.stringify(WINDOW_OVERLAY_METHODS.deliverRpc)}](list);
              }
            })(${JSON.stringify(responses)})`,
          });
        } catch {
          // ignore transient errors
        }
      }
    } finally {
      pumping = false;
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
        state: hasCodexCdp ? 'active' : 'no_devtools_port',
        canRelaunch: process.platform === 'win32',
        launcherConfigured: hasCodexCdp,
        attachedCount: targets.length,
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
        setTimeout(() => scanAndAttachCdp(), 3500);
      }
      return r;
    },
    stop() {
      stopped = true;
      if (pollTimer) clearInterval(pollTimer);
      if (rpcTimer) clearInterval(rpcTimer);
      for (const item of attached.values()) item.session.close();
      attached.clear();
    },
  };
}
