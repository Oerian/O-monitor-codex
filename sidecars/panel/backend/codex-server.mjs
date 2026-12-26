/**
 * @fileoverview O-monitor for Codex 本地 HTTP 服务（提供独立 Web 完整四标签面板与本地回环 API）。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { extname, join } from 'node:path';
import { HERE, PLUGIN_ROOT } from './config.mjs';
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
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total > MAX_JSON_BODY) return;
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
  const token = ${JSON.stringify(bridgeToken)} || window.prompt('O-monitor access token') || '';
  window.sidecar = {
    conversationId: '',
    platform: 'codex-standalone',
    fetch: function(path, opts) {
      if (new URL(path, location.href).origin !== location.origin) throw new Error('invalid_origin');
      const nextOpts = Object.assign({}, opts || {});
      const headers = Object.assign({}, nextOpts.headers || {});
      if (token) headers['X-Usage-Monitor-Token'] = token;
      nextOpts.headers = headers;
      return window.fetch(path, { ...nextOpts, redirect: 'error' });
    }
  };
})();
`;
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
    const fail = (status, error) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error }));
    };
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const authority = req.headers.host || '';
    if (isLoopbackHost(host) && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(authority)) {
      return fail(403, 'invalid_host');
    }
    let reqUrl;
    try {
      reqUrl = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return fail(400, 'invalid_url');
    }
    const pathname = reqUrl.pathname;
    const origin = req.headers.origin;
    const api = pathname.startsWith('/api/');
    if (origin && origin !== 'http://' + authority) {
      const desktop = /^(app|vscode-file|vscode-webview):\/\//i.test(origin) || origin === 'null';
      if (!api || !desktop) return fail(403, 'invalid_origin');
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Usage-Monitor-Token, X-Usage-Monitor-Endpoint, Authorization');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    if (api) {
      const provided =
        String(req.headers['x-usage-monitor-token'] || '') ||
        String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!safeEqual(provided, bridgeToken)) return fail(401, 'unauthorized');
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
        if (err.message === 'invalid_json') return fail(400, err.message);
        if (err.message === 'payload_too_large') return fail(413, err.message);
        return fail(500, 'internal_error');
      }
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405, 'method_not_allowed');
    res.setHeader('Cache-Control', 'no-store');
    if (pathname === '/preload.js') {
      res.setHeader('Content-Type', MIME_MAP['.js']);
      // Only the ephemeral loopback credential may be embedded in the standalone page.
      return res.end(buildStandalonePreloadJs(token ? '' : bridgeToken));
    }
    const file = pathname === '/' ? '/index.html' : pathname;
    const asset = /^\/assets\/[\w.-]+\.(png|svg|ico)$/.test(file);
    if (!asset && !['/index.html', '/styles.css', '/app.js'].includes(file)) {
      return fail(404, 'not_found');
    }
    try {
      const content = await readFile(join(asset ? PLUGIN_ROOT : HERE, file.slice(1)));
      res.writeHead(200, { 'Content-Type': MIME_MAP[extname(file)] });
      res.end(content);
    } catch {
      return fail(404, 'not_found');
    }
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
