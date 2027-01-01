import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { registerGame } from '../packages/core/workspace.mjs';
import { TelemetryStore, isReadonlySqlSafe } from '../packages/telemetry/db-sqlite.mjs';
import { createTelemetryServers } from '../packages/telemetry/local-server.mjs';
import { testStdioMcpBridge } from '../packages/telemetry/mcp-bridge.mjs';
import { handleMcpMessage } from '../packages/telemetry/mcp-tools.mjs';

test('multi-game TelemetryStore isolates games, A/B experiments, errors, and replays', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-tel-'));
  const store = new TelemetryStore(dir);
  try {
    const now = Date.now();
    store.ingestBatch(
      {
        meta: { anon_id: 'u1', session_id: 's1', platform: 'gamepix', game_version: '1.0.0', ab_group: 'hud_v1:compact', vw: 800, vh: 450 },
        events: [
          { kind: 'system', name: 'platform_message_game_ready', ts: now - 60_000, data: {} },
          { kind: 'custom', name: 'level_win', ts: now - 10_000, data: {} },
          { kind: 'standard', name: 'rewarded_opened', ts: now - 5_000, data: {} },
          { kind: 'custom', name: 'replay_init', ts: now - 60_000, data: { rver: 1, seed: 42, vw: 800, vh: 450, targets: ['other', 'play'] } },
          { kind: 'custom', name: 'replay_chunk', ts: now - 30_000, data: { seq: 0, t0: 0, ops: [[0, 4, 100, 120, 1]] } },
        ],
        errors: [{ type: 'error', message: 'Boom user@example.com 12345', source: 'https://x.test/app-abc12345.js', line: 12, col: 4, ts: now - 2000 }],
      },
      'game-a'
    );

    store.ingestBatch(
      {
        meta: { anon_id: 'u2', session_id: 's2', platform: 'web', game_version: '2.0.0' },
        events: [{ kind: 'system', name: 'platform_message_game_ready', ts: now - 45_000, data: {} }],
      },
      'game-b'
    );

    const ovA = store.getOverview({ gameId: 'game-a' });
    const ovB = store.getOverview({ gameId: 'game-b' });
    assert.equal(ovA.sessions, 1);
    assert.equal(ovB.sessions, 1);
    assert.equal(ovA.ads.rewarded_shows, 1);
    assert.equal(ovB.ads.rewarded_shows, 0);
    assert.equal(ovA.replay_capable_sessions, 1);

    const ab = store.getAbExperimentReport({ gameId: 'game-a', conversionEvent: 'level_win' });
    assert.equal(ab.experiments.hud_v1.compact.conversion_rate_pct, 100);

    const errs = store.getGameErrors({ gameId: 'game-a' });
    assert.equal(errs.groups.length, 1);
    assert.ok(errs.groups[0].message.includes('<email>'));
    assert.ok(!errs.groups[0].message.includes('user@example.com'));

    const trace = store.getReplayTrace({ gameId: 'game-a', userRef: '' , sessionRef: store.getSessionFacts({ gameId: 'game-a' }).sessions[0].session_ref });
    assert.equal(trace.ok, true);
    assert.equal(trace.chunks.length, 1);

    assert.equal(isReadonlySqlSafe('SELECT COUNT(*) FROM sessions').ok, true);
    assert.equal(isReadonlySqlSafe('DROP TABLE sessions').ok, false);
    assert.equal(isReadonlySqlSafe('SELECT 1; DELETE FROM sessions').ok, false);

    const mcpReply = handleMcpMessage(store, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(mcpReply.result.serverInfo.name, 'coinbox-telemetry');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('local-server accepts gzip ingest with GAME_KEYS routing and serves MCP', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-tsrv-'));
  const srv = createTelemetryServers({ dataDir: dir, ingestPort: 0, mcpPort: 0, gameKeys: { key_alpha: 'alpha' } });
  const info = await srv.listen();
  try {
    const body = zlib.gzipSync(
      Buffer.from(
        JSON.stringify({
          meta: { anon_id: 'p1', session_id: 'sess1', platform: 'gxgames', game_version: '0.1.0' },
          events: [{ kind: 'system', name: 'game_ready', ts: Date.now(), data: {} }],
        })
      )
    );
    const bad = await fetch(`http://127.0.0.1:${info.ingestPort}/api/v1/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'X-App-Key': 'wrong' },
      body,
    });
    assert.equal(bad.status, 403);

    const ok = await fetch(`http://127.0.0.1:${info.ingestPort}/api/v1/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'X-App-Key': 'key_alpha' },
      body,
    });
    assert.equal(ok.status, 202);

    const mcpRes = await fetch(`http://127.0.0.1:${info.mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_telemetry_overview', arguments: { gameId: 'alpha' } } }),
    });
    const mcpJson = await mcpRes.json();
    const overview = JSON.parse(mcpJson.result.content[0].text);
    assert.equal(overview.sessions, 1);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('coinbox stdio MCP bridge initializes, lists 10 tools, and lists registered games', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mcp-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mcp-repo-'));
  try {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'astro-dash', version: '0.1.0' }));
    registerGame({ repoPath: repo, name: 'Astro Dash' }, home);

    const res = await testStdioMcpBridge({
      coinboxRoot: path.resolve('.'),
      coinboxHome: home,
      timeoutMs: 6000,
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.serverInfo.name, 'coinbox');
    assert.equal(res.toolCount, 10);
    assert.ok(res.tools.includes('list_coinbox_games'));
    assert.ok(res.tools.includes('get_telemetry_overview'));
    assert.equal(res.gamesCount, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
