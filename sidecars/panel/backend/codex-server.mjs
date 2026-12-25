/**
 * @fileoverview O-monitor for Codex 本地 HTTP 服务（兼顾完整四标签 Web 面板、透明胶囊/浮窗模式与 CDP 桥接 API）。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { extname, join, resolve } from 'node:path';
import { HERE, PLUGIN_ROOT, loadSettings } from './config.mjs';
import { dispatchCodexApiRequest } from './codex-api-actions.mjs';

const MAX_JSON_BODY = 2 * 1024 * 1024;
const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function isLoopbackHost(host) {
  const clean = String(host || '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function safeEqual(a, b) {
  if (!a || !b) return false;
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY) {
        rejectBody(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolveBody({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        rejectBody(new Error('invalid_json'));
      }
    });
    req.on('error', rejectBody);
  });
}

function buildStandalonePreloadJs(bridgeToken) {
  return `
(function(){
  const token = ${JSON.stringify(bridgeToken || '')};
  window.sidecar = {
    conversationId: '',
    platform: 'codex-standalone',
    fetch: function(path, opts) {
      const nextOpts = Object.assign({}, opts || {});
      const headers = Object.assign({}, nextOpts.headers || {});
      if (token) headers['X-Usage-Monitor-Token'] = token;
      nextOpts.headers = headers;
      return window.fetch(path, nextOpts);
    }
  };
})();
`;
}

/**
 * 构建供 Windows 透明 WebView2 贴窗宿主加载的像素级胶囊页面 (`/?mode=capsule`)，
 * 复用完全同一套 O-monitor `styles.css` 与 `app.js` 的 `WindowOverlayShell`！
 */
function buildCapsulePageHtml({ port, bridgeToken, mountMode = 'dual' }) {
  const stylesCss = existsSync(join(HERE, 'styles.css'))
    ? readFileSync(join(HERE, 'styles.css'), 'utf8')
    : '';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>O-monitor Capsule</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent !important;
      user-select: none;
    }
    .o-codex-capsule-stage {
      width: 100%;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      padding: 0 4px;
      box-sizing: border-box;
      background: transparent;
    }
  </style>
</head>
<body class="o-codex-native-capsule-host">
  <div class="o-codex-capsule-stage" data-codex-titlebar-anchor="true"></div>
  <script>
    window.__AG_USAGE_MONITOR_BRIDGE__ = {
      port: ${Number(port)},
      token: ${JSON.stringify(bridgeToken)},
      endpointId: 'local',
      hostKind: 'codex-native-overlay',
      mountMode: ${JSON.stringify(mountMode)},
      stylesCss: ${JSON.stringify(stylesCss)},
      bundleVersion: ${JSON.stringify('codex-native-' + Date.now())}
    };
  </script>
  <script src="/app.js"></script>
</body>
</html>`;
}

export function createCodexMonitorServer({
  host = '127.0.0.1',
  port = 8788,
  token = '',
} = {}) {
  if (!isLoopbackHost(host) && !token) {
    throw new Error('Binding to a non-loopback host requires --token <secret>.');
  }
  const bridgeToken = token || randomBytes(24).toString('hex');
  let boundPort = port;

  const server = http.createServer(async (req, res) => {
    const origin = String(req.headers.origin || '');
    // 允许本机回环页、Codex/Electron/VS Code CDP 注入页跨域访问本地回环桥
    if (
      origin &&
      (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin) ||
        origin.startsWith('app://') ||
        origin.startsWith('vscode-file://') ||
        origin.startsWith('vscode-webview://') ||
        origin === 'null')
    ) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Usage-Monitor-Token, X-Usage-Monitor-Endpoint, Authorization');
      res.setHeader('Vary', 'Origin');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || `127.0.0.1:${boundPort}`}`);
    const pathname = reqUrl.pathname;

    // 非回环模式下严格校验 Token
    if (!isLoopbackHost(host) && pathname.startsWith('/api/')) {
      const provided =
        String(req.headers['x-usage-monitor-token'] || '') ||
        String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!safeEqual(provided, bridgeToken)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
    }

    // 1. API 路由
    if (pathname.startsWith('/api/')) {
      try {
        const body = req.method === 'POST' ? await readJsonBody(req) : null;
        const result = await dispatchCodexApiRequest({
          pathname,
          method: req.method || 'GET',
          searchParams: reqUrl.searchParams,
          body,
        });
        res.writeHead(result.status || 200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(JSON.stringify(result.data ?? {}));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    // 2. 动态 preload.js（为独立 Web 面板注入 window.sidecar）
    if (pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(buildStandalonePreloadJs(bridgeToken));
      return;
    }

    // 3. 首页（支持普通完整面板 `/` 与透明胶囊模式 `/?mode=capsule`）
    if (pathname === '/' || pathname === '/index.html') {
      const mode = reqUrl.searchParams.get('mode') || '';
      if (mode === 'capsule') {
        const settings = loadSettings();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          buildCapsulePageHtml({
            port: boundPort,
            bridgeToken,
            mountMode: settings.windowMountMode || 'dual',
          })
        );
        return;
      }
      const htmlPath = join(HERE, 'index.html');
      let html = readFileSync(htmlPath, 'utf8');
      if (!html.includes('/preload.js')) {
        html = html.replace('<script src="app.js">', '<script src="/preload.js"></script>\n  <script src="/app.js">');
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    // 4. 静态资源（/app.js, /styles.css, /assets/*）
    const safeRel = pathname.replace(/^\/+/, '').replace(/\.\./g, '');
    const candidate = safeRel.startsWith('assets/')
      ? resolve(PLUGIN_ROOT, safeRel)
      : resolve(HERE, safeRel);
    if (
      (candidate.startsWith(HERE) || candidate.startsWith(join(PLUGIN_ROOT, 'assets'))) &&
      existsSync(candidate)
    ) {
      const ext = extname(candidate).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(readFileSync(candidate));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  return {
    server,
    bridgeToken,
    getPort: () => boundPort,
    listen() {
      return new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(port, host, () => {
          server.removeListener('error', rejectListen);
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : port;
          resolveListen({ host, port: boundPort, bridgeToken });
        });
      });
    },
    close() {
      return new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
