/**
 * @fileoverview Codex 配额池构建引擎 (`codex-quota.mjs`)。
 *
 * 将 Codex 原生 `rate_limits`（5h primary + 7d secondary + credits + plan_type）
 * 归一化为与 O-monitor 前端 `QuotaPoolsWidget`、`AccountQuotaTrendCard` 与 `accountAlerts.js`
 * 100% 兼容的配额池结构。
 */

import { roundMetric } from './config.mjs';
import { getNextMondayResetIso } from './usage-aggregator.mjs';

function toIsoFromEpochSec(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n > 1e12 ? n : n * 1000;
  return new Date(ms).toISOString();
}

function clampPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return roundMetric(Math.max(0, Math.min(100, n)), 1);
}

function resolvePlanDisplay(planType) {
  const p = String(planType || '').trim().toLowerCase();
  if (p === 'pro') return { tierId: 'pro', tierName: 'ChatGPT Pro', planName: 'Pro', multiplier: '20x' };
  if (p === 'team') return { tierId: 'team', tierName: 'ChatGPT Team', planName: 'Team', multiplier: '5x' };
  if (p === 'enterprise') {
    return { tierId: 'enterprise', tierName: 'ChatGPT Enterprise', planName: 'Enterprise', multiplier: '10x' };
  }
  if (p === 'plus') return { tierId: 'plus', tierName: 'ChatGPT Plus', planName: 'Plus', multiplier: '' };
  if (p === 'free') return { tierId: 'free', tierName: 'ChatGPT Free', planName: 'Free', multiplier: '' };
  return { tierId: p || 'codex', tierName: p ? `ChatGPT ${p}` : 'Codex', planName: p || 'Codex', multiplier: '' };
}

function formatLimitPoolLabel(limitId, limitName) {
  if (limitName && String(limitName).trim()) return String(limitName).trim();
  const id = String(limitId || 'codex').trim().toLowerCase();
  if (id === 'codex' || id === 'default' || id === 'primary') return 'Codex';
  if (id === 'premium') return 'Codex Premium';
  return id.charAt(0).toUpperCase() + id.slice(1);
}

/**
 * 将单条 `rate_limits` 转换为 O-monitor 标准 pool 项。
 */
export function buildCodexQuotaPoolItem(rl, { nowMs = Date.now(), cycleStats = null } = {}) {
  const limitId = String(rl?.limitId || rl?.limit_id || 'codex').trim().toLowerCase() || 'codex';
  const poolLabel = formatLimitPoolLabel(limitId, rl?.limitName || rl?.limit_name);
  const poolKey = limitId === 'codex' ? 'GPT' : `Codex:${limitId}`;

  const primary = rl?.primary && typeof rl.primary === 'object' ? rl.primary : null;
  const secondary = rl?.secondary && typeof rl.secondary === 'object' ? rl.secondary : null;

  const primaryResetIso = primary?.resets_at ? toIsoFromEpochSec(primary.resets_at) : null;
  const secondaryResetIso = secondary?.resets_at ? toIsoFromEpochSec(secondary.resets_at) : null;

  // 若 resetTime 已过，说明新周期已重置，视为 100% 可用（0% 已用）
  const primaryExpired = primaryResetIso ? Date.parse(primaryResetIso) <= nowMs : false;
  const secondaryExpired = secondaryResetIso ? Date.parse(secondaryResetIso) <= nowMs : false;

  const used5h = primary
    ? primaryExpired
      ? 0
      : clampPct(primary.used_percent)
    : null;
  const rem5h = used5h !== null ? clampPct(100 - used5h) : null;

  const usedWk = secondary
    ? secondaryExpired
      ? 0
      : clampPct(secondary.used_percent)
    : null;
  const remWk = usedWk !== null ? clampPct(100 - usedWk) : null;

  const cycle5h = cycleStats?.cycle5h || null;
  const cycleWeekly = cycleStats?.cycleWeekly || null;

  return {
    poolKey,
    limitId,
    poolLabel,
    family: 'GPT',
    isOfficial: true,
    has5h: rem5h !== null,
    hasWeekly: remWk !== null,
    remainingPct: rem5h,
    remainingIntPct: rem5h !== null ? Math.floor(rem5h + 1e-6) : null,
    usedPct: used5h,
    resetTime: primaryExpired ? null : primaryResetIso,
    windowMinutes5h: Number(primary?.window_minutes || 300),
    weeklyRemainingPct: remWk,
    weeklyRemainingIntPct: remWk !== null ? Math.floor(remWk + 1e-6) : null,
    weeklyUsedPct: usedWk,
    weeklyResetTime: secondaryExpired ? null : secondaryResetIso,
    windowMinutesWeekly: Number(secondary?.window_minutes || 10080),
    credits: rl?.credits || null,
    planType: rl?.planType || rl?.plan_type || '',
    updatedAtMs: Number(rl?.updatedAtMs || nowMs),
    ...(cycle5h ? { cycle5h } : {}),
    ...(cycleWeekly ? { cycleWeekly } : {}),
    ...(cycleStats?.exactCost5hUsd != null ? { exactCost5hUsd: cycleStats.exactCost5hUsd } : {}),
    ...(cycleStats?.exactCostWeeklyUsd != null ? { exactCostWeeklyUsd: cycleStats.exactCostWeeklyUsd } : {}),
    ...(cycleStats?.modelCosts5h ? { modelCosts5h: cycleStats.modelCosts5h } : {}),
    ...(cycleStats?.modelCostsWeekly ? { modelCostsWeekly: cycleStats.modelCostsWeekly } : {}),
    ...(cycleStats?.modelTokens5h ? { modelTokens5h: cycleStats.modelTokens5h } : {}),
    ...(cycleStats?.modelTokensWeekly ? { modelTokensWeekly: cycleStats.modelTokensWeekly } : {}),
  };
}

/**
 * 构建完整 `quotas` 载荷，供 `codex-telemetry-builder.mjs` 与 `QuotaPoolsWidget` 使用。
 */
export function buildCodexQuotasPayload({
  globalRateLimits = new Map(),
  accountIdentity = null,
  poolCycleStats = null,
  settings = {},
  weeklySpentUsd = 0,
  nowMs = Date.now(),
} = {}) {
  const entries = Array.from(globalRateLimits.values());
  // 将主 codex 池排在最前
  entries.sort((a, b) => {
    const aMain = (a.limitId || '').toLowerCase() === 'codex' ? 0 : 1;
    const bMain = (b.limitId || '').toLowerCase() === 'codex' ? 0 : 1;
    if (aMain !== bMain) return aMain - bMain;
    return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
  });

  const pools = entries
    .map((rl) => {
      const key = (rl.limitId || '').toLowerCase() === 'codex' ? 'GPT' : `Codex:${rl.limitId}`;
      const cStats = poolCycleStats?.get?.(key) || poolCycleStats?.get?.('Claude & GPT') || null;
      return buildCodexQuotaPoolItem(rl, { nowMs, cycleStats: cStats });
    })
    .filter((p) => p.has5h || p.hasWeekly);

  const primaryPool = pools[0] || null;
  const planType = primaryPool?.planType || accountIdentity?.planType || '';
  const planInfo = resolvePlanDisplay(planType);
  const creditsBalance = Number(primaryPool?.credits?.balance || 0);

  const weeklyLimitUsd = Number(settings?.weeklyCostBudget ?? settings?.weeklyLimitUsd ?? 100);
  const isCustomWeekly = settings?.weeklyLimitMode === 'custom';
  const hasOfficialWeekly = Boolean(primaryPool && primaryPool.hasWeekly && !isCustomWeekly);

  const weekly = hasOfficialWeekly
    ? {
        isOfficial: true,
        remainingPct: primaryPool.weeklyRemainingPct,
        usedPct: primaryPool.weeklyUsedPct,
        resetTime: primaryPool.weeklyResetTime,
        spentUsd: roundMetric(weeklySpentUsd, 4) || 0,
      }
    : {
        isOfficial: false,
        spentUsd: roundMetric(weeklySpentUsd, 4) || 0,
        limitUsd: weeklyLimitUsd,
        usedPct: weeklyLimitUsd > 0 ? roundMetric(Math.min(100, (weeklySpentUsd / weeklyLimitUsd) * 100), 1) : 0,
        remainingPct:
          weeklyLimitUsd > 0 ? roundMetric(Math.max(0, 100 - (weeklySpentUsd / weeklyLimitUsd) * 100), 1) : 100,
        resetTime: getNextMondayResetIso(nowMs),
      };

  const fetchedAtMs = entries.reduce((mx, item) => Math.max(mx, Number(item.updatedAtMs || 0)), 0);

  return {
    planInfo,
    aiCredits: Number.isFinite(creditsBalance) && creditsBalance > 0 ? creditsBalance : null,
    quotas: {
      meta: {
        fetchedAtMs,
        hasOfficialData: pools.length > 0,
        isStale: fetchedAtMs > 0 && nowMs - fetchedAtMs > 6 * 3600 * 1000,
        refreshFailed: false,
        error: null,
        errorMessage: null,
      },
      activePool: primaryPool,
      pools,
      weekly,
      weeklyCapacityEstimate: null,
    },
  };
}
