/**
 * @fileoverview Codex 多账号加密保管库、配额查询、历史趋势与一键切换引擎 (`codex-accounts.mjs`)。
 *
 * 完整复刻 O-monitor 多账号后端契约：
 * - 支持 `list`、`capture`（保存当前 `~/.codex/auth.json`）、`save`（导入单条/批量凭证）、`remove`、`quota`、`scheduleSwitch`；
 * - 支持 AES-256-GCM 密文落盘 + 可选二级密码 (`setPassword`/`changePassword`/`disablePassword`/`unlockVault`/`lockVault`/`resetVault`)；
 * - 支持 OpenAI ChatGPT `wham/usage` 实时查额度（当前账号默认优先复用本地日志 `rate_limits` 零风控）及配额趋势记录；
 * - 支持原子写入 `~/.codex/auth.json` 切换账号并可选安全重启 Codex Desktop（含失败自动回滚）。
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import {
  ACCOUNT_VAULT_FILE,
  CODEX_AUTH_FILE,
  loadJson,
  loadSettings,
  saveJson,
} from './config.mjs';
import {
  checkVaultUnlockCooldown,
  createVaultSecurityMetadata,
  decryptVaultEntryCredential,
  decryptVaultMasterCredential,
  encryptVaultEntryCredential,
  encryptVaultMasterCredential,
  getUnlockedVaultSessionKey,
  isEncryptedVaultCredential,
  isMasterEncryptedVaultCredential,
  isVaultSessionUnlocked,
  issueAccountActionNonce,
  lockVaultSession,
  normalizeVaultPassword,
  recordVaultUnlockFailure,
  resetVaultUnlockFailures,
  setUnlockedVaultSessionKey,
  verifyAccountActionNonce,
  verifyVaultPassword,
} from './account-vault-crypto.mjs';
import {
  getAccountQuotaHistoryPayload,
  recordAccountQuotaSnapshot,
  removeAccountQuotaHistory,
} from './account-quota-history.mjs';
import {
  decodeJwtPayloadSafe,
  readCurrentCodexAccountIdentity,
  scanCodexLocalData,
} from './codex-scanner.mjs';
import { buildCodexQuotaPoolItem } from './codex-quota.mjs';
import { writeTextFileAtomicSync } from './fs-atomic.mjs';
import { isRiskyFeaturesGateOpen } from '../shared/settings-normalization.mjs';

const MAX_CREDENTIAL_BYTES = 128 * 1024;
const CHATGPT_USAGE_API_URL = 'https://chatgpt.com/backend-api/wham/usage';

/** 本地机器派生主密钥（零外部依赖，跨重启稳定加密存储，不存明文） */
function deriveLocalMasterKey() {
  let user = 'local';
  try {
    user = userInfo().username || 'local';
  } catch {
    // ignore
  }
  const salt = `o-monitor-codex-vault-master-v1:${hostname()}:${user}:${ACCOUNT_VAULT_FILE}`;
  return createHash('sha256').update(salt, 'utf8').digest();
}

const LOCAL_MASTER_KEY = deriveLocalMasterKey();

const loginSessions = new Map();
const quotaCacheByEmail = new Map();
let switchState = { busy: false, status: 'idle', targetEmail: '', error: '' };

function defaultVaultDoc() {
  return {
    version: 1,
    security: {
      passphraseEnabled: false,
      salt: '',
      verifier: '',
      kdf: null,
    },
    accounts: {},
  };
}

function loadVaultDoc() {
  if (!existsSync(ACCOUNT_VAULT_FILE)) return defaultVaultDoc();
  const raw = loadJson(ACCOUNT_VAULT_FILE, null);
  if (raw?.version !== 1 || !raw.accounts || typeof raw.accounts !== 'object' ||
      Array.isArray(raw.accounts) || typeof raw.security?.passphraseEnabled !== 'boolean') {
    throw new Error('vault_unreadable');
  }
  return {
    version: 1,
    security: {
      passphraseEnabled: Boolean(raw.security?.passphraseEnabled),
      salt: String(raw.security?.salt || ''),
      verifier: String(raw.security?.verifier || ''),
      kdf: raw.security?.kdf || null,
    },
    accounts: raw.accounts && typeof raw.accounts === 'object' ? { ...raw.accounts } : {},
  };
}

function saveVaultDoc(doc) {
  if (!saveJson(ACCOUNT_VAULT_FILE, doc)) throw new Error('vault_write_failed');
}

function encryptCredentialPayload(doc, plainJsonStr) {
  if (doc.security.passphraseEnabled) {
    const key = getUnlockedVaultSessionKey();
    if (!key) {
      const err = new Error('vaultLocked');
      err.code = 'vaultLocked';
      throw err;
    }
    return encryptVaultEntryCredential(plainJsonStr, key);
  }
  return encryptVaultMasterCredential(plainJsonStr, LOCAL_MASTER_KEY);
}

function decryptCredentialPayload(doc, storedStr) {
  if (!storedStr || typeof storedStr !== 'string') return '';
  if (isEncryptedVaultCredential(storedStr)) {
    const key = getUnlockedVaultSessionKey();
    if (!key) {
      const err = new Error('vaultLocked');
      err.code = 'vaultLocked';
      throw err;
    }
    return decryptVaultEntryCredential(storedStr, key);
  }
  if (isMasterEncryptedVaultCredential(storedStr)) {
    return decryptVaultMasterCredential(storedStr, LOCAL_MASTER_KEY);
  }
  return storedStr;
}

/**
 * 解析用户粘贴的任意 Codex 凭证格式（完整 auth.json / tokens 对象 / JWT access_token / Refresh Token / API Key）。
 */
export function parseCodexCredentialInput(rawInput, fallbackEmail = '') {
  const rawStr = typeof rawInput === 'string' ? rawInput.trim() : JSON.stringify(rawInput || '');
  if (!rawStr) return null;
  if (Buffer.byteLength(rawStr, 'utf8') > MAX_CREDENTIAL_BYTES) {
    return { error: 'credentialTooLarge' };
  }

  let authObj = null;
  if (rawStr.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawStr);
      if (parsed && typeof parsed === 'object') {
        if (parsed.tokens || parsed.OPENAI_API_KEY || parsed.auth_mode) {
          authObj = parsed;
        } else if (parsed.access_token || parsed.refresh_token || parsed.id_token) {
          authObj = {
            auth_mode: 'chatgpt',
            OPENAI_API_KEY: null,
            tokens: {
              id_token: parsed.id_token || '',
              access_token: parsed.access_token || '',
              refresh_token: parsed.refresh_token || '',
              account_id: parsed.account_id || '',
            },
            last_refresh: parsed.last_refresh || new Date().toISOString(),
          };
        } else if (parsed.api_key || parsed.apiKey) {
          authObj = {
            auth_mode: 'api_key',
            OPENAI_API_KEY: String(parsed.api_key || parsed.apiKey),
            tokens: null,
          };
        }
      }
    } catch {
      return { error: 'invalidCredential' };
    }
  } else if (/^sk-[a-zA-Z0-9_\-]{16,}$/.test(rawStr)) {
    authObj = {
      auth_mode: 'api_key',
      OPENAI_API_KEY: rawStr,
      tokens: null,
    };
  } else if (rawStr.split('.').length === 3 && rawStr.length > 40) {
    // JWT access_token 或 id_token
    const claims = decodeJwtPayloadSafe(rawStr);
    if (!claims) return { error: 'invalidCredential' };
    authObj = {
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: claims.email ? rawStr : '',
        access_token: rawStr,
        refresh_token: '',
        account_id: claims['https://api.openai.com/auth']?.chatgpt_account_id || '',
      },
      last_refresh: new Date().toISOString(),
    };
  } else if (/^(?:rt_|1\/\/|eyJ)[a-zA-Z0-9._\-+/=]{16,}$/.test(rawStr)) {
    authObj = {
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: '',
        access_token: '',
        refresh_token: rawStr,
        account_id: '',
      },
      last_refresh: new Date().toISOString(),
    };
  }

  if (!authObj) return { error: 'invalidCredential' };

  // 提取身份信息
  const tokens = authObj.tokens && typeof authObj.tokens === 'object' ? authObj.tokens : {};
  const idClaims = decodeJwtPayloadSafe(tokens.id_token) || {};
  const accessClaims = decodeJwtPayloadSafe(tokens.access_token) || {};
  const authInfo =
    idClaims['https://api.openai.com/auth'] ||
    accessClaims['https://api.openai.com/auth'] ||
    {};
  const profileInfo = idClaims['https://api.openai.com/profile'] || {};

  let email = String(
    fallbackEmail || idClaims.email || profileInfo.email || authInfo.email || ''
  )
    .trim()
    .toLowerCase();
  const accountId = String(tokens.account_id || authInfo.chatgpt_account_id || '').trim();
  const planType = String(authInfo.chatgpt_plan_type || '').trim().toLowerCase();
  const name = String(idClaims.name || profileInfo.name || '').trim();

  if (!email) {
    if (authObj.OPENAI_API_KEY) {
      const suffix = createHash('sha256').update(String(authObj.OPENAI_API_KEY)).digest('hex').slice(0, 6);
      email = `apikey-${suffix}@openai.local`;
    } else if (accountId) {
      email = `${accountId.slice(0, 10)}@codex.local`;
    } else {
      const suffix = createHash('sha256').update(rawStr).digest('hex').slice(0, 6);
      email = `codex-${suffix}@codex.local`;
    }
  }

  return {
    email,
    name: name || email.split('@')[0],
    accountId,
    planType,
    authMode: String(authObj.auth_mode || (authObj.OPENAI_API_KEY ? 'api_key' : 'chatgpt')),
    authObj,
  };
}

/**
 * 构建当前登录账号的本地只读配额摘要（零网络、零风控）。
 */
function buildLocalQuotaSnapshotForCurrentAccount(email) {
  const scan = scanCodexLocalData();
  const pools = [];
  for (const rl of scan.globalRateLimits.values()) {
    const item = buildCodexQuotaPoolItem(rl);
    if (item.has5h || item.hasWeekly) pools.push(item);
  }
  if (pools.length === 0) return null;
  const planType = pools[0]?.planType || scan.accountIdentity.planType || 'plus';
  const tierName = planType ? `ChatGPT ${planType.charAt(0).toUpperCase()}${planType.slice(1)}` : 'Codex';
  const snapshot = {
    email,
    fetchedAt: new Date().toISOString(),
    tierId: planType,
    tierName,
    tierMultiplier: planType === 'pro' ? '20x' : planType === 'team' ? '5x' : '',
    pools,
    source: 'local',
  };
  quotaCacheByEmail.set(email.toLowerCase(), snapshot);
  recordAccountQuotaSnapshot(email, {
    pools,
    tierId: snapshot.tierId,
    tierName: snapshot.tierName,
    fetchedAtMs: Date.now(),
  });
  return snapshot;
}

/**
 * 可选在线查询 OpenAI ChatGPT `wham/usage` 获取实时配额。
 */
async function fetchOnlineCodexQuota(authObj, email) {
  const accessToken = String(authObj?.tokens?.access_token || '').trim();
  if (!accessToken) {
    return { error: 'oauthUnavailable' };
  }
  const accountId = String(authObj?.tokens?.account_id || '').trim();
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'User-Agent': 'CodexDesktop/26.1218',
  };
  if (accountId) {
    headers['ChatGPT-Account-Id'] = accountId;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const res = await fetch(CHATGPT_USAGE_API_URL, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      return { error: res.status === 401 || res.status === 403 ? 'credentialRejected' : 'quotaUnavailable' };
    }
    const json = await res.json();
    const rl = json?.rate_limit || json?.rate_limits || json;
    const primary = rl?.primary_window || rl?.primary || null;
    const secondary = rl?.secondary_window || rl?.secondary || null;
    const pool = buildCodexQuotaPoolItem({
      limitId: 'codex',
      limitName: 'Codex',
      planType: json?.plan_type || rl?.plan_type || '',
      primary: primary
        ? {
            used_percent: Number(primary.used_percent ?? 0),
            window_minutes: Math.round(Number(primary.limit_window_seconds || 18000) / 60),
            resets_at: Number(primary.reset_at || primary.resets_at || 0),
          }
        : null,
      secondary: secondary
        ? {
            used_percent: Number(secondary.used_percent ?? 0),
            window_minutes: Math.round(Number(secondary.limit_window_seconds || 604800) / 60),
            resets_at: Number(secondary.reset_at || secondary.resets_at || 0),
          }
        : null,
      credits: json?.credits || null,
      updatedAtMs: Date.now(),
    });
    const planType = String(json?.plan_type || '').toLowerCase() || 'plus';
    const snapshot = {
      email,
      fetchedAt: new Date().toISOString(),
      tierId: planType,
      tierName: `ChatGPT ${planType.charAt(0).toUpperCase()}${planType.slice(1)}`,
      tierMultiplier: planType === 'pro' ? '20x' : planType === 'team' ? '5x' : '',
      pools: pool.has5h || pool.hasWeekly ? [pool] : [],
      source: 'online',
    };
    quotaCacheByEmail.set(email.toLowerCase(), snapshot);
    recordAccountQuotaSnapshot(email, {
      pools: snapshot.pools,
      tierId: snapshot.tierId,
      tierName: snapshot.tierName,
      fetchedAtMs: Date.now(),
    });
    return snapshot;
  } catch {
    return { error: 'quotaUnavailable' };
  }
}

function buildAccountsStatePayload(doc, { extra = {} } = {}) {
  const settings = loadSettings();
  const riskOpen = isRiskyFeaturesGateOpen(settings);
  const current = readCurrentCodexAccountIdentity();
  const currentEmail = String(current.email || '').toLowerCase();

  // 确保当前账号的最新本地配额入缓存
  if (currentEmail && !quotaCacheByEmail.has(currentEmail)) {
    buildLocalQuotaSnapshotForCurrentAccount(currentEmail);
  }

  const accounts = Object.values(doc.accounts).map((rec) => {
    const addr = String(rec.email || '').toLowerCase();
    const cachedQ = quotaCacheByEmail.get(addr) || rec.lastQuota || null;
    return {
      email: rec.email,
      name: rec.name || rec.email.split('@')[0],
      accountId: rec.accountId || '',
      authMode: rec.authMode || 'chatgpt',
      tierId: cachedQ?.tierId || rec.planType || '',
      tierName: cachedQ?.tierName || (rec.planType ? `ChatGPT ${rec.planType}` : 'Codex'),
      tierMultiplier: cachedQ?.tierMultiplier || '',
      savedAt: rec.savedAt || '',
      isCurrent: Boolean(currentEmail && addr === currentEmail),
      quotas: cachedQ || null,
    };
  });

  const quotasMap = {};
  for (const acc of accounts) {
    if (acc.quotas) quotasMap[acc.email] = acc.quotas;
  }

  const security = {
    passphraseEnabled: Boolean(doc.security.passphraseEnabled),
    unlocked: !doc.security.passphraseEnabled || isVaultSessionUnlocked(),
    keyringAvailable: true,
  };

  return {
    ok: true,
    supported: true,
    riskLocked: !riskOpen,
    actionNonce: issueAccountActionNonce(),
    currentEmail: current.email || '',
    selectedEmail: current.email || '',
    accounts,
    quotas: quotasMap,
    quotaHistory: getAccountQuotaHistoryPayload(),
    security,
    passphraseRequired: Boolean(doc.security.passphraseEnabled && !isVaultSessionUnlocked()),
    keyringAvailable: true,
    switchState,
    ...extra,
  };
}

async function restartCodexDesktopWindows() {
  if (process.platform !== 'win32') {
    return { ok: true, skipped: true };
  }
  const { relaunchCodexWithDebugging } = await import('./codex-window-bridge.mjs');
  return relaunchCodexWithDebugging();
}

/**
 * 处理 `GET /api/accounts` 与 `POST /api/accounts/update` 全部多账号请求。
 */
export async function handleCodexAccountAction(body = {}, { method = 'GET' } = {}) {
  const doc = loadVaultDoc();
  const action = method === 'GET' ? 'list' : String(body?.action || 'list');

  if (action === 'list') {
    return buildAccountsStatePayload(doc);
  }

  // 验证防重放 nonce（部分只读轮询放宽，写操作严格校检并自动回发新 nonce）
  if (action !== 'loginStatus' && (!body?.actionNonce || !verifyAccountActionNonce(body.actionNonce))) {
    return {
      ok: false,
      error: 'invalidActionNonce',
      actionNonce: issueAccountActionNonce(),
    };
  }

  // 风险门禁校验（开启实验/高风险开关后才允许写入凭据或切换）
  const settings = loadSettings();
  const writeActions = new Set(['capture', 'save', 'remove', 'scheduleSwitch', 'quota', 'loginStart']);
  if (writeActions.has(action) && !isRiskyFeaturesGateOpen(settings)) {
    return {
      ok: false,
      error: 'riskNotAccepted',
      riskLocked: true,
      actionNonce: issueAccountActionNonce(),
    };
  }

  // --- 二级密码管理 ---
  if (action === 'unlockVault') {
    const cooldown = checkVaultUnlockCooldown();
    if (cooldown?.locked) {
      return { ok: false, error: 'passwordRateLimited', retryAfterMs: cooldown.retryAfterMs, actionNonce: issueAccountActionNonce() };
    }
    const pwd = normalizeVaultPassword(body?.password || body?.passphrase);
    if (!pwd) return { ok: false, error: 'invalidPassword', actionNonce: issueAccountActionNonce() };
    const derived = verifyVaultPassword(pwd, doc.security);
    if (!derived) {
      recordVaultUnlockFailure();
      return { ok: false, error: 'wrongPassword', actionNonce: issueAccountActionNonce() };
    }
    resetVaultUnlockFailures();
    setUnlockedVaultSessionKey(derived);
    return buildAccountsStatePayload(doc, { extra: { toast: 'vaultUnlockedToast' } });
  }

  if (action === 'lockVault') {
    lockVaultSession();
    return buildAccountsStatePayload(doc, { extra: { toast: 'vaultLockedToast' } });
  }

  if (action === 'setPassword') {
    const pwd = normalizeVaultPassword(body?.password || body?.newPassword);
    const confirm = normalizeVaultPassword(body?.confirmPassword ?? pwd);
    if (!pwd) return { ok: false, error: 'invalidPassword', actionNonce: issueAccountActionNonce() };
    if (pwd !== confirm) return { ok: false, error: 'passwordMismatch', actionNonce: issueAccountActionNonce() };

    const { metadata, key } = createVaultSecurityMetadata(pwd);
    // 重新用新二级密码加密所有已有凭证
    for (const rec of Object.values(doc.accounts)) {
      if (rec.encryptedCredential) {
        const plain = decryptCredentialPayload(doc, rec.encryptedCredential);
        rec.encryptedCredential = encryptVaultEntryCredential(plain, key);
      }
    }
    doc.security = { ...metadata, passphraseEnabled: true };
    setUnlockedVaultSessionKey(key);
    saveVaultDoc(doc);
    return buildAccountsStatePayload(doc, { extra: { toast: 'pwdEnabledToast' } });
  }

  if (action === 'changePassword') {
    const oldPwd = normalizeVaultPassword(body?.currentPassword || body?.oldPassword);
    const newPwd = normalizeVaultPassword(body?.newPassword || body?.password);
    const confirm = normalizeVaultPassword(body?.confirmPassword ?? newPwd);
    if (!newPwd) return { ok: false, error: 'invalidPassword', actionNonce: issueAccountActionNonce() };
    if (newPwd !== confirm) return { ok: false, error: 'passwordMismatch', actionNonce: issueAccountActionNonce() };
    const oldKey = verifyVaultPassword(oldPwd, doc.security);
    if (!oldKey) return { ok: false, error: 'wrongPassword', actionNonce: issueAccountActionNonce() };
    setUnlockedVaultSessionKey(oldKey);
    const { metadata, key: newKey } = createVaultSecurityMetadata(newPwd);
    for (const rec of Object.values(doc.accounts)) {
      if (rec.encryptedCredential) {
        const plain = decryptVaultEntryCredential(rec.encryptedCredential, oldKey);
        rec.encryptedCredential = encryptVaultEntryCredential(plain, newKey);
      }
    }
    doc.security = { ...metadata, passphraseEnabled: true };
    setUnlockedVaultSessionKey(newKey);
    saveVaultDoc(doc);
    return buildAccountsStatePayload(doc, { extra: { toast: 'pwdChangedToast' } });
  }

  if (action === 'disablePassword') {
    const curPwd = normalizeVaultPassword(body?.currentPassword || body?.password);
    const oldKey = verifyVaultPassword(curPwd, doc.security);
    if (!oldKey) return { ok: false, error: 'wrongPassword', actionNonce: issueAccountActionNonce() };
    for (const rec of Object.values(doc.accounts)) {
      if (rec.encryptedCredential) {
        const plain = decryptVaultEntryCredential(rec.encryptedCredential, oldKey);
        rec.encryptedCredential = encryptVaultMasterCredential(plain, LOCAL_MASTER_KEY);
      }
    }
    doc.security = { passphraseEnabled: false, salt: '', verifier: '', kdf: null };
    lockVaultSession();
    saveVaultDoc(doc);
    return buildAccountsStatePayload(doc, { extra: { toast: 'pwdDisabledToast' } });
  }

  if (action === 'resetVault') {
    lockVaultSession();
    const empty = defaultVaultDoc();
    saveVaultDoc(empty);
    quotaCacheByEmail.clear();
    return buildAccountsStatePayload(empty, { extra: { toast: 'vaultResetToast' } });
  }

  // --- 浏览器登录会话引导（Codex 采用 auth.json / ChatGPT 登录） ---
  if (action === 'loginStart') {
    const id = randomUUID();
    const session = {
      id,
      status: 'waiting',
      url: 'https://chatgpt.com/',
      createdAtMs: Date.now(),
      message: '请在浏览器或 Codex 桌面端完成 ChatGPT 登录后，点击「保存当前凭证」或粘贴 auth.json 导入。',
    };
    loginSessions.set(id, session);
    return buildAccountsStatePayload(doc, { extra: { login: session } });
  }

  if (action === 'loginStatus') {
    const id = String(body?.id || '');
    const session = loginSessions.get(id) || { id, status: 'expired' };
    return buildAccountsStatePayload(doc, { extra: { login: session } });
  }

  if (action === 'loginCancel') {
    const id = String(body?.id || '');
    if (id) loginSessions.delete(id);
    return buildAccountsStatePayload(doc, { extra: { login: { id, status: 'cancelled' } } });
  }

  // 若启用二级密码且未解锁，拒绝凭证读写操作
  if (doc.security.passphraseEnabled && !isVaultSessionUnlocked()) {
    return { ok: false, error: 'vaultLocked', passphraseRequired: true, actionNonce: issueAccountActionNonce() };
  }

  // --- 保存当前 Codex 账号凭证 ---
  if (action === 'capture') {
    if (!existsSync(CODEX_AUTH_FILE)) {
      return { ok: false, error: 'noCurrentCredential', actionNonce: issueAccountActionNonce() };
    }
    const rawStr = readFileSync(CODEX_AUTH_FILE, 'utf8');
    const parsed = parseCodexCredentialInput(rawStr);
    if (!parsed || parsed.error) {
      return { ok: false, error: parsed?.error || 'invalidCredential', actionNonce: issueAccountActionNonce() };
    }
    const enc = encryptCredentialPayload(doc, JSON.stringify(parsed.authObj));
    const localSnap = buildLocalQuotaSnapshotForCurrentAccount(parsed.email);
    doc.accounts[parsed.email] = {
      email: parsed.email,
      name: parsed.name,
      accountId: parsed.accountId,
      planType: parsed.planType,
      authMode: parsed.authMode,
      savedAt: new Date().toISOString(),
      encryptedCredential: enc,
      lastQuota: localSnap || doc.accounts[parsed.email]?.lastQuota || null,
    };
    saveVaultDoc(doc);
    return buildAccountsStatePayload(doc, { extra: { toast: 'saved', savedEmail: parsed.email } });
  }

  // --- 手动/批量导入凭证 ---
  if (action === 'save') {
    const rawCred = body?.credential ?? body?.token ?? body?.refreshToken ?? body?.json ?? '';
    const parsed = parseCodexCredentialInput(rawCred, body?.email || '');
    if (!parsed || parsed.error) {
      return { ok: false, error: parsed?.error || 'invalidCredential', actionNonce: issueAccountActionNonce() };
    }
    const enc = encryptCredentialPayload(doc, JSON.stringify(parsed.authObj));
    doc.accounts[parsed.email] = {
      email: parsed.email,
      name: parsed.name,
      accountId: parsed.accountId,
      planType: parsed.planType,
      authMode: parsed.authMode,
      savedAt: new Date().toISOString(),
      encryptedCredential: enc,
      lastQuota: doc.accounts[parsed.email]?.lastQuota || null,
    };
    saveVaultDoc(doc);
    return buildAccountsStatePayload(doc, { extra: { toast: 'saved', savedEmail: parsed.email } });
  }

  // --- 删除已保存账号 ---
  if (action === 'remove') {
    const target = String(body?.email || '').trim().toLowerCase();
    if (!target || !doc.accounts[target]) {
      return { ok: false, error: 'notFound', actionNonce: issueAccountActionNonce() };
    }
    delete doc.accounts[target];
    quotaCacheByEmail.delete(target);
    removeAccountQuotaHistory(target);
    saveVaultDoc(doc);
    return buildAccountsStatePayload(doc, { extra: { toast: 'removed' } });
  }

  // --- 查询单账号额度 ---
  if (action === 'quota') {
    const target = String(body?.email || '').trim().toLowerCase();
    const rec = doc.accounts[target];
    if (!target || !rec) {
      return { ok: false, error: 'notFound', actionNonce: issueAccountActionNonce() };
    }
    const cur = readCurrentCodexAccountIdentity();
    const isCurrent = Boolean(cur.email && cur.email.toLowerCase() === target);
    let snap = null;
    if (isCurrent && !body?.forceOnline) {
      snap = buildLocalQuotaSnapshotForCurrentAccount(target);
    }
    if (!snap) {
      try {
        const plain = decryptCredentialPayload(doc, rec.encryptedCredential);
        const authObj = JSON.parse(plain);
        const online = await fetchOnlineCodexQuota(authObj, target);
        if (online && !online.error) {
          snap = online;
        } else if (isCurrent) {
          snap = buildLocalQuotaSnapshotForCurrentAccount(target);
        } else {
          return {
            ok: false,
            error: online?.error || 'quotaUnavailable',
            actionNonce: issueAccountActionNonce(),
          };
        }
      } catch {
        return { ok: false, error: 'vaultDecryptFailed', actionNonce: issueAccountActionNonce() };
      }
    }
    if (snap) {
      rec.lastQuota = snap;
      saveVaultDoc(doc);
    }
    return buildAccountsStatePayload(doc, { extra: { quota: snap } });
  }

  // --- 一键切换账号并重启 Codex ---
  if (action === 'scheduleSwitch') {
    if (switchState.busy) {
      return { ok: false, error: 'busy', actionNonce: issueAccountActionNonce() };
    }
    const target = String(body?.email || '').trim().toLowerCase();
    const rec = doc.accounts[target];
    if (!target || !rec) {
      return { ok: false, error: 'notFound', actionNonce: issueAccountActionNonce() };
    }
    switchState = { busy: true, status: 'switching', targetEmail: target, error: '' };
    let backupAuth = null;
    let writtenAuth = null;
    try {
      backupAuth = existsSync(CODEX_AUTH_FILE) ? readFileSync(CODEX_AUTH_FILE, 'utf8') : null;
      const plain = decryptCredentialPayload(doc, rec.encryptedCredential);
      const authObj = JSON.parse(plain);
      const serialized = JSON.stringify(authObj, null, 2) + '\n';
      writeTextFileAtomicSync(CODEX_AUTH_FILE, serialized);
      writtenAuth = serialized;
      const shouldRestart = body?.restart !== false;
      let restarting = false;
      if (shouldRestart) {
        const result = await restartCodexDesktopWindows();
        if (!result.ok) throw new Error('relaunch_failed');
        restarting = !result.skipped;
      }
      switchState = { busy: false, status: 'done', targetEmail: target, error: '' };
      return buildAccountsStatePayload(doc, {
        extra: { toast: 'switched', restarting, selectedEmail: target },
      });
    } catch (e) {
      // Never overwrite a concurrent login when rolling back a failed restart.
      if (writtenAuth !== null) {
        try {
          if (readFileSync(CODEX_AUTH_FILE, 'utf8') === writtenAuth) {
            if (backupAuth === null) unlinkSync(CODEX_AUTH_FILE);
            else writeTextFileAtomicSync(CODEX_AUTH_FILE, backupAuth);
          }
        } catch {
          switchState = { busy: false, status: 'error', targetEmail: target, error: 'rollbackFailed' };
          return { ok: false, error: 'rollbackFailed', actionNonce: issueAccountActionNonce() };
        }
      }
      switchState = { busy: false, status: 'error', targetEmail: target, error: String(e?.message || e) };
      return { ok: false, error: 'switchStartFailed', actionNonce: issueAccountActionNonce() };
    }
  }

  return buildAccountsStatePayload(doc);
}
