import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentJobManager } from '../packages/agents/spawner.mjs';
import { detectInstalledAgents } from '../packages/agents/registry.mjs';
import { provisionAndDeployWorker, verifyCloudflareToken } from '../packages/cloudflare/provisioner.mjs';
import { clearPlatformPendingQueue, enqueuePlatformBuild, loadPlatformQueue } from '../packages/platforms/build-queue.mjs';
import { discoverGamePlatforms } from '../packages/platforms/catalog.mjs';
import { classifyGameDistributionState, findMatchingGameRecord, runGameDistributionWatchCycle } from '../packages/platforms/gamedistribution-watch.mjs';
import { classifyGamePixPageState, extractCurrentBuildId, parseBuildReadyState, saveGamePixQueue } from '../packages/platforms/gamepix-publish.mjs';
import { runGamePixWatchCycle } from '../packages/platforms/gamepix-watch.mjs';
import { classifyGxGamesPageState, formatGxVersion } from '../packages/platforms/gxgames-publish.mjs';
import { PlatformAuthManager, getBrowserAuthGuidance, isGoogleAuthUrl } from '../packages/platforms/platform-auth.mjs';
import { isPlaygamaConfigured } from '../packages/platforms/playgama-mcp.mjs';
import {
  computeDateRange,
  fetchPlaygamaDashboardData,
  mergeDailyRowsWithPlaygama,
  resolvePlaygamaApplicationId,
} from '../packages/platforms/playgama-telemetry.mjs';
import { classifyPlaygamaMultiPhaseState, runPlaygamaWatchCycle } from '../packages/platforms/playgama-watch.mjs';
import { runPlatformWatch } from '../packages/platforms/watcher-runner.mjs';
import { CoinboxScheduler } from '../packages/core/scheduler.mjs';
import { loadInbox } from '../packages/core/inbox.mjs';

test('Cloudflare provisioner verifies token, creates D1, applies schema, and deploys multi-module Worker', async () => {
  const calls = [];
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    const u = String(url);
    if (u.endsWith('/user/tokens/verify')) return new Response(JSON.stringify({ success: true, result: { status: 'active' } }));
    if (u.endsWith('/accounts')) return new Response(JSON.stringify({ success: true, result: [{ id: 'acc-1', name: 'Indie Studio' }] }));
    if (u.endsWith('/workers/subdomain') && (init.method || 'GET') === 'GET') return new Response(JSON.stringify({ success: true, result: { subdomain: 'indie-studio' } }));
    if (u.endsWith('/d1/database') && (init.method || 'GET') === 'GET') return new Response(JSON.stringify({ success: true, result: [] }));
    if (u.endsWith('/d1/database') && init.method === 'POST') return new Response(JSON.stringify({ success: true, result: { uuid: 'db-uuid-1', name: 'game-diagnostics-db' } }));
    if (u.includes('/d1/database/db-uuid-1/query')) return new Response(JSON.stringify({ success: true, result: [] }));
    if (u.includes('/workers/scripts/my-diag') && init.method === 'PUT') return new Response(JSON.stringify({ success: true, result: { id: 'my-diag' } }));
    if (u.includes('/workers/scripts/my-diag/subdomain')) return new Response(JSON.stringify({ success: true, result: { enabled: true } }));
    if (u.endsWith('/health')) return new Response(JSON.stringify({ ok: true }));
    return new Response(JSON.stringify({ success: false, errors: [{ message: `Unexpected ${u}` }] }), { status: 404 });
  };

  const verified = await verifyCloudflareToken('cf-tok', { fetchImpl: mockFetch });
  assert.equal(verified.accounts[0].subdomain, 'indie-studio');

  const deployed = await provisionAndDeployWorker({
    apiToken: 'cf-tok',
    accountId: 'acc-1',
    workerName: 'my-diag',
    serviceName: 'my-game-server',
    d1DatabaseName: 'game-diagnostics-db',
    gameKeys: { k1: 'game-1' },
    telemetrySalt: 'a'.repeat(64),
    mcpSecret: 'secret-token-123',
    fetchImpl: mockFetch,
  });
  assert.equal(deployed.workerUrl, 'https://my-diag.indie-studio.workers.dev');
  assert.equal(deployed.healthOk, true);
  assert.ok(deployed.schemaStatementsApplied >= 8);
  assert.ok(calls.some((c) => c.method === 'PUT' && c.url.includes('/workers/scripts/my-diag')));
});

test('platform state classifiers and Playgama unconfigured degrade', () => {
  assert.equal(classifyGamePixPageState({ url: 'https://my.gamepix.com/login', text: 'Sign in' }).state, 'auth_required');
  assert.equal(classifyGamePixPageState({ url: 'https://my.gamepix.com/', text: 'Please verify you are human' }).state, 'captcha_blocked');
  assert.equal(extractCurrentBuildId('Download the current build (BUILD12345).'), 'BUILD12345');
  assert.equal(parseBuildReadyState('Upload failed: invalid zip').failed, true);

  assert.equal(classifyGxGamesPageState({ url: 'https://dev.gx.games/', text: 'Choose file', hasChooseFileButton: true }).state, 'ready');
  assert.equal(formatGxVersion('1.2.3'), '1.2.3.0');
  const tmpAuto = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pg-auto-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pg-home-'));
  try {
    assert.equal(isPlaygamaConfigured(tmpAuto, tmpHome), false);
  } finally {
    fs.rmSync(tmpAuto, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('discoverGamePlatforms detects shared platform-auth credentials and clearAuth removes them', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pa-home-'));
  const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pa-auto-'));
  try {
    const sharedDir = path.join(home, 'platform-auth');
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.writeFileSync(path.join(sharedDir, 'playgama-token.json'), JSON.stringify({ access_token: 'tok' }));
    fs.writeFileSync(path.join(sharedDir, 'gamepix-storage.json'), JSON.stringify({ cookies: [] }));

    const list = discoverGamePlatforms(autoDir, { platforms: [] }, home);
    const pg = list.find((p) => p.id === 'playgama');
    const gp = list.find((p) => p.id === 'gamepix');
    const gx = list.find((p) => p.id === 'gxgames');
    assert.equal(pg.authConfigured, true);
    assert.equal(gp.authConfigured, true);
    assert.equal(gx.authConfigured, false);

    const mgr = new PlatformAuthManager();
    mgr.clearAuth({ automationDir: autoDir, coinboxHome: home, platformId: 'gamepix' });
    const after = discoverGamePlatforms(autoDir, { platforms: [] }, home);
    assert.equal(after.find((p) => p.id === 'gamepix').authConfigured, false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(autoDir, { recursive: true, force: true });
  }
});

test('agent registry detects CLIs and AgentJobManager tracks jobs', async () => {
  const agents = detectInstalledAgents({});
  assert.ok(agents.some((a) => a.id === 'claude'));
  assert.ok(agents.some((a) => a.id === 'agy'));

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-job-'));
  try {
    const manager = new AgentJobManager();
    const job = manager.spawnSubagent({
      game: { id: 'g1', name: 'Test', repoPath: repo, automationDirName: '.coinbox' },
      cliId: 'custom',
      customCommand: 'echo hello-subagent',
      kind: 'custom',
      title: 'Test Job',
      prompt: 'test',
      cwd: repo,
    });
    assert.equal(job.status, 'running');
    let finished = manager.getJob(job.id);
    for (let i = 0; i < 30 && finished.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      finished = manager.getJob(job.id);
    }
    assert.equal(finished.status, 'succeeded');
    assert.ok(finished.logs.some((l) => l.line.includes('hello-subagent')));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('discoverGamePlatforms exposes accurate watcher capabilities for all built-in platforms', () => {
  const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-caps-'));
  try {
    const list = discoverGamePlatforms(autoDir, { platforms: [] });
    const byId = Object.fromEntries(list.map((p) => [p.id, p]));

    assert.equal(byId.playgama.reviewType, 'MULTI_PHASE');
    assert.equal(byId.playgama.capabilities.approvalWatch, true);
    assert.equal(byId.playgama.capabilities.rejectionWatch, true);
    assert.equal(byId.playgama.capabilities.multiPhaseApproval, true);
    assert.deepEqual(byId.playgama.capabilities.phases, ['archive_qa', 'qualification', 'moderation', 'catalog_live']);

    assert.equal(byId.gamepix.capabilities.approvalWatch, true);
    assert.equal(byId.gamepix.capabilities.rejectionWatch, true);
    assert.equal(byId.gamepix.capabilities.multiPhaseApproval, false);

    assert.equal(byId.gamedistribution.capabilities.approvalWatch, true);
    assert.equal(byId.gamedistribution.capabilities.rejectionWatch, true);

    assert.equal(byId.gxgames.reviewType, 'DIRECT');
    assert.equal(byId.gxgames.capabilities.approvalWatch, false);
    assert.equal(byId.gxgames.capabilities.rejectionWatch, false);

    assert.equal(byId.web.reviewType, 'NONE');
    assert.equal(byId.web.capabilities.approvalWatch, false);
    assert.equal(byId.web.capabilities.rejectionWatch, false);

    // Uniform latest-only build queue defaults on all review-gated platforms
    assert.equal(byId.playgama.config.queueEnabled, true);
    assert.equal(byId.playgama.config.keepOnlyNewestInQueue, true);
    assert.equal(byId.gamepix.config.queueEnabled, true);
    assert.equal(byId.gamepix.config.keepOnlyNewestInQueue, true);
    assert.equal(byId.gamedistribution.config.queueEnabled, true);
    assert.equal(byId.gamedistribution.config.keepOnlyNewestInQueue, true);
    assert.equal(byId.gxgames.config.queueEnabled, false);
    assert.equal(byId.web.config.queueEnabled, false);

    // Generic build queue works uniformly for Playgama and GameDistribution
    const fakeZip1 = path.join(autoDir, 'b1.zip');
    const fakeZip2 = path.join(autoDir, 'b2.zip');
    fs.writeFileSync(fakeZip1, 'zip1');
    fs.writeFileSync(fakeZip2, 'zip2');
    for (const pid of ['playgama', 'gamedistribution']) {
      enqueuePlatformBuild(autoDir, pid, { zipPath: fakeZip1, appVersion: '1.0.0' });
      enqueuePlatformBuild(autoDir, pid, { zipPath: fakeZip2, appVersion: '1.1.0' });
      const q = loadPlatformQueue(autoDir, pid);
      assert.equal(q.pending.appVersion, '1.1.0');
      assert.deepEqual(q.pending.supersededVersions, ['1.0.0']);
      clearPlatformPendingQueue(autoDir, pid);
      assert.equal(loadPlatformQueue(autoDir, pid).pending, null);
    }
  } finally {
    fs.rmSync(autoDir, { recursive: true, force: true });
  }
});

test('Playgama multi-phase watcher handles archive QA failure, qualification policy block, moderation rejection, and catalog approval', async () => {
  // 1. Archive QA PROBLEM -> fixable rejection
  const r1 = classifyPlaygamaMultiPhaseState({
    archiveId: 'arch-1',
    archiveStatus: {
      processing: 'DONE',
      state: { status: 'PROBLEM', reason: 'BRIDGE_NOT_INITIALIZED', message: 'Bridge was not initialized on boot.' },
    },
  });
  assert.equal(r1.status, 'rejected');
  assert.equal(r1.currentPhase, 'archive_qa');
  assert.equal(r1.rejection.fixable, true);
  assert.equal(r1.rejection.code, 'BRIDGE_NOT_INITIALIZED');

  // 2. Qualification BAD_CONTENT_QUALITY -> NOT code-fixable!
  const r2 = classifyPlaygamaMultiPhaseState({
    archiveId: 'arch-2',
    archiveStatus: { processing: 'DONE', state: { status: 'PASSED' } },
    qualificationState: {
      site: { status: 'LIVE', link: 'https://example.com/qual' },
      contentCheck: 'BAD_CONTENT_QUALITY',
      contentCheckMessage: 'Does not meet content requirements.',
    },
  });
  assert.equal(r2.status, 'rejected');
  assert.equal(r2.currentPhase, 'qualification');
  assert.equal(r2.rejection.fixable, false);
  assert.equal(r2.rejection.code, 'BAD_CONTENT_QUALITY');
  assert.equal(r2.rejection.summary, 'Does not meet content requirements.');

  // 3. Full watch cycle: BAD_CONTENT_QUALITY alerts Inbox once and NEVER triggers auto-fix
  const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pgw-'));
  try {
    fs.writeFileSync(
      path.join(autoDir, 'config.json'),
      JSON.stringify({
        platforms: [{ id: 'playgama', enabled: true, applicationId: 'app-123', autoFixRejections: true }],
      })
    );
    const mockPolicyTool = async (name) => {
      if (name === 'get_application') return { archives: [{ id: 'arch-9', createdAt: '2027-01-01T00:00:00Z' }] };
      if (name === 'get_archive_status') return { processing: 'DONE', state: { status: 'PASSED' } };
      if (name === 'get_qualification_state') {
        return {
          site: { status: 'LIVE', link: 'https://example.com/q' },
          contentCheck: 'BAD_CONTENT_QUALITY',
          contentCheckMessage: 'Exact policy rejection message.',
        };
      }
      return {};
    };
    const cyc1 = await runPlaygamaWatchCycle({
      automationDir: autoDir,
      gameName: 'Star Hopper',
      gameId: 'star-hopper',
      isConfiguredFn: () => true,
      callToolFn: mockPolicyTool,
    });
    assert.equal(cyc1.shouldTriggerAutoFix, false);
    assert.equal(cyc1.autoFixReason, 'not_code_fixable');
    assert.equal(cyc1.inboxChanged, true);

    const cyc2 = await runPlaygamaWatchCycle({
      automationDir: autoDir,
      gameName: 'Star Hopper',
      gameId: 'star-hopper',
      isConfiguredFn: () => true,
      callToolFn: mockPolicyTool,
    });
    assert.equal(cyc2.inboxChanged, false);
    assert.equal(loadInbox(autoDir).alerts.length, 1);
    assert.equal(loadInbox(autoDir).directives.length, 0);

    // 4. Moderation rejection -> fixable, triggers auto-fix
    const cyc3 = await runPlaygamaWatchCycle({
      automationDir: autoDir,
      gameName: 'Star Hopper',
      gameId: 'star-hopper',
      isConfiguredFn: () => true,
      callToolFn: async (name) => {
        if (name === 'get_application') return { archives: [{ id: 'arch-10', createdAt: '2027-01-02T00:00:00Z' }] };
        if (name === 'get_archive_status') return { processing: 'DONE', state: { status: 'PASSED' } };
        if (name === 'get_qualification_state') return { contentCheck: 'PASSED' };
        if (name === 'list_moderation_comments') {
          return {
            tasks: [{ status: 'DECLINED', updatedAt: '2027-01-03T00:00:00Z', comments: [{ text: 'Mute audio during ads.' }] }],
          };
        }
        return {};
      },
    });
    assert.equal(cyc3.shouldTriggerAutoFix, true);
    assert.equal(cyc3.rejection.phase, 'moderation');
    assert.ok(cyc3.rejection.summary.includes('Mute audio during ads.'));

    // 5. Catalog live -> approved alert fired once & deduped
    const mockLiveTool = async (name) => {
      if (name === 'get_application') return { archives: [{ id: 'arch-11', createdAt: '2027-01-04T00:00:00Z' }] };
      if (name === 'get_archive_status') return { processing: 'DONE', state: { status: 'PASSED' } };
      if (name === 'get_qualification_state') return { contentCheck: 'PASSED' };
      if (name === 'get_publications') {
        return { publications: [{ platform: 'PLAYGAMA', status: 'PUBLISHED', releaseId: 'rel-1', updatedAt: '2027-01-05T00:00:00Z' }] };
      }
      return {};
    };
    const cyc4 = await runPlaygamaWatchCycle({
      automationDir: autoDir,
      gameName: 'Star Hopper',
      gameId: 'star-hopper',
      isConfiguredFn: () => true,
      callToolFn: mockLiveTool,
    });
    assert.equal(cyc4.ok, true);
    assert.equal(cyc4.action, 'approved');
    assert.equal(cyc4.watchState.phases.every((p) => p.status === 'passed'), true);
    assert.equal(cyc4.inboxChanged, true);

    const cyc5 = await runPlaygamaWatchCycle({
      automationDir: autoDir,
      gameName: 'Star Hopper',
      gameId: 'star-hopper',
      isConfiguredFn: () => true,
      callToolFn: mockLiveTool,
    });
    assert.equal(cyc5.inboxChanged, false);
  } finally {
    fs.rmSync(autoDir, { recursive: true, force: true });
  }
});

test('GamePix watcher detects approval transition and rejection auto-fix', async () => {
  const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gpxw-'));
  try {
    fs.writeFileSync(
      path.join(autoDir, 'config.json'),
      JSON.stringify({ platforms: [{ id: 'gamepix', enabled: true, autoFixRejections: true }] })
    );
    saveGamePixQueue(
      { lastKnownPortalState: 'review_in_progress', lastSubmitted: { appVersion: '1.2.0', versionCode: 'V120' } },
      autoDir
    );
    const appr = await runGamePixWatchCycle({
      automationDir: autoDir,
      gameName: 'Star Hopper',
      inspectFn: async () => ({ state: 'ready_for_new_release', currentBuildId: 'V120', reason: 'Live' }),
    });
    assert.equal(appr.ok, true);
    assert.equal(appr.action, 'approved');
    assert.equal(appr.inboxChanged, true);

    const rej = await runGamePixWatchCycle({
      automationDir: autoDir,
      gameName: 'Star Hopper',
      force: true,
      inspectFn: async () => ({
        state: 'rejected',
        rejection: { rejectionKey: 'rk-1', versionCode: 'V121', summary: 'Game freezes on resize' },
      }),
    });
    assert.equal(rej.ok, false);
    assert.equal(rej.action, 'rejection_detected');
    assert.equal(rej.shouldTriggerAutoFix, true);
    assert.equal(loadInbox(autoDir).directives.length, 1);
  } finally {
    fs.rmSync(autoDir, { recursive: true, force: true });
  }
});

test('GameDistribution watcher works generically for any game (approval + rejection dedup)', async () => {
  const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gdw-'));
  try {
    fs.writeFileSync(
      path.join(autoDir, 'config.json'),
      JSON.stringify({ game: { name: 'Star Hopper' }, platforms: [{ id: 'gamedistribution', enabled: true, gameId: 'abc123' }] })
    );
    const hit = findMatchingGameRecord(
      { items: [{ id: 'abc123', title: 'Star Hopper', reviewStatus: 7, statusReason: 'Audio plays while paused' }] },
      { gameId: 'abc123', gameName: 'Star Hopper' }
    );
    assert.equal(hit.reviewStatus, 7);
    assert.equal(classifyGameDistributionState({ gameRecord: hit, gameName: 'Star Hopper' }).state, 'rejected');

    const r1 = await runGameDistributionWatchCycle({
      automationDir: autoDir,
      gameName: 'Star Hopper',
      gameId: 'star-hopper',
      inspectFn: async () => ({
        state: 'rejected',
        source: 'portal_api',
        rawStatus: 'Awaiting Revision',
        feedback: 'Audio plays while paused',
        rejectionKey: 'gd-key-1',
      }),
    });
    assert.equal(r1.action, 'rejection_detected');
    assert.equal(r1.shouldTriggerAutoFix, true);
    assert.equal(r1.inboxChanged, true);

    const r2 = await runGameDistributionWatchCycle({
      automationDir: autoDir,
      gameName: 'Star Hopper',
      gameId: 'star-hopper',
      inspectFn: async () => ({
        state: 'approved',
        source: 'portal_api',
        rawStatus: 'Active',
      }),
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.action, 'approved');
    assert.equal(r2.watchState.activeRejection, null);
  } finally {
    fs.rmSync(autoDir, { recursive: true, force: true });
  }
});

test('watcher-runner skips direct-publish platforms and scheduler only fires applicable watchers', async () => {
  const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-wr-'));
  try {
    const gxRes = await runPlatformWatch({
      game: { id: 'g1', name: 'Test' },
      config: { platforms: [{ id: 'gxgames', enabled: true }] },
      platformId: 'gxgames',
      automationDir: autoDir,
    });
    assert.equal(gxRes.ok, true);
    assert.equal(gxRes.skipped, true);
    assert.equal(gxRes.action, 'no_approval_gate');
    assert.equal(gxRes.watchState.status, 'not_applicable');

    const webRes = await runPlatformWatch({
      game: { id: 'g1', name: 'Test' },
      config: { platforms: [{ id: 'web', enabled: true }] },
      platformId: 'web',
      automationDir: autoDir,
    });
    assert.equal(webRes.skipped, true);

    const watched = [];
    const sched = new CoinboxScheduler({
      loadGames: async () => [
        {
          game: { id: 'g1', name: 'Test' },
          config: {
            schedule: { enabled: false, timezone: 'UTC' },
            platforms: [
              { id: 'playgama', enabled: true },
              { id: 'gamepix', enabled: true },
              { id: 'gamedistribution', enabled: true, watchCron: '30 9 * * *' },
              { id: 'gxgames', enabled: true, watchCron: '* * * * *' },
              { id: 'web', enabled: true, watchCron: '* * * * *' },
            ],
          },
        },
      ],
      onRunIteration: async () => {},
      onRunWatch: async (_g, _c, p) => watched.push(p.id),
    });
    await sched.tick(new Date('2027-01-01T09:30:00Z'));
    assert.deepEqual(watched.sort(), ['gamedistribution', 'gamepix', 'playgama']);
  } finally {
    fs.rmSync(autoDir, { recursive: true, force: true });
  }
});

test('Playgama telemetry resolves appId by title, clamps date range to 31d, merges rows safely, and parses v2 overview', async () => {
  // 1. Date range clamping to Playgama's 31-day max
  const r90 = computeDateRange(90, Date.parse('2027-01-01T12:00:00Z'));
  assert.equal(r90.days, 31);
  assert.equal(r90.dateTo, '2027-01-01');
  assert.equal(r90.dateFrom, '2026-12-02');

  // 2. Title-based auto-resolution when applicationId is unset
  const mockAppsTool = async (name) => {
    if (name === 'list_applications') {
      return { list: [{ id: 'app-star-1', title: 'Star Hopper!', status: 'APPROVED', updatedAt: '2027-01-01T00:00:00Z' }] };
    }
    if (name === 'get_game_telemetry_analytics') {
      return {
        schema_version: '2',
        generated_at: '2027-01-01T12:00:00Z',
        overview: {
          unique_users: 12,
          unique_sessions: 18,
          event_count: 900,
          processed_at: '2027-01-01T02:00:00Z',
          sessions: { avg_duration_seconds: 600, p50_duration_seconds: 120, p95_duration_seconds: 1800 },
          top_events: [
            { event_kind: 'standard', event_name: 'core_ping', event_count: 300, unique_sessions: 18, unique_users: 12 },
            { event_kind: 'standard', event_name: 'platform_message_game_ready', event_count: 18, unique_sessions: 10, unique_users: 8 },
            { event_kind: 'standard', event_name: 'gameplay_30s', event_count: 8, unique_sessions: 8, unique_users: 7 },
            { event_kind: 'standard', event_name: 'gameplay_60s', event_count: 5, unique_sessions: 5, unique_users: 5 },
            { event_kind: 'custom', event_name: 'coin_collected', event_count: 420, unique_sessions: 9, unique_users: 7 },
          ],
        },
      };
    }
    if (name === 'get_game_telemetry_timeseries') {
      return {
        points: [
          { bucket_start: '2026-12-31T00:00:00Z', unique_users: 5, unique_sessions: 7, event_count: 300 },
          { bucket_start: '2027-01-01T00:00:00Z', unique_users: 7, unique_sessions: 11, event_count: 600 },
        ],
      };
    }
    if (name === 'get_game_errors') {
      return {
        totals: { occurrences: 3, error_groups: 1, sessions: 1, players: 1 },
        errors: [
          {
            fingerprint: 'fp-1',
            type: 'console',
            message: 'WebGL context lost',
            occurrences: 3,
            sessions: 1,
            players: 1,
            game_versions: ['1.2.0'],
            platforms: ['playgama'],
          },
        ],
      };
    }
    if (name === 'get_qualification_state') {
      return { site: { url: 'https://playgama.ai/play/demo', status: 'LIVE' }, contentCheck: 'PASSED' };
    }
    if (name === 'get_qualification_traffic') {
      return { current: null, runs: [{ id: 'tr-1', status: 'FINISHED', kind: 'FREE', progress: 0.5 }] };
    }
    if (name === 'get_publications') {
      return [{ platform: 'PLAYGAMA', status: 'PUBLISHED', releaseId: 'rel-9' }];
    }
    return {};
  };

  const resolved = await resolvePlaygamaApplicationId({
    automationDir: '/tmp',
    config: { platforms: [] },
    gameName: 'star-hopper',
    isConfiguredFn: () => true,
    callToolFn: mockAppsTool,
  });
  assert.equal(resolved.applicationId, 'app-star-1');
  assert.equal(resolved.autoMatched, true);

  // 3. Explicit applicationId takes precedence
  const explicit = await resolvePlaygamaApplicationId({
    automationDir: '/tmp',
    config: { platforms: [{ id: 'playgama', applicationId: 'app-explicit' }] },
    gameName: 'star-hopper',
    isConfiguredFn: () => true,
    callToolFn: mockAppsTool,
  });
  assert.equal(explicit.applicationId, 'app-explicit');
  assert.equal(explicit.autoMatched, false);

  // 4. Dashboard data parsing + funnel math + null safety
  const dash = await fetchPlaygamaDashboardData({
    automationDir: '/tmp',
    config: { platforms: [] },
    gameName: 'Star Hopper',
    days: 14,
    nowMs: Date.parse('2027-01-01T12:00:00Z'),
    isConfiguredFn: () => true,
    callToolFn: mockAppsTool,
  });
  assert.equal(dash.available, true);
  assert.equal(dash.summary.users, 12);
  assert.equal(dash.summary.sessions, 18);
  assert.equal(dash.summary.avgPlaytimeMin, 10);
  assert.equal(dash.summary.p50PlaytimeMin, 2);
  assert.equal(dash.summary.reached30sPct, 80);
  assert.equal(dash.summary.reached60sPct, 50);
  assert.equal(dash.summary.errorOccurrences, 3);
  assert.equal(dash.topEvents.some((e) => e.name === 'core_ping'), false);
  assert.equal(dash.qualification.siteUrl, 'https://playgama.ai/play/demo');

  // 5. Merge deduplicates overlapping (day, 'playgama') using Math.max
  const merged = mergeDailyRowsWithPlaygama(
    [
      { day: '2026-12-31', platform: 'playgama', players: 3, sessions: 9 },
      { day: '2027-01-01', platform: 'gamepix', players: 4, sessions: 5 },
    ],
    [
      { day: '2026-12-31', platform: 'playgama', players: 5, sessions: 7 },
      { day: '2027-01-01', platform: 'playgama', players: 7, sessions: 11 },
    ]
  );
  assert.equal(merged.length, 3);
  const pgDec31 = merged.find((r) => r.day === '2026-12-31' && r.platform === 'playgama');
  assert.equal(pgDec31.players, 5);
  assert.equal(pgDec31.sessions, 9);
});

test('ensurePlaygamaBaselineOnce imports once, skips repeat MCP calls, and locks cutoff to prevent double counting', async () => {
  const { ensurePlaygamaBaselineOnce, lockBaselineLiveCutoff } = await import('../packages/platforms/playgama-telemetry.mjs');
  const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pgbase-'));
  const baselinePath = path.join(autoDir, 'history', 'daily-players-baseline.json');
  let callCount = 0;

  const mockTool = async (name) => {
    callCount += 1;
    if (name === 'list_applications') {
      return { list: [{ id: 'pg-app-1', title: 'Star Hopper', status: 'APPROVED' }] };
    }
    if (name === 'get_game_telemetry_timeseries') {
      return {
        points: [
          { bucket_start: '2026-12-30T00:00:00Z', unique_users: 5, unique_sessions: 7 },
          { bucket_start: '2026-12-31T00:00:00Z', unique_users: 8, unique_sessions: 10 },
          { bucket_start: '2027-01-01T00:00:00Z', unique_users: 12, unique_sessions: 15 },
        ],
      };
    }
    if (name === 'get_game_telemetry_analytics') {
      return {
        overview: {
          unique_users: 25,
          unique_sessions: 32,
          sessions: { avg_duration_seconds: 540 },
          top_events: [
            { event_name: 'platform_message_game_ready', unique_sessions: 20, event_count: 20 },
            { event_name: 'gameplay_30s', unique_sessions: 16, event_count: 16 },
          ],
        },
      };
    }
    if (name === 'get_game_errors') {
      return { totals: { occurrences: 2 } };
    }
    return {};
  };

  try {
    // 1. First import fetches Playgama MCP and derives baseline metrics
    const first = await ensurePlaygamaBaselineOnce({
      automationDir: autoDir,
      baselinePath,
      config: { platforms: [{ id: 'playgama', enabled: true, applicationId: 'pg-app-1' }] },
      gameName: 'Star Hopper',
      nowMs: Date.parse('2027-01-01T12:00:00Z'),
      isConfiguredFn: () => true,
      callToolFn: mockTool,
    });
    assert.equal(first.imported, true);
    assert.ok(callCount > 0);
    assert.equal(first.baseline.metrics.avgPlaytimeMinutes, 9);
    assert.equal(first.baseline.metrics.bounceRatePercent, 20);
    assert.equal(first.baseline.days.length, 3);

    // 2. Second call uses persisted baseline file with ZERO MCP calls
    const beforeSecond = callCount;
    const second = await ensurePlaygamaBaselineOnce({
      automationDir: autoDir,
      baselinePath,
      config: { platforms: [{ id: 'playgama', enabled: true, applicationId: 'pg-app-1' }] },
      gameName: 'Star Hopper',
      nowMs: Date.parse('2027-01-01T12:05:00Z'),
      isConfiguredFn: () => true,
      callToolFn: mockTool,
    });
    assert.equal(second.imported, false);
    assert.equal(second.cached, true);
    assert.equal(callCount, beforeSecond);

    // 3. Locking cutoff when live telemetry starts on 2026-12-31 prunes >= 2026-12-31 Playgama baseline rows
    const locked = lockBaselineLiveCutoff({
      baselinePath,
      firstLivePlaygamaDate: '2026-12-31',
    });
    assert.equal(locked.liveStartDate, '2026-12-31');
    assert.deepEqual(locked.days.map((d) => d.date), ['2026-12-30']);
  } finally {
    fs.rmSync(autoDir, { recursive: true, force: true });
  }
});

test('deriveBaselineMetricsFromPlaygama extracts Playgama ad opens & load bounce, saveManualBaselineMetrics preserves days, and v1 auto-upgrades to v2 once', async () => {
  const {
    deriveBaselineMetricsFromPlaygama,
    ensurePlaygamaBaselineOnce,
    saveManualBaselineMetrics,
  } = await import('../packages/platforms/playgama-telemetry.mjs');

  const derived = deriveBaselineMetricsFromPlaygama({
    analytics: {
      overview: {
        unique_users: 19,
        unique_sessions: 20,
        sessions: { avg_duration_seconds: 576 },
        top_events: [
          { event_name: 'core_initialization_started', unique_sessions: 20, event_count: 20 },
          { event_name: 'platform_message_game_ready', unique_sessions: 19, event_count: 19 },
          { event_name: 'gameplay_30s', unique_sessions: 15, event_count: 15 },
          { event_name: 'advertisement_rewarded_opened', unique_sessions: 3, event_count: 13 },
          { event_name: 'advertisement_interstitial_opened', unique_sessions: 5, event_count: 7 },
        ],
      },
    },
    errorsRes: { totals: { occurrences: 3 } },
  });
  assert.equal(derived.avgPlaytimeMinutes, 9.6);
  assert.equal(derived.bounceRatePercent, 25);
  assert.equal(derived.adShowsPerPlay, 1);
  assert.equal(derived.errors, 3);

  const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pgv2-'));
  const baselinePath = path.join(autoDir, 'history', 'daily-players-baseline.json');
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(
    baselinePath,
    JSON.stringify({
      version: 1,
      source: 'playgama_mcp_baseline',
      applicationId: 'pg-app-1',
      appTitle: 'Star Hopper',
      liveStartDate: '2027-01-01',
      metrics: { adShowsPerPlay: null, avgPlaytimeMinutes: 9.6, bounceRatePercent: 21.1, retentionPercent: null },
      days: [{ date: '2026-12-30', platform: 'playgama', players: 4, sessions: 5 }],
    })
  );

  let calls = 0;
  const mockTool = async (name) => {
    calls += 1;
    if (name === 'list_applications') return { list: [{ id: 'pg-app-1', title: 'Star Hopper', status: 'APPROVED' }] };
    if (name === 'get_game_telemetry_timeseries') {
      return { points: [{ bucket_start: '2026-12-30T00:00:00Z', unique_users: 4, unique_sessions: 5 }] };
    }
    if (name === 'get_game_telemetry_analytics') {
      return {
        overview: {
          unique_users: 10,
          unique_sessions: 10,
          sessions: { avg_duration_seconds: 600 },
          top_events: [{ event_name: 'advertisement_rewarded_opened', unique_sessions: 4, event_count: 15 }],
        },
      };
    }
    return {};
  };

  try {
    // Upgrades v1 baseline to v2 once
    const upgraded = await ensurePlaygamaBaselineOnce({
      automationDir: autoDir,
      baselinePath,
      config: { platforms: [{ id: 'playgama', enabled: true, applicationId: 'pg-app-1' }] },
      gameName: 'Star Hopper',
      isConfiguredFn: () => true,
      callToolFn: mockTool,
    });
    assert.equal(upgraded.imported, true);
    assert.equal(upgraded.baseline.version, 2);
    assert.equal(upgraded.baseline.metrics.adShowsPerPlay, 1.5);
    assert.equal(upgraded.baseline.liveStartDate, '2027-01-01');

    // Second call skips MCP entirely
    const callsAfterUpgrade = calls;
    const cached = await ensurePlaygamaBaselineOnce({
      automationDir: autoDir,
      baselinePath,
      config: { platforms: [{ id: 'playgama', enabled: true, applicationId: 'pg-app-1' }] },
      gameName: 'Star Hopper',
      isConfiguredFn: () => true,
      callToolFn: mockTool,
    });
    assert.equal(cached.imported, false);
    assert.equal(cached.cached, true);
    assert.equal(calls, callsAfterUpgrade);

    // Manual save preserves days + liveStartDate and marks manualMetrics
    const manual = saveManualBaselineMetrics({
      baselinePath,
      metrics: { retentionPercent: 12.5 },
    });
    assert.equal(manual.metrics.retentionPercent, 12.5);
    assert.equal(manual.metrics.adShowsPerPlay, 1.5);
    assert.equal(manual.liveStartDate, '2027-01-01');
    assert.equal(manual.days.length, 1);
    assert.ok(manual.manualMetrics.includes('retentionPercent'));
  } finally {
    fs.rmSync(autoDir, { recursive: true, force: true });
  }
});

test('isGoogleAuthUrl and getBrowserAuthGuidance identify Google SSO and provide sanctioned Opera guidance', () => {
  assert.equal(isGoogleAuthUrl('https://accounts.google.com/v3/signin/rejected'), true);
  assert.equal(isGoogleAuthUrl('https://oauth.accounts.google.com/signin'), true);
  assert.equal(isGoogleAuthUrl('https://auth.opera.com/account/authenticate'), false);
  assert.equal(isGoogleAuthUrl('https://dev.gx.games/'), false);
  assert.equal(isGoogleAuthUrl(''), false);
  assert.equal(isGoogleAuthUrl('not-a-url'), false);

  const gxDefault = getBrowserAuthGuidance('gxgames', { googleSignInDetected: false });
  assert.ok(gxDefault.hint.includes('Opera email and password'));
  assert.equal(gxDefault.helpUrl, 'https://auth.opera.com/account/edit-profile/security');
  assert.ok(gxDefault.helpLabel);

  const gxBlocked = getBrowserAuthGuidance('gxgames', { googleSignInDetected: true });
  assert.ok(gxBlocked.hint.includes('Google blocks'));
  assert.ok(gxBlocked.hint.includes('Forgot password?'));
  assert.equal(gxBlocked.helpUrl, 'https://auth.opera.com/account/edit-profile/security');

  const gpxDefault = getBrowserAuthGuidance('gamepix', { googleSignInDetected: false });
  assert.ok(gpxDefault.hint.includes('email and password'));
  assert.equal(gpxDefault.helpUrl, null);
  assert.equal(gpxDefault.helpLabel, null);
});

test('PlatformAuthManager blocks saving while stuck on Google Sign-In and resets back to portal URL', async () => {
  const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gxg-auth-'));
  const coinboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gxg-home-'));
  try {
    const manager = new PlatformAuthManager();
    const updates = [];
    manager.on('update', (s) => updates.push(s));

    let closedBrowser = false;
    let closedPopup = false;
    let primaryUrl = 'https://accounts.google.com/v3/signin/rejected';
    let navigatedTo = null;
    let broughtToFront = false;

    const primaryPage = {
      url: () => primaryUrl,
      isClosed: () => false,
      bringToFront: async () => {
        broughtToFront = true;
      },
      goto: async (url) => {
        navigatedTo = url;
        primaryUrl = url;
      },
      close: async () => {},
    };
    const popupPage = {
      url: () => 'https://accounts.google.com/o/oauth2/v2/auth',
      isClosed: () => closedPopup,
      close: async () => {
        closedPopup = true;
      },
    };
    const mockContext = {
      pages: () => (closedPopup ? [primaryPage] : [primaryPage, popupPage]),
      storageState: async () => ({ cookies: [{ name: 'gx_session', value: 'ok' }], origins: [] }),
    };
    const mockBrowser = {
      close: async () => {
        closedBrowser = true;
      },
    };

    const key = manager._key('star-hopper', 'gxgames');
    manager.handles.set(key, {
      mode: 'browser',
      browser: mockBrowser,
      context: mockContext,
      page: primaryPage,
      portalUrl: 'https://dev.gx.games/',
      automationDir: autoDir,
      coinboxHome,
      platformId: 'gxgames',
      platformName: 'GX.games',
    });
    manager._setState(key, {
      gameId: 'star-hopper',
      platformId: 'gxgames',
      platformName: 'GX.games',
      mode: 'browser',
      status: 'waiting_user',
      googleSignInDetected: true,
    });

    // Rejects saving while stuck on Google Sign-In and keeps browser open
    await assert.rejects(
      () => manager.completeBrowserAuth({ gameId: 'star-hopper', platformId: 'gxgames' }),
      /Still on Google Sign-In/
    );
    assert.equal(closedBrowser, false);
    assert.equal(manager.handles.has(key), true);

    // Reset closes Google popup, navigates back to portal URL, clears warning
    const reset = await manager.resetBrowserAuthPage({ gameId: 'star-hopper', platformId: 'gxgames' });
    assert.equal(closedPopup, true);
    assert.equal(broughtToFront, true);
    assert.equal(navigatedTo, 'https://dev.gx.games/');
    assert.equal(reset.googleSignInDetected, false);
    assert.equal(reset.status, 'waiting_user');
    assert.ok(updates.some((u) => u.googleSignInDetected === false));

    // Now saving succeeds and closes browser
    const done = await manager.completeBrowserAuth({ gameId: 'star-hopper', platformId: 'gxgames' });
    assert.equal(done.status, 'connected');
    assert.equal(done.googleSignInDetected, false);
    assert.equal(done.authHint, null);
    assert.equal(closedBrowser, true);
    assert.equal(manager.handles.has(key), false);
    assert.equal(fs.existsSync(path.join(autoDir, '.runtime', 'gxgames-storage.json')), true);
  } finally {
    fs.rmSync(autoDir, { recursive: true, force: true });
    fs.rmSync(coinboxHome, { recursive: true, force: true });
  }
});
