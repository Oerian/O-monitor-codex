/**
 * @fileoverview Codex 会话列表、空间统计、文件定位与安全清理管理器 (`codex-session-manager.mjs`)。
 */

import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { CODEX_ARCHIVED_SESSIONS_DIR, clearRuntimeCaches } from './config.mjs';
import { clearCodexScannerCache, scanCodexLocalData } from './codex-scanner.mjs';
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

export function listCodexSessions() {
  const scan = scanCodexLocalData();
  const items = scan.sessions.map((s) => {
    const ws = normalizeWorkspaceBucket(s.workspaceUri || '');
    const diskBytes = calcFilesTotalBytes(s.files || []);
    return {
      cascadeId: s.cascadeId,
      title: s.title,
      workspaceName: ws?.label || '',
      workspacePath: ws?.workspacePath || s.cwd || '',
      appSource: s.appSource || 'standalone',
      stepCount: s.stepCount || 0,
      diskBytes,
      archived: Boolean(s.archived),
      isRunning: Boolean(s.isRunning),
      lastModifiedMs: s.lastModifiedMs || 0,
      lastModifiedTime: s.lastModifiedTime || '',
      primaryFile: (s.files && s.files[0]) || '',
      files: s.files || [],
    };
  });
  const totalBytes = items.reduce((a, b) => a + b.diskBytes, 0);
  return {
    ok: true,
    totalCount: items.length,
    totalBytes,
    sessions: items,
  };
}

export function previewCodexSessionsCleanup(body = {}) {
  const { sessions } = listCodexSessions();
  const ids = new Set(
    (Array.isArray(body?.cascadeIds) ? body.cascadeIds : []).map((x) => String(x || '').toLowerCase())
  );
  const selected = sessions.filter((s) => ids.has(s.cascadeId.toLowerCase()));
  const blockedRunning = selected.filter((s) => s.isRunning);
  const deletable = selected.filter((s) => !s.isRunning);
  const reclaimBytes = deletable.reduce((a, b) => a + b.diskBytes, 0);
  return {
    ok: true,
    selectedCount: selected.length,
    deletableCount: deletable.length,
    blockedRunningCount: blockedRunning.length,
    reclaimBytes,
    cascadeIds: deletable.map((s) => s.cascadeId),
  };
}

/**
 * 安全归档清理（默认将选中会话的 .jsonl 移至 archived_sessions/o-monitor-trash，防止误删不可恢复）。
 */
export function deleteCodexSessions(body = {}) {
  const { sessions } = listCodexSessions();
  const ids = new Set(
    (Array.isArray(body?.cascadeIds) ? body.cascadeIds : []).map((x) => String(x || '').toLowerCase())
  );
  const trashDir = join(CODEX_ARCHIVED_SESSIONS_DIR, 'o-monitor-trash');
  if (!existsSync(trashDir)) mkdirSync(trashDir, { recursive: true });

  let deletedCount = 0;
  let failedCount = 0;
  let reclaimedBytes = 0;

  for (const s of sessions) {
    if (!ids.has(s.cascadeId.toLowerCase()) || s.isRunning) continue;
    let movedAny = false;
    for (const fp of s.files || []) {
      if (!fp || !existsSync(fp)) continue;
      try {
        const sz = statSync(fp).size;
        const target = join(trashDir, `${Date.now()}-${basename(fp)}`);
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
    ok: true,
    deletedCount,
    failedCount,
    reclaimedBytes,
    trashDir,
  };
}

export async function revealCodexSessionFile(body = {}) {
  const cascadeId = String(body?.cascadeId || '').trim().toLowerCase();
  const { sessions } = listCodexSessions();
  const match = sessions.find((s) => s.cascadeId.toLowerCase() === cascadeId);
  const targetPath = match?.primaryFile || match?.workspacePath || '';
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, error: 'notFound' };
  }
  const ok = await revealLocalSessionPath(targetPath);
  return { ok, path: targetPath };
}
