import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { runInNewContext } from 'node:vm';

const home = mkdtempSync(join(tmpdir(), 'monitor audit '));
process.env.CODEX_HOME = home;
process.env.O_MONITOR_CODEX_DATA_DIR = join(home, 'data');
after(() => rmSync(home, { force: true, recursive: true, maxRetries: 3 }));
const { createCodexMonitorServer } = await import('../backend/codex-server.mjs');
const { dispatchCodexApiRequest } = await import('../backend/codex-api-actions.mjs');
const { scanCodexLocalData, clearCodexScannerCache, parseCodexRolloutFile } =
  await import('../backend/codex-scanner.mjs');
const { getCachedTrajectory, ROLLOUT_PARSE_CACHE_FILE } = await import('../backend/config.mjs');
const { listCodexSessions, previewCodexSessionsCleanup } = await import('../backend/codex-session-manager.mjs');
const { buildTelemetryPayload } = await import('../backend/codex-telemetry-builder.mjs');
const { BRIDGE_API_ROUTE_DEFS } = await import('../shared/window-bridge-protocol.mjs');

test('expired quotas are unknown and shared cycle usage is counted once', async () => {
  const { buildCodexQuotaPoolItem, buildCodexQuotasPayload } = await import('../backend/codex-quota.mjs');
  const nowMs = Date.now();
  const primary = { used_percent: 50, resets_at: nowMs - 1000 };
  const secondary = { used_percent: 20, resets_at: nowMs + 60000 };
  const pool = buildCodexQuotaPoolItem({ primary, secondary }, { nowMs });
  assert.equal(pool.remainingPct, null);
  assert.equal(pool.weeklyRemainingPct, 80);
  assert.equal(buildCodexQuotaPoolItem({ primary: { used_percent: null } }).has5h, false);
  const { quotas } = buildCodexQuotasPayload({
    nowMs,
    globalRateLimits: new Map(['codex', 'premium'].map((limitId) => [limitId, { limitId, secondary }])),
    poolCycleStats: new Map([['Claude & GPT', { cycleWeekly: { costUsd: 4, tokens: 200, calls: 2 } }]]),
  });
  assert.equal(quotas.weekly.tokens, 200);
  assert.equal(quotas.weekly.costUsd, 4);
});

test('failed atomic rename preserves the previous file', async () => {
  const { writeTextFileAtomicSync } = await import('../backend/fs-atomic.mjs');
  const file = join(home, 'atomic.txt');
  writeFileSync(file, 'old');
  assert.throws(() => writeTextFileAtomicSync(file, 'new', {
    renameFn() { throw new Error('locked'); },
  }), /locked/);
  assert.equal(readFileSync(file, 'utf8'), 'old');
});

test('account mutations require a fresh action nonce', async () => {
  const result = await dispatchCodexApiRequest({
    pathname: '/api/accounts/update', method: 'POST', body: { action: 'lockVault' },
  });
  assert.equal(result.data.error, 'invalidActionNonce');
});

test('unreadable vault is never replaced with empty account data', async () => {
  const { ACCOUNT_VAULT_FILE } = await import('../backend/config.mjs');
  mkdirSync(process.env.O_MONITOR_CODEX_DATA_DIR, { recursive: true });
  writeFileSync(ACCOUNT_VAULT_FILE, '{');
  await assert.rejects(dispatchCodexApiRequest({ pathname: '/api/accounts' }), /vault_unreadable/);
  assert.equal(readFileSync(ACCOUNT_VAULT_FILE, 'utf8'), '{');
  unlinkSync(ACCOUNT_VAULT_FILE);
});

test('HTTP requires a token and standalone preload only attaches it to same-origin calls', async (t) => {
  const server = createCodexMonitorServer({ port: 0 });
  const { port } = await server.listen();
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + port;
  const path = '/api/settings';
  assert.equal((await fetch(base + path)).status, 401);
  const js = await (await fetch(base + '/preload.js')).text();
  const window = { fetch: (url, opts) => fetch(base + url, opts) };
  runInNewContext(js, { window, URL, location: new URL(base) });
  assert.equal((await window.sidecar.fetch(path)).status, 200);
  assert.throws(() => window.sidecar.fetch('https://example.org/'), /invalid_origin/);
  for (const page of ['/', '/app.js', '/styles.css', '/assets/logo.svg']) {
    const res = await fetch(base + page);
    assert.equal(res.status, 200);
    await res.arrayBuffer();
  }
  assert.equal((await fetch(base + '/backend/codex-server.mjs')).status, 404);
  assert.equal((await fetch(base + '/preload.js', { headers: { Origin: 'null' } })).status, 403);
});

test('configured token stays out of preload, bridge preflight and malformed requests are handled', async (t) => {
  const token = 'test-credential';
  const server = createCodexMonitorServer({ port: 0, token });
  const { port } = await server.listen();
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + port;
  assert.ok(!(await (await fetch(base + '/preload.js')).text()).includes(token));
  const url = base + '/api/settings';
  const headers = { Origin: 'app://codex', Authorization: 'Bearer ' + token };
  assert.equal((await fetch(url, { method: 'OPTIONS', headers })).status, 204);
  assert.equal((await fetch(url, { headers })).status, 200);
  assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://example.org' } })).status, 403);
  for (const [body, status] of [['{', 400], ['x'.repeat(2097153), 413]]) {
    assert.equal((await fetch(url, { headers, method: 'POST', body })).status, status);
  }
});

test('all write-only bridge routes reject GET before dispatch', async () => {
  for (const route of BRIDGE_API_ROUTE_DEFS) {
    if (route.method !== 'POST' || ['/api/settings', '/api/host-i18n', '/api/session-migration/migrate'].includes(route.path)) continue;
    assert.equal((await dispatchCodexApiRequest({ pathname: route.path })).status, 405, route.path);
  }
});

const usage = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 10 };
const record = { type: 'token_usage_record', payload: { response_id: 'one', usage } };
const snapshot = { type: 'event_msg', payload: { type: 'token_count',
  info: { last_token_usage: usage, total_token_usage: { total_tokens: 110 } } } };

test('legacy and native turns in the same log are both retained', () => {
  const start = { type: 'event_msg', payload: { type: 'task_started' } };
  const file = fixture(join(home, 'transition.jsonl'), 'transition', [start, snapshot, start, snapshot, record]);
  assert.equal(parseCodexRolloutFile(file).steps.length, 2);
});
function fixture(file, id, events) {
  const rows = [{ type: 'session_meta', payload: { id } }, ...events];
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n'));
  return file;
}

test('legacy snapshots, duplicates and malformed token counts preserve the input total', () => {
  for (const [name, rows] of [['legacy', [snapshot, snapshot]], ['mixed', [snapshot, record, record]]]) {
    const parsed = parseCodexRolloutFile(fixture(join(home, name + '.jsonl'), name, rows));
    assert.equal(parsed.steps.length, 1);
    assert.equal(parsed.steps[0].cacheHitPct, 80);
    assert.equal(parsed.steps[0].totalTokens, 110);
  }
  const invalid = { ...record, payload: { usage: { ...usage, cached_input_tokens: 120, output_tokens: -4 } } };
  const step = parseCodexRolloutFile(fixture(join(home, 'bounds.jsonl'), 'bounds', [invalid])).steps[0];
  assert.equal(step.totalTokens, 100);
  assert.equal(step.cacheHitPct, 100);
});

test('SQLite totals stay separate, nested agents roll up, rebuild bypasses disk and prunes missing files', async () => {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.exec(`CREATE TABLE threads(id, title, cwd, archived, tokens_used, model, reasoning_effort,
    created_at, updated_at, first_user_message, originator, source, rollout_path);
    INSERT INTO threads(id, tokens_used) VALUES ('summary', 12345);
    CREATE TABLE thread_spawn_edges(parent_thread_id, child_thread_id);
    INSERT INTO thread_spawn_edges VALUES ('root','child'),('child','leaf'),('absent','orphan');`);
  db.close();
  const dir = join(home, 'sessions');
  mkdirSync(dir, { recursive: true });
  for (const id of ['root', 'child', 'leaf', 'orphan']) fixture(join(dir, id + '.jsonl'), id, [record]);
  const data = await buildTelemetryPayload('root', true, { range: 'all' });
  assert.equal(data.activeConversation.subagentCount, 2);
  assert.ok(data.conversations.some((c) => c.cascadeId === 'orphan'));
  const summary = listCodexSessions().sessions.find((s) => s.sessionId === 'summary');
  assert.equal(summary.totalTokens, 12345);
  assert.equal(summary.costUsd, null);
  assert.equal(summary.stepCount, 0);
  assert.equal(previewCodexSessionsCleanup({ cascadeIds: ['summary'] }).deletableCount, 0);
  const disk = JSON.parse(readFileSync(ROLLOUT_PARSE_CACHE_FILE));
  disk.entries[join(dir, 'root.jsonl')].parsed.steps = [];
  writeFileSync(ROLLOUT_PARSE_CACHE_FILE, JSON.stringify(disk));
  clearCodexScannerCache();
  assert.equal(scanCodexLocalData().sessions.find((s) => s.cascadeId === 'root').steps.length, 1);
  const gone = join(dir, 'orphan.jsonl');
  unlinkSync(gone);
  scanCodexLocalData({ force: true });
  assert.ok(!getCachedTrajectory('orphan'));
  assert.ok(!JSON.parse(readFileSync(ROLLOUT_PARSE_CACHE_FILE)).entries[gone]);
});
