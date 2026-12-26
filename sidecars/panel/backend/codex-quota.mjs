/**
 * @fileoverview Codex 配额池构建引擎 (`codex-quota.mjs`)。
 *
 * 将 Codex 原生 `rate_limits`（5h primary + 7d secondary + credits + plan_type）
 * 归一化为与 O-monitor 前端 `QuotaPoolsWidget`、`AccountQuotaTrendCard` 与 `accountAlerts.js`
 * 100% 兼容的配额池结构。
 */

import { roundMetric } from './config.mjs';
import { getNextMondayResetIso } from './usage-aggregator.mjs';

export function quotaResetMs(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n > 1e12 ? n : n * 1000;
  return Number.isFinite(new Date(ms).getTime()) ? ms : null;
}

function toIsoFromEpochSec(sec) {
  const ms = quotaResetMs(sec);
  return ms ? new Date(ms).toISOString() : null;
}

function clampPct(val) {
  if (val == null || val === '') return null;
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

  // A stale snapshot says nothing about usage in the next window.
  const primaryExpired = Boolean(primary?.resets_at && (!primaryResetIso || Date.parse(primaryResetIso) <= nowMs));
  const secondaryExpired = Boolean(secondary?.resets_at && (!secondaryResetIso || Date.parse(secondaryResetIso) <= nowMs));
  const used5h = primaryExpired ? null : clampPct(primary?.used_percent);
  const rem5h = used5h !== null ? clampPct(100 - used5h) : null;
  const usedWk = secondaryExpired ? null : clampPct(secondary?.used_percent);
  const remWk = usedWk !== null ? clampPct(100 - usedWk) : null;

  const cycle5h = cycleStats?.cycle5h || null;
  const cycleWeekly = cycleStats?.cycleWeekly || null;

  // 根据本周期已用百分比与本周期真实消费，自动估算 5h 与每周满额度等效美元/Token 容量
  const cost5h = Number(cycleStats?.exactCost5hUsd ?? cycle5h?.costUsd ?? 0);
  const tok5h = Number(cycle5h?.tokens ?? 0);
  const costWk = Number(cycleStats?.exactCostWeeklyUsd ?? cycleWeekly?.costUsd ?? 0);
  const tokWk = Number(cycleWeekly?.tokens ?? 0);
  const has5hRate = used5h !== null && used5h >= 2 && cost5h > 0;
  const hasWkRate = usedWk !== null && usedWk >= 2 && costWk > 0;
  const rateEstimate =
    has5hRate || hasWkRate
      ? {
          isPreliminary: (hasWkRate && usedWk < 10) || (!hasWkRate && used5h < 10),
          ...(has5hRate
            ? {
                rate5hPctPerUsd: roundMetric(used5h / cost5h, 3),
                eqFull5hUsd: roundMetric((cost5h / used5h) * 100, 2),
                eqFull5hTokens: tok5h > 0 ? Math.round((tok5h / used5h) * 100) : null,
              }
            : {}),
          ...(hasWkRate
            ? {
                rateWeeklyPctPerUsd: roundMetric(usedWk / costWk, 3),
                eqFullWeeklyUsd: roundMetric((costWk / usedWk) * 100, 2),
                eqFullWeeklyTokens: tokWk > 0 ? Math.round((tokWk / usedWk) * 100) : null,
              }
            : {}),
          models: [],
        }
      : null;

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
    ...(rateEstimate ? { rateEstimate } : {}),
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
  weeklyTokens = 0,
  weeklyCalls = 0,
  nowMs = Date.now(),
} = {}) {
  const entries = Array.from(globalRateLimits.values());
  // 将主 codex 池排在最前
  entries.sort((a, b) => {
    const aMain = (a.limitId || a.limit_id || '').toLowerCase() === 'codex' ? 0 : 1;
    const bMain = (b.limitId || b.limit_id || '').toLowerCase() === 'codex' ? 0 : 1;
    if (aMain !== bMain) return aMain - bMain;
    return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
  });

  const pools = entries
    .map((rl, index) => {
      const id = String(rl.limitId || rl.limit_id || 'codex').toLowerCase();
      const key = id === 'codex' ? 'GPT' : `Codex:${id}`;
      const cStats = poolCycleStats?.get?.(key) || (index === 0 ? poolCycleStats?.get?.('Claude & GPT') : null);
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

  const cycleWkTokens = pools.reduce((acc, p) => acc + Number(p.cycleWeekly?.tokens || 0), 0);
  const cycleWkCalls = pools.reduce((acc, p) => acc + Number(p.cycleWeekly?.calls || 0), 0);
  const cycleWkCost = pools.reduce(
    (acc, p) => acc + Number(p.exactCostWeeklyUsd ?? p.cycleWeekly?.costUsd ?? 0),
    0
  );
  const resolvedWkCost = roundMetric(
    hasOfficialWeekly && cycleWkCost > 0 ? cycleWkCost : weeklySpentUsd,
    2
  ) || 0;
  const resolvedWkTokens = hasOfficialWeekly && cycleWkTokens > 0 ? cycleWkTokens : Number(weeklyTokens || 0);
  const resolvedWkCalls = hasOfficialWeekly && cycleWkCalls > 0 ? cycleWkCalls : Number(weeklyCalls || 0);

  const weekly = hasOfficialWeekly
    ? {
        isOfficial: true,
        remainingPct: primaryPool.weeklyRemainingPct,
        usedPct: primaryPool.weeklyUsedPct,
        resetTime: primaryPool.weeklyResetTime,
        spentUsd: resolvedWkCost,
        costUsd: resolvedWkCost,
        tokens: resolvedWkTokens,
        calls: resolvedWkCalls,
      }
    : {
        isOfficial: false,
        spentUsd: resolvedWkCost,
        costUsd: resolvedWkCost,
        tokens: resolvedWkTokens,
        calls: resolvedWkCalls,
        limitUsd: weeklyLimitUsd,
        usedPct: weeklyLimitUsd > 0 ? roundMetric(Math.min(100, (resolvedWkCost / weeklyLimitUsd) * 100), 1) : 0,
        remainingPct:
          weeklyLimitUsd > 0 ? roundMetric(Math.max(0, 100 - (resolvedWkCost / weeklyLimitUsd) * 100), 1) : 100,
        resetTime: getNextMondayResetIso(nowMs),
      };

  // 构建与前端对齐的每周满配额容量估值
  let weeklyCapacityEstimate = null;
  if (isCustomWeekly) {
    weeklyCapacityEstimate = {
      status: 'custom_mode',
      totalEqWeeklyUsd: null,
      totalEqWeeklyTokens: null,
      readyPoolCount: 0,
      totalPoolCount: 0,
      hasPreliminary: false,
      pools: [],
    };
  } else if (pools.length > 0) {
    let sumUsd = 0;
    let sumTok = 0;
    let readyCount = 0;
    let tokReadyCount = 0;
    let hasPreliminary = false;
    const estPools = [];
    for (const p of pools) {
      const est = p.rateEstimate;
      const eqUsd = Number.isFinite(est?.eqFullWeeklyUsd) && est.eqFullWeeklyUsd > 0 ? est.eqFullWeeklyUsd : null;
      const eqTok = Number.isFinite(est?.eqFullWeeklyTokens) && est.eqFullWeeklyTokens > 0 ? est.eqFullWeeklyTokens : null;
      if (eqUsd !== null) {
        sumUsd += eqUsd;
        readyCount += 1;
        if (est?.isPreliminary) hasPreliminary = true;
      }
      if (eqTok !== null) {
        sumTok += eqTok;
        tokReadyCount += 1;
      }
      estPools.push({
        poolKey: p.poolKey,
        poolLabel: p.poolLabel,
        eqFullWeeklyUsd: eqUsd,
        eqFullWeeklyTokens: eqTok,
      });
    }
    weeklyCapacityEstimate = {
      status: readyCount > 0 ? (readyCount === pools.length ? 'ready' : 'partial') : 'calibrating',
      totalEqWeeklyUsd: readyCount > 0 ? roundMetric(sumUsd, 2) : null,
      totalEqWeeklyTokens: tokReadyCount > 0 ? Math.round(sumTok) : null,
      readyPoolCount: readyCount,
      totalPoolCount: pools.length,
      hasPreliminary,
      pools: estPools,
    };
  }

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
      weeklyCapacityEstimate,
    },
  };
}
