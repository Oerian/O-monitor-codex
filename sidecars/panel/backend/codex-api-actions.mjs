/**
 * @fileoverview O-monitor for Codex 统一后端 API 动作路由器 (`codex-api-actions.mjs`)。
 *
 * 同时服务于：
 * 1. 本地独立 Web / 透明胶囊宿主 HTTP 服务器 (`codex-server.mjs`)
 * 2. CDP 主窗口注入桥接 (`window-bridge.mjs` / `codex-bridge.mjs`)
 * 3. Codex MCP 服务器 (`mcp-entry.mjs`)
 */

import { BRIDGE_API_ROUTE_DEFS } from '../shared/window-bridge-protocol.mjs';
import {
  SETTINGS_FILE,
  clearRuntimeCaches,
  loadSettings,
  saveJson,
} from './config.mjs';
import { createDefaultSettingsObject, normalizeFullSettings } from './settings-schema.mjs';
import { buildTelemetryPayload } from './codex-telemetry-builder.mjs';
import { clearCodexScannerCache } from './codex-scanner.mjs';
import { handleCodexAccountAction } from './codex-accounts.mjs';
import {
  deleteCodexSessions,
  listCodexSessions,
  previewCodexSessionsCleanup,
  revealCodexSessionFile,
} from './codex-session-manager.mjs';
import {
  revealLocalExportFile,
  writeLocalExportFile,
} from './file-exporter.mjs';
import { syncFxRates } from './fx-rates.mjs';
import { getCloudStatus, rebuildActiveCatalog } from './pricing-catalog.mjs';
import { clearUsageAggregatorMemo } from './usage-aggregator.mjs';
import { recordPreloadHostTheme } from './host-theme-store.mjs';

let bridgeRelaunchHandler = async () => ({
  ok: false,
  error: 'bridge_relaunch_not_configured',
});

let settingsChangedListeners = [];

export function setBridgeRelaunchHandler(fn) {
  if (typeof fn === 'function') bridgeRelaunchHandler = fn;
}

export function onSettingsChanged(fn) {
  if (typeof fn === 'function') settingsChangedListeners.push(fn);
}

function notifySettingsChanged(nextSettings) {
  for (const fn of settingsChangedListeners) {
    try {
      fn(nextSettings);
    } catch {
      // ignore
    }
  }
}

export async function dispatchCodexApiRequest({
  pathname = '',
  method = 'GET',
  searchParams = new URLSearchParams(),
  body = null,
} = {}) {
  const cleanPath = String(pathname || '').split('?')[0];
  const upperMethod = String(method || 'GET').toUpperCase();

  const routes = BRIDGE_API_ROUTE_DEFS.filter((route) => route.path === cleanPath);
  const readAlias = upperMethod === 'GET' && ['/api/settings', '/api/sessions'].includes(cleanPath);
  if (!readAlias && (routes.length || cleanPath === '/api/sessions') &&
      !routes.some((route) => route.method === upperMethod)) {
    return { status: 405, data: { ok: false, error: 'method_not_allowed' } };
  }

  // 1. 遥测数据
  if (cleanPath === '/api/telemetry') {
    const convId = searchParams.get('convId') || searchParams.get('cascadeId') || '';
    const force = searchParams.get('force') === '1' || searchParams.get('force') === 'true';
    const range = searchParams.get('range') || 'today';
    const pool = searchParams.get('pool') || 'all';
    const scope = searchParams.get('scope') || '';
    const startMs = Number(searchParams.get('startMs') || 0);
    const endMs = Number(searchParams.get('endMs') || 0);
    const data = await buildTelemetryPayload(convId, force, {
      range,
      pool,
      scope,
      startMs,
      endMs,
    });
    return { status: 200, data };
  }

  // 2. 偏好设置读写与重置
  if (cleanPath === '/api/settings') {
    if (upperMethod === 'GET') {
      return { status: 200, data: { ok: true, settings: loadSettings() } };
    }
    const current = loadSettings();
    const patch = body && typeof body === 'object' ? body : {};
    if (patch.hostTheme && typeof patch.hostTheme === 'object') {
      try {
        recordPreloadHostTheme?.(patch.hostTheme);
      } catch {
        // ignore
      }
    }
    const merged = normalizeFullSettings({ ...current, ...patch });
    if (!saveJson(SETTINGS_FILE, merged)) throw new Error('settings_write_failed');
    notifySettingsChanged(merged);
    return { status: 200, data: { ok: true, settings: merged } };
  }

  if (cleanPath === '/api/settings/reset') {
    const defaults = createDefaultSettingsObject();
    if (!saveJson(SETTINGS_FILE, defaults)) throw new Error('settings_write_failed');
    notifySettingsChanged(defaults);
    return { status: 200, data: { ok: true, settings: defaults } };
  }

  // 3. 多账号管理
  if (cleanPath === '/api/accounts') {
    const data = await handleCodexAccountAction({}, { method: 'GET' });
    return { status: 200, data };
  }
  if (cleanPath === '/api/accounts/update') {
    const data = await handleCodexAccountAction(body || {}, { method: 'POST' });
    return { status: 200, data };
  }

  // 4. 会话管理
  if (cleanPath === '/api/sessions' || cleanPath === '/api/sessions/list') {
    return { status: 200, data: listCodexSessions() };
  }
  if (cleanPath === '/api/sessions/cleanup-preview') {
    return { status: 200, data: previewCodexSessionsCleanup(body || {}) };
  }
  if (cleanPath === '/api/sessions/delete') {
    return { status: 200, data: deleteCodexSessions(body || {}) };
  }
  if (cleanPath === '/api/sessions/reveal') {
    return { status: 200, data: await revealCodexSessionFile(body || {}) };
  }
  if (cleanPath === '/api/sessions/redact-ledger') {
    return {
      status: 200,
      data: { ok: true, redactedConversations: 0, redactedSteps: 0, message: 'Codex 日志只读，无需脱敏账本。' },
    };
  }

  // 5. 文件导出与定位
  if (cleanPath === '/api/export-file') {
    const result = writeLocalExportFile(body || {});
    return { status: result?.ok ? 200 : 400, data: result };
  }
  if (cleanPath === '/api/reveal-file') {
    const ok = await revealLocalExportFile(body?.filePath || body?.path || '');
    return { status: ok ? 200 : 400, data: { ok } };
  }

  // 6. 缓存重建、汇率同步、云端定价表同步与更新检查
  if (cleanPath === '/api/cache/rebuild') {
    clearCodexScannerCache();
    clearRuntimeCaches();
    clearUsageAggregatorMemo();
    const data = await buildTelemetryPayload('', true, { range: 'all' });
    return { status: 200, data: { ok: true, conversations: data.conversations.length } };
  }

  if (cleanPath === '/api/fx-sync') {
    const fxStatus = await syncFxRates(true);
    return { status: 200, data: { ok: true, fxStatus } };
  }

  if (cleanPath === '/api/cloud-sync') {
    rebuildActiveCatalog();
    clearCodexScannerCache();
    clearUsageAggregatorMemo();
    return { status: 200, data: { ok: true, cloudStatus: getCloudStatus() } };
  }

  if (cleanPath === '/api/plugin-update') {
    return {
      status: 200,
      data: {
        ok: false,
        supported: false,
        hasUpdate: null,
        currentVersion: '1.6.0',
        latestVersion: null,
        message: 'https://github.com/Oerian/O-monitor-codex',
      },
    };
  }

  // 7. 窗口桥接一键带参重拉 / 贴窗宿主重启
  if (cleanPath === '/api/bridge/relaunch') {
    const result = await bridgeRelaunchHandler(body || {});
    return { status: result?.ok ? 200 : 500, data: result };
  }

  // 8. 兼容占位路由（Codex 原生中文 / 无独立上下文覆写反代）
  if (cleanPath === '/api/context-window') {
    const current = loadSettings();
    const next = normalizeFullSettings({
      ...current,
      modelContextWindows: {
        ...(current.modelContextWindows || {}),
        ...(body?.modelKey ? { [body.modelKey]: body.limitTokens } : {}),
      },
    });
    if (!saveJson(SETTINGS_FILE, next)) throw new Error('settings_write_failed');
    notifySettingsChanged(next);
    return { status: 200, data: { ok: true, settings: next } };
  }

  if (cleanPath === '/api/host-i18n') {
    return {
      status: 200,
      data: {
        ok: true,
        supported: false,
        reason: 'Codex Desktop 已原生内置简体中文语言设置（localeOverride = "zh-CN"）。',
        packs: [],
      },
    };
  }

  if (cleanPath === '/api/quota-reservation/log') {
    return { status: 200, data: { ok: true, entries: [] } };
  }

  if (cleanPath === '/api/session-migration/catalog') {
    return { status: 200, data: { ok: true, supported: false, sources: [], sessions: [] } };
  }

  return { status: 404, data: { ok: false, error: 'not_found', pathname: cleanPath } };
}
