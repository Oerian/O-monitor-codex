/**
 * @fileoverview Codex 会话列表、空间统计、文件定位与安全清理管理器 (`codex-session-manager.mjs`)。
 * 字段结构 100% 对齐 O-monitor 前端 `SessionManagerCard.js`。
 */

import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { TRASH_SESSIONS_DIR, clearRuntimeCaches } from './config.mjs';
import {
  clearCodexScannerCache,
  formatCodexWorkspaceDisplayName,
  scanCodexLocalData,
} from './codex-scanner.mjs';
import { revealLocalSessionPath } from './file-exporter.mjs';
import { normalizeWorkspaceBucket } from './usage-aggregator.mjs';

function calcFilesTotalBytes(files = []) {
  let sum = 0;
  for (const fp of files) {
    try {
      if (fp && existsSync(fp)) sum += statSync(fp).size;
    } catch {
      // ignore
    }
  }
  return sum;
}

function mapAppSourceToClientId(appSource) {
  if (appSource === 'cli') return 'cli';
  if (appSource === 'ide') return 'ide';
  return 'desktop';
}

function extractRequestedIdSet(body = {}) {
  const ids = new Set();
  if (Array.isArray(body?.cascadeIds)) {
    for (const id of body.cascadeIds) {
      if (id) ids.add(String(id).toLowerCase());
    }
  }
  if (Array.isArray(body?.targets)) {
    for (const t of body.targets) {
      const id = t?.sessionId || t?.cascadeId || (typeof t === 'string' ? t : '');
      if (id) ids.add(String(id).toLowerCase());
    }
  }
  return ids;
}

export function listCodexSessions({ force = false } = {}) {
  const scan = scanCodexLocalData({ force });
  const byClientCount = { desktop: 0, cli: 0, ide: 0 };
  const byClientBytes = { desktop: 0, cli: 0, ide: 0 };

  const items = scan.sessions.map((s) => {
    const ws = normalizeWorkspaceBucket(s.workspaceUri || '');
    const sizeBytes = calcFilesTotalBytes(s.files || []);
    const clientId = mapAppSourceToClientId(s.appSource);
    byClientCount[clientId] = (byClientCount[clientId] || 0) + 1;
    byClientBytes[clientId] = (byClientBytes[clientId] || 0) + sizeBytes;

    let totalTokens = 0;
    let costUsd = 0;
    for (const st of s.steps || []) {
      totalTokens += Number(st.totalTokens || 0);
      if (Number.isFinite(st.costUsd)) costUsd += st.costUsd;
    }

    return {
      sessionId: s.cascadeId,
      cascadeId: s.cascadeId,
      clientId,
      title: s.title,
      workspaceName:
        s.workspaceDisplayName ||
        formatCodexWorkspaceDisplayName(ws?.workspacePath || s.cwd || '', s.title) ||
        ws?.label ||
        '',
      workspacePath: ws?.workspacePath || s.cwd || '',
      appSource: s.appSource || 'standalone',
      stepCount: s.stepCount || 0,
      totalTokens: s.recordedTotalTokens ?? totalTokens,
      usageDetailsAvailable: s.recordedTotalTokens == null,
      costUsd: s.recordedTotalTokens != null ? null : Math.round(costUsd * 10000) / 10000,
      sizeBytes,
      diskBytes: sizeBytes,
      dbSizeBytes: sizeBytes,
      brainSizeBytes: 0,
      subagentSizeBytes: 0,
      archived: Boolean(s.archived),
      isRunning: Boolean(s.isRunning),
      canDelete: !s.isRunning && (s.files || []).some((fp) => fp && existsSync(fp)),
      deleteBlockedReason: s.isRunning ? 'running' : '',
      updatedAtMs: s.lastModifiedMs || 0,
      lastModifiedMs: s.lastModifiedMs || 0,
      lastModifiedTime: s.lastModifiedTime || '',
      primaryFile: (s.files && s.files[0]) || '',
      path: (s.files && s.files[0]) || '',
      files: s.files || [],
    };
  });

  const totalBytes = items.reduce((a, b) => a + b.sizeBytes, 0);
  const clients = [
    { id: 'desktop', label: 'Codex Desktop', count: byClientCount.desktop, sizeBytes: byClientBytes.desktop },
    { id: 'ide', label: 'Codex VS Code', count: byClientCount.ide, sizeBytes: byClientBytes.ide },
    { id: 'cli', label: 'Codex CLI', count: byClientCount.cli, sizeBytes: byClientBytes.cli },
  ].filter((c) => c.count > 0 || c.id === 'desktop');

  return {
    ok: true,
    clients,
    runningClients: {
      desktop: items.some((s) => s.clientId === 'desktop' && s.isRunning),
      ide: items.some((s) => s.clientId === 'ide' && s.isRunning),
      cli: items.some((s) => s.clientId === 'cli' && s.isRunning),
    },
    counts: {
      total: items.length,
      byClient: byClientCount,
    },
    totalCount: items.length,
    totalBytes,
    totalSizeBytes: totalBytes,
    warnings: [],
    sessions: items,
  };
}

export function previewCodexSessionsCleanup(body = {}) {
  const { sessions } = listCodexSessions({ force: true });
  const ids = extractRequestedIdSet(body);
  const selected = sessions.filter((s) => ids.has(s.sessionId.toLowerCase()));
  const blockedRunning = selected.filter((s) => s.isRunning);
  const deletable = selected.filter((s) => s.canDelete);
  const reclaimBytes = deletable.reduce((a, b) => a + b.sizeBytes, 0);
  return {
    ok: true,
    selectedCount: selected.length,
    deletableCount: deletable.length,
    blockedRunningCount: blockedRunning.length,
    reclaimBytes,
    totalReclaimBytes: reclaimBytes,
    cascadeSubagentMatches: [],
    orphanIndexMatches: [],
    protectedBrainMatches: [],
    cascadeIds: deletable.map((s) => s.sessionId),
  };
}

/**
 * 安全归档清理（将选中会话的 .jsonl / .jsonl.zst 移至 o-monitor-data/trash，防止误删且彻底杜绝被扫描器回扫）。
 */
export function deleteCodexSessions(body = {}) {
  const { sessions } = listCodexSessions({ force: true });
  const ids = extractRequestedIdSet(body);
  const trashDir = TRASH_SESSIONS_DIR;
  if (!existsSync(trashDir)) mkdirSync(trashDir, { recursive: true });

  let deletedCount = 0;
  let failedCount = 0;
  let reclaimedBytes = 0;

  for (const s of sessions) {
    if (!ids.has(s.sessionId.toLowerCase()) || !s.canDelete) continue;
    let movedAny = false;
    for (const fp of s.files || []) {
      if (!fp || !existsSync(fp)) continue;
      try {
        const sz = statSync(fp).size;
        const target = join(trashDir, `${randomUUID()}-${basename(fp)}`);
        renameSync(fp, target);
        reclaimedBytes += sz;
        movedAny = true;
      } catch {
        failedCount += 1;
      }
    }
    if (movedAny) deletedCount += 1;
  }

  clearCodexScannerCache();
  clearRuntimeCaches();
  return {
    ok: failedCount === 0,
    deletedCount,
    failedCount,
    reclaimedBytes,
    cascadeSubagentCount: 0,
    orphanIndexCount: 0,
    ledgerRedaction: { redactedConversations: 0, redactedSteps: 0 },
    trashDir,
  };
}

export async function revealCodexSessionFile(body = {}) {
  const explicitPath = String(body?.path || '').trim();
  if (explicitPath && existsSync(explicitPath)) {
    const ok = await revealLocalSessionPath(explicitPath);
    return { ok, path: explicitPath };
  }
  const cascadeId = String(body?.sessionId || body?.cascadeId || '').trim().toLowerCase();
  const { sessions } = listCodexSessions();
  const match = sessions.find((s) => s.sessionId.toLowerCase() === cascadeId);
  const targetPath = match?.primaryFile || match?.workspacePath || '';
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, error: 'notFound' };
  }
  const ok = await revealLocalSessionPath(targetPath);
  return { ok, path: targetPath };
}
