/**
 * @fileoverview 外部深层缓存兼容桩（Codex 数据均由 `codex-scanner.mjs` 直接实时扫描入库）。
 */

export function loadExternalDeepStatsCache() {
  return new Map();
}
