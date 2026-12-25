#!/usr/bin/env node
/**
 * @fileoverview O-monitor for Codex — Codex CLI 24-bit ANSI 底部状态栏 (`cli-statusline.mjs`)。
 *
 * 支持：
 * - `--style pill|bar|compact`（默认 `pill`）
 * - `--preset compact|balanced|full`（默认 `balanced`）
 * - `--json`（输出结构化 JSON 快照）
 * - `--no-color`（纯文本输出）
 */

import { buildCliStatusSnapshot } from './backend/codex-telemetry-builder.mjs';

function parseArgs(argv) {
  const opts = { style: 'pill', preset: 'balanced', json: false, color: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--no-color') opts.color = false;
    else if (a === '--style' && argv[i + 1]) opts.style = argv[++i];
    else if (a === '--preset' && argv[i + 1]) opts.preset = argv[++i];
  }
  return opts;
}

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[38;2;128;134;150m',
  green: '\x1b[38;2;16;185;129m',
  cyan: '\x1b[38;2;56;189;248m',
  amber: '\x1b[38;2;245;158;11m',
  red: '\x1b[38;2;239;68;68m',
  white: '\x1b[38;2;243;244;246m',
  bgPill: '\x1b[48;2;30;32;40m',
};

function paint(text, code, enabled) {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function renderMiniBar(pct, width = 8) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round((clamped / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}`;
}

export async function formatCodexCliStatusLine(opts = {}) {
  const snap = await buildCliStatusSnapshot();
  if (opts.json) {
    return JSON.stringify(snap, null, 2);
  }
  const ac = snap.activeConversation || {};
  const pool = snap.quotas?.activePool || null;
  const color = opts.color !== false;

  const tpsStr = ac.latestTokPerSec != null ? `${Number(ac.latestTokPerSec).toFixed(1)} t/s` : '-- t/s';
  const ttftVal = ac.latestTtftSec ?? ac.lastKnownTtftSec;
  const ttftStr = ttftVal != null ? `${Number(ttftVal).toFixed(2)}s` : '--s';
  const ctxPct = ac.context?.usedPct ?? ac.usedPct ?? 0;
  const cacheStr = ac.latestCacheHitPct != null ? `${Number(ac.latestCacheHitPct).toFixed(0)}% cache` : '';
  const costStr = `$${Number(ac.sessionCostUsd || 0).toFixed(2)}`;
  const q5h = pool?.remainingPct != null ? `5h:${Number(pool.remainingPct).toFixed(0)}%` : '';
  const qWk = pool?.weeklyRemainingPct != null ? `7d:${Number(pool.weeklyRemainingPct).toFixed(0)}%` : '';
  const quotaStr = [q5h, qWk].filter(Boolean).join(' ');

  const ctxColor = ctxPct >= 85 ? ANSI.red : ctxPct >= 65 ? ANSI.amber : ANSI.cyan;
  const runPrefix = snap.runningCount > 0
    ? paint(`● ${snap.runningCount} 运行中`, ANSI.green, color)
    : paint('○ Codex', ANSI.dim, color);

  const ctxPart =
    opts.style === 'bar'
      ? paint(`[${renderMiniBar(ctxPct)}] ${Number(ctxPct).toFixed(0)}%`, ctxColor, color)
      : paint(`◎ ${Number(ctxPct).toFixed(0)}%`, ctxColor, color);

  const segments = [
    runPrefix,
    paint(tpsStr, ANSI.white, color),
    paint(ttftStr, ANSI.dim, color),
  ];
  if (opts.preset === 'full' && cacheStr) segments.push(paint(cacheStr, ANSI.green, color));
  if (opts.preset !== 'compact') segments.push(paint(costStr, ANSI.amber, color));
  segments.push(ctxPart);
  if (quotaStr && opts.preset !== 'compact') segments.push(paint(quotaStr, ANSI.cyan, color));

  const sep = opts.style === 'compact' ? ' ' : paint(' │ ', ANSI.dim, color);
  const body = segments.join(sep);
  return opts.style === 'pill' && color
    ? `${ANSI.bgPill} ${body} ${ANSI.reset}`
    : body;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('cli-statusline.mjs')) {
  const opts = parseArgs(process.argv.slice(2));
  const out = await formatCodexCliStatusLine(opts);
  process.stdout.write(`${out}\n`);
}
