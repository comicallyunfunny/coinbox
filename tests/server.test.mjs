import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getCoinboxMcpSpec, writeRepoMcpConfig } from '../packages/agents/mcp-installer.mjs';
import { addAlert } from '../packages/core/inbox.mjs';
import { recordSession } from '../packages/core/history.mjs';
import { loadWorkspace, registerGame } from '../packages/core/workspace.mjs';
import { createCoinboxServer } from '../packages/server/index.mjs';
import { TelemetryStore } from '../packages/telemetry/db-sqlite.mjs';
import { detectTelemetryMode } from '../packages/telemetry/mcp-bridge.mjs';

function makeMockSpawn() {
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.pid = 99999;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('mock agent ok\n'));
      child.emit('close', 0);
    });
    return child;
  };
  return { spawnImpl, calls };
}

test('Coinbox server serves setup, multi-game inbox, daily players, platforms, experiments, replays, and blocks traversal', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-srv-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-srv-repo-'));
  const uiDir = path.join(home, 'ui');
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<html><body>Coinbox OK</body></html>');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'neon-drift', version: '0.1.0', scripts: { build: 'echo ok' } }));

  const { game, paths } = registerGame({ repoPath: repo, name: 'Neon Drift' }, home);
  addAlert({ severity: 'info', title: 'Welcome', summary: 'Ready to iterate', run: 'run-0001', version: '0.1.0' }, paths.automationDir);
  const sRel = '.coinbox/history/sessions/run-0001-2027-01-01.md';
  fs.writeFileSync(path.join(repo, sRel), '# Session 1\nGreat run\n');
  recordSession({ 'run-id': 'run-0001', date: '2027-01-01', version: '0.1.0', 'session-file': sRel, classification: 'minor', summary: 'Initial', published: 'true', ads: '2.1' }, paths.automationDir);

  // Seed SQLite telemetry
  const tDir = path.join(home, 'telemetry');
  const store = new TelemetryStore(tDir);
  store.ingestBatch({ meta: { anon_id: 'a1', session_id: 'ss1', platform: 'gamepix', game_version: '0.1.0', ab_group: 'speed_test:fast' }, events: [{ kind: 'system', name: 'game_ready', ts: Date.now() - 40_000, data: {} }] }, game.id);
  store.close();

  const server = createCoinboxServer({ coinboxHome: home, uiDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const setupRes = await fetch(`${base}/api/setup/status`);
    assert.equal(setupRes.status, 200);
    const setup = await setupRes.json();
    assert.equal(setup.gamesCount, 1);
    assert.equal(setup.agent.configured, false);

    const badCustomRes = await fetch(`${base}/api/setup/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultCli: 'custom', customCommand: '' }),
    });
    assert.equal(badCustomRes.status, 400);

    const connectAgentRes = await fetch(`${base}/api/setup/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultCli: 'claude', models: { claude: 'sonnet' } }),
    });
    assert.equal(connectAgentRes.status, 200);
    const connectedBody = await connectAgentRes.json();
    assert.equal(connectedBody.ok, true);
    assert.equal(connectedBody.connectedAgent.id, 'claude');
    assert.equal(connectedBody.status.agent.configured, true);
    assert.ok(connectedBody.status.agent.configuredAt);

    const stateRes = await fetch(`${base}/api/games/${game.id}/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.inbox.alerts.length, 1);

    const statusRes = await fetch(`${base}/api/agents/status/${game.id}?refresh=1`);
    assert.equal(statusRes.status, 200);
    const agentStatus = await statusRes.json();
    assert.equal(agentStatus.ok, true);
    assert.equal(agentStatus.source, 'local');
    assert.equal(agentStatus.workingVersion, '0.1.0');
    assert.ok(Array.isArray(agentStatus.modifiedFiles));
    assert.ok(agentStatus.checkedAt);
    assert.ok(agentStatus.nextSchedule);

    const dailyRes = await fetch(`${base}/api/games/${game.id}/daily-players?days=7&tzOffsetMin=0`);
    const daily = await dailyRes.json();
    assert.equal(daily.liveConnected, true);
    assert.equal(daily.summary.todayPlayers, 1);
    assert.deepEqual(daily.platforms, ['gamepix']);

    const platsRes = await fetch(`${base}/api/games/${game.id}/platforms`);
    const plats = await platsRes.json();
    assert.ok(plats.platforms.length >= 5);
    assert.equal(plats.platforms.find((p) => p.id === 'playgama').capabilities.multiPhaseApproval, true);
    assert.equal(plats.platforms.find((p) => p.id === 'gxgames').capabilities.approvalWatch, false);

    const gxWatchRes = await fetch(`${base}/api/games/${game.id}/platforms/gxgames/watch`, { method: 'POST' });
    assert.equal(gxWatchRes.status, 200);
    const gxWatch = await gxWatchRes.json();
    assert.equal(gxWatch.ok, true);
    assert.equal(gxWatch.result.skipped, true);
    assert.equal(gxWatch.result.action, 'no_approval_gate');

    const pgWatchRes = await fetch(`${base}/api/games/${game.id}/platforms/playgama/watch`, { method: 'POST' });
    assert.equal(pgWatchRes.status, 200);
    const pgWatch = await pgWatchRes.json();
    assert.equal(pgWatch.result.action, 'unconfigured');
    assert.equal(pgWatch.platforms.find((p) => p.id === 'playgama').watchState.status, 'unconfigured');

    const watchAllRes = await fetch(`${base}/api/games/${game.id}/platforms/watch-all`, { method: 'POST' });
    assert.equal(watchAllRes.status, 200);
    const watchAll = await watchAllRes.json();
    assert.equal(watchAll.ok, true);

    const expRes = await fetch(`${base}/api/games/${game.id}/experiments`);
    const exp = await expRes.json();
    assert.equal(exp.results.speed_test.fast.sessions, 1);

    const trav1 = await fetch(`${base}/api/games/${game.id}/sessions/..%2Fconfig.json`);
    assert.equal(trav1.status, 400);
    const trav2 = await fetch(`${base}/api/games/${game.id}/replays/file/..%2F..%2Fsecrets.json`);
    assert.equal(trav2.status, 400);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('Coinbox OK'));
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Simplified onboarding: wrangler agent setup, cloudflare save CLI, browse, and auto-create game folder', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-onb-home-'));
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-onb-root-'));
  const { spawnImpl, calls } = makeMockSpawn();
  let mockPickResult = { ok: true, cancelled: false, path: parent };
  const connectedSet = new Set();
  const mockMcpInstaller = {
    getCoinboxMcpSpec,
    detectMcpConnections: ({ agents, coinboxRoot, coinboxHome }) => {
      const spec = getCoinboxMcpSpec({ coinboxRoot, coinboxHome });
      const byClient = {};
      for (const a of agents) {
        if (!spec.cliCommands[a.id]) continue;
        byClient[a.id] = {
          id: a.id,
          name: a.name,
          installed: Boolean(a.installed),
          connected: connectedSet.has(a.id),
          installCommand: spec.cliCommands[a.id],
        };
      }
      return { serverName: 'coinbox', connectedClients: Array.from(connectedSet), byClient };
    },
    connectMcpToClient: ({ cliId }) => {
      connectedSet.add(cliId);
      return { ok: true, cliId, commandDisplay: `${cliId} mcp add coinbox`, output: 'ok' };
    },
    disconnectMcpFromClient: ({ cliId }) => {
      connectedSet.delete(cliId);
      return { ok: true, cliId, output: 'removed' };
    },
    writeRepoMcpConfig,
    testStdioMcpBridge: async () => ({
      ok: true,
      serverInfo: { name: 'coinbox', version: '1.0.0' },
      toolCount: 10,
      tools: ['list_coinbox_games', 'get_telemetry_overview'],
      gamesCount: 1,
    }),
  };
  const mockPlatformAuth = new EventEmitter();
  const mockAuthSessions = new Map();
  mockPlatformAuth.listSessions = (gameId) => Array.from(mockAuthSessions.values()).filter((s) => s.gameId === gameId);
  mockPlatformAuth.startAuth = async ({ gameId, platformId, platformName, authMethod }) => {
    const mode = platformId === 'playgama' || authMethod === 'oauth-mcp' ? 'oauth' : 'browser';
    const session = {
      key: `${gameId}:${platformId}`,
      gameId,
      platformId,
      platformName,
      mode,
      status: mode === 'oauth' ? 'waiting_browser' : 'waiting_user',
      authUrl: mode === 'oauth' ? 'https://developer.playgama.com/api/oauth/authorize?test=1' : null,
      portalUrl: mode === 'browser' ? 'https://my.gamepix.com/' : null,
      message: mode === 'oauth' ? 'Approve Playgama' : 'Sign in in browser',
      error: null,
      updatedAt: new Date().toISOString(),
    };
    mockAuthSessions.set(session.key, session);
    return session;
  };
  mockPlatformAuth.completeBrowserAuth = async ({ gameId, platformId }) => {
    const key = `${gameId}:${platformId}`;
    const cur = mockAuthSessions.get(key);
    const next = { ...cur, status: 'connected', message: 'Saved!' };
    mockAuthSessions.set(key, next);
    const sharedDir = path.join(home, 'platform-auth');
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.writeFileSync(path.join(sharedDir, `${platformId}-storage.json`), JSON.stringify({ cookies: [] }));
    return next;
  };
  mockPlatformAuth.cancelAuth = async ({ gameId, platformId }) => {
    const key = `${gameId}:${platformId}`;
    const cur = mockAuthSessions.get(key) || { key, gameId, platformId };
    const next = { ...cur, status: 'cancelled' };
    mockAuthSessions.set(key, next);
    return next;
  };
  mockPlatformAuth.cancelAll = async () => {};
  mockPlatformAuth.clearAuth = ({ coinboxHome, platformId }) => {
    const p = path.join(coinboxHome, 'platform-auth', `${platformId}-storage.json`);
    if (fs.existsSync(p)) fs.unlinkSync(p);
    return { ok: true };
  };

  let pgImportCalls = 0;
  const mockPgTelemetry = {
    listPlaygamaApplications: async () => ({
      configured: true,
      applications: [{ id: 'pg-app-1', title: 'Neon Drift', status: 'APPROVED', updatedAt: '2027-01-01T00:00:00Z' }],
    }),
    ensurePlaygamaBaselineOnce: async ({ baselinePath, firstLivePlaygamaDate = '', force = false }) => {
      if (!force && fs.existsSync(baselinePath)) {
        const cur = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
        if (cur?.source === 'playgama_mcp_baseline') {
          return { imported: false, cached: true, baseline: cur };
        }
      }
      pgImportCalls += 1;
      const todayStr = new Date().toISOString().slice(0, 10);
      const yDay = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const days = [
        { date: yDay, platform: 'playgama', players: 9, sessions: 12 },
        { date: todayStr, platform: 'playgama', players: 14, sessions: 18 },
      ].filter((d) => !firstLivePlaygamaDate || d.date < firstLivePlaygamaDate);
      const baseline = {
        version: 1,
        source: 'playgama_mcp_baseline',
        applicationId: 'pg-app-1',
        appTitle: 'Neon Drift',
        importedAt: new Date().toISOString(),
        fetchedThroughDate: todayStr,
        liveStartDate: firstLivePlaygamaDate || '',
        metrics: {
          adShowsPerPlay: null,
          avgPlaytimeMinutes: 5.2,
          bounceRatePercent: 17.5,
          retentionPercent: null,
          users: 23,
          sessions: 30,
          errors: 0,
        },
        days,
      };
      fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
      fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2));
      return { imported: true, baseline };
    },
    lockBaselineLiveCutoff: ({ baselinePath, firstLivePlaygamaDate }) => {
      if (!fs.existsSync(baselinePath)) return null;
      const cur = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
      const cutoff = cur.liveStartDate && cur.liveStartDate <= firstLivePlaygamaDate ? cur.liveStartDate : firstLivePlaygamaDate;
      cur.liveStartDate = cutoff;
      cur.days = (cur.days || []).filter((d) => !(d.platform === 'playgama' && d.date >= cutoff));
      fs.writeFileSync(baselinePath, JSON.stringify(cur, null, 2));
      return cur;
    },
  };

  let mockLiveRows = [];
  const server = createCoinboxServer({
    coinboxHome: home,
    spawnImpl,
    pickDirectoryImpl: async () => mockPickResult,
    mcpInstaller: mockMcpInstaller,
    platformAuthManager: mockPlatformAuth,
    playgamaTelemetry: mockPgTelemetry,
    fetchDailyPlayers: async () => ({
      liveConnected: mockLiveRows.length > 0,
      telemetrySource: mockLiveRows.length > 0 ? 'local-sqlite' : null,
      telemetryError: null,
      rows: mockLiveRows,
    }),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Trigger Cloudflare setup via agent
    const cfRes = await fetch(`${base}/api/setup/cloudflare/setup-via-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc123', accountName: 'Indie Dev' }),
    });
    assert.equal(cfRes.status, 202);
    const cfBody = await cfRes.json();
    assert.equal(cfBody.ok, true);
    assert.equal(cfBody.job.gameId, '__workspace__');
    assert.equal(cfBody.job.kind, 'cloudflare_setup');
    assert.ok(fs.existsSync(path.join(home, 'cloudflare-worker', 'wrangler.toml')));

    // 2. Verify CLI cloudflare save persists worker URL
    execFileSync(
      process.execPath,
      [
        path.resolve('bin/coinbox.mjs'),
        'cloudflare',
        'save',
        '--worker-url',
        'https://game-diagnostics.my-sub.workers.dev',
        '--account-id',
        'acc123',
        '--d1-id',
        'd1-uuid-42',
      ],
      { env: { ...process.env, COINBOX_HOME: home } }
    );
    const ws = loadWorkspace(home);
    assert.equal(ws.cloudflare.mode, 'cloudflare');
    assert.equal(ws.cloudflare.subdomain, 'my-sub');
    assert.equal(ws.cloudflare.ingestUrl, 'https://game-diagnostics.my-sub.workers.dev/api/v1/ingest');
    assert.equal(ws.cloudflare.d1DatabaseId, 'd1-uuid-42');

    // 3. Browse directory API & native folder picker endpoint
    const browseRes = await fetch(`${base}/api/fs/browse?path=${encodeURIComponent(parent)}`);
    assert.equal(browseRes.status, 200);
    const browse = await browseRes.json();
    assert.equal(browse.currentPath, parent);

    const pickRes = await fetch(`${base}/api/fs/pick-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialPath: parent }),
    });
    assert.equal(pickRes.status, 200);
    const picked = await pickRes.json();
    assert.equal(picked.ok, true);
    assert.equal(picked.cancelled, false);
    assert.equal(picked.path, parent);

    mockPickResult = { ok: true, cancelled: true, path: null };
    const cancelRes = await fetch(`${base}/api/fs/pick-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialPath: parent }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelled = await cancelRes.json();
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.cancelled, true);

    // 4. Create new folder + register game + spawn agent setup
    const newGameDir = path.join(parent, 'neon-bricks');
    const createRes = await fetch(`${base}/api/games`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoPath: newGameDir,
        name: 'Neon Bricks',
        createIfMissing: true,
        autoSetupAgent: true,
        gameIdea: 'Neon brick breaker with combo multipliers',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.equal(created.folderKind, 'new_folder');
    assert.ok(fs.existsSync(newGameDir));
    assert.ok(created.job && created.job.kind === 'bootstrap_game');
    assert.ok(calls.length >= 2);

    // 5. Per-game Cloudflare Wrangler bundle isolation & per-game MCP routing
    const connRes = await fetch(`${base}/api/setup/cloudflare/wrangler/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc123', accountName: 'Indie Dev' }),
    });
    assert.equal(connRes.status, 200);
    const connBody = await connRes.json();
    assert.equal(connBody.cloudflare.mode, 'cloudflare');
    assert.equal(connBody.cloudflare.authMode, 'wrangler');

    const perGameWorkerDir = path.join(home, 'cloudflare-workers', created.game.id);
    const onboardRes = await fetch(`${base}/api/games/${created.game.id}/onboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(onboardRes.status, 202);
    const toml = fs.readFileSync(path.join(perGameWorkerDir, 'wrangler.toml'), 'utf8');
    assert.ok(toml.includes('name = "neon-bricks-diagnostics"'));
    assert.ok(toml.includes('database_name = "neon-bricks-diagnostics-db"'));
    assert.ok(toml.includes(created.game.appKey));

    execFileSync(
      process.execPath,
      [
        path.resolve('bin/coinbox.mjs'),
        'cloudflare',
        'save',
        '--game',
        created.game.id,
        '--worker-url',
        'https://neon-bricks-diagnostics.studio.workers.dev',
        '--worker-name',
        'neon-bricks-diagnostics',
        '--d1-name',
        'neon-bricks-diagnostics-db',
        '--d1-id',
        'd1-neon-99',
      ],
      { env: { ...process.env, COINBOX_HOME: home } }
    );
    const tMode = await detectTelemetryMode(home, created.game.id);
    assert.equal(tMode.source, 'cloudflare-game');
    assert.equal(tMode.url, 'https://neon-bricks-diagnostics.studio.workers.dev/mcp');

    // 6. Coinbox MCP setup endpoints (status, connect, test, sync-repo preserving existing entries)
    const mcpStatusRes = await fetch(`${base}/api/setup/mcp/status`);
    assert.equal(mcpStatusRes.status, 200);
    const mcpStatus = await mcpStatusRes.json();
    assert.equal(mcpStatus.tools.length, 10);
    assert.equal(mcpStatus.spec.serverName, 'coinbox');

    const mcpConnRes = await fetch(`${base}/api/setup/mcp/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cliId: 'agy' }),
    });
    assert.equal(mcpConnRes.status, 200);
    const mcpConn = await mcpConnRes.json();
    assert.equal(mcpConn.ok, true);
    assert.equal(mcpConn.status.mcp.connected, true);
    assert.ok(mcpConn.status.mcp.connectedClients.includes('agy'));

    const mcpTestRes = await fetch(`${base}/api/setup/mcp/test`, { method: 'POST' });
    assert.equal(mcpTestRes.status, 200);
    const mcpTest = await mcpTestRes.json();
    assert.equal(mcpTest.ok, true);
    assert.equal(mcpTest.toolCount, 10);

    const agentsCfgDir = path.join(newGameDir, '.agents');
    fs.mkdirSync(agentsCfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsCfgDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'playgama-cloud': { command: 'node', args: ['playgama.mjs'] } } }, null, 2)
    );
    const syncRes = await fetch(`${base}/api/setup/mcp/sync-repo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gameId: created.game.id }),
    });
    assert.equal(syncRes.status, 200);
    const mergedCfg = JSON.parse(fs.readFileSync(path.join(agentsCfgDir, 'mcp_config.json'), 'utf8'));
    assert.ok(mergedCfg.mcpServers['playgama-cloud']);
    assert.ok(mergedCfg.mcpServers.coinbox);

    // 7. Platform auth endpoints (OAuth start, browser start + complete, cancel, clear)
    const pgStart = await fetch(`${base}/api/games/${created.game.id}/platforms/playgama/auth/start`, { method: 'POST' });
    assert.equal(pgStart.status, 200);
    const pgBody = await pgStart.json();
    assert.equal(pgBody.ok, true);
    assert.equal(pgBody.session.status, 'waiting_browser');
    assert.ok(pgBody.session.authUrl);

    const gpStart = await fetch(`${base}/api/games/${created.game.id}/platforms/gamepix/auth/start`, { method: 'POST' });
    assert.equal(gpStart.status, 200);
    assert.equal((await gpStart.json()).session.status, 'waiting_user');

    const gpDone = await fetch(`${base}/api/games/${created.game.id}/platforms/gamepix/auth/complete`, { method: 'POST' });
    assert.equal(gpDone.status, 200);
    const gpDoneBody = await gpDone.json();
    assert.equal(gpDoneBody.session.status, 'connected');
    assert.equal(gpDoneBody.platforms.find((p) => p.id === 'gamepix').authConfigured, true);

    const gpCancel = await fetch(`${base}/api/games/${created.game.id}/platforms/playgama/auth/cancel`, { method: 'POST' });
    assert.equal(gpCancel.status, 200);
    assert.equal((await gpCancel.json()).session.status, 'cancelled');

    const gpClear = await fetch(`${base}/api/games/${created.game.id}/platforms/gamepix/auth`, { method: 'DELETE' });
    assert.equal(gpClear.status, 200);
    assert.equal((await gpClear.json()).platforms.find((p) => p.id === 'gamepix').authConfigured, false);

    // 8. One-time Playgama MCP baseline import into /state and anti-double-counting cutoff in /daily-players
    const stWithBaseRes = await fetch(`${base}/api/games/${created.game.id}/state`);
    assert.equal(stWithBaseRes.status, 200);
    const stWithBase = await stWithBaseRes.json();
    assert.equal(stWithBase.baseline.metrics.avgPlaytimeMinutes, 5.2);
    assert.equal(stWithBase.baseline.metrics.bounceRatePercent, 17.5);
    assert.equal(pgImportCalls, 1);

    const pgAppsRes = await fetch(`${base}/api/games/${created.game.id}/playgama/applications`);
    assert.equal(pgAppsRes.status, 200);
    const pgApps = await pgAppsRes.json();
    assert.equal(pgApps.applications.length, 1);

    // Before live telemetry starts, daily-players shows imported baseline days (no extra MCP call)
    const preLiveRes = await fetch(`${base}/api/games/${created.game.id}/daily-players?days=7&tzOffsetMin=0`);
    const preLive = await preLiveRes.json();
    assert.equal(preLive.hasBaseline, true);
    assert.equal(preLive.summary.todayPlayers, 14);
    assert.equal(pgImportCalls, 1);

    // Once live telemetry logs 2 Playgama players today, TODAY shows 2 (never 14+2=16!) while yesterday stays 9
    mockLiveRows = [
      {
        day: new Date().toISOString().slice(0, 10),
        platform: 'playgama',
        players: 2,
        sessions: 2,
        active_sessions: 1,
        ad_shows: 0,
        total_duration_ms: 0,
        last_event_ms: Date.now(),
      },
    ];

    const postLiveRes = await fetch(`${base}/api/games/${created.game.id}/daily-players?days=7&tzOffsetMin=0`);
    const postLive = await postLiveRes.json();
    assert.equal(postLive.liveConnected, true);
    assert.equal(postLive.summary.todayPlayers, 2);
    const yStr = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    assert.equal(postLive.days.find((d) => d.date === yStr).totalPlayers, 9);
    assert.equal(pgImportCalls, 1);

    // 9. Manual starting baseline save (PUT /api/games/:id/baseline) persists values and keeps days/cutoff intact
    const badBaseRes = await fetch(`${base}/api/games/${created.game.id}/baseline`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ metrics: { retentionPercent: 'not-a-number' } }),
    });
    assert.equal(badBaseRes.status, 400);

    const putBaseRes = await fetch(`${base}/api/games/${created.game.id}/baseline`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ metrics: { retentionPercent: 14.2, adShowsPerPlay: 1.8 } }),
    });
    assert.equal(putBaseRes.status, 200);
    const putBaseBody = await putBaseRes.json();
    assert.equal(putBaseBody.baseline.metrics.retentionPercent, 14.2);
    assert.equal(putBaseBody.baseline.metrics.adShowsPerPlay, 1.8);
    assert.equal(putBaseBody.baseline.metrics.avgPlaytimeMinutes, 5.2);
    assert.ok(putBaseBody.baseline.manualMetrics.includes('retentionPercent'));

    const afterManualDaily = await (
      await fetch(`${base}/api/games/${created.game.id}/daily-players?days=7&tzOffsetMin=0`)
    ).json();
    assert.equal(afterManualDaily.summary.todayPlayers, 2);
    assert.equal(afterManualDaily.days.find((d) => d.date === yStr).totalPlayers, 9);

    // 10. GitHub auth status & local Git setup endpoints
    const ghStatRes = await fetch(`${base}/api/setup/github/status`);
    assert.equal(ghStatRes.status, 200);
    const ghStat = await ghStatRes.json();
    assert.equal(typeof ghStat.connected, 'boolean');

    const gitSetupRes = await fetch(`${base}/api/games/${created.game.id}/git/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ createGithubRepo: false }),
    });
    assert.equal(gitSetupRes.status, 200);
    const gitSetupBody = await gitSetupRes.json();
    assert.equal(gitSetupBody.ok, true);
    assert.equal(gitSetupBody.git.isGit, true);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('Coinbox server supports platform auth reset and returns 400 when completing on Google Sign-In', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-srv-auth-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-srv-auth-repo-'));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'star-hopper', version: '0.1.0' }));
  const { game } = registerGame({ repoPath: repo, name: 'Star Hopper' }, home);

  const mockPlatformAuth = new EventEmitter();
  mockPlatformAuth.listSessions = () => [];
  mockPlatformAuth.startAuth = async () => ({ status: 'waiting_user' });
  mockPlatformAuth.cancelAuth = async () => ({ status: 'cancelled' });
  mockPlatformAuth.clearAuth = () => ({ ok: true });
  mockPlatformAuth.completeBrowserAuth = async () => {
    throw new Error('Still on Google Sign-In, which Google blocks in automated browsers.');
  };
  mockPlatformAuth.resetBrowserAuthPage = async ({ gameId, platformId }) => ({
    key: `${gameId}:${platformId}`,
    gameId,
    platformId,
    platformName: 'GX.games',
    mode: 'browser',
    status: 'waiting_user',
    googleSignInDetected: false,
  });

  const server = createCoinboxServer({
    coinboxHome: home,
    platformAuthManager: mockPlatformAuth,
    enableScheduler: false,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const completeRes = await fetch(
      `${baseUrl}/api/games/${encodeURIComponent(game.id)}/platforms/gxgames/auth/complete`,
      { method: 'POST' }
    );
    assert.equal(completeRes.status, 400);
    const completeBody = await completeRes.json();
    assert.match(completeBody.error, /Still on Google Sign-In/);

    const resetRes = await fetch(
      `${baseUrl}/api/games/${encodeURIComponent(game.id)}/platforms/gxgames/auth/reset`,
      { method: 'POST' }
    );
    assert.equal(resetRes.status, 200);
    const resetBody = await resetRes.json();
    assert.equal(resetBody.ok, true);
    assert.equal(resetBody.session.platformId, 'gxgames');
    assert.equal(resetBody.session.googleSignInDetected, false);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
