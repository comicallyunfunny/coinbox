import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildIterationPrompt } from '../packages/agents/prompts.mjs';
import { loadGameConfig } from '../packages/core/game-config.mjs';
import {
  configureWorkerCronTrigger,
  generateWranglerBundle,
} from '../packages/cloudflare/provisioner.mjs';
import {
  convertLocalCronToUtc,
  getCiWorkflowStatus,
  installCiWorkflow,
  parseGithubOwnerRepo,
  removeCiWorkflow,
  renderGithubWorkflowYaml,
} from '../packages/core/ci-workflow.mjs';
import {
  getDaemonStatus,
  installDaemon,
  renderDaemonSpec,
  uninstallDaemon,
} from '../packages/core/daemon.mjs';
import {
  CoinboxScheduler,
  formatScheduleHuman,
  getPreviousScheduledSlot,
} from '../packages/core/scheduler.mjs';
import { registerGame } from '../packages/core/workspace.mjs';
import { createCoinboxServer } from '../packages/server/index.mjs';

function makeMockD1({ plays = 0, lastDispatchAt = 0 } = {}) {
  const meta = new Map();
  if (lastDispatchAt > 0) {
    meta.set('dispatch:star-hopper', String(lastDispatchAt));
  }
  return {
    meta,
    prepare(sql) {
      let params = [];
      return {
        bind(...args) {
          params = args;
          return this;
        },
        async run() {
          if (/INSERT INTO worker_meta/i.test(sql)) {
            meta.set(String(params[0]), String(params[1]));
          }
          return { success: true };
        },
        async first() {
          if (/FROM worker_meta/i.test(sql)) {
            const val = meta.get(String(params[0]));
            return val ? { value: val, updated_at: Number(val) } : null;
          }
          if (/COUNT\(\*\)\s+AS\s+plays/i.test(sql)) {
            return { plays };
          }
          return null;
        },
      };
    },
  };
}

test('scheduler helpers and sleep-aware catch-up with first-run baseline and busy lock', async () => {
  assert.equal(formatScheduleHuman('0 22 * * *'), 'Daily at 10:00 PM');
  assert.equal(formatScheduleHuman('0 2 * * *'), 'Daily at 2:00 AM');
  assert.equal(formatScheduleHuman('0 22 */2 * *'), 'Every 2 days at 10:00 PM');
  assert.equal(formatScheduleHuman('*/30 * * * *'), 'Every 30 minutes');

  const prev = getPreviousScheduledSlot('0 22 * * *', 'UTC', new Date('2027-01-02T08:15:00Z'));
  assert.equal(prev, '2027-01-01T22:00:00.000Z');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-sched-'));
  const statePath = path.join(dir, 'scheduler-state.json');
  const runs = [];
  let busy = false;
  const game = { id: 'star-hopper', name: 'Star Hopper' };
  const config = {
    schedule: { enabled: true, cron: '0 22 * * *', timezone: 'UTC', catchUpMissed: true },
    platforms: [],
  };

  try {
    // 1. First time seen: baselines lastFiredAt to now WITHOUT firing retroactively
    const s1 = new CoinboxScheduler({
      statePath,
      wakeGraceMs: 0,
      isGameBusy: () => busy,
      loadGames: async () => [{ game, config }],
      onRunIteration: async (_g, _c, meta) => runs.push(meta),
    });
    await s1.tick(new Date('2027-01-02T08:00:00Z'));
    assert.equal(runs.length, 0);
    assert.equal(s1.getState().lastFiredAt['iter:star-hopper'], '2027-01-02T08:00:00.000Z');

    // 2. Laptop sleeps past 22:00 UTC and wakes next morning -> catches up missed run
    const s2 = new CoinboxScheduler({
      statePath,
      wakeGraceMs: 60_000,
      isGameBusy: () => busy,
      loadGames: async () => [{ game, config }],
      onRunIteration: async (_g, _c, meta) => runs.push(meta),
    });
    // First tick after long sleep defers for wakeGraceMs
    const deferred = await s2.tick(new Date('2027-01-03T08:00:00Z'));
    assert.equal(deferred.deferred, true);
    assert.equal(runs.length, 0);

    // After grace period, fires catch-up once
    await s2.tick(new Date('2027-01-03T08:01:05Z'));
    assert.equal(runs.length, 1);
    assert.equal(runs[0].catchUp, true);

    // Subsequent tick does not double-fire
    await s2.tick(new Date('2027-01-03T08:02:00Z'));
    assert.equal(runs.length, 1);

    // Busy lock skips firing
    busy = true;
    await s2.tick(new Date('2027-01-03T22:00:00Z'));
    assert.equal(runs.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('daemon renders specs for Linux/macOS/Windows and installs/uninstalls via injected exec', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-daemon-'));
  const homeDir = path.join(dir, 'home');
  const coinboxHome = path.join(dir, 'cbhome');
  const coinboxRoot = '/opt/coinbox';
  fs.mkdirSync(homeDir, { recursive: true });

  try {
    const linux = renderDaemonSpec({ platform: 'linux', homeDir, coinboxHome, coinboxRoot, nodeBin: '/usr/bin/node', port: 4310 });
    assert.equal(linux.backend, 'systemd');
    assert.match(linux.content, /ExecStart="\/usr\/bin\/node" "\/opt\/coinbox\/bin\/coinbox\.mjs" serve --no-open --port 4310/);
    assert.match(linux.content, /Restart=on-failure/);

    const mac = renderDaemonSpec({ platform: 'darwin', homeDir, coinboxHome, coinboxRoot, nodeBin: '/usr/local/bin/node', port: 4310 });
    assert.equal(mac.backend, 'launchd');
    assert.match(mac.content, /<key>RunAtLoad<\/key>/);
    assert.match(mac.content, /dev\.coinbox\.daemon/);

    const win = renderDaemonSpec({ platform: 'win32', homeDir, coinboxHome, coinboxRoot, nodeBin: 'C:\\node.exe', port: 4310 });
    assert.equal(win.backend, 'schtasks');
    assert.match(win.content, /serve --no-open --port 4310/);

    const calls = [];
    const execImpl = (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'systemctl' && args.includes('is-active')) return 'active\n';
      return 'systemd 255\n';
    };

    const installed = installDaemon({ platform: 'linux', homeDir, coinboxHome, coinboxRoot, nodeBin: '/usr/bin/node', execImpl });
    assert.equal(installed.installed, true);
    assert.equal(installed.running, true);
    assert.equal(fs.existsSync(linux.unitPath), true);
    assert.ok(calls.some((c) => c.includes('daemon-reload')));
    assert.ok(calls.some((c) => c.includes('enable --now coinbox.service')));

    const removed = uninstallDaemon({ platform: 'linux', homeDir, coinboxHome, coinboxRoot, nodeBin: '/usr/bin/node', execImpl });
    assert.equal(removed.installed, false);
    assert.equal(fs.existsSync(linux.unitPath), false);

    const status = getDaemonStatus({ platform: 'linux', homeDir, coinboxHome, coinboxRoot, execImpl });
    assert.equal(status.supported, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ci-workflow parses GitHub remotes, converts local cron to UTC, renders workflow, and syncs secrets via stdin', () => {
  assert.deepEqual(parseGithubOwnerRepo('https://github.com/acme/star-hopper.git'), {
    owner: 'acme',
    repo: 'star-hopper',
    slug: 'acme/star-hopper',
  });
  assert.deepEqual(parseGithubOwnerRepo('git@github.com:acme/star-hopper.git'), {
    owner: 'acme',
    repo: 'star-hopper',
    slug: 'acme/star-hopper',
  });
  assert.equal(parseGithubOwnerRepo('https://gitlab.com/acme/star-hopper.git'), null);

  assert.equal(convertLocalCronToUtc('0 22 * * *', 'UTC'), '0 22 * * *');
  const yaml = renderGithubWorkflowYaml({
    gameId: 'star-hopper',
    gameName: 'Star Hopper',
    cliId: 'claude',
    cronUtc: '0 6 * * *',
    enableSchedule: true,
    enableCloudflareDispatch: true,
  });
  assert.match(yaml, /repository_dispatch:/);
  assert.match(yaml, /coinbox-run/);
  assert.match(yaml, /@anthropic-ai\/claude-code/);

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-ci-repo-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-ci-home-'));
  const ghCalls = [];
  const execImpl = (cmd, args, opts) => {
    if (cmd === 'which') return '/usr/local/bin/gh\n';
    ghCalls.push({ cmd, args, input: opts?.input });
    return '';
  };

  try {
    const out = installCiWorkflow({
      game: { id: 'star-hopper', name: 'Star Hopper', cloudflare: { mcpUrl: 'https://w.example.workers.dev/mcp' } },
      paths: { repoRoot: repo, automationDir: path.join(repo, '.coinbox') },
      config: { schedule: { cron: '0 22 * * *', timezone: 'UTC' } },
      ws: { agent: { defaultCli: 'claude' } },
      secrets: { mcpSecret: 'mcp-secret-xyz', agentApiKeys: { ANTHROPIC_API_KEY: 'sk-ant-test-123' } },
      git: { remote: 'https://github.com/acme/star-hopper.git', branch: 'main' },
      coinboxHome: home,
      execImpl,
    });
    assert.equal(out.ok, true);
    assert.equal(fs.existsSync(out.workflowPath), true);
    assert.deepEqual(out.syncedSecrets, [
      'ANTHROPIC_API_KEY',
      'COINBOX_TELEMETRY_MCP_URL',
      'COINBOX_TELEMETRY_MCP_TOKEN',
    ]);
    // Secret value passed via stdin, NEVER in argv
    const antCall = ghCalls.find((c) => c.args.includes('ANTHROPIC_API_KEY'));
    assert.equal(antCall.input, 'sk-ant-test-123');
    assert.equal(antCall.args.join(' ').includes('sk-ant-test-123'), false);

    const status = getCiWorkflowStatus({
      game: { id: 'star-hopper', name: 'Star Hopper' },
      paths: { repoRoot: repo, automationDir: path.join(repo, '.coinbox') },
      ws: { agent: { defaultCli: 'agy' } },
      secrets: {},
      git: { remote: 'https://github.com/acme/star-hopper.git' },
      coinboxHome: home,
    });
    assert.equal(status.installed, true);
    assert.equal(status.cliSupportedInCi, false);
    assert.equal(status.effectiveCli, 'claude');

    const removed = removeCiWorkflow({ repoRoot: repo });
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(out.workflowPath), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Cloudflare Worker evaluateCronDispatch respects thresholds, cooldown, maxDays, and records meta', async () => {
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-wmod-'));
  generateWranglerBundle(bundleDir, { workerName: 'test-diag', d1DatabaseName: 'test-db', d1DatabaseId: 'db-1' });
  const { evaluateCronDispatch, getDispatchStatus } = await import(
    pathToFileURL(path.join(bundleDir, 'worker.mjs')).href
  );
  const nowMs = Date.parse('2027-01-10T12:00:00Z');
  const dispatches = [];
  const fetchImpl = async (url, init) => {
    dispatches.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(null, { status: 204 });
  };

  try {

  // Unconfigured skips cleanly
  const uncfg = await evaluateCronDispatch({}, { nowMs, fetchImpl });
  assert.equal(uncfg.reason, 'dispatch_not_configured');

  // Below threshold skips cleanly
  const envLow = {
    DB: makeMockD1({ plays: 3, lastDispatchAt: nowMs - 2 * 86_400_000 }),
    DISPATCH_GAME_ID: 'star-hopper',
    GITHUB_DISPATCH_REPO: 'acme/star-hopper',
    GITHUB_DISPATCH_TOKEN: 'gh-tok',
    DISPATCH_MIN_PLAYS: '10',
    DISPATCH_MAX_DAYS: '5',
    DISPATCH_COOLDOWN_HOURS: '12',
  };
  const lowRes = await evaluateCronDispatch(envLow, { nowMs, fetchImpl });
  assert.equal(lowRes.dispatched, false);
  assert.equal(lowRes.reason, 'below_threshold');
  assert.equal(dispatches.length, 0);

  // Cooldown skips even if plays >= minPlays
  const envCool = { ...envLow, DB: makeMockD1({ plays: 25, lastDispatchAt: nowMs - 2 * 3_600_000 }) };
  const coolRes = await evaluateCronDispatch(envCool, { nowMs, fetchImpl });
  assert.equal(coolRes.dispatched, false);
  assert.equal(coolRes.reason, 'cooldown_active');

  // Meets play threshold -> dispatches and writes worker_meta
  const dbMet = makeMockD1({ plays: 14, lastDispatchAt: nowMs - 24 * 3_600_000 });
  const envMet = { ...envLow, DB: dbMet };
  const metRes = await evaluateCronDispatch(envMet, { nowMs, fetchImpl });
  assert.equal(metRes.dispatched, true);
  assert.equal(metRes.reason, 'play_threshold_met');
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].body.event_type, 'coinbox-run');
  assert.equal(dbMet.meta.get('dispatch:star-hopper'), String(nowMs));

  // Meets maxDays fallback with 0 plays -> dispatches
  const envDays = { ...envLow, DB: makeMockD1({ plays: 0, lastDispatchAt: nowMs - 6 * 86_400_000 }) };
  const daysRes = await evaluateCronDispatch(envDays, { nowMs, fetchImpl });
  assert.equal(daysRes.dispatched, true);
  assert.equal(daysRes.reason, 'max_days_elapsed');

  const st = await getDispatchStatus(envMet, { nowMs });
  assert.equal(st.configured, true);
  assert.equal(st.playsSinceLastDispatch, 14);
  } finally {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

test('provisioner generates wrangler bundle with cron triggers and calls schedules REST endpoint', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-wrb-'));
  try {
    generateWranglerBundle(dir, {
      workerName: 'star-hopper-diag',
      d1DatabaseName: 'star-hopper-db',
      d1DatabaseId: 'db-123',
      dispatchVars: { GITHUB_DISPATCH_REPO: 'acme/star-hopper', DISPATCH_MIN_PLAYS: 10 },
      crons: ['0 */6 * * *'],
    });
    const toml = fs.readFileSync(path.join(dir, 'wrangler.toml'), 'utf8');
    assert.match(toml, /\[triggers\]/);
    assert.match(toml, /crons = \["0 \*\/6 \* \* \*"\]/);
    assert.match(toml, /GITHUB_DISPATCH_REPO = "acme\/star-hopper"/);

    let captured = null;
    await configureWorkerCronTrigger({
      apiToken: 'cf-tok',
      accountId: 'acc-1',
      workerName: 'star-hopper-diag',
      crons: ['0 */6 * * *'],
      fetchImpl: async (url, init) => {
        captured = { url: String(url), method: init.method, body: JSON.parse(init.body) };
        return new Response(JSON.stringify({ success: true, result: { schedules: [] } }));
      },
    });
    assert.equal(captured.method, 'PUT');
    assert.match(captured.url, /\/workers\/scripts\/star-hopper-diag\/schedules$/);
    assert.deepEqual(captured.body, [{ cron: '0 */6 * * *' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server exposes schedule, daemon, CI workflow, and Cloudflare trigger endpoints', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-sch-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-sch-repo-'));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'star-hopper', version: '0.1.0' }));
  const { game } = registerGame({ repoPath: repo, name: 'Star Hopper' }, home);

  const server = createCoinboxServer({
    coinboxHome: home,
    enableScheduler: false,
    daemonOps: {
      getDaemonStatus: () => ({ ok: true, supported: true, backend: 'systemd', installed: false, running: false, unitPath: null, logPath: '', port: 4310, detail: 'Ready' }),
      installDaemon: () => ({ ok: true, supported: true, backend: 'systemd', installed: true, running: true, unitPath: '/tmp/s', logPath: '', port: 4310, detail: 'Running' }),
      uninstallDaemon: () => ({ ok: true, supported: true, backend: 'systemd', installed: false, running: false, unitPath: null, logPath: '', port: 4310, detail: 'Removed' }),
      startDaemon: () => ({ ok: true, running: true }),
      stopDaemon: () => ({ ok: true, running: false }),
    },
    cloudflareTriggerFn: async ({ enabled, cron, minPlays, maxDays, githubRepo }) => ({
      ok: true,
      mode: 'rest_api',
      trigger: { enabled, cron, minPlays, maxDays, cooldownHours: 12, githubRepo, updatedAt: new Date().toISOString() },
    }),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const schedRes = await fetch(`${baseUrl}/api/games/${encodeURIComponent(game.id)}/schedule`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, cron: '0 2 * * *', timezone: 'UTC', catchUpMissed: true, minEffortMinutes: 25 }),
    });
    assert.equal(schedRes.status, 200);
    const schedBody = await schedRes.json();
    assert.equal(schedBody.ok, true);
    assert.equal(schedBody.schedule.human, 'Daily at 2:00 AM');
    assert.equal(schedBody.minEffortMinutes, 25);
    assert.equal(schedBody.globalSchedulerEnabled, true);
    assert.ok(schedBody.nextRunAt);
    const cfg25 = loadGameConfig(path.join(repo, '.coinbox'));
    assert.equal(cfg25.runner.minEffortMinutes, 25);
    assert.equal(cfg25.guardrails.minEffortMinutes, 25);
    assert.equal(cfg25.guardrails.requireIntenseEffort, true);

    // 0 minutes persists cleanly and omits the minimum-time clock from prompt
    const zeroRes = await fetch(`${baseUrl}/api/games/${encodeURIComponent(game.id)}/schedule`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ minEffortMinutes: 0 }),
    });
    assert.equal(zeroRes.status, 200);
    assert.equal((await zeroRes.json()).minEffortMinutes, 0);
    const cfg0 = loadGameConfig(path.join(repo, '.coinbox'));
    assert.equal(cfg0.runner.minEffortMinutes, 0);
    assert.equal(cfg0.guardrails.minEffortMinutes, 0);
    assert.equal(cfg0.guardrails.requireIntenseEffort, false);

    const zeroPrompt = buildIterationPrompt({ game, config: cfg0, minEffortMinutes: 0, dryRun: false });
    assert.match(zeroPrompt, /no minimum time floor/);
    assert.equal(/Pre-publish effort check/.test(zeroPrompt), false);

    const dRes = await fetch(`${baseUrl}/api/daemon/install`, { method: 'POST' });
    assert.equal((await dRes.json()).running, true);

    const ciRes = await fetch(`${baseUrl}/api/games/${encodeURIComponent(game.id)}/ci/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cliId: 'claude', syncSecrets: false }),
    });
    assert.equal(ciRes.status, 200);
    assert.equal((await ciRes.json()).ok, true);

    const trigRes = await fetch(`${baseUrl}/api/games/${encodeURIComponent(game.id)}/cloudflare/trigger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, cron: '0 */6 * * *', minPlays: 12, maxDays: 4, githubRepo: 'acme/star-hopper' }),
    });
    assert.equal(trigRes.status, 200);
    const trigBody = await trigRes.json();
    assert.equal(trigBody.trigger.minPlays, 12);
    assert.equal(trigBody.trigger.enabled, true);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
