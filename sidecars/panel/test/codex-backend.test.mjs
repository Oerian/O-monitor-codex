import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseCodexRolloutFile } from '../backend/codex-scanner.mjs';
import { buildCodexQuotaPoolItem, buildCodexQuotasPayload } from '../backend/codex-quota.mjs';
import { parseCodexCredentialInput } from '../backend/codex-accounts.mjs';
import { createCodexMonitorServer } from '../backend/codex-server.mjs';
import { isCodexOrIdeTarget } from '../backend/codex-window-bridge.mjs';
import { formatCodexCliStatusLine } from '../cli-statusline.mjs';

test('parseCodexRolloutFile parses token_usage_record, TTFT, compacted step, and rate_limits accurately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'o-monitor-codex-test-'));
  const fp = join(dir, 'rollout-2026-12-25T10-00-00-11111111-2222-3333-4444-555555555555.jsonl');
  const lines = [
    JSON.stringify({
      timestamp: '2026-12-25T02:00:00.000Z',
      type: 'session_meta',
      payload: {
        session_id: '11111111-2222-3333-4444-555555555555',
        cwd: 'C:\\Work\\demo-project',
        originator: 'Codex Desktop',
        cli_version: '0.179.0',
        base_instructions: { text: 'You are Codex.' },
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-25T02:00:01.000Z',
      type: 'event_msg',
      payload: {
        type: 'task_started',
        turn_id: 'turn-1',
        started_at: 1798164001,
        model_context_window: 272000,
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-25T02:00:01.500Z',
      type: 'turn_context',
      payload: { turn_id: 'turn-1', model: 'gpt-6.3-astra', effort: 'medium' },
    }),
    JSON.stringify({
      timestamp: '2026-12-25T02:00:05.000Z',
      type: 'token_usage_record',
      payload: {
        turn_id: 'turn-1',
        response_id: 'resp_001',
        model: 'gpt-6.3-astra',
        usage: {
          input_tokens: 100000,
          cached_input_tokens: 90000,
          cache_write_input_tokens: 0,
          output_tokens: 500,
          reasoning_output_tokens: 100,
          total_tokens: 100500,
        },
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-25T02:00:11.000Z',
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 'turn-1',
        started_at: 1798164001,
        completed_at: 1798164011,
        duration_ms: 10000,
        time_to_first_token_ms: 2000,
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-25T02:00:12.000Z',
      type: 'compacted',
      payload: { message: 'Summary of conversation' },
    }),
    JSON.stringify({
      timestamp: '2026-12-25T02:00:13.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { model_context_window: 272000 },
        rate_limits: {
          limit_id: 'codex',
          plan_type: 'plus',
          primary: { used_percent: 25, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 7200 },
          secondary: { used_percent: 40, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 86400 },
        },
      },
    }),
  ];
  writeFileSync(fp, lines.join('\n'), 'utf8');

  try {
    const parsed = parseCodexRolloutFile(fp);
    assert.equal(parsed.sessionId, '11111111-2222-3333-4444-555555555555');
    assert.equal(parsed.steps.length, 2);

    const s0 = parsed.steps[0];
    // 未缓存输入应为 100000 - 90000 = 10000，防止与 cacheReadTokens=90000 重复计费
    assert.equal(s0.inputTokens, 10000);
    assert.equal(s0.cacheReadTokens, 90000);
    assert.equal(s0.outputTokens, 500);
    assert.equal(s0.thinkingTokens, 100);
    assert.equal(s0.responseTokens, 400);
    assert.equal(s0.ttftSec, 2);
    assert.equal(s0.totalDurationSec, 10);
    assert.equal(s0.outputDurationSec, 8);
    assert.equal(s0.tokPerSec, 62.5);
    assert.equal(s0.speedSampleEligible, true);

    const s1 = parsed.steps[1];
    assert.equal(s1.isCompactionStep, true);

    const rl = parsed.rateLimitsLatest.get('codex');
    assert.ok(rl);
    const pool = buildCodexQuotaPoolItem(rl);
    assert.equal(pool.remainingPct, 75);
    assert.equal(pool.weeklyRemainingPct, 60);

    const quotasPayload = buildCodexQuotasPayload({ globalRateLimits: parsed.rateLimitsLatest });
    assert.equal(quotasPayload.quotas.pools.length, 1);
    assert.equal(quotasPayload.planInfo.tierName, 'ChatGPT Plus');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCodexCredentialInput supports auth.json, JWT, and API key formats', () => {
  const jwtPayload = Buffer.from(
    JSON.stringify({
      email: 'alice@example.com',
      name: 'Alice',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'pro', chatgpt_account_id: 'acc_123456' },
    })
  ).toString('base64url');
  const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${jwtPayload}.sig`;

  const fromAuth = parseCodexCredentialInput(
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { id_token: fakeJwt, access_token: fakeJwt, refresh_token: 'rt_test_token_1234567890' },
    })
  );
  assert.equal(fromAuth.email, 'alice@example.com');
  assert.equal(fromAuth.planType, 'pro');
  assert.equal(fromAuth.accountId, 'acc_123456');

  const fromApiKey = parseCodexCredentialInput('sk-proj-1234567890abcdef1234567890');
  assert.equal(fromApiKey.authMode, 'api_key');
  assert.match(fromApiKey.email, /@openai\.local$/);
});

test('isCodexOrIdeTarget matches Codex Desktop and VS Code workbench while excluding DevTools', () => {
  assert.equal(
    isCodexOrIdeTarget(
      { type: 'page', url: 'app://codex/index.html', title: 'Codex', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/page/1' },
      'codex-desktop'
    ),
    true
  );
  assert.equal(
    isCodexOrIdeTarget(
      { type: 'page', url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/page/2' },
      'codex-desktop'
    ),
    false
  );
  assert.equal(
    isCodexOrIdeTarget(
      { type: 'page', url: 'vscode-file://vscode-app/workbench.html', title: 'VS Code', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/page/3' },
      'vscode'
    ),
    true
  );
});

test('HTTP server serves full panel, capsule mode, telemetry API, accounts API, and CLI statusLine', async () => {
  const srv = createCodexMonitorServer({ host: '127.0.0.1', port: 0 });
  const { port } = await srv.listen();
  try {
    const base = `http://127.0.0.1:${port}`;
    const [homeRes, capRes, telRes, accRes, sesRes] = await Promise.all([
      fetch(`${base}/`),
      fetch(`${base}/?mode=capsule`),
      fetch(`${base}/api/telemetry?range=all`),
      fetch(`${base}/api/accounts`),
      fetch(`${base}/api/sessions/list`),
    ]);
    assert.equal(homeRes.status, 200);
    assert.match(await homeRes.text(), /O-monitor for Codex/);

    assert.equal(capRes.status, 200);
    assert.match(await capRes.text(), /__AG_USAGE_MONITOR_BRIDGE__/);

    assert.equal(telRes.status, 200);
    const tel = await telRes.json();
    assert.equal(tel.hostKind, 'codex');
    assert.ok(Array.isArray(tel.conversations));
    assert.ok(tel.consumption && tel.quotas && tel.activeConversation);
    assert.equal(
      tel.activeConversation.context.totalTokens,
      tel.activeConversation.context.usedTokens
    );

    assert.equal(accRes.status, 200);
    const acc = await accRes.json();
    assert.equal(acc.ok, true);
    assert.equal(acc.supported, true);

    assert.equal(sesRes.status, 200);
    const ses = await sesRes.json();
    assert.equal(ses.ok, true);
    assert.ok(Array.isArray(ses.sessions));
    assert.ok(Array.isArray(ses.clients));

    const statusText = await formatCodexCliStatusLine({ style: 'compact', preset: 'balanced', color: false });
    assert.ok(statusText.includes('t/s'));
  } finally {
    await srv.close();
  }
});
