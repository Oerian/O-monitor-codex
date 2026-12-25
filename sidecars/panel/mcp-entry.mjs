#!/usr/bin/env node
/**
 * @fileoverview O-monitor for Codex MCP 保活与工具入口 (`mcp-entry.mjs`)。
 *
 * 零外部 npm 依赖，标准 JSON-RPC 2.0 over stdio：
 * - 启动时自动拉起后台 O-monitor HTTP 服务 + CDP 窗口桥接守护；
 * - 默认提供零上下文开销保活模式，也支持按需暴露 `get_codex_usage_summary` 工具。
 */

import { createCodexMonitorServer } from './backend/codex-server.mjs';
import { buildTelemetryPayload } from './backend/codex-telemetry-builder.mjs';
import { startCodexWindowBridgeDaemon } from './backend/codex-window-bridge.mjs';
import { setBridgeRelaunchHandler } from './backend/codex-api-actions.mjs';
import { setWindowBridgeStatusGetter } from './backend/codex-telemetry-builder.mjs';

const PORT = Number(process.env.O_MONITOR_CODEX_PORT || 8788);
const EXPOSE_TOOLS = process.env.O_MONITOR_CODEX_MCP_TOOLS === '1';

let serverUrl = `http://127.0.0.1:${PORT}/`;
let bridgeDaemon = null;

async function bootRuntime() {
  try {
    const srv = createCodexMonitorServer({ host: '127.0.0.1', port: PORT });
    const info = await srv.listen();
    serverUrl = `http://127.0.0.1:${info.port}/`;
    bridgeDaemon = startCodexWindowBridgeDaemon({
      port: info.port,
      bridgeToken: info.bridgeToken,
      enableNativeOverlay: process.env.O_MONITOR_CODEX_OVERLAY === '1',
    });
    setWindowBridgeStatusGetter(() => bridgeDaemon.getStatus());
    setBridgeRelaunchHandler((req) => bridgeDaemon.relaunchWithDebugging(req));
  } catch {
    // 若端口已由另一实例占用，则复用已有守护服务
  }
}

bootRuntime();

function writeRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      continue;
    }
    const { id, method, params } = req;
    if (method === 'initialize') {
      writeRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'o-monitor-codex', version: '1.6.0' },
        },
      });
    } else if (method === 'notifications/initialized') {
      // no response needed
    } else if (method === 'tools/list') {
      writeRpc({
        jsonrpc: '2.0',
        id,
        result: {
          tools: EXPOSE_TOOLS
            ? [
                {
                  name: 'get_codex_usage_summary',
                  description: 'Get live Codex usage, cost, cache hit rate, context usage, and 5h/7d quota summary.',
                  inputSchema: { type: 'object', properties: {} },
                },
              ]
            : [],
        },
      });
    } else if (method === 'tools/call' && params?.name === 'get_codex_usage_summary') {
      const data = await buildTelemetryPayload('', false, { range: 'today' });
      const ac = data.activeConversation || {};
      const pool = data.quotas?.activePool || null;
      const summary = [
        `O-monitor for Codex: ${serverUrl}`,
        `Session: ${ac.title || '-'} (${ac.stepCount || 0} steps, ${ac.activeModelShort || '-'})`,
        `Speed: ${ac.latestTokPerSec ?? '-'} tok/s | TTFT: ${ac.lastKnownTtftSec ?? '-'}s | Context: ${ac.context?.usedPct ?? 0}%`,
        `Cache Hit: ${ac.sessionCacheHitPct ?? '-'}% | Session Cost: $${Number(ac.sessionCostUsd || 0).toFixed(2)}`,
        pool
          ? `Quota (${pool.poolLabel}): 5h ${pool.remainingPct ?? '-'}% left | Weekly ${pool.weeklyRemainingPct ?? '-'}% left`
          : 'Quota: unavailable',
      ].join('\n');
      writeRpc({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: summary }] },
      });
    } else if (id !== undefined) {
      writeRpc({ jsonrpc: '2.0', id, result: {} });
    }
  }
});
