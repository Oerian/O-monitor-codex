/**
 * @fileoverview O-monitor for Codex 遥测总装引擎 (`codex-telemetry-builder.mjs`)。
 *
 * 将 `codex-scanner.mjs`、`codex-quota.mjs`、`usage-aggregator.mjs`、`pricing-catalog.mjs`
 * 与 `fx-rates.mjs` 汇总为与 O-monitor 前端 100% 协议兼容的 Telemetry JSON 载荷。
 */

import { LOCAL_ENDPOINT_ID } from '../shared/window-bridge-protocol.mjs';
import {
  computeRuntimeCodeVersion,
  loadSettings,
  roundMetric,
} from './config.mjs';
import { getFxStatus } from './fx-rates.mjs';
import { getEffectiveHostTheme } from './host-theme-store.mjs';
import { createStepModelResolver } from './model-pricing.mjs';
import { getCloudStatus } from './pricing-catalog.mjs';
import {
  formatCodexWorkspaceDisplayName,
  scanCodexLocalData,
} from './codex-scanner.mjs';
import { buildCodexQuotasPayload, quotaResetMs } from './codex-quota.mjs';
import {
  aggregateConsumptionPresetBundle,
  aggregateMultiWindowUsage,
  aggregateSelectedWindowUsage,
  aggregateSessionUsageForFamily,
  buildScopedModelBreakdown,
  normalizeWorkspaceBucket,
} from './usage-aggregator.mjs';
import { summarizeSpeed, summarizeTtft } from '../trajectory-metrics.mjs';

let windowBridgeStatusGetter = () => ({
  enabled: true,
  activeMode: 'dual',
  attachedCount: 0,
  overlayHostRunning: false,
  targets: [],
  launcher: { supported: process.platform === 'win32', configured: false, needsRelaunch: false },
});

let cliStatusLineStatusGetter = () => ({
  installed: false,
  enabled: false,
  style: 'pill',
  preset: 'balanced',
});

export function setWindowBridgeStatusGetter(fn) {
  if (typeof fn === 'function') windowBridgeStatusGetter = fn;
}

export function setCliStatusLineStatusGetter(fn) {
  if (typeof fn === 'function') cliStatusLineStatusGetter = fn;
}

function summarizeConversationStats(session, modelResolver) {
  const steps = Array.isArray(session?.steps) ? session.steps : [];
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let unpricedCalls = 0;

  for (const st of steps) {
    inputTokens += Number(st.inputTokens || 0);
    cacheReadTokens += Number(st.cacheReadTokens || 0);
    outputTokens += Number(st.outputTokens || 0);
    if (Number.isFinite(st.costUsd)) {
      costUsd += st.costUsd;
    } else if (!st.isCompactionStep && Number(st.totalTokens || 0) > 0) {
      unpricedCalls += 1;
    }
  }

  const nonCompact = steps.filter((s) => !s.isCompactionStep);
  const latest = nonCompact.length > 0 ? nonCompact[nonCompact.length - 1] : steps[steps.length - 1] || null;
  const speedSummary = summarizeSpeed(nonCompact);
  const ttftSummary = summarizeTtft(nonCompact);

  const latestPrompt = latest
    ? Number(latest.inputTokens || 0) + Number(latest.cacheReadTokens || 0)
    : 0;
  const latestCacheHitPct =
    latestPrompt > 0 ? roundMetric((Number(latest.cacheReadTokens || 0) / latestPrompt) * 100, 1) : null;
  const totalPrompt = inputTokens + cacheReadTokens;
  const sessionCacheHitPct =
    totalPrompt > 0 ? roundMetric((cacheReadTokens / totalPrompt) * 100, 1) : null;

  let lastKnownTtftSec = null;
  for (let i = nonCompact.length - 1; i >= 0; i--) {
    if (Number.isFinite(nonCompact[i]?.ttftSec) && nonCompact[i].ttftSec > 0) {
      lastKnownTtftSec = nonCompact[i].ttftSec;
      break;
    }
  }

  const modelBreakdown = buildScopedModelBreakdown(steps, modelResolver);

  return {
    latest,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens: inputTokens + cacheReadTokens + outputTokens,
    costUsd: roundMetric(costUsd, 6) || 0,
    unpricedCalls,
    latestPrompt,
    latestCacheHitPct,
    sessionCacheHitPct,
    speedSummary,
    ttftSummary,
    lastKnownTtftSec,
    modelBreakdown,
  };
}

function enrichTurnRailAndCacheFields(steps = []) {
  // 计算跨分段连续递增的 turnIndex、轮次起点与最新轮次标志，补齐每步 cacheHitPct（压缩步置 null）
  let maxTurnIndex = 0;
  let seqTurn = 0;
  let prevTurnKey = '';
  const turnMap = new Map();
  const promptByTurn = new Map();

  for (const st of steps) {
    const rawKey = String(st.turnId || st.turnIndex || '').trim();
    if (rawKey) {
      if (!turnMap.has(rawKey)) {
        seqTurn += 1;
        turnMap.set(rawKey, seqTurn);
      }
    }
    const normTurn = rawKey ? turnMap.get(rawKey) : Math.max(1, Number(st.turnIndex || 1));
    const isStart = rawKey ? rawKey !== prevTurnKey : Boolean(st.isTurnStart);
    if (rawKey) prevTurnKey = rawKey;
    st.turnIndex = normTurn;
    st.isTurnStart = isStart;
    if (normTurn > maxTurnIndex) maxTurnIndex = normTurn;
    const pTxt = String(st.turnPrompt || st.userPrompt || '').trim();
    if (pTxt && (isStart || !promptByTurn.has(normTurn))) {
      promptByTurn.set(normTurn, pTxt);
    }
  }

  for (const st of steps) {
    const tIdx = Number(st.turnIndex || 0);
    const pTxt = promptByTurn.get(tIdx) || String(st.turnPrompt || st.userPrompt || '').trim();
    st.isLatestTurn = maxTurnIndex > 0 && tIdx === maxTurnIndex;
    st.turnPrompt = pTxt;
    st.turnPromptClean = pTxt;
    st.rootTurnIndex = tIdx || null;
    st.isRootTurnStart = Boolean(st.isTurnStart);
    st.isRootLatestTurn = Boolean(st.isLatestTurn);
    st.rootTurnPrompt = pTxt;
    st.rootTurnPromptClean = pTxt;
    if (st.isCompactionStep) {
      st.cacheHitPct = null;
    } else if (!Number.isFinite(st.cacheHitPct)) {
      const promptTok = Number(st.inputTokens || 0) + Number(st.cacheReadTokens || 0);
      st.cacheHitPct =
        promptTok > 0 ? roundMetric((Number(st.cacheReadTokens || 0) / promptTok) * 100, 1) : 0;
    }
  }
  return steps;
}

function buildActiveConversationPayload(session, subSessions, modelResolver) {
  if (!session) {
    return {
      cascadeId: '',
      title: '暂无 Codex 会话',
      isRunning: false,
      status: 'IDLE',
      liveActivity: null,
      stepCount: 0,
      hasSubagents: false,
      subagentCount: 0,
      swarmCount: 0,
      normalSubagentCount: 0,
      sideQuestionCount: 0,
      totalStepsAllAgents: 0,
      latestTokPerSec: null,
      latestTtftSec: null,
      lastKnownTtftSec: null,
      latestSpeedReason: null,
      avgTokPerSec: null,
      speedSummary: null,
      ttftSummary: null,
      latestStepCostUsd: null,
      sessionCostUsd: 0,
      sessionUnpricedCalls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      latestPromptTokens: 0,
      latestCacheHitPct: null,
      sessionCacheHitPct: null,
      hasKnownModel: false,
      activeBaseModelShort: '',
      activeBaseModelLabel: '',
      activeModelShort: '暂无模型',
      activeModelLabel: '暂无模型',
      activeModelUpstream: '',
      context: { usedTokens: 0, totalTokens: 0, limitTokens: 272_000, contextLimit: 272_000, usedPct: 0 },
      recentSteps: [],
      modelBreakdown: [],
      agents: [],
      aggregated: null,
    };
  }

  const mainStats = summarizeConversationStats(session, modelResolver);
  const mainSteps = enrichTurnRailAndCacheFields(
    (session.steps || []).map((st) => ({
      ...st,
      cascadeId: session.cascadeId,
      agentId: 'main',
      agentCascadeId: session.cascadeId,
      isSubagent: false,
      agentKind: 'main',
      agentOrdinal: 0,
      agentBadge: 'M',
    }))
  );
  // 与原版 O-monitor 协议 100% 一致：recentSteps 必须按时间倒序（索引 [0] 为最新一步）
  const mainRecentSteps = mainSteps.slice().reverse();

  const agents = [
    {
      cascadeId: session.cascadeId,
      id: session.cascadeId,
      agentId: 'main',
      title: session.title,
      isMain: true,
      isSubagent: false,
      agentKind: 'main',
      agentOrdinal: 0,
      badgeText: 'M',
      status: session.status,
      isRunning: session.isRunning,
      stepCount: mainSteps.length,
      context: session.context,
      liveActivity: session.liveActivity,
      modelShort: mainStats.latest?.modelShort || session.model || '',
      latestTokPerSec: mainStats.latest?.tokPerSec ?? null,
      latestTtftSec: mainStats.latest?.ttftSec ?? mainStats.lastKnownTtftSec ?? null,
      lastKnownTtftSec: mainStats.lastKnownTtftSec,
      latestStepCostUsd: mainStats.latest?.costUsd ?? null,
      latestCacheHitPct: mainStats.latestCacheHitPct,
      sessionCacheHitPct: mainStats.sessionCacheHitPct,
      latestPromptTokens: mainStats.latestPrompt,
      sessionCostUsd: mainStats.costUsd,
      recentSteps: mainRecentSteps,
    },
  ];

  const combinedSteps = [...mainSteps];
  let subIdx = 0;
  for (const sub of subSessions) {
    subIdx += 1;
    const subStats = summarizeConversationStats(sub, modelResolver);
    const tagged = enrichTurnRailAndCacheFields(
      (sub.steps || []).map((st) => ({
        ...st,
        cascadeId: sub.cascadeId,
        agentId: `sub-${subIdx}`,
        agentCascadeId: sub.cascadeId,
        isSubagent: true,
        agentKind: 'subagent',
        agentOrdinal: subIdx,
        agentIndex: subIdx,
        agentBadge: `S${subIdx}`,
      }))
    );
    const subRecentSteps = tagged.slice().reverse();
    combinedSteps.push(...tagged);
    agents.push({
      cascadeId: sub.cascadeId,
      id: sub.cascadeId,
      agentId: `sub-${subIdx}`,
      title: sub.title,
      isMain: false,
      isSubagent: true,
      agentKind: 'subagent',
      agentOrdinal: subIdx,
      index: subIdx,
      badgeText: `S${subIdx}`,
      status: sub.status,
      isRunning: sub.isRunning,
      stepCount: tagged.length,
      context: sub.context,
      liveActivity: sub.liveActivity,
      modelShort: subStats.latest?.modelShort || sub.model || '',
      latestTokPerSec: subStats.latest?.tokPerSec ?? null,
      latestTtftSec: subStats.latest?.ttftSec ?? subStats.lastKnownTtftSec ?? null,
      lastKnownTtftSec: subStats.lastKnownTtftSec,
      latestStepCostUsd: subStats.latest?.costUsd ?? null,
      latestCacheHitPct: subStats.latestCacheHitPct,
      sessionCacheHitPct: subStats.sessionCacheHitPct,
      latestPromptTokens: subStats.latestPrompt,
      sessionCostUsd: subStats.costUsd,
      recentSteps: subRecentSteps,
    });
  }
  combinedSteps.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
  const combinedRecentSteps = combinedSteps.slice().reverse();

  const aggStats = subSessions.length
    ? summarizeConversationStats({ steps: combinedSteps }, modelResolver)
    : mainStats;

  return {
    cascadeId: session.cascadeId,
    title: session.title,
    isRunning: session.isRunning,
    status: session.status,
    liveActivity: session.liveActivity,
    stepCount: mainSteps.length,
    hasSubagents: subSessions.length > 0,
    subagentCount: subSessions.length,
    swarmCount: 0,
    normalSubagentCount: subSessions.length,
    sideQuestionCount: 0,
    totalStepsAllAgents: combinedSteps.length,
    latestTokPerSec: mainStats.latest?.tokPerSec ?? null,
    latestTtftSec: mainStats.latest?.ttftSec ?? mainStats.lastKnownTtftSec ?? null,
    lastKnownTtftSec: mainStats.lastKnownTtftSec,
    latestSpeedReason: mainStats.latest?.selectedSpeedReason ?? null,
    avgTokPerSec: mainStats.speedSummary?.avgTokPerSec ?? null,
    speedSummary: mainStats.speedSummary,
    ttftSummary: mainStats.ttftSummary,
    latestStepCostUsd: mainStats.latest?.costUsd ?? null,
    sessionCostUsd: mainStats.costUsd,
    sessionUnpricedCalls: mainStats.unpricedCalls,
    inputTokens: mainStats.inputTokens,
    cacheReadTokens: mainStats.cacheReadTokens,
    outputTokens: mainStats.outputTokens,
    recordedTotalTokens: session.recordedTotalTokens,
    totalTokens: mainStats.totalTokens,
    latestPromptTokens: mainStats.latestPrompt,
    latestCacheHitPct: mainStats.latestCacheHitPct,
    sessionCacheHitPct: mainStats.sessionCacheHitPct,
    hasKnownModel: Boolean(mainStats.latest?.hasKnownModel),
    activeBaseModelShort: mainStats.latest?.baseModelShort || '',
    activeBaseModelLabel: mainStats.latest?.baseModelLabel || '',
    activeModelShort: mainStats.latest?.modelShort || session.model || '模型未知',
    activeModelLabel: mainStats.latest?.modelLabel || session.model || '模型未知',
    activeModelUpstream: mainStats.latest?.modelUpstream || session.model || '',
    context: session.context,
    recentSteps: mainRecentSteps,
    modelBreakdown: mainStats.modelBreakdown,
    agents,
    aggregated: {
      stepCount: combinedSteps.length,
      recentSteps: combinedRecentSteps,
      modelBreakdown: aggStats.modelBreakdown,
      inputTokens: aggStats.inputTokens,
      cacheReadTokens: aggStats.cacheReadTokens,
      outputTokens: aggStats.outputTokens,
      totalTokens: aggStats.totalTokens,
      latestTokPerSec: aggStats.latest?.tokPerSec ?? null,
      latestTtftSec: aggStats.latest?.ttftSec ?? aggStats.lastKnownTtftSec ?? null,
      lastKnownTtftSec: aggStats.lastKnownTtftSec,
      latestStepCostUsd: aggStats.latest?.costUsd ?? null,
      latestCacheHitPct: aggStats.latestCacheHitPct,
      latestPromptTokens: aggStats.latestPrompt,
      sessionCostUsd: aggStats.costUsd,
      sessionUnpricedCalls: aggStats.unpricedCalls,
      avgTokPerSec: aggStats.speedSummary?.avgTokPerSec ?? null,
      speedSummary: aggStats.speedSummary,
      ttftSummary: aggStats.ttftSummary,
      sessionCacheHitPct: aggStats.sessionCacheHitPct,
    },
  };
}

/**
 * 构建完整 Telemetry JSON 载荷（完全对齐 O-monitor 前端协议）。
 */
export async function buildTelemetryPayload(
  requestedConvId = '',
  forceRefresh = false,
  filterOpts = {}
) {
  const nowMs = Date.now();
  const settings = loadSettings();
  const scan = scanCodexLocalData({ force: Boolean(forceRefresh) });
  const modelResolver = createStepModelResolver();

  // 按父子关系分组会话
  const subByParent = new Map();
  const rootSessions = [];
  for (const s of scan.sessions) {
    const parentLower = String(s.rootConversationId || '').toLowerCase();
    if (parentLower && parentLower !== s.cascadeId.toLowerCase()) {
      let arr = subByParent.get(parentLower);
      if (!arr) {
        arr = [];
        subByParent.set(parentLower, arr);
      }
      arr.push(s);
    } else {
      rootSessions.push(s);
    }
  }

  // 选中当前激活会话
  let activeSession = null;
  const reqLower = String(requestedConvId || '').trim().toLowerCase();
  if (reqLower) {
    activeSession =
      rootSessions.find((s) => s.cascadeId.toLowerCase() === reqLower) ||
      scan.sessions.find((s) => s.cascadeId.toLowerCase() === reqLower) ||
      null;
  }
  if (!activeSession) {
    activeSession = rootSessions.find((s) => s.isRunning) ||
      rootSessions.find((s) => subByParent.get(s.cascadeId.toLowerCase())?.some((sub) => sub.isRunning)) ||
      rootSessions.find((s) => s.steps.length) || rootSessions[0] || null;
  }

  const activeSubSessions = activeSession
    ? subByParent.get(activeSession.cascadeId.toLowerCase()) || []
    : [];
  const activeConversation = buildActiveConversationPayload(
    activeSession,
    activeSubSessions,
    modelResolver
  );
  const activeFamilyIds = activeSession
    ? [activeSession.cascadeId, ...activeSubSessions.map((s) => s.cascadeId)]
    : [];

  // 构建配额周期锚点（供 usage-aggregator 统计 5h / 7d 周期费用）
  const mainRl = scan.globalRateLimits.get('codex') || Array.from(scan.globalRateLimits.values())[0] || null;
  const cycleAnchors = {
    fiveHourResetMs: quotaResetMs(mainRl?.primary?.resets_at) || 0,
    weeklyResetMs: quotaResetMs(mainRl?.secondary?.resets_at) || 0,
  };

  // 调用复用自 O-monitor 的多时间窗聚合引擎
  const rangeKey = String(filterOpts?.range || 'today');
  const customStartMs = Number(filterOpts?.startMs || 0);
  const customEndMs = Number(filterOpts?.endMs || 0);
  const poolFilter = String(filterOpts?.pool || 'all');
  const currentAccountName = scan.accountIdentity.email || scan.accountIdentity.accountId || '';

  const quotaPoolsMap = new Map();
  if (mainRl) {
    quotaPoolsMap.set('Claude & GPT', {
      poolKey: 'Claude & GPT',
      poolLabel: 'Codex',
      family: 'GPT',
      resetTime: cycleAnchors.fiveHourResetMs ? new Date(cycleAnchors.fiveHourResetMs).toISOString() : null,
      weeklyResetTime: cycleAnchors.weeklyResetMs ? new Date(cycleAnchors.weeklyResetMs).toISOString() : null,
    });
  }

  const normalizedFilterOpts = {
    range: rangeKey,
    startMs: customStartMs,
    endMs: customEndMs,
    pool: poolFilter,
  };

  if (filterOpts?.scope === 'consumption-presets') {
    const bundle = aggregateConsumptionPresetBundle({
      cycleAnchors,
      isCustomWeeklyMode: settings.weeklyLimitMode === 'custom',
      currentAccountName,
      activeCascadeId: activeSession?.cascadeId || null,
      activeFamilyCascadeIds: activeFamilyIds,
      resolveStepModel: modelResolver,
      quotaPoolsMap,
    });
    return {
      timestamp: new Date(nowMs).toISOString(),
      consumption: bundle,
    };
  }

  const multiUsage = aggregateMultiWindowUsage({
    filterOpts: normalizedFilterOpts,
    cycleAnchors,
    isCustomWeeklyMode: settings.weeklyLimitMode === 'custom',
    currentAccountName,
    activeCascadeId: activeSession?.cascadeId || null,
    activeFamilyCascadeIds: activeFamilyIds,
    resolveStepModel: modelResolver,
    quotaPoolsMap,
  });

  // 构建配额载荷（同时补齐周周期 Tokens / Calls，驱动底部汇总行与周容量估值）
  const weekPresetAcc = multiUsage?.finalizedPresets?.week?.account || multiUsage?.weekBucket || null;
  const weeklySpentUsd = Number(weekPresetAcc?.costUsd ?? 0);
  const weeklyTokens = Number(weekPresetAcc?.totalTokens ?? 0);
  const weeklyCalls = Number(weekPresetAcc?.calls ?? 0);
  const { planInfo, aiCredits, quotas } = buildCodexQuotasPayload({
    globalRateLimits: scan.globalRateLimits,
    accountIdentity: scan.accountIdentity,
    poolCycleStats: multiUsage?.poolCycleStats || null,
    settings,
    weeklySpentUsd,
    weeklyTokens,
    weeklyCalls,
    nowMs,
  });

  // 组装会话列表与运行中列表
  const conversations = rootSessions.map((s, idx) => {
    const subs = subByParent.get(s.cascadeId.toLowerCase()) || [];
    const runningSubCount = subs.filter((sub) => sub.isRunning).length;
    const isRunning = s.isRunning || runningSubCount > 0;
    const wsInfo = normalizeWorkspaceBucket(s.workspaceUri || '');
    const wsDisplayLabel =
      s.workspaceDisplayName ||
      formatCodexWorkspaceDisplayName(wsInfo?.workspacePath || s.cwd || '', s.title) ||
      wsInfo?.label ||
      '';
    const needQuick =
      idx < 40 ||
      isRunning ||
      (activeSession && s.cascadeId.toLowerCase() === activeSession.cascadeId.toLowerCase());
    const qStats = needQuick ? summarizeConversationStats(s, modelResolver) : null;
    return {
      cascadeId: s.cascadeId,
      title: s.title,
      ...(wsInfo || wsDisplayLabel
        ? { workspaceName: wsDisplayLabel, workspacePath: wsInfo?.workspacePath || s.cwd || '' }
        : {}),
      stepCount: s.stepCount,
      recordedTotalTokens: s.recordedTotalTokens,
      subagentCount: subs.length,
      swarmCount: 0,
      normalSubagentCount: subs.length,
      sideQuestionCount: 0,
      runningSubagentCount: runningSubCount,
      totalStepCount: s.stepCount + subs.reduce((a, b) => a + b.stepCount, 0),
      ...(subs.length > 0 ? { memberCascadeIds: subs.map((sub) => sub.cascadeId) } : {}),
      isRunning,
      status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE',
      lastModifiedTime: s.lastModifiedTime,
      lastModifiedMs: s.lastModifiedMs,
      ...(qStats
        ? {
            modelShort: qStats.latest?.modelShort || s.model || '',
            modelUpstream: qStats.latest?.modelUpstream || s.model || '',
            latestTokPerSec: qStats.latest?.tokPerSec ?? null,
            contextUsedPct: s.context?.usedPct ?? null,
            sessionCostUsd: qStats.costUsd,
            sessionUnpricedCalls: qStats.unpricedCalls,
          }
        : {}),
    };
  });

  const runningConversations = conversations
    .filter((c) => c.isRunning)
    .map((c) => {
      const full = rootSessions.find((s) => s.cascadeId === c.cascadeId);
      return {
        cascadeId: c.cascadeId,
        title: c.title,
        workspaceName: c.workspaceName || '',
        status: c.status,
        stepCount: c.stepCount,
        runningSubagentCount: c.runningSubagentCount,
        liveActivity: full?.liveActivity || null,
        latestTokPerSec: c.latestTokPerSec,
        contextUsedPct: c.contextUsedPct,
      };
    });

  // 合并会话标题到 topConversations，并美化 Codex 临时工作区展示名
  const titleById = new Map(conversations.map((c) => [c.cascadeId.toLowerCase(), c.title]));
  const topConversations = (multiUsage?.topConversations || []).map((tc) => ({
    ...tc,
    title: titleById.get(String(tc.cascadeId || '').toLowerCase()) || tc.title || tc.cascadeId,
  }));
  const topWorkspaces = (multiUsage?.topWorkspaces || []).map((tw) => {
    const latestTitle = titleById.get(String(tw.latestCascadeId || '').toLowerCase()) || '';
    const pretty = formatCodexWorkspaceDisplayName(tw.workspacePath || '', latestTitle);
    return pretty ? { ...tw, label: pretty } : tw;
  });

  const contextWindowModels = (scan.modelsCatalog?.list || []).map((m) => ({
    groupKey: m.slug,
    label: m.displayName || m.slug,
    members: [m.slug],
    reportedLimitTokens: m.contextWindow,
  }));

  const selectedWindow = multiUsage?.selectedWindow || {
    key: rangeKey,
    label: rangeKey,
  };

  return {
    timestamp: new Date(nowMs).toISOString(),
    hostPlatform: process.platform || 'unknown',
    hostKind: 'codex',
    endpoint: {
      id: LOCAL_ENDPOINT_ID,
      isRemote: false,
      label: 'Codex Local',
    },
    uiBundleVersion: computeRuntimeCodeVersion(),
    windowBridge: windowBridgeStatusGetter(),
    hostTheme: getEffectiveHostTheme(),
    cloudCodeProxy: { supported: false, enabled: false, running: false },
    cliStatusLine: cliStatusLineStatusGetter(),
    settings,
    contextWindowModels,
    cloudStatus: getCloudStatus(),
    fxStatus: getFxStatus(),
    account: {
      status: scan.accountIdentity.status,
      email: scan.accountIdentity.email,
      name: scan.accountIdentity.name,
      tierId: planInfo.tierId,
      tierName: planInfo.tierName,
      tierMultiplier: planInfo.multiplier,
      planName: planInfo.planName,
      aiCredits,
      totalConversations: conversations.length,
    },
    runningConversations,
    conversations,
    activeConversation,
    consumption: {
      revision: multiUsage?.usageRevision || nowMs,
      selectedRange: {
        key: selectedWindow.key,
        ...(selectedWindow.pool ? { pool: selectedWindow.pool } : {}),
        ...(selectedWindow.poolLabel ? { poolLabel: selectedWindow.poolLabel } : {}),
        ...(selectedWindow.isFallbackWeek ? { isFallbackWeek: true } : {}),
        label: selectedWindow.label,
        startMs: multiUsage?.trendStartMs ?? customStartMs,
        endMs: multiUsage?.trendEndMs ?? (customEndMs || nowMs),
      },
      session: multiUsage?.finalizedSelectedSession || {
        calls: activeConversation.stepCount,
        inputTokens: activeConversation.inputTokens,
        cacheReadTokens: activeConversation.cacheReadTokens,
        outputTokens: activeConversation.outputTokens,
        totalTokens: activeConversation.totalTokens,
        costUsd: activeConversation.sessionCostUsd,
      },
      account: multiUsage?.finalizedSelectedAccount || {},
      presets: multiUsage?.finalizedPresets || {},
      trendSeries: multiUsage?.trendSeries || [],
      sourcesBreakdown: multiUsage?.sourcesBreakdown || [],
      topConversations,
      topWorkspaces,
      monthlyYear: multiUsage?.currentYear || new Date(nowMs).getFullYear(),
      monthlySeries: multiUsage?.monthlySeries || [],
    },
    quotas,
    modelBreakdown: multiUsage?.modelBreakdown || activeConversation.modelBreakdown || [],
  };
}

/**
 * 构建供 Codex CLI `statusLine` 使用的轻量快照。
 */
export async function buildCliStatusSnapshot(requestedConvId = '') {
  const payload = await buildTelemetryPayload(requestedConvId, false, { range: 'today' });
  const ac = payload.activeConversation || {};
  return {
    updatedAtMs: Date.now(),
    runningCount: payload.runningConversations.length,
    runningSubCount: payload.runningConversations.reduce(
      (acc, item) => acc + Number(item?.runningSubagentCount || 0),
      0
    ),
    hasWaiting: false,
    waitingCascadeIds: [],
    quotas: payload.quotas,
    activeConversation: {
      cascadeId: ac.cascadeId || '',
      isRunning: Boolean(ac.isRunning),
      stepCount: Number(ac.stepCount || 0),
      usedPct: ac.context?.usedPct ?? null,
      latestTokPerSec: ac.latestTokPerSec ?? null,
      avgTokPerSec: ac.avgTokPerSec ?? null,
      latestTtftSec: ac.latestTtftSec ?? null,
      lastKnownTtftSec: ac.lastKnownTtftSec ?? null,
      latestStepCostUsd: ac.latestStepCostUsd ?? null,
      sessionCostUsd: ac.sessionCostUsd ?? 0,
      latestCacheHitPct: ac.latestCacheHitPct ?? null,
      latestPromptTokens: Number(ac.latestPromptTokens || 0),
      totalTokens: Number(ac.totalTokens || 0),
    },
  };
}
