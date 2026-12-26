/**
 * @fileoverview O-monitor for Codex 全局配置、路径解析、原子持久化与内存轨迹缓存中心。
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomicSync } from './fs-atomic.mjs';
import { normalizeFullSettings } from './settings-schema.mjs';

export const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
export const PLUGIN_ROOT = resolve(HERE, '..', '..');
export const PLUGIN_MANIFEST_FILE = join(PLUGIN_ROOT, 'plugin.json');
export const LOCAL_CATALOG_FILE = join(PLUGIN_ROOT, 'pricing-catalog.json');

export function resolveCodexHomeDir() {
  const fromEnv = String(process.env.CODEX_HOME || '').trim();
  if (fromEnv) return resolve(fromEnv);
  return join(homedir(), '.codex');
}

export const CODEX_HOME = resolveCodexHomeDir();
export const CODEX_SESSIONS_DIR = join(CODEX_HOME, 'sessions');
export const CODEX_ARCHIVED_SESSIONS_DIR = join(CODEX_HOME, 'archived_sessions');
export const CODEX_STATE_DB_FILE = join(CODEX_HOME, 'state_5.sqlite');
export const CODEX_HISTORY_DB_FILE = join(CODEX_HOME, 'thread_history_1.sqlite');
export const CODEX_TURN_META_DB_FILE = join(CODEX_HOME, 'turn_metadata_1.sqlite');
export const CODEX_SQLITE_DB_FILE = join(CODEX_HOME, 'sqlite', 'codex.db');
export const CODEX_AUTH_FILE = join(CODEX_HOME, 'auth.json');
export const CODEX_CONFIG_TOML_FILE = join(CODEX_HOME, 'config.toml');
export const CODEX_MODELS_CACHE_FILE = join(CODEX_HOME, 'models_cache.json');
export const CODEX_SESSION_INDEX_FILE = join(CODEX_HOME, 'session_index.jsonl');

export function resolveCodexDesktopUserDataDir() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'Codex', 'web', 'Codex');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Codex');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Codex');
}

export const CODEX_DESKTOP_USER_DATA_DIR = resolveCodexDesktopUserDataDir();

export function resolveDefaultDataDir() {
  const explicit =
    String(process.env.O_MONITOR_CODEX_DATA_DIR || '').trim() ||
    String(process.env.USAGE_MONITOR_PLUGIN_DATA || '').trim();
  if (explicit) return resolve(explicit);
  return join(CODEX_HOME, 'o-monitor-data');
}

export const DATA_DIR = resolveDefaultDataDir();
export const SHARED_BRIDGE_LEASE_FILE = join(DATA_DIR, 'window-bridge.lease.json');
export const SETTINGS_FILE = join(DATA_DIR, 'settings.json');
export const CACHE_FILE = join(DATA_DIR, 'trajectory-cache.json');
export const TRAJECTORY_DB_FILE = join(DATA_DIR, 'trajectory-ledger.sqlite');
export const REMOTE_CATALOG_CACHE_FILE = join(DATA_DIR, 'pricing-catalog.remote.json');
export const FX_RATES_CACHE_FILE = join(DATA_DIR, 'fx-rates.cache.json');
export const CLI_STATUS_SNAPSHOT_FILE = join(DATA_DIR, 'cli-status-snapshot.json');
export const QUOTA_RESERVATION_STATE_FILE = join(DATA_DIR, 'quota-reservation-state.json');
export const SAFETY_MONITOR_STATE_FILE = join(DATA_DIR, 'safety-monitor-state.json');
export const ACCOUNT_QUOTA_HISTORY_FILE = join(DATA_DIR, 'account-quota-history.json');
export const ACCOUNT_VAULT_FILE = join(DATA_DIR, 'accounts-vault.enc.json');
export const DEEP_STATS_COVERAGE_MEMO_FILE = join(DATA_DIR, 'deep-stats-coverage.json');
export const ROLLOUT_PARSE_CACHE_FILE = join(DATA_DIR, 'rollout-parse-cache.json');
export const TRASH_SESSIONS_DIR = join(DATA_DIR, 'trash');

export const PRODUCT_DATA_ROOTS = [CODEX_HOME];
export const CONVERSATION_DIRS = [CODEX_SESSIONS_DIR, CODEX_ARCHIVED_SESSIONS_DIR];
export const BRAIN_DIRS = [];
export const ANNOTATION_DIRS = [];
export const DAEMON_DIRS = [];
export const CONVERSATIONS_DIR = CODEX_SESSIONS_DIR;
export const BRAIN_DIR = DATA_DIR;
export const DEEP_STATS_CACHE_CANDIDATES = [];

export const LS_ADDR = '';
export const LS_BASE_URL = '';
export const CSRF_TOKEN = '';
export const lsRuntimeEndpoint = { addr: '', baseUrl: '', csrfToken: '' };
export function setLsRuntimeEndpoint(next = {}) {
  lsRuntimeEndpoint.addr = String(next?.addr || '');
  lsRuntimeEndpoint.baseUrl = String(next?.baseUrl || '');
  lsRuntimeEndpoint.csrfToken = String(next?.csrfToken || '');
}

export const OFFICIAL_GITHUB_REPO = 'Oerian/O-monitor-codex';
export const LEGACY_GITHUB_REPOS = ['Oerian/O-monitor'];
export const CLOUD_CATALOG_URLS = [
  `https://raw.githubusercontent.com/${OFFICIAL_GITHUB_REPO}/main/pricing-catalog.json`,
];
export const DEFAULT_RELEASE_URL = `https://github.com/${OFFICIAL_GITHUB_REPO}/releases/latest`;
export const DEFAULT_DOWNLOAD_URL = `https://github.com/${OFFICIAL_GITHUB_REPO}/releases/latest/download/o-monitor-codex.zip`;
export const DEFAULT_ARCHIVE_FALLBACK_URL = `https://codeload.github.com/${OFFICIAL_GITHUB_REPO}/zip/refs/heads/main`;

export function detectCustomGitForkRepo() {
  return null;
}

export const CLOUD_SYNC_TTL_MS = 6 * 3600 * 1000;
export const CLOUD_SYNC_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
export const CACHE_SCHEMA_VERSION = 1;

export function ensureDataDir() {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function loadJson(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function saveJson(filePath, data, options = {}) {
  try {
    writeJsonAtomicSync(filePath, data, options);
    return true;
  } catch {
    return false;
  }
}

export function loadSettings() {
  const raw = loadJson(SETTINGS_FILE, {}) || {};
  return normalizeFullSettings(raw);
}

export function roundMetric(val, digits = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

export function computeRuntimeCodeVersion() {
  const files = [
    join(HERE, 'app.js'),
    join(HERE, 'styles.css'),
    PLUGIN_MANIFEST_FILE,
  ];
  let maxMtime = 0;
  for (const fp of files) {
    try {
      const st = statSync(fp);
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
    } catch {
      // ignore
    }
  }
  return `codex-${Math.floor(maxMtime || Date.now())}`;
}

/**
 * 内存轨迹缓存存储，完全兼容 `usage-aggregator.mjs` 所需接口。
 */
const trajectoryMap = new Map();
const trajectoryLowerIndex = new Map();
let pendingCacheSave = false;

const localTrajectoryCacheStore = {
  get(cascadeId) {
    return getCachedTrajectory(cascadeId);
  },
  getCachedTrajectory(cascadeId) {
    return getCachedTrajectory(cascadeId);
  },
  getCachedTrajectoryEntryByLower(lowerId) {
    return getCachedTrajectoryEntryByLower(lowerId);
  },
  getHydratedTrajectory(cascadeId) {
    return getCachedTrajectory(cascadeId);
  },
  getHydratedTrajectoryEntryByLower(lowerId) {
    return getCachedTrajectoryEntryByLower(lowerId);
  },
  listCachedTrajectoryEntries() {
    return Array.from(trajectoryMap.entries());
  },
  setCachedTrajectory(cascadeId, entry) {
    return setCachedTrajectory(cascadeId, entry);
  },
  removeCachedTrajectory(cascadeId) {
    return removeCachedTrajectory(cascadeId);
  },
  clear() {
    trajectoryMap.clear();
    trajectoryLowerIndex.clear();
  },
};

export function getLocalTrajectoryCacheStore() {
  return localTrajectoryCacheStore;
}

export function getCachedTrajectory(cascadeId) {
  if (!cascadeId) return null;
  const direct = trajectoryMap.get(cascadeId);
  if (direct) return direct;
  const lower = String(cascadeId).toLowerCase();
  const realKey = trajectoryLowerIndex.get(lower);
  return realKey ? trajectoryMap.get(realKey) || null : null;
}

export function getCachedTrajectoryEntryByLower(lowerId) {
  if (!lowerId) return null;
  const realKey = trajectoryLowerIndex.get(String(lowerId).toLowerCase());
  return realKey ? trajectoryMap.get(realKey) || null : null;
}

export function getHydratedTrajectory(cascadeId) {
  return getCachedTrajectory(cascadeId);
}

export function getHydratedTrajectoryEntryByLower(lowerId) {
  return getCachedTrajectoryEntryByLower(lowerId);
}

export function listCachedTrajectoryEntries() {
  return Array.from(trajectoryMap.entries());
}

export function setCachedTrajectory(cascadeId, entry) {
  if (!cascadeId || !entry) return;
  const key = String(cascadeId);
  trajectoryMap.set(key, entry);
  trajectoryLowerIndex.set(key.toLowerCase(), key);
  pendingCacheSave = true;
}

export function removeCachedTrajectory(cascadeId) {
  if (!cascadeId) return;
  const lower = String(cascadeId).toLowerCase();
  const realKey = trajectoryLowerIndex.get(lower) || String(cascadeId);
  trajectoryMap.delete(realKey);
  trajectoryLowerIndex.delete(lower);
  pendingCacheSave = true;
}

export function hasPendingTrajectoryCacheSave() {
  return pendingCacheSave;
}

export function flushTrajectoryCacheNow() {
  pendingCacheSave = false;
}

export function persistTrajectoryCacheIfNeeded() {
  pendingCacheSave = false;
}

export const externalDeepStatsMemo = { loaded: false, data: new Map() };
export const localSummaryMemo = { updatedAtMs: 0, list: [] };
export const inFlightRequests = new Map();
export const quotaSummaryCache = {
  fetchedAtMs: 0,
  data: null,
  error: null,
  isStale: false,
  refreshFailed: false,
};
export const cloudSyncState = {
  lastSyncMs: 0,
  lastAttemptMs: 0,
  status: 'idle',
  source: 'local',
  catalogVersion: '',
  error: null,
};
export const pluginUpdateState = {
  checkedAtMs: 0,
  currentVersion: '1.6.0',
  latestVersion: '1.6.0',
  hasUpdate: false,
  updating: false,
  error: null,
  releaseUrl: DEFAULT_RELEASE_URL,
};

export function clearRuntimeCaches() {
  trajectoryMap.clear();
  trajectoryLowerIndex.clear();
  inFlightRequests.clear();
  pendingCacheSave = false;
}
