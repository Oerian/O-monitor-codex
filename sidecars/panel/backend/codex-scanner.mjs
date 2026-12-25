/**
 * @fileoverview Codex 本地日志与 SQLite 增量扫描引擎 (`codex-scanner.mjs`)。
 *
 * 数据来源（全部只读、零侵入、零外部 npm 依赖）：
 * 1. `~/.codex/sessions` 与 `~/.codex/archived_sessions` 下的 `.jsonl` 轨迹日志
 * 2. `~/.codex/state_5.sqlite`（线程索引、子代理边、工作区 cwd、历史总 Token）
 * 3. `~/.codex/sqlite/codex.db`（桌面端友好中文标题 `display_title`、活跃运行态 `active_chat_turns`）
 * 4. `~/.codex/thread_history_1.sqlite`（已压缩归档 `.jsonl.zst` 的兜底轮次与消息恢复）
 * 5. `~/.codex/models_cache.json`（真实模型上下文窗口上限与展示名称）
 * 6. `~/.codex/auth.json`（仅本地解码 JWT payload 身份信息，绝不输出敏感令牌）
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import {
  CODEX_ARCHIVED_SESSIONS_DIR,
  CODEX_AUTH_FILE,
  CODEX_HISTORY_DB_FILE,
  CODEX_MODELS_CACHE_FILE,
  CODEX_SESSION_INDEX_FILE,
  CODEX_SESSIONS_DIR,
  CODEX_SQLITE_DB_FILE,
  CODEX_STATE_DB_FILE,
  ROLLOUT_PARSE_CACHE_FILE,
  loadJson,
  roundMetric,
  saveJson,
  setCachedTrajectory,
} from './config.mjs';
import { computeStepCost, createStepModelResolver } from './model-pricing.mjs';
import { withReadOnlySqliteDb } from './sqlite-client.mjs';
import {
  MEASUREMENT_VERSION,
  MIN_MEAN_OUTPUT_TOKENS,
  MIN_SPEED_DURATION_SECONDS,
} from '../trajectory-metrics.mjs';

const DEFAULT_CONTEXT_WINDOW = 272_000;
const RUNNING_STALE_MS = 90_000;
const ROLLOUT_CACHE_VERSION = 3;

/** 文件级解析缓存：filePath -> { mtimeMs, size, parsed } */
const fileParseCache = new Map();
let diskParseCacheLoaded = false;
let diskParseCacheDirty = false;
/** 模型上下文窗口缓存 */
let modelsCatalogMemo = { mtimeMs: 0, bySlug: new Map(), list: [] };
/** 上一次扫描时间戳 */
let lastScanAtMs = 0;
let lastScanResult = null;

function serializeParsedForDisk(parsed) {
  return {
    ...parsed,
    rateLimitsLatest:
      parsed.rateLimitsLatest instanceof Map
        ? Object.fromEntries(parsed.rateLimitsLatest.entries())
        : parsed.rateLimitsLatest || {},
  };
}

function hydrateParsedFromDisk(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rlObj = raw.rateLimitsLatest && typeof raw.rateLimitsLatest === 'object' ? raw.rateLimitsLatest : {};
  return {
    ...raw,
    rateLimitsLatest: new Map(Object.entries(rlObj)),
  };
}

function ensureDiskParseCacheLoaded() {
  if (diskParseCacheLoaded) return;
  diskParseCacheLoaded = true;
  const doc = loadJson(ROLLOUT_PARSE_CACHE_FILE, null);
  if (!doc || doc.version !== ROLLOUT_CACHE_VERSION || !doc.entries || typeof doc.entries !== 'object') {
    return;
  }
  for (const [fp, item] of Object.entries(doc.entries)) {
    if (!item || typeof item !== 'object' || !item.parsed) continue;
    const hydrated = hydrateParsedFromDisk(item.parsed);
    if (hydrated) {
      fileParseCache.set(fp, {
        mtimeMs: Number(item.mtimeMs || 0),
        size: Number(item.size || 0),
        parsed: hydrated,
      });
    }
  }
}

function persistDiskParseCacheIfDirty(activeFileSet = null) {
  if (!diskParseCacheDirty) return;
  diskParseCacheDirty = false;
  const entries = {};
  for (const [fp, item] of fileParseCache.entries()) {
    if (activeFileSet && !activeFileSet.has(fp)) continue;
    entries[fp] = {
      mtimeMs: item.mtimeMs,
      size: item.size,
      parsed: serializeParsedForDisk(item.parsed),
    };
  }
  try {
    saveJson(ROLLOUT_PARSE_CACHE_FILE, {
      version: ROLLOUT_CACHE_VERSION,
      updatedAt: new Date().toISOString(),
      entries,
    });
  } catch {
    // ignore cache persistence failure
  }
}

function safeNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function parseIsoMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val > 1e12 ? Math.floor(val) : Math.floor(val * 1000);
  }
  if (!val) return 0;
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) ? ms : 0;
}

function estimateTokensFromText(text) {
  if (!text) return 0;
  const str = typeof text === 'string' ? text : JSON.stringify(text);
  if (!str) return 0;
  // 对包含大块 base64 图片的载荷做轻量估算，避免逐字符扫描几 MB 字符串阻塞主线程
  if (str.length > 16_384 && str.includes('data:image/')) {
    return 1600;
  }
  const len = str.length;
  const sampleLen = Math.min(len, 8192);
  let cjk = 0;
  for (let i = 0; i < sampleLen; i++) {
    if (str.charCodeAt(i) > 0x2e7f) cjk++;
  }
  const cjkRatio = sampleLen > 0 ? cjk / sampleLen : 0;
  const estCjk = len * cjkRatio;
  const estAscii = len - estCjk;
  return Math.max(1, Math.round(estCjk * 1.35 + estAscii / 3.8));
}

const CODEX_TEMP_WORKSPACE_RE = /(?:^|\/)Documents\/Codex\/(\d{4}-\d{2}-\d{2})\/([^/]+)$/i;

/**
 * 识别 Codex Desktop 无项目对话时自动创建的临时沙箱工作区（例如 `Documents/Codex/2026-12-13/files-mentioned-by-the-user-codex`、`new-chat` 等），
 * 并转换为人类可读的友好展示名称，保留真实目录路径不丢失。
 */
export function formatCodexWorkspaceDisplayName(workspacePath, preferredTitle = '') {
  const clean = normalizeWindowsPath(workspacePath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!clean) return '';
  const m = clean.match(CODEX_TEMP_WORKSPACE_RE);
  if (!m) {
    return basename(clean);
  }
  const datePart = m[1];
  const slug = m[2];
  const cleanTitle = String(preferredTitle || '').trim();
  const isTitleReadable =
    cleanTitle &&
    cleanTitle.toLowerCase() !== slug.toLowerCase() &&
    !/^files-mentioned-by-the-user/i.test(cleanTitle);
  if (isTitleReadable) {
    const shortTitle = cleanTitle.length > 26 ? `${cleanTitle.slice(0, 25)}…` : cleanTitle;
    return `Codex 临时会话 · ${shortTitle}`;
  }
  return `Codex 临时会话 (${datePart})`;
}

function normalizeWindowsPath(p) {
  let s = String(p || '').trim();
  if (s.startsWith('\\\\?\\')) s = s.slice(4);
  return s;
}

function pathToFileUri(fsPath) {
  const clean = normalizeWindowsPath(fsPath);
  if (!clean) return '';
  if (/^file:\/\//i.test(clean)) return clean;
  const normalized = clean.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${encodeURI(normalized)}`;
  }
  return `file://${encodeURI(normalized)}`;
}

function mapOriginatorToAppSource(originator, source) {
  const orig = String(originator || '').toLowerCase();
  const src = String(source || '').toLowerCase();
  if (orig.includes('desktop') || orig.includes('chatgpt') || orig.includes('app')) {
    return 'standalone';
  }
  if (orig.includes('vscode') || orig.includes('ide') || orig.includes('cursor') || orig.includes('extension')) {
    return 'ide';
  }
  if (orig.includes('cli') || orig.includes('exec') || src === 'cli' || src === 'exec') {
    return 'cli';
  }
  if (src === 'vscode') return 'standalone';
  return 'standalone';
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const txt = item.text || item.input_text || item.output_text || '';
    if (typeof txt === 'string' && txt.trim()) {
      parts.push(txt);
    }
  }
  return parts.join('\n');
}

function cleanUserPrompt(rawText) {
  const txt = String(rawText || '').trim();
  if (!txt) return '';
  if (
    txt.startsWith('# AGENTS.md') ||
    txt.startsWith('<environment_context>') ||
    txt.startsWith('<permissions') ||
    txt.startsWith('<INSTRUCTIONS>')
  ) {
    return '';
  }
  // 去除 Codex 附件前缀块，保留核心请求；若 ## My request: 后为空，则提取被提及文件名作兜底
  const reqIdx = txt.indexOf('## My request:');
  if (reqIdx >= 0) {
    const body = txt.slice(reqIdx + '## My request:'.length).trim();
    if (body) return body.replace(/\s+/g, ' ').slice(0, 240);
    const fileMatch = txt.match(/^##\s+([^\r\n:]+?):/m);
    if (fileMatch && fileMatch[1]) {
      return fileMatch[1].trim().replace(/\.(?:md|txt)$/i, '').slice(0, 120);
    }
    return '';
  }
  if (txt.startsWith('# Files mentioned by the user:')) {
    const fileMatch = txt.match(/^##\s+([^\r\n:]+?):/m);
    if (fileMatch && fileMatch[1]) {
      return fileMatch[1].trim().replace(/\.(?:md|txt)$/i, '').slice(0, 120);
    }
    return '';
  }
  return txt.replace(/\s+/g, ' ').slice(0, 240);
}

/**
 * 解码 JWT payload（仅本地读取非敏感身份声明，不校签、不输出原 token）。
 */
export function decodeJwtPayloadSafe(jwt) {
  if (typeof jwt !== 'string' || !jwt.includes('.')) return null;
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
    const jsonStr = Buffer.from(b64 + pad, 'base64').toString('utf8');
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

/**
 * 读取当前 `~/.codex/auth.json` 中的账号身份信息（已脱敏）。
 */
export function readCurrentCodexAccountIdentity(authFilePath = CODEX_AUTH_FILE) {
  const raw = loadJson(authFilePath, null);
  if (!raw || typeof raw !== 'object') {
    return {
      status: 'signed_out',
      authMode: '',
      email: '',
      name: '',
      accountId: '',
      planType: '',
      hasApiKey: false,
      lastRefresh: '',
    };
  }
  const tokens = raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {};
  const idClaims = decodeJwtPayloadSafe(tokens.id_token) || {};
  const accessClaims = decodeJwtPayloadSafe(tokens.access_token) || {};
  const authInfo =
    idClaims['https://api.openai.com/auth'] ||
    accessClaims['https://api.openai.com/auth'] ||
    {};
  const profileInfo = idClaims['https://api.openai.com/profile'] || {};
  const email = String(
    idClaims.email || profileInfo.email || authInfo.email || ''
  ).trim();
  const name = String(
    idClaims.name || profileInfo.name || email.split('@')[0] || ''
  ).trim();
  const accountId = String(
    tokens.account_id || authInfo.chatgpt_account_id || ''
  ).trim();
  const planType = String(
    authInfo.chatgpt_plan_type || ''
  )
    .trim()
    .toLowerCase();
  const hasApiKey = Boolean(raw.OPENAI_API_KEY && String(raw.OPENAI_API_KEY).trim());
  const hasTokens = Boolean(tokens.access_token || tokens.refresh_token || tokens.id_token);

  return {
    status: hasTokens || hasApiKey ? 'signed_in' : 'signed_out',
    authMode: String(raw.auth_mode || (hasApiKey ? 'api_key' : hasTokens ? 'chatgpt' : '')),
    email: email || (hasApiKey ? 'openai-api-key@local' : accountId ? `${accountId.slice(0, 8)}@codex` : ''),
    name: name || (hasApiKey ? 'OpenAI API Key' : 'Codex User'),
    accountId,
    planType,
    hasApiKey,
    lastRefresh: String(raw.last_refresh || ''),
  };
}

/**
 * 读取 `~/.codex/models_cache.json`，返回模型上下文窗口和名称目录。
 */
export function loadCodexModelsCatalog(modelsFile = CODEX_MODELS_CACHE_FILE) {
  try {
    if (!existsSync(modelsFile)) {
      return modelsCatalogMemo;
    }
    const st = statSync(modelsFile);
    if (st.mtimeMs === modelsCatalogMemo.mtimeMs && modelsCatalogMemo.list.length > 0) {
      return modelsCatalogMemo;
    }
    const raw = JSON.parse(readFileSync(modelsFile, 'utf8'));
    const rawModels = Array.isArray(raw?.models) ? raw.models : Array.isArray(raw) ? raw : [];
    const bySlug = new Map();
    const list = [];
    for (const m of rawModels) {
      if (!m || typeof m !== 'object') continue;
      const slug = String(m.slug || m.id || m.model || '').trim();
      if (!slug) continue;
      const ctx = safeNum(m.context_window, DEFAULT_CONTEXT_WINDOW) || DEFAULT_CONTEXT_WINDOW;
      const displayName = String(m.display_name || m.name || slug).trim();
      const item = {
        slug,
        id: slug,
        displayName,
        contextWindow: ctx,
        supportedReasoningEfforts: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((r) => r?.effort || r).filter(Boolean)
          : [],
      };
      bySlug.set(slug.toLowerCase(), item);
      list.push(item);
    }
    modelsCatalogMemo = { mtimeMs: st.mtimeMs, bySlug, list };
    return modelsCatalogMemo;
  } catch {
    return modelsCatalogMemo;
  }
}

export function resolveCodexModelContextLimit(modelId, fallback = DEFAULT_CONTEXT_WINDOW) {
  const catalog = loadCodexModelsCatalog();
  const key = String(modelId || '').trim().toLowerCase();
  if (key && catalog.bySlug.has(key)) {
    return catalog.bySlug.get(key).contextWindow;
  }
  if (key.includes('sol') || key.includes('terra')) return 500_000;
  if (key.includes('gpt-5') || key.includes('gpt-6') || key.includes('codex')) return 272_000;
  if (key.includes('o3') || key.includes('o4')) return 200_000;
  return fallback || DEFAULT_CONTEXT_WINDOW;
}

/**
 * 递归枚举指定目录下的所有 `.jsonl` 与 `.jsonl.zst` 轨迹文件（明确跳过回收站目录防止已删会话回流）。
 */
export function collectRolloutFiles(rootDir, out = []) {
  if (!rootDir || !existsSync(rootDir)) return out;
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const lowerName = ent.name.toLowerCase();
    if (ent.isDirectory()) {
      if (lowerName === 'o-monitor-trash' || lowerName === 'trash') continue;
      collectRolloutFiles(join(rootDir, ent.name), out);
    } else if (
      ent.isFile() &&
      lowerName !== 'session_index.jsonl' &&
      (lowerName.endsWith('.jsonl') || lowerName.endsWith('.jsonl.zst'))
    ) {
      out.push(join(rootDir, ent.name));
    }
  }
  return out;
}

function readRolloutContentText(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.jsonl.zst')) {
    const compressed = readFileSync(filePath);
    const decompressed = zstdDecompressSync(compressed);
    return decompressed.toString('utf8');
  }
  return readFileSync(filePath, 'utf8');
}

/**
 * 从单份 Codex `rollout-*.jsonl` 或 `rollout-*.jsonl.zst` 文件解析结构化步骤、上下文构成与配额事件。
 */
export function parseCodexRolloutFile(filePath, { modelResolver } = {}) {
  ensureDiskParseCacheLoaded();
  const st = statSync(filePath);
  const cached = fileParseCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.parsed;
  }

  const content = readRolloutContentText(filePath);
  const lines = content.split(/\r?\n/);

  let sessionId = '';
  let cwd = '';
  let originator = '';
  let source = '';
  let cliVersion = '';
  let accountId = '';
  let currentModel = '';
  let currentEffort = '';
  let modelContextWindow = 0;

  let turnIndex = 0;
  let currentTurnId = '';
  let currentTurnStartedMs = 0;
  let currentTurnPrompt = '';
  let currentTurnFirstStepSeen = false;
  let stepRequestStartMs = 0;
  let stepHasToolCalls = false;
  let stepReasoningEndMs = 0;
  let activeTurnOpen = false;
  let activeTurnStartedMs = 0;
  let lastToolName = '';
  let lastActivityKind = '';
  let lastEventMs = 0;

  const steps = [];
  const seenResponseIds = new Set();
  let lastTokenCountTotal = 0;
  const turnStepsIndexMap = new Map(); // turnId -> step indices array
  const rateLimitsLatest = new Map(); // limitId -> { ...rl, updatedAtMs }
  const modelsCatalog = loadCodexModelsCatalog();

  function formatDisplayModelMeta(rawModel, mInfo) {
    const slug = String(rawModel || '').trim();
    const cat = slug ? modelsCatalog.bySlug.get(slug.toLowerCase()) : null;
    const prettyName = cat?.displayName || mInfo.label || slug || 'Codex';
    const prettyShort = cat?.displayName || mInfo.short || slug || 'codex';
    return { prettyName, prettyShort };
  }

  function buildStepTimingFields(reqStartMs, respEndMs, outTok) {
    if (!(reqStartMs > 0 && respEndMs > reqStartMs)) {
      return {
        totalDurationSec: null,
        outputDurationSec: null,
        thinkingDurationSec: null,
        tokPerSec: null,
        totalTokPerSec: null,
        selectedSpeedReason: null,
        speedReason: 'incomplete_or_invalid_timing',
        speedSampleEligible: false,
      };
    }
    const durSec = (respEndMs - reqStartMs) / 1000;
    // 排除超过 15 分钟的异常睡眠/休眠断点，避免电脑合盖拉坏平均速度
    if (durSec <= 0.05 || durSec > 900) {
      return {
        totalDurationSec: null,
        outputDurationSec: null,
        thinkingDurationSec: null,
        tokPerSec: null,
        totalTokPerSec: null,
        selectedSpeedReason: null,
        speedReason: 'incomplete_or_invalid_timing',
        speedSampleEligible: false,
      };
    }
    const totalDurationSec = roundMetric(durSec, 3);
    const thinkingDurationSec =
      stepReasoningEndMs > reqStartMs && stepReasoningEndMs <= respEndMs
        ? roundMetric((stepReasoningEndMs - reqStartMs) / 1000, 3)
        : null;
    const validDuration = durSec >= MIN_SPEED_DURATION_SECONDS;
    const hasOut = outTok > 0;
    const tps = validDuration && hasOut ? roundMetric(outTok / durSec, 1) : null;
    const eligible = Boolean(validDuration && outTok >= MIN_MEAN_OUTPUT_TOKENS);
    const speedReason = !validDuration
      ? 'short_duration'
      : !hasOut
        ? 'zero_output'
        : eligible
          ? 'request_total'
          : 'short_output';
    return {
      totalDurationSec,
      outputDurationSec: totalDurationSec,
      thinkingDurationSec,
      tokPerSec: tps,
      totalTokPerSec: tps,
      selectedSpeedReason: tps !== null ? speedReason : null,
      speedReason,
      speedSampleEligible: eligible,
    };
  }

  function computeSplitStepCosts(uncachedIn, cachedIn, outTok, pricing) {
    if (!pricing) {
      return { inCostUsd: null, cacheCostUsd: null, outCostUsd: null };
    }
    const inCostUsd =
      typeof pricing.input === 'number'
        ? roundMetric((uncachedIn / 1_000_000) * pricing.input, 6)
        : null;
    const cacheCostUsd =
      typeof pricing.cache === 'number'
        ? roundMetric((cachedIn / 1_000_000) * pricing.cache, 6)
        : null;
    const outCostUsd =
      typeof pricing.output === 'number'
        ? roundMetric((outTok / 1_000_000) * pricing.output, 6)
        : null;
    return { inCostUsd, cacheCostUsd, outCostUsd };
  }

  // 10 通道上下文构成字符/Token 估算累加器（压缩后会重置消息类通道）
  const ctxEst = {
    systemPrompt: 0,
    systemTools: 0,
    mcpTools: 0,
    skills: 0,
    rules: 0,
    userInput: 0,
    assistant: 0,
    toolResults: 0,
    subagent: 0,
    checkpoint: 0,
  };
  let lastTurnToolSummary = '';

  const resolver = modelResolver || createStepModelResolver();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const tsMs = parseIsoMs(obj.timestamp);
    if (tsMs > lastEventMs) lastEventMs = tsMs;

    const type = obj.type;
    const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};

    if (type === 'session_meta') {
      if (!sessionId) sessionId = String(payload.session_id || payload.id || '').trim();
      if (!cwd && payload.cwd) cwd = normalizeWindowsPath(payload.cwd);
      if (!originator && payload.originator) originator = String(payload.originator);
      if (!source && payload.source) source = String(payload.source);
      if (!cliVersion && payload.cli_version) cliVersion = String(payload.cli_version);
      if (!accountId && payload.creator_account_id) accountId = String(payload.creator_account_id);
      const baseText = payload.base_instructions?.text || '';
      if (baseText) {
        ctxEst.systemPrompt = Math.max(ctxEst.systemPrompt, estimateTokensFromText(baseText));
      }
      continue;
    }

    if (type === 'turn_context') {
      if (payload.model) currentModel = String(payload.model).trim();
      if (payload.effort) currentEffort = String(payload.effort).trim();
      if (payload.cwd && !cwd) cwd = normalizeWindowsPath(payload.cwd);
      if (payload.turn_id) currentTurnId = String(payload.turn_id);
      continue;
    }

    if (type === 'compacted') {
      const mInfo = resolver({
        modelKey: currentModel,
        responseModel: currentModel,
        isCompactionStep: true,
      });
      const { prettyName, prettyShort } = formatDisplayModelMeta(currentModel, mInfo);
      steps.push({
        stepIndex: steps.length + 1,
        turnIndex,
        turnId: currentTurnId,
        responseId: `compact_${i}_${tsMs}`,
        createdAt: obj.timestamp || new Date(tsMs || Date.now()).toISOString(),
        createdAtMs: tsMs || st.mtimeMs,
        modelKey: currentModel || '',
        responseModel: currentModel || '',
        modelShort: `${prettyShort}·压缩`,
        modelLabel: `${prettyName} [自动压缩]`,
        modelUpstream: currentModel ? `${currentModel}·压缩` : mInfo.upstream || '',
        baseModelShort: prettyShort,
        baseModelLabel: prettyName,
        family: mInfo.family || 'GPT',
        hasKnownModel: Boolean(currentModel),
        effort: currentEffort,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        contextTokens: 0,
        totalTokens: 0,
        cacheHitPct: null,
        hasToolCalls: false,
        nativeTtftSec: null,
        ttftSec: null,
        thinkingDurationSec: null,
        totalDurationSec: null,
        outputDurationSec: null,
        tokPerSec: null,
        totalTokPerSec: null,
        selectedSpeedReason: null,
        speedReason: 'compaction_timing_unavailable',
        speedSampleEligible: false,
        isComplete: true,
        measurementVersion: MEASUREMENT_VERSION,
        costUsd: 0,
        inCostUsd: 0,
        cacheCostUsd: 0,
        outCostUsd: 0,
        cacheSavingsUsd: 0,
        isCompactionStep: true,
        isTurnStart: false,
        turnPrompt: currentTurnPrompt,
        turnPromptClean: currentTurnPrompt,
        userPrompt: currentTurnPrompt,
        toolSummary: 'Context Compacted',
      });
      // 压缩完成后，后续请求的起点应从压缩完成时刻开始计算
      if (tsMs > 0) stepRequestStartMs = tsMs;
      // 压缩后重置对话历史估算，并记录压缩摘要体量
      ctxEst.userInput = 0;
      ctxEst.assistant = 0;
      ctxEst.toolResults = 0;
      ctxEst.subagent = 0;
      ctxEst.checkpoint = Math.max(
        1200,
        estimateTokensFromText(payload.message || payload.replacement_history || '')
      );
      continue;
    }

    if (type === 'response_item') {
      const pType = payload.type;
      if (pType === 'message') {
        const role = String(payload.role || '').toLowerCase();
        const text = extractTextFromContent(payload.content);
        const est = estimateTokensFromText(text);
        if (role === 'user') {
          if (text.includes('# AGENTS.md') || text.includes('<permissions') || text.includes('<user_rules>')) {
            ctxEst.rules += est;
          } else if (text.includes('<skills>') || text.includes('SKILL.md')) {
            ctxEst.skills += est;
          } else {
            ctxEst.userInput += est;
            const cleaned = cleanUserPrompt(text);
            if (cleaned) currentTurnPrompt = cleaned;
            // 用户真实消息发送时刻作为该 Turn 第一步精确请求起点
            if (tsMs > 0 && !currentTurnFirstStepSeen) {
              stepRequestStartMs = tsMs;
              stepHasToolCalls = false;
              stepReasoningEndMs = 0;
            }
          }
        } else if (role === 'assistant') {
          ctxEst.assistant += est;
          lastActivityKind = 'responding';
        } else if (role === 'developer' || role === 'system') {
          if (text.includes('mcp__') || text.includes('MCP')) {
            ctxEst.mcpTools += est;
          } else if (text.includes('SKILL.md') || text.includes('skills')) {
            ctxEst.skills += est;
          } else {
            ctxEst.systemPrompt += est;
          }
        }
      } else if (pType === 'reasoning') {
        const summary = extractTextFromContent(payload.summary || payload.content);
        ctxEst.assistant += estimateTokensFromText(summary || 'reasoning');
        if (tsMs > 0) stepReasoningEndMs = tsMs;
        lastActivityKind = 'thinking';
      } else if (pType === 'custom_tool_call' || pType === 'function_call') {
        const tName = String(payload.name || 'tool');
        lastToolName = tName;
        lastTurnToolSummary = tName;
        lastActivityKind = 'tool';
        stepHasToolCalls = true;
        const argEst = estimateTokensFromText(payload.input || payload.arguments || '');
        if (tName.startsWith('mcp__')) {
          ctxEst.mcpTools += Math.min(argEst, 600);
        } else if (tName.includes('spawn') || tName.includes('agent')) {
          ctxEst.subagent += argEst;
        } else {
          ctxEst.systemTools += Math.min(argEst, 400);
        }
      } else if (pType === 'custom_tool_call_output' || pType === 'function_call_output') {
        const outEst = estimateTokensFromText(payload.output || '');
        ctxEst.toolResults += outEst;
        // 工具输出返回完成时刻 = 下一步模型 API 请求发出的精确起点（彻底扣除本地工具执行等待时间）
        if (tsMs > 0) {
          stepRequestStartMs = tsMs;
          stepHasToolCalls = false;
          stepReasoningEndMs = 0;
        }
      } else if (pType === 'additional_tools') {
        const toolsEst = estimateTokensFromText(payload.tools || '');
        ctxEst.systemTools += toolsEst;
      }
      continue;
    }

    if (type === 'token_usage_record') {
      const respId = String(payload.response_id || `tur_${i}_${tsMs}`);
      if (seenResponseIds.has(respId)) continue;
      seenResponseIds.add(respId);

      const usage = payload.usage && typeof payload.usage === 'object' ? payload.usage : {};
      const rawIn = safeNum(usage.input_tokens);
      const cachedIn = safeNum(usage.cached_input_tokens);
      const cacheWrite = safeNum(usage.cache_write_input_tokens);
      const outTok = safeNum(usage.output_tokens);
      const thinkTok = safeNum(usage.reasoning_output_tokens);
      const uncachedIn = Math.max(0, rawIn - cachedIn);
      const respTok = Math.max(0, outTok - thinkTok);
      const totalPrompt = uncachedIn + cachedIn;
      const totalTok = totalPrompt + outTok;
      const cacheHitPct = totalPrompt > 0 ? roundMetric((cachedIn / totalPrompt) * 100, 1) : 0;

      const stepModel = String(payload.model || currentModel || '').trim();
      if (stepModel) currentModel = stepModel;
      const turnId = String(payload.turn_id || currentTurnId || '');
      const mInfo = resolver({
        modelKey: stepModel,
        responseModel: stepModel,
        createdAtMs: tsMs || st.mtimeMs,
      });
      const { prettyName, prettyShort } = formatDisplayModelMeta(stepModel, mInfo);
      const timing = buildStepTimingFields(stepRequestStartMs, tsMs, outTok);
      const splitCosts = computeSplitStepCosts(uncachedIn, cachedIn, outTok, mInfo.pricing);
      const stepCostUsd = computeStepCost(
        {
          inputTokens: uncachedIn,
          cacheReadTokens: cachedIn,
          outputTokens: outTok,
          createdAtMs: tsMs || st.mtimeMs,
        },
        mInfo.pricing
      );
      const isTurnStart = !currentTurnFirstStepSeen;
      currentTurnFirstStepSeen = true;

      const stepObj = {
        stepIndex: steps.length + 1,
        turnIndex: Math.max(1, turnIndex),
        turnId,
        isTurnStart,
        turnPrompt: currentTurnPrompt,
        turnPromptClean: currentTurnPrompt,
        responseId: respId,
        createdAt: obj.timestamp || new Date(tsMs || st.mtimeMs).toISOString(),
        createdAtMs: tsMs || st.mtimeMs,
        modelKey: stepModel,
        responseModel: stepModel,
        modelShort: prettyShort,
        modelLabel: prettyName,
        modelUpstream: stepModel || mInfo.upstream || '',
        baseModelShort: prettyShort,
        baseModelLabel: prettyName,
        family: mInfo.family || 'GPT',
        hasKnownModel: Boolean(stepModel),
        effort: currentEffort,
        inputTokens: uncachedIn,
        cacheReadTokens: cachedIn,
        cacheWriteTokens: cacheWrite,
        outputTokens: outTok,
        thinkingTokens: thinkTok,
        responseTokens: respTok,
        contextTokens: totalTok,
        totalTokens: totalTok,
        cacheHitPct,
        hasToolCalls: stepHasToolCalls,
        nativeTtftSec: null,
        ttftSec: null,
        ...timing,
        isComplete: true,
        measurementVersion: MEASUREMENT_VERSION,
        costUsd: stepCostUsd,
        ...splitCosts,
        isCompactionStep: false,
        userPrompt: currentTurnPrompt,
        toolSummary: lastTurnToolSummary,
      };

      const stepIdx = steps.length;
      steps.push(stepObj);
      if (turnId) {
        let arr = turnStepsIndexMap.get(turnId);
        if (!arr) {
          arr = [];
          turnStepsIndexMap.set(turnId, arr);
        }
        arr.push(stepIdx);
      }
      // 重置本步瞬态标记；若下一步没有 tool_call_output（极少数连续纯模型响应），以本步结束时刻兜底
      stepRequestStartMs = tsMs || stepRequestStartMs;
      stepHasToolCalls = false;
      stepReasoningEndMs = 0;
      lastTurnToolSummary = '';
      continue;
    }

    if (type === 'event_msg') {
      const evType = payload.type;
      if (evType === 'task_started') {
        turnIndex += 1;
        currentTurnId = String(payload.turn_id || `turn_${turnIndex}`);
        currentTurnStartedMs = parseIsoMs(payload.started_at) || tsMs;
        currentTurnFirstStepSeen = false;
        stepRequestStartMs = currentTurnStartedMs;
        stepHasToolCalls = false;
        stepReasoningEndMs = 0;
        activeTurnOpen = true;
        activeTurnStartedMs = currentTurnStartedMs;
        lastActivityKind = 'thinking';
        if (safeNum(payload.model_context_window) > 0) {
          modelContextWindow = safeNum(payload.model_context_window);
        }
      } else if (evType === 'task_complete' || evType === 'turn_aborted') {
        activeTurnOpen = false;
        lastActivityKind = '';
        if (evType === 'task_complete') {
          const turnId = String(payload.turn_id || currentTurnId || '');
          const durMs = safeNum(payload.duration_ms);
          const ttftMs = safeNum(payload.time_to_first_token_ms);
          const indices = turnStepsIndexMap.get(turnId) || [];
          if (indices.length > 0) {
            const totalDurSec = durMs > 0 ? durMs / 1000 : 0;
            const ttftSec = ttftMs > 0 ? roundMetric(ttftMs / 1000, 3) : null;

            // 将官方精确 TTFT 写入本 Turn 第一个非压缩步骤的 nativeTtftSec 与 ttftSec
            const firstStep = steps[indices[0]];
            if (firstStep && !firstStep.isCompactionStep) {
              // 仅对缺乏逐事件精确耗时的步骤（例如极老日志无 user/tool_output 时间戳）用 task_complete.duration_ms 兜底
              if (firstStep.totalDurationSec === null && totalDurSec > 0 && indices.length === 1) {
                const durRounded = roundMetric(totalDurSec, 3);
                firstStep.totalDurationSec = durRounded;
                firstStep.outputDurationSec = durRounded;
                if (firstStep.outputTokens > 0 && totalDurSec >= MIN_SPEED_DURATION_SECONDS) {
                  const tps = roundMetric(firstStep.outputTokens / totalDurSec, 1);
                  firstStep.tokPerSec = tps;
                  firstStep.totalTokPerSec = tps;
                  firstStep.speedSampleEligible = firstStep.outputTokens >= MIN_MEAN_OUTPUT_TOKENS;
                  firstStep.speedReason = firstStep.speedSampleEligible ? 'request_total' : 'short_output';
                  firstStep.selectedSpeedReason = firstStep.speedReason;
                }
              }
              if (
                ttftSec !== null &&
                (firstStep.totalDurationSec === null || ttftSec <= firstStep.totalDurationSec + 0.05)
              ) {
                firstStep.nativeTtftSec = ttftSec;
                firstStep.ttftSec = ttftSec;
              }
            }
          }
        }
      } else if (evType === 'token_count') {
        const info = payload.info && typeof payload.info === 'object' ? payload.info : null;
        if (info && safeNum(info.model_context_window) > 0) {
          modelContextWindow = safeNum(info.model_context_window);
        }
        // 兼容旧版 Codex 日志（无 token_usage_record 时从 token_count.last_token_usage 提取步骤）
        if (info && info.last_token_usage && seenResponseIds.size === 0) {
          const tot = safeNum(info.total_token_usage?.total_tokens);
          if (tot > lastTokenCountTotal) {
            lastTokenCountTotal = tot;
            const lu = info.last_token_usage;
            const rawIn = safeNum(lu.input_tokens);
            const cachedIn = safeNum(lu.cached_input_tokens);
            const outTok = safeNum(lu.output_tokens);
            const thinkTok = safeNum(lu.reasoning_output_tokens);
            const uncachedIn = Math.max(0, rawIn - cachedIn);
            const totalPrompt = uncachedIn + cachedIn;
            const totalTok = totalPrompt + outTok;
            const cacheHitPct = totalPrompt > 0 ? roundMetric((cachedIn / totalPrompt) * 100, 1) : 0;
            const mInfo = resolver({
              modelKey: currentModel,
              responseModel: currentModel,
              createdAtMs: tsMs || st.mtimeMs,
            });
            const { prettyName, prettyShort } = formatDisplayModelMeta(currentModel, mInfo);
            const timing = buildStepTimingFields(stepRequestStartMs, tsMs, outTok);
            const splitCosts = computeSplitStepCosts(uncachedIn, cachedIn, outTok, mInfo.pricing);
            const isTurnStart = !currentTurnFirstStepSeen;
            currentTurnFirstStepSeen = true;
            const stepIdx = steps.length;
            steps.push({
              stepIndex: steps.length + 1,
              turnIndex: Math.max(1, turnIndex),
              turnId: currentTurnId,
              isTurnStart,
              turnPrompt: currentTurnPrompt,
              turnPromptClean: currentTurnPrompt,
              responseId: `tc_${i}_${tot}`,
              createdAt: obj.timestamp || new Date(tsMs || st.mtimeMs).toISOString(),
              createdAtMs: tsMs || st.mtimeMs,
              modelKey: currentModel,
              responseModel: currentModel,
              modelShort: prettyShort,
              modelLabel: prettyName,
              modelUpstream: currentModel || mInfo.upstream || '',
              baseModelShort: prettyShort,
              baseModelLabel: prettyName,
              family: mInfo.family || 'GPT',
              hasKnownModel: Boolean(currentModel),
              effort: currentEffort,
              inputTokens: uncachedIn,
              cacheReadTokens: cachedIn,
              cacheWriteTokens: safeNum(lu.cache_write_input_tokens),
              outputTokens: outTok,
              thinkingTokens: thinkTok,
              responseTokens: Math.max(0, outTok - thinkTok),
              contextTokens: totalTok,
              totalTokens: totalTok,
              cacheHitPct,
              hasToolCalls: stepHasToolCalls,
              nativeTtftSec: null,
              ttftSec: null,
              ...timing,
              isComplete: true,
              measurementVersion: MEASUREMENT_VERSION,
              costUsd: computeStepCost(
                {
                  inputTokens: uncachedIn,
                  cacheReadTokens: cachedIn,
                  outputTokens: outTok,
                  createdAtMs: tsMs || st.mtimeMs,
                },
                mInfo.pricing
              ),
              ...splitCosts,
              isCompactionStep: false,
              userPrompt: currentTurnPrompt,
              toolSummary: lastTurnToolSummary,
            });
            if (currentTurnId) {
              let arr = turnStepsIndexMap.get(currentTurnId);
              if (!arr) {
                arr = [];
                turnStepsIndexMap.set(currentTurnId, arr);
              }
              arr.push(stepIdx);
            }
            stepRequestStartMs = tsMs || stepRequestStartMs;
            stepHasToolCalls = false;
            stepReasoningEndMs = 0;
          }
        }
        // 提取官方配额限额快照（5h primary + 7d secondary + credits）
        const rl = payload.rate_limits;
        if (rl && typeof rl === 'object') {
          const limitId = String(rl.limit_id || 'codex').trim().toLowerCase() || 'codex';
          const prev = rateLimitsLatest.get(limitId);
          if (!prev || (tsMs || st.mtimeMs) >= prev.updatedAtMs) {
            rateLimitsLatest.set(limitId, {
              limitId,
              limitName: rl.limit_name || null,
              planType: rl.plan_type || '',
              primary: rl.primary || null,
              secondary: rl.secondary || null,
              credits: rl.credits || null,
              updatedAtMs: tsMs || st.mtimeMs,
            });
          }
        }
      }
    }
  }

  // 根据文件名回退提取 sessionId
  if (!sessionId) {
    const fn = basename(filePath).replace(/\.jsonl(?:\.zst)?$/i, '');
    const m = fn.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    sessionId = m ? m[1] : fn;
  }

  // 对极少数仍缺失耗时的单步，仅在同一 turn 相邻步骤间隔 <= 120s 时作轻量兜底
  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    if (step.isCompactionStep || step.totalDurationSec !== null || step.outputTokens <= 0) continue;
    const prev = idx > 0 ? steps[idx - 1] : null;
    if (prev && prev.turnId === step.turnId && step.createdAtMs > prev.createdAtMs) {
      const dtSec = (step.createdAtMs - prev.createdAtMs) / 1000;
      if (dtSec >= MIN_SPEED_DURATION_SECONDS && dtSec <= 120) {
        const tps = roundMetric(step.outputTokens / dtSec, 1);
        step.totalDurationSec = roundMetric(dtSec, 3);
        step.outputDurationSec = roundMetric(dtSec, 3);
        step.tokPerSec = tps;
        step.totalTokPerSec = tps;
        step.speedSampleEligible = step.outputTokens >= MIN_MEAN_OUTPUT_TOKENS;
        step.speedReason = step.speedSampleEligible ? 'request_total' : 'short_output';
        step.selectedSpeedReason = step.speedReason;
      }
    }
  }

  const parsed = {
    filePath,
    sessionId,
    cwd,
    originator,
    source,
    cliVersion,
    accountId,
    currentModel,
    currentEffort,
    modelContextWindow,
    steps,
    ctxEst,
    rateLimitsLatest,
    activeTurnOpen,
    activeTurnStartedMs,
    lastToolName,
    lastActivityKind,
    lastEventMs: lastEventMs || st.mtimeMs,
    mtimeMs: st.mtimeMs,
    size: st.size,
  };

  fileParseCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  diskParseCacheDirty = true;
  return parsed;
}

/**
 * 读取 `~/.codex/session_index.jsonl` 获取 Codex 官方友好会话标题（对已归档会话尤其重要）。
 */
export function loadSessionIndexTitles(indexFile = CODEX_SESSION_INDEX_FILE) {
  const titles = new Map();
  try {
    if (!existsSync(indexFile)) return titles;
    const raw = readFileSync(indexFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s[0] !== '{') continue;
      try {
        const obj = JSON.parse(s);
        const id = String(obj.id || obj.session_id || obj.thread_id || '').trim().toLowerCase();
        const name = String(obj.thread_name || obj.title || '').trim();
        if (id && name) titles.set(id, name);
      } catch {
        // ignore bad line
      }
    }
  } catch {
    // ignore
  }
  return titles;
}

/**
 * 读取 SQLite 线程元数据与 `session_index.jsonl`（标题、工作区、归档状态、子代理关系与活跃运行态）。
 */
function loadSqliteThreadMetadata() {
  const byId = new Map();
  const spawnParentByChild = new Map();
  const activeTurnThreads = new Set();
  const indexTitles = loadSessionIndexTitles();

  // 1. state_5.sqlite（本地真实 Codex 线程权威索引）
  withReadOnlySqliteDb(CODEX_STATE_DB_FILE, (stateDb) => {
    try {
      const rows = stateDb
        .prepare(
          `SELECT id, title, cwd, archived, tokens_used, model, reasoning_effort,
                  created_at, updated_at, first_user_message, originator, source, rollout_path
           FROM threads`
        )
        .all();
      for (const r of rows) {
        const id = String(r.id || '').trim();
        if (!id) continue;
        const key = id.toLowerCase();
        byId.set(key, {
          id,
          title: indexTitles.get(key) || cleanUserPrompt(r.title || r.first_user_message || ''),
          cwd: normalizeWindowsPath(r.cwd || ''),
          archived: Boolean(r.archived),
          tokensUsed: safeNum(r.tokens_used),
          model: String(r.model || ''),
          effort: String(r.reasoning_effort || ''),
          createdAtMs: parseIsoMs(r.created_at),
          updatedAtMs: parseIsoMs(r.updated_at),
          originator: String(r.originator || ''),
          source: String(r.source || ''),
          rolloutPath: normalizeWindowsPath(r.rollout_path || ''),
          hasLocalState: true,
        });
      }
    } catch {
      // ignore schema drift
    }
    try {
      const edges = stateDb.prepare('SELECT * FROM thread_spawn_edges').all();
      for (const e of edges) {
        const parent = String(e.parent_thread_id || e.parent_id || '').trim();
        const child = String(e.child_thread_id || e.child_id || '').trim();
        if (parent && child) {
          spawnParentByChild.set(child.toLowerCase(), parent);
        }
      }
    } catch {
      // ignore
    }
  });

  // 2. sqlite/codex.db（仅补充已有本地线程的中文 display_title 与活跃轮次；不把无本地文件的纯云端 ChatGPT 网页聊天混入本地 Codex 会话）
  withReadOnlySqliteDb(CODEX_SQLITE_DB_FILE, (codexDb) => {
    try {
      const rows = codexDb
        .prepare(
          `SELECT thread_id, display_title, cwd, source_created_at, source_updated_at, originator
           FROM local_thread_catalog`
        )
        .all();
      for (const r of rows) {
        const tid = String(r.thread_id || '').trim();
        if (!tid) continue;
        const key = tid.toLowerCase();
        const existing = byId.get(key);
        if (!existing) {
          // 仅记录活跃标题/目录索引供磁盘 rollout 文件回查，不凭空作为无步骤空会话输出
          if (r.display_title || r.cwd) {
            byId.set(key, {
              id: tid,
              title: String(r.display_title || indexTitles.get(key) || '').trim(),
              cwd: normalizeWindowsPath(r.cwd || ''),
              originator: String(r.originator || ''),
              updatedAtMs: parseIsoMs(r.source_updated_at),
              hasLocalState: false,
            });
          }
          continue;
        }
        if (r.display_title && String(r.display_title).trim()) {
          existing.title = String(r.display_title).trim();
        }
        if (r.cwd && !existing.cwd) existing.cwd = normalizeWindowsPath(r.cwd);
        if (r.originator && !existing.originator) existing.originator = String(r.originator);
        const upd = parseIsoMs(r.source_updated_at);
        if (upd > (existing.updatedAtMs || 0)) existing.updatedAtMs = upd;
      }
    } catch {
      // ignore
    }
    try {
      const activeRows = codexDb.prepare('SELECT thread_id FROM active_chat_turns').all();
      for (const ar of activeRows) {
        if (ar?.thread_id) activeTurnThreads.add(String(ar.thread_id).toLowerCase());
      }
    } catch {
      // ignore
    }
  });

  // 用 session_index.jsonl 补充缺失标题
  for (const [key, name] of indexTitles.entries()) {
    const existing = byId.get(key);
    if (existing && !existing.title) {
      existing.title = name;
    }
  }

  return { byId, spawnParentByChild, activeTurnThreads, indexTitles };
}

/**
 * 结合真实最新输入 Token 校准 10 通道上下文窗口构成。
 */
function buildCalibratedContext(latestStep, ctxEst, contextLimit) {
  const realPromptTokens = latestStep
    ? safeNum(latestStep.inputTokens) + safeNum(latestStep.cacheReadTokens)
    : 0;
  const usedTokens = realPromptTokens || safeNum(latestStep?.contextTokens);
  const limit = safeNum(contextLimit, DEFAULT_CONTEXT_WINDOW) || DEFAULT_CONTEXT_WINDOW;
  const usedPct = limit > 0 ? roundMetric(Math.min(100, (usedTokens / limit) * 100), 1) : 0;

  // 若无估算值，按经验比例兜底；有估算值则按真实 usedTokens 等比例缩放
  const rawChannels = {
    assistantTokens: Math.max(0, Math.round(ctxEst.assistant || 0)),
    toolResultsTokens: Math.max(0, Math.round(ctxEst.toolResults || 0)),
    userInputTokens: Math.max(0, Math.round(ctxEst.userInput || 0)),
    subagentTokens: Math.max(0, Math.round(ctxEst.subagent || 0)),
    checkpointTokens: Math.max(0, Math.round(ctxEst.checkpoint || 0)),
    systemPromptTokens: Math.max(0, Math.round(ctxEst.systemPrompt || 0)),
    systemToolsTokens: Math.max(0, Math.round(ctxEst.systemTools || 0)),
    mcpToolsTokens: Math.max(0, Math.round(ctxEst.mcpTools || 0)),
    skillsTokens: Math.max(0, Math.round(ctxEst.skills || 0)),
    rulesTokens: Math.max(0, Math.round(ctxEst.rules || 0)),
  };

  const sumEst = Object.values(rawChannels).reduce((a, b) => a + b, 0);
  const scaled = { ...rawChannels };
  if (usedTokens > 0 && sumEst > 0) {
    const ratio = usedTokens / sumEst;
    for (const k of Object.keys(scaled)) {
      scaled[k] = Math.round(scaled[k] * ratio);
    }
  } else if (usedTokens > 0) {
    scaled.systemPromptTokens = Math.round(usedTokens * 0.14);
    scaled.systemToolsTokens = Math.round(usedTokens * 0.08);
    scaled.userInputTokens = Math.round(usedTokens * 0.18);
    scaled.assistantTokens = Math.round(usedTokens * 0.25);
    scaled.toolResultsTokens = Math.max(
      0,
      usedTokens -
        scaled.systemPromptTokens -
        scaled.systemToolsTokens -
        scaled.userInputTokens -
        scaled.assistantTokens
    );
  }

  return {
    usedTokens,
    totalTokens: usedTokens,
    limitTokens: limit,
    contextLimit: limit,
    usedPct: usedPct ?? 0,
    remainingTokens: Math.max(0, limit - usedTokens),
    ...scaled,
    messagesTokens: scaled.userInputTokens,
    isEstimated: true,
  };
}

/**
 * 扫描全部本地 Codex 会话并刷新 `trajectoryCacheStore`。
 *
 * @param {{ force?: boolean }} [options={}]
 */
export function scanCodexLocalData({ force = false } = {}) {
  const nowMs = Date.now();
  if (!force && lastScanResult && nowMs - lastScanAtMs < 1200) {
    return lastScanResult;
  }

  const accountIdentity = readCurrentCodexAccountIdentity();
  const modelsCatalog = loadCodexModelsCatalog();
  const modelResolver = createStepModelResolver();
  const { byId: sqlMetaById, spawnParentByChild, activeTurnThreads, indexTitles } =
    loadSqliteThreadMetadata();

  const jsonlFiles = [
    ...collectRolloutFiles(CODEX_SESSIONS_DIR),
    ...collectRolloutFiles(CODEX_ARCHIVED_SESSIONS_DIR),
  ];
  const activeFileSet = new Set(jsonlFiles);

  // 合并相同 sessionId 的多个分段 rollout 文件
  const mergedBySession = new Map();
  const globalRateLimits = new Map();

  for (const fp of jsonlFiles) {
    let parsed;
    try {
      parsed = parseCodexRolloutFile(fp, { modelResolver });
    } catch {
      continue;
    }

    // 汇总全局最新 rate_limits
    for (const [lid, rl] of parsed.rateLimitsLatest.entries()) {
      const prev = globalRateLimits.get(lid);
      if (!prev || rl.updatedAtMs >= prev.updatedAtMs) {
        globalRateLimits.set(lid, rl);
      }
    }

    const key = parsed.sessionId.toLowerCase();
    let bucket = mergedBySession.get(key);
    if (!bucket) {
      bucket = {
        sessionId: parsed.sessionId,
        cwd: parsed.cwd,
        originator: parsed.originator,
        source: parsed.source,
        cliVersion: parsed.cliVersion,
        accountId: parsed.accountId,
        modelContextWindow: parsed.modelContextWindow,
        currentModel: parsed.currentModel,
        currentEffort: parsed.currentEffort,
        files: [],
        allSteps: [],
        seenResp: new Set(),
        latestParsed: parsed,
      };
      mergedBySession.set(key, bucket);
    }

    bucket.files.push(fp);
    if (!bucket.cwd && parsed.cwd) bucket.cwd = parsed.cwd;
    if (!bucket.originator && parsed.originator) bucket.originator = parsed.originator;
    if (parsed.modelContextWindow > bucket.modelContextWindow) {
      bucket.modelContextWindow = parsed.modelContextWindow;
    }
    if (parsed.lastEventMs >= bucket.latestParsed.lastEventMs) {
      bucket.latestParsed = parsed;
      if (parsed.currentModel) bucket.currentModel = parsed.currentModel;
      if (parsed.currentEffort) bucket.currentEffort = parsed.currentEffort;
    }

    for (const st of parsed.steps) {
      const rid = st.responseId || `${st.createdAtMs}:${st.totalTokens}:${st.stepIndex}`;
      if (bucket.seenResp.has(rid)) continue;
      bucket.seenResp.add(rid);
      bucket.allSteps.push(st);
    }
  }

  persistDiskParseCacheIfDirty(activeFileSet);

  // 把 state_5.sqlite 中存在、磁盘上确实已无任何 .jsonl/.jsonl.zst 文件的真实本地线程补充到列表；
  // 跳过仅存在于 codex.db 的纯云端 ChatGPT 网页聊天（hasLocalState === false）。
  for (const [key, meta] of sqlMetaById.entries()) {
    if (mergedBySession.has(key)) continue;
    if (!meta.hasLocalState) continue;
    if (!meta.tokensUsed) continue;
    const resolvedModel = meta.model || 'gpt-6.3-astra';
    const mInfo = modelResolver({
      modelKey: resolvedModel,
      responseModel: resolvedModel,
      createdAtMs: meta.updatedAtMs || nowMs,
    });
    // 按 Codex 真实长对话统计分布估算（~95% 缓存命中 / 3% 未缓存输入 / 2% 输出），并同步计算真实等效费用
    const estInput = Math.round(meta.tokensUsed * 0.03);
    const estCacheRead = Math.round(meta.tokensUsed * 0.95);
    const estOutput = Math.max(0, meta.tokensUsed - estInput - estCacheRead);
    const estCost = computeStepCost(
      {
        inputTokens: estInput,
        cacheReadTokens: estCacheRead,
        outputTokens: estOutput,
        createdAtMs: meta.updatedAtMs || nowMs,
      },
      mInfo.pricing
    );
    const fallbackSteps = [
      {
        stepIndex: 1,
        turnIndex: 1,
        turnId: 'archived_summary',
        responseId: `arch_${meta.id}`,
        createdAt: new Date(meta.updatedAtMs || nowMs).toISOString(),
        createdAtMs: meta.updatedAtMs || nowMs,
        modelKey: resolvedModel,
        responseModel: resolvedModel,
        modelShort: mInfo.short || resolvedModel,
        modelLabel: mInfo.label || resolvedModel,
        modelUpstream: resolvedModel || mInfo.upstream || '',
        baseModelShort: mInfo.baseShort || mInfo.short || resolvedModel,
        baseModelLabel: mInfo.baseLabel || mInfo.label || resolvedModel,
        family: mInfo.family || 'GPT',
        hasKnownModel: Boolean(meta.model),
        effort: meta.effort || '',
        inputTokens: estInput,
        cacheReadTokens: estCacheRead,
        cacheWriteTokens: 0,
        outputTokens: estOutput,
        thinkingTokens: 0,
        responseTokens: estOutput,
        contextTokens: Math.min(meta.tokensUsed, resolveCodexModelContextLimit(resolvedModel)),
        totalTokens: meta.tokensUsed,
        cacheHitPct: estInput + estCacheRead > 0 ? roundMetric((estCacheRead / (estInput + estCacheRead)) * 100, 1) : 0,
        hasToolCalls: false,
        nativeTtftSec: null,
        ttftSec: null,
        thinkingDurationSec: null,
        totalDurationSec: null,
        outputDurationSec: null,
        tokPerSec: null,
        selectedSpeedReason: null,
        costUsd: estCost,
        inCostUsd: mInfo.pricing ? roundMetric((estInput / 1_000_000) * mInfo.pricing.input, 6) : null,
        cacheCostUsd: mInfo.pricing ? roundMetric((estCacheRead / 1_000_000) * mInfo.pricing.cache, 6) : null,
        outCostUsd: mInfo.pricing ? roundMetric((estOutput / 1_000_000) * mInfo.pricing.output, 6) : null,
        isCompactionStep: false,
        isTurnStart: true,
        turnPrompt: meta.title || '',
        turnPromptClean: meta.title || '',
        userPrompt: meta.title || '',
        toolSummary: 'Archived summary',
      },
    ];
    mergedBySession.set(key, {
      sessionId: meta.id,
      cwd: meta.cwd || '',
      originator: meta.originator || 'Codex Desktop',
      source: meta.source || 'vscode',
      cliVersion: '',
      accountId: '',
      modelContextWindow: resolveCodexModelContextLimit(resolvedModel),
      currentModel: resolvedModel,
      currentEffort: meta.effort || '',
      files: meta.rolloutPath && existsSync(meta.rolloutPath) ? [meta.rolloutPath] : [],
      allSteps: fallbackSteps,
      seenResp: new Set(),
      latestParsed: {
        ctxEst: {},
        activeTurnOpen: false,
        activeTurnStartedMs: 0,
        lastToolName: '',
        lastActivityKind: '',
        lastEventMs: meta.updatedAtMs || nowMs,
        mtimeMs: meta.updatedAtMs || nowMs,
      },
      archived: meta.archived,
    });
  }

  const sessions = [];
  for (const [key, bucket] of mergedBySession.entries()) {
    const sqlMeta = sqlMetaById.get(key) || null;
    const steps = bucket.allSteps.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
    for (let i = 0; i < steps.length; i++) {
      steps[i].stepIndex = i + 1;
    }

    const latestStep = steps.length > 0 ? steps[steps.length - 1] : null;
    const firstPrompt = steps.find((s) => s.userPrompt)?.userPrompt || '';
    const cwd = bucket.cwd || sqlMeta?.cwd || '';
    const rawTitle =
      sqlMeta?.title ||
      indexTitles.get(key) ||
      firstPrompt ||
      (cwd ? formatCodexWorkspaceDisplayName(cwd) : `Codex ${bucket.sessionId.slice(0, 8)}`);
    const isArchived = Boolean(
      bucket.archived ||
        sqlMeta?.archived ||
        (bucket.files.length > 0 &&
          bucket.files.every((f) => String(f).toLowerCase().includes('archived_sessions')))
    );
    const title = rawTitle;
    const workspaceDisplayName = formatCodexWorkspaceDisplayName(cwd, title);
    const workspaceUri = pathToFileUri(cwd);
    const appSource = mapOriginatorToAppSource(
      bucket.originator || sqlMeta?.originator,
      bucket.source || sqlMeta?.source
    );
    const lastModifiedMs = Math.max(
      bucket.latestParsed?.lastEventMs || 0,
      sqlMeta?.updatedAtMs || 0,
      latestStep?.createdAtMs || 0
    );
    const isRunning =
      activeTurnThreads.has(key) ||
      Boolean(
        bucket.latestParsed?.activeTurnOpen &&
          nowMs - (bucket.latestParsed?.mtimeMs || 0) <= RUNNING_STALE_MS
      );

    const parentId = spawnParentByChild.get(key) || '';
    const contextLimit =
      bucket.modelContextWindow ||
      resolveCodexModelContextLimit(bucket.currentModel || latestStep?.modelKey);
    const context = buildCalibratedContext(latestStep, bucket.latestParsed?.ctxEst || {}, contextLimit);

    const liveActivity = isRunning
      ? {
          kind: bucket.latestParsed?.lastActivityKind || 'thinking',
          label: bucket.latestParsed?.lastToolName
            ? `Running ${bucket.latestParsed.lastToolName}`
            : 'Thinking',
          detail: bucket.latestParsed?.lastToolName || '',
          startedAtMs: bucket.latestParsed?.activeTurnStartedMs || lastModifiedMs,
        }
      : null;

    const sessionObj = {
      cascadeId: bucket.sessionId,
      title,
      cwd,
      workspaceDisplayName,
      workspaceUri,
      appSource,
      accountName: accountIdentity.email || accountIdentity.accountId || '',
      parentConversationId: parentId,
      rootConversationId: parentId || bucket.sessionId,
      archived: isArchived,
      status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE',
      isRunning,
      liveActivity,
      stepCount: steps.length,
      totalStepCount: steps.length,
      lastModifiedMs,
      lastModifiedTime: new Date(lastModifiedMs || nowMs).toISOString(),
      model: bucket.currentModel || latestStep?.modelKey || '',
      effort: bucket.currentEffort || latestStep?.effort || '',
      contextLimit,
      context,
      files: bucket.files,
      steps,
    };

    sessions.push(sessionObj);

    // 同步至 trajectoryCacheStore，直接驱动 usage-aggregator.mjs
    setCachedTrajectory(bucket.sessionId, {
      cascadeId: bucket.sessionId,
      title,
      workspaceUri,
      appSource,
      accountName: sessionObj.accountName,
      parentConversationId: parentId,
      rootConversationId: sessionObj.rootConversationId,
      lastModifiedMs,
      steps,
    });
  }

  sessions.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));

  lastScanAtMs = nowMs;
  lastScanResult = {
    scannedAtMs: nowMs,
    accountIdentity,
    modelsCatalog,
    sessions,
    globalRateLimits,
  };
  return lastScanResult;
}

export function clearCodexScannerCache() {
  fileParseCache.clear();
  diskParseCacheLoaded = false;
  diskParseCacheDirty = false;
  lastScanAtMs = 0;
  lastScanResult = null;
}
