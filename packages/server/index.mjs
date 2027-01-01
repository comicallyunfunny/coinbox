import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentJobManager } from '../agents/spawner.mjs';
import { probeGameAgentStatus } from '../agents/tracker.mjs';
import {
  buildAddPlatformPrompt,
  buildCloudflareSetupPrompt,
  buildFixRejectionPrompt,
  buildIterationPrompt,
  buildOnboardGamePrompt,
} from '../agents/prompts.mjs';
import {
  connectMcpToClient,
  detectMcpConnections,
  disconnectMcpFromClient,
  getCoinboxMcpSpec,
  writeRepoMcpConfig,
} from '../agents/mcp-installer.mjs';
import { detectInstalledAgents, testAgentCli } from '../agents/registry.mjs';
import {
  configureGameCloudflareTrigger,
  generateWranglerBundle,
  provisionAndDeployWorker,
  updateWorkerGameKeys,
  verifyCloudflareToken,
} from '../cloudflare/provisioner.mjs';
import {
  updateWranglerBundleGameKeys,
  WranglerLoginManager,
} from '../cloudflare/wrangler-auth.mjs';
import { recomputeTargetsFromHistory } from '../core/adaptive-targets.mjs';
import {
  getCiWorkflowStatus,
  installCiWorkflow,
  parseGithubOwnerRepo,
  removeCiWorkflow,
} from '../core/ci-workflow.mjs';
import {
  getDaemonStatus,
  installDaemon,
  startDaemon,
  stopDaemon,
  uninstallDaemon,
} from '../core/daemon.mjs';
import { loadGameConfig, saveGameConfig } from '../core/game-config.mjs';
import { getGitStatus, pushInbox, syncRepo } from '../core/git-ops.mjs';
import { GithubAuthManager, initAndPublishGameRepo, resolveActiveGithubToken } from '../core/github-auth.mjs';
import { loadHistoryIndex, readSessionReport } from '../core/history.mjs';
import {
  addDirective,
  addOutcome,
  loadInbox,
  resolveDirective,
  setAlertAck,
} from '../core/inbox.mjs';
import { readActiveExperiments } from '../core/prepare-context.mjs';
import { CoinboxScheduler, formatScheduleHuman, getNextRunPreview } from '../core/scheduler.mjs';
import { evaluateTrafficGate } from '../core/traffic-gate.mjs';
import {
  browseDirectory,
  buildGameCloudflareNames,
  ensureTelemetrySecrets,
  getCoinboxHome,
  inspectRepoCandidate,
  loadSecrets,
  loadWorkspace,
  pickDirectoryNative,
  registerGame,
  removeGame,
  resolveGamePaths,
  saveSecrets,
  saveWorkspace,
  slugify,
} from '../core/workspace.mjs';
import { BUILTIN_PLATFORMS, discoverGamePlatforms, renderPlatformPlaybook, resolvePlatformCapabilities } from '../platforms/catalog.mjs';
import { PlatformAuthManager } from '../platforms/platform-auth.mjs';
import { isPlaygamaConfigured } from '../platforms/playgama-mcp.mjs';
import {
  ensurePlaygamaBaselineOnce,
  listPlaygamaApplications,
  lockBaselineLiveCutoff,
  saveManualBaselineMetrics,
} from '../platforms/playgama-telemetry.mjs';
import { runPlatformWatch } from '../platforms/watcher-runner.mjs';
import { markWatchAutoFixState } from '../platforms/watch-state.mjs';
import { reconstructReplayVideo } from '../replays/reconstructor.mjs';
import { callTelemetryTool, detectTelemetryMode, testStdioMcpBridge } from '../telemetry/mcp-bridge.mjs';
import { ALL_COINBOX_MCP_TOOLS } from '../telemetry/mcp-tools.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const COINBOX_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_UI_DIR = path.join(COINBOX_ROOT, 'dist-ui');

const RUN_ID_RE = /^run-[0-9a-zA-Z_-]+$/;
const MEDIA_FILE_RE = /^[0-9a-zA-Z._-]+\.(png|webp|jpg|jpeg)$/i;
const REPLAY_FILE_RE = /^[0-9a-zA-Z._-]+\.(webm|mp4|png)$/i;
const DATE_STR_RE = /^\d{4}-\d{2}-\d{2}$/;
const CANONICAL_PLATFORMS = ['playgama', 'gamepix', 'gxgames', 'gamedistribution', 'web'];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.woff2': 'font/woff2',
};

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readRequestBody(req, maxBytes = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function streamFileWithRange(req, res, filePath, contentType) {
  const stat = fs.statSync(filePath);
  const range = req.headers.range;
  if (range) {
    const m = range.match(/bytes=(\d*)-(\d*)/);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
      if (start <= end && start < stat.size) {
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
  }
  res.writeHead(200, {
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).pipe(res);
}

function shiftDateStr(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

function listDatesInclusive(startDate, endDate) {
  const out = [];
  let cur = startDate;
  for (let i = 0; i < 400 && cur <= endDate; i++) {
    out.push(cur);
    cur = shiftDateStr(cur, 1);
  }
  return out;
}

export function buildDailyPlayersSeries({
  liveRows = [],
  baselineRows = [],
  liveStartDate = '',
  days = 14,
  tzOffsetMin = 0,
  nowMs = Date.now(),
  defaultPlatforms = [],
} = {}) {
  const safeTz = Math.max(-840, Math.min(840, Math.round(Number(tzOffsetMin) || 0)));
  const todayStr = new Date(nowMs - safeTz * 60_000).toISOString().slice(0, 10);
  const explicitLiveStart = DATE_STR_RE.test(String(liveStartDate || '')) ? String(liveStartDate) : '';

  const validBaseline = (Array.isArray(baselineRows) ? baselineRows : [])
    .map((r) => ({
      date: String(r.date || r.day || '').slice(0, 10),
      platform: String(r.platform || 'unknown').toLowerCase(),
      players: Math.max(0, Math.round(Number(r.players) || 0)),
      sessions: Math.max(0, Math.round(Number(r.sessions) || 0)),
    }))
    .filter((r) => DATE_STR_RE.test(r.date));

  const validLive = (Array.isArray(liveRows) ? liveRows : [])
    .map((r) => ({
      date: String(r.day || r.date || '').slice(0, 10),
      platform: String(r.platform || 'unknown').toLowerCase(),
      players: Math.max(0, Math.round(Number(r.players) || 0)),
      sessions: Math.max(0, Math.round(Number(r.sessions) || 0)),
      activeSessions: Math.max(0, Math.round(Number(r.active_sessions) || 0)),
      adShows: Math.max(0, Math.round(Number(r.ad_shows) || 0)),
      totalDurationMs: Math.max(0, Number(r.total_duration_ms) || 0),
      lastEventMs: Number(r.last_event_ms) || 0,
    }))
    .filter((r) => DATE_STR_RE.test(r.date));

  // Track the earliest date live telemetry recorded activity per platform to guarantee zero double-counting.
  const firstLiveDateByPlatform = new Map();
  for (const r of validLive) {
    if (r.players <= 0 && r.sessions <= 0) continue;
    const prev = firstLiveDateByPlatform.get(r.platform);
    if (!prev || r.date < prev) firstLiveDateByPlatform.set(r.platform, r.date);
  }

  const reqDays = Number(days);
  let startDate;
  if (reqDays === 0) {
    const allDates = [...validBaseline, ...validLive].map((r) => r.date).filter((d) => d <= todayStr).sort();
    const earliest = allDates[0] || shiftDateStr(todayStr, -13);
    const minAllowed = shiftDateStr(todayStr, -364);
    startDate = earliest < minAllowed ? minAllowed : earliest;
  } else {
    const clamped = Math.max(1, Math.min(180, Number.isFinite(reqDays) ? Math.round(reqDays) : 14));
    startDate = shiftDateStr(todayStr, -(clamped - 1));
  }

  const dateList = listDatesInclusive(startDate, todayStr);
  const dateSet = new Set(dateList);
  const dayMap = new Map();
  for (const d of dateList) {
    dayMap.set(d, {
      date: d,
      platforms: new Map(),
      anyLive: Boolean(explicitLiveStart && d >= explicitLiveStart),
      activeSessions15m: 0,
      adShows: 0,
      totalDurationMs: 0,
    });
  }

  const platformSet = new Set(defaultPlatforms.map((p) => String(p).toLowerCase()));
  let lastEventMs = 0;

  for (const r of validBaseline) {
    if (!dateSet.has(r.date)) continue;
    if (explicitLiveStart && r.date >= explicitLiveStart) continue;
    const platCutoff = firstLiveDateByPlatform.get(r.platform);
    if (platCutoff && r.date >= platCutoff) continue;
    platformSet.add(r.platform);
    dayMap.get(r.date).platforms.set(r.platform, { players: r.players, sessions: r.sessions, isBaseline: true });
  }

  for (const r of validLive) {
    if (r.lastEventMs > lastEventMs) lastEventMs = r.lastEventMs;
    if (!dateSet.has(r.date)) continue;
    platformSet.add(r.platform);
    const entry = dayMap.get(r.date);
    entry.activeSessions15m += r.activeSessions;
    entry.adShows += r.adShows;
    entry.totalDurationMs += r.totalDurationMs;
    entry.anyLive = true;
    // Live telemetry is authoritative on or after the first live date (never merge/sum with baseline).
    entry.platforms.set(r.platform, {
      players: r.players,
      sessions: r.sessions,
      isBaseline: false,
    });
  }

  const platforms = [
    ...CANONICAL_PLATFORMS.filter((p) => platformSet.has(p)),
    ...[...platformSet].filter((p) => !CANONICAL_PLATFORMS.includes(p)).sort(),
  ];

  const platformTotals = {};
  for (const p of platforms) platformTotals[p] = { players: 0, sessions: 0 };

  let periodPlayerDays = 0;
  let periodSessions = 0;
  let activeSessions15mTotal = 0;
  let peakDay = null;

  const daySeries = dateList.map((d) => {
    const entry = dayMap.get(d);
    const byPlatform = {};
    let totalPlayers = 0;
    let totalSessions = 0;
    for (const p of platforms) {
      const counts = entry.platforms.get(p) || { players: 0, sessions: 0 };
      byPlatform[p] = { players: counts.players, sessions: counts.sessions };
      totalPlayers += counts.players;
      totalSessions += counts.sessions;
      platformTotals[p].players += counts.players;
      platformTotals[p].sessions += counts.sessions;
    }
    periodPlayerDays += totalPlayers;
    periodSessions += totalSessions;
    activeSessions15mTotal += entry.activeSessions15m;
    if (totalPlayers > 0 && (!peakDay || totalPlayers > peakDay.players)) {
      peakDay = { date: d, players: totalPlayers };
    }
    const avgPlaytimeMin =
      totalSessions > 0 && entry.totalDurationMs > 0
        ? Math.round((entry.totalDurationMs / totalSessions / 60_000) * 10) / 10
        : null;
    return {
      date: d,
      isToday: d === todayStr,
      isLive: entry.anyLive,
      totalPlayers,
      totalSessions,
      activeSessions15m: entry.activeSessions15m,
      adShows: entry.adShows,
      avgPlaytimeMin,
      byPlatform,
    };
  });

  const todayEntry = daySeries[daySeries.length - 1] || null;
  const todayByPlatform = {};
  const todaySessionsByPlatform = {};
  for (const p of platforms) {
    todayByPlatform[p] = todayEntry?.byPlatform?.[p]?.players ?? 0;
    todaySessionsByPlatform[p] = todayEntry?.byPlatform?.[p]?.sessions ?? 0;
  }

  return {
    today: todayStr,
    tzOffsetMin: safeTz,
    windowDays: dateList.length,
    platforms,
    days: daySeries,
    summary: {
      todayPlayers: todayEntry?.totalPlayers ?? 0,
      todaySessions: todayEntry?.totalSessions ?? 0,
      todayByPlatform,
      todaySessionsByPlatform,
      todayAdShows: todayEntry?.adShows ?? 0,
      todayAvgPlaytimeMin: todayEntry?.avgPlaytimeMin ?? null,
      activeSessions15m: activeSessions15mTotal,
      lastEventAt: lastEventMs > 0 ? new Date(lastEventMs).toISOString() : null,
      periodPlayerDays,
      periodSessions,
      avgDailyPlayers: dateList.length > 0 ? Math.round((periodPlayerDays / dateList.length) * 10) / 10 : 0,
      peakDay,
      platformTotals,
    },
  };
}

function buildMaskedSetupStatus(home) {
  const ws = loadWorkspace(home);
  const secrets = loadSecrets(home);
  const agents = detectInstalledAgents(secrets);
  const maskedKeys = Object.fromEntries(
    Object.entries(secrets.agentApiKeys || {}).map(([k, v]) => [k, Boolean(v || process.env[k])])
  );
  return {
    coinboxHome: home,
    needsOnboarding: ws.games.length === 0,
    gamesCount: ws.games.length,
    activeGameId: ws.activeGameId,
    agent: ws.agent,
    mcp: ws.mcp,
    agents,
    agentApiKeysConfigured: maskedKeys,
    cloudflare: {
      ...ws.cloudflare,
      apiTokenConfigured: Boolean(secrets.cloudflareApiToken),
      mcpSecretConfigured: Boolean(secrets.mcpSecret),
    },
    scheduler: ws.scheduler,
  };
}

export function createCoinboxServer({
  coinboxHome = getCoinboxHome(),
  uiDir = DEFAULT_UI_DIR,
  fetchDailyPlayers = null,
  spawnImpl = undefined,
  cloudflareFetch = fetch,
  enableScheduler = false,
  wranglerLoginManager = null,
  pickDirectoryImpl = pickDirectoryNative,
  mcpInstaller = null,
  platformAuthManager = null,
  watchRunner = runPlatformWatch,
  playgamaTelemetry = null,
  fetchAgentStatus = null,
  githubAuthManager = null,
  initGitRepoImpl = null,
  daemonOps = null,
  ciOps = null,
  cloudflareTriggerFn = null,
} = {}) {
  const home = getCoinboxHome(coinboxHome);
  const pgTelemetry = playgamaTelemetry || {
    ensurePlaygamaBaselineOnce,
    listPlaygamaApplications,
    lockBaselineLiveCutoff,
  };
  const dOps = daemonOps || {
    getDaemonStatus,
    installDaemon,
    uninstallDaemon,
    startDaemon,
    stopDaemon,
  };
  const cOps = ciOps || {
    getCiWorkflowStatus,
    installCiWorkflow,
    removeCiWorkflow,
  };
  const triggerFn = cloudflareTriggerFn || configureGameCloudflareTrigger;
  const jobManager = new AgentJobManager({
    spawnImpl,
    storePath: path.join(home, 'agent-jobs.json'),
  });
  const agentStatusCache = new Map();
  const wranglerManager = wranglerLoginManager || new WranglerLoginManager();
  const githubAuth = githubAuthManager || new GithubAuthManager({ coinboxHome: home });
  const initRepoFn = initGitRepoImpl || initAndPublishGameRepo;
  const platformAuth = platformAuthManager || new PlatformAuthManager();
  const mcpOps = mcpInstaller || {
    getCoinboxMcpSpec,
    detectMcpConnections,
    connectMcpToClient,
    disconnectMcpFromClient,
    writeRepoMcpConfig,
    testStdioMcpBridge,
  };
  const sseClients = new Set();

  const broadcastSse = (event, payload) => {
    const chunk = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(chunk);
      } catch {
        sseClients.delete(res);
      }
    }
  };
  jobManager.on('job:update', (job) => {
    if (job?.gameId) {
      agentStatusCache.delete(job.gameId);
    }
    broadcastSse('job:update', job);
  });
  jobManager.on('job:log', (msg) => broadcastSse('job:log', msg));
  wranglerManager.on('update', (state) => broadcastSse('cloudflare:login', state));
  githubAuth.on('update', (state) => broadcastSse('github:auth', state));
  platformAuth.on('update', (state) => broadcastSse('platform:auth', state));

  const getGameOrFail = (gameId) => {
    const ws = loadWorkspace(home);
    const game = ws.games.find((g) => g.id === gameId || g.slug === gameId);
    if (!game) return null;
    return { game, paths: resolveGamePaths(game), ws };
  };

  const spawnIterationForGame = (game, config, { dryRun = false, cliId = '', model = '', minEffortMinutes } = {}) => {
    const ws = loadWorkspace(home);
    const secrets = loadSecrets(home);
    const resolvedCli = cliId || ws.agent.defaultCli || 'claude';
    const resolvedModel = model || ws.agent.models?.[resolvedCli] || '';
    const minEff = dryRun ? 0 : (minEffortMinutes ?? config.runner?.minEffortMinutes ?? 15);
    const prompt = buildIterationPrompt({
      game,
      config,
      coinboxBin: `node ${path.join(COINBOX_ROOT, 'bin', 'coinbox.mjs')}`,
      minEffortMinutes: minEff,
      dryRun,
    });
    const mcpUrl = game.cloudflare?.mcpUrl || ws.cloudflare.mcpUrl || '';
    return jobManager.spawnSubagent({
      game,
      cliId: resolvedCli,
      model: resolvedModel,
      customCommand: ws.agent.customCommand,
      yoloMode: ws.agent.yoloMode !== false,
      kind: dryRun ? 'dry_run' : 'iteration',
      title: dryRun ? `Read-only run · ${game.name}` : `Agent Run · ${game.name}`,
      prompt,
      cwd: game.repoPath,
      secrets,
      env: {
        COINBOX_HOME: home,
        ...(mcpUrl ? { COINBOX_TELEMETRY_MCP_URL: mcpUrl } : {}),
        ...(secrets.mcpSecret ? { COINBOX_TELEMETRY_MCP_TOKEN: secrets.mcpSecret } : {}),
      },
      effortGateOpts: dryRun ? null : { enabled: true, minEffortMinutes: minEff, maxEffortRounds: config.runner?.maxEffortRounds ?? 6 },
    });
  };

  const runWatchForGamePlatform = async (found, platformId, { force = false } = {}) => {
    const config = loadGameConfig(found.paths.automationDir);
    const ws = loadWorkspace(home);
    const secrets = loadSecrets(home);
    const result = await watchRunner({
      game: found.game,
      config,
      platformId,
      automationDir: found.paths.automationDir,
      coinboxHome: home,
      force,
      onTriggerAutoFix: async ({ game, platformId: pid, platformName, rejectionKey, rejectionSummary, phase }) => {
        const cliId = ws.agent.defaultCli || 'claude';
        const prompt = buildFixRejectionPrompt({
          game,
          platformId: pid,
          rejectionKey,
          rejectionSummary,
          phase,
          coinboxRoot: COINBOX_ROOT,
        });
        const job = jobManager.spawnSubagent({
          game,
          cliId,
          model: ws.agent.models?.[cliId] || '',
          customCommand: ws.agent.customCommand,
          yoloMode: ws.agent.yoloMode !== false,
          kind: 'fix_rejection',
          title: `Fix ${platformName} Rejection · ${game.name}`,
          prompt,
          cwd: game.repoPath,
          secrets,
          env: { COINBOX_HOME: home },
        });
        const onUpdate = (updated) => {
          if (updated.id !== job.id) return;
          if (updated.status === 'failed' || updated.status === 'cancelled') {
            markWatchAutoFixState({
              automationDir: found.paths.automationDir,
              platformId: pid,
              rejectionKey,
              status: 'failed',
              error: `Auto-fix job ${updated.status} (exit ${updated.exitCode ?? 'unknown'})`,
            });
            jobManager.off('job:update', onUpdate);
          } else if (updated.status === 'succeeded') {
            jobManager.off('job:update', onUpdate);
          }
        };
        jobManager.on('job:update', onUpdate);
        return job;
      },
    });
    broadcastSse('platform:watch', {
      gameId: found.game.id,
      platformId,
      result,
    });
    return result;
  };

  const scheduler = new CoinboxScheduler({
    statePath: path.join(home, 'scheduler-state.json'),
    isGameBusy: (gid) => Boolean(jobManager.getActiveJobForGame(gid)),
    loadGames: async () => {
      const ws = loadWorkspace(home);
      if (!ws.scheduler?.enabled) return [];
      return ws.games.map((g) => {
        const paths = resolveGamePaths(g);
        return { game: g, config: loadGameConfig(paths.automationDir) };
      });
    },
    onRunIteration: async (game, config) => {
      const paths = resolveGamePaths(game);
      const gate = await evaluateTrafficGate({
        automationDir: paths.automationDir,
        gameId: game.id,
        notifyInbox: true,
        telemetryCall: (tool, args) => callTelemetryTool(tool, args, { coinboxHome: home }),
      });
      if (gate.allow) {
        spawnIterationForGame(game, config, { dryRun: false });
      }
    },
    onRunWatch: async (game, _config, platform) => {
      const found = { game, paths: resolveGamePaths(game) };
      await runWatchForGamePlatform(found, platform.id, { force: false });
    },
  });
  if (enableScheduler) scheduler.start();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(reqUrl.pathname);

    try {
      // ----- SETUP & BYOK -----
      if (req.method === 'GET' && pathname === '/api/setup/status') {
        return sendJson(res, 200, {
          ...buildMaskedSetupStatus(home),
          github: githubAuth.checkStatus(),
          daemon: dOps.getDaemonStatus({ coinboxHome: home, coinboxRoot: COINBOX_ROOT }),
          schedulerState: scheduler.getState(),
        });
      }

      if (req.method === 'GET' && pathname === '/api/daemon/status') {
        return sendJson(res, 200, dOps.getDaemonStatus({ coinboxHome: home, coinboxRoot: COINBOX_ROOT }));
      }
      if (req.method === 'POST' && pathname === '/api/daemon/install') {
        const body = await readRequestBody(req).catch(() => ({}));
        const port = Number(body?.port || 4310);
        return sendJson(res, 200, dOps.installDaemon({ coinboxHome: home, coinboxRoot: COINBOX_ROOT, port }));
      }
      if (req.method === 'POST' && pathname === '/api/daemon/uninstall') {
        return sendJson(res, 200, dOps.uninstallDaemon({ coinboxHome: home, coinboxRoot: COINBOX_ROOT }));
      }
      if (req.method === 'POST' && pathname === '/api/daemon/start') {
        return sendJson(res, 200, dOps.startDaemon({ coinboxHome: home, coinboxRoot: COINBOX_ROOT }));
      }
      if (req.method === 'POST' && pathname === '/api/daemon/stop') {
        return sendJson(res, 200, dOps.stopDaemon({ coinboxHome: home, coinboxRoot: COINBOX_ROOT }));
      }

      if (req.method === 'GET' && pathname === '/api/setup/github/status') {
        const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
        return sendJson(res, 200, githubAuth.checkStatus({ forceRefresh }));
      }

      if (req.method === 'POST' && pathname === '/api/setup/github/login/start') {
        return sendJson(res, 200, await githubAuth.startLogin());
      }

      if (req.method === 'POST' && pathname === '/api/setup/github/login/cancel') {
        return sendJson(res, 200, githubAuth.cancelLogin());
      }

      if (req.method === 'POST' && pathname === '/api/setup/github/token') {
        const body = await readRequestBody(req);
        try {
          const status = await githubAuth.saveToken({ token: body.token });
          return sendJson(res, 200, { ok: true, github: status });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || 'Invalid GitHub token' });
        }
      }

      if (req.method === 'DELETE' && pathname === '/api/setup/github/token') {
        const status = githubAuth.disconnect();
        return sendJson(res, 200, { ok: true, github: status });
      }

      if (req.method === 'POST' && pathname === '/api/setup/agents') {
        const body = await readRequestBody(req);
        const ws = loadWorkspace(home);
        const secrets = loadSecrets(home);
        const selectedCli = String(body.defaultCli || ws.agent.defaultCli || 'claude').trim();

        if (selectedCli === 'custom') {
          const nextCustomCmd =
            typeof body.customCommand === 'string'
              ? body.customCommand.trim()
              : String(ws.agent.customCommand || '').trim();
          if (!nextCustomCmd) {
            return sendJson(res, 400, {
              error: 'Enter a custom CLI command (use {{PROMPT}} for the prompt placeholder).',
            });
          }
          ws.agent.customCommand = nextCustomCmd;
          ws.agent.verifiedInstalled = true;
          ws.agent.verifiedVersion = 'custom command';
        } else {
          const check = testAgentCli(selectedCli);
          if (!check.ok && String(check.error || '').startsWith('Unknown agent CLI')) {
            return sendJson(res, 400, { error: check.error });
          }
          ws.agent.verifiedInstalled = Boolean(check.ok);
          ws.agent.verifiedVersion = check.ok ? check.version || 'installed' : null;
          if (typeof body.customCommand === 'string') {
            ws.agent.customCommand = body.customCommand;
          }
        }

        ws.agent.defaultCli = selectedCli;
        ws.agent.configured = true;
        ws.agent.configuredAt = new Date().toISOString();

        if (body.models && typeof body.models === 'object') {
          ws.agent.models = { ...ws.agent.models, ...body.models };
        }
        if (typeof body.yoloMode === 'boolean') ws.agent.yoloMode = body.yoloMode;
        if (body.agentApiKeys && typeof body.agentApiKeys === 'object') {
          for (const [k, v] of Object.entries(body.agentApiKeys)) {
            if (typeof v === 'string' && v.trim() !== '') {
              secrets.agentApiKeys[k] = v.trim();
            } else if (v === null) {
              secrets.agentApiKeys[k] = '';
            }
          }
        }
        saveSecrets(secrets, home);
        saveWorkspace(ws, home);
        const status = buildMaskedSetupStatus(home);
        const matched = status.agents.find((a) => a.id === selectedCli);
        return sendJson(res, 200, {
          ok: true,
          connectedAgent: {
            id: selectedCli,
            name: selectedCli === 'custom' ? 'Custom CLI' : matched?.name || selectedCli,
            model:
              selectedCli === 'custom'
                ? ''
                : ws.agent.models?.[selectedCli] || matched?.defaultModel || '',
            installed: ws.agent.verifiedInstalled,
            version: ws.agent.verifiedVersion,
            keyConfigured: selectedCli === 'custom' ? true : Boolean(matched?.keyConfigured),
            configuredAt: ws.agent.configuredAt,
          },
          status,
        });
      }

      if (req.method === 'POST' && pathname === '/api/setup/agents/test') {
        const body = await readRequestBody(req);
        const result = testAgentCli(String(body.cliId || 'claude'));
        return sendJson(res, 200, result);
      }

      // ----- COINBOX MCP -----
      if (req.method === 'GET' && pathname === '/api/setup/mcp/status') {
        const ws = loadWorkspace(home);
        const secrets = loadSecrets(home);
        const agents = detectInstalledAgents(secrets);
        const spec = mcpOps.getCoinboxMcpSpec({ coinboxRoot: COINBOX_ROOT, coinboxHome: home });
        const detected = mcpOps.detectMcpConnections({
          agents,
          coinboxRoot: COINBOX_ROOT,
          coinboxHome: home,
        });
        return sendJson(res, 200, {
          spec,
          detected,
          workspaceMcp: ws.mcp,
          tools: ALL_COINBOX_MCP_TOOLS,
          telemetryMode: await detectTelemetryMode(home, ws.activeGameId),
        });
      }

      if (req.method === 'POST' && pathname === '/api/setup/mcp/connect') {
        const body = await readRequestBody(req);
        const ws = loadWorkspace(home);
        const secrets = loadSecrets(home);
        const cliId = String(body.cliId || ws.agent.defaultCli || 'claude').trim();
        const result = mcpOps.connectMcpToClient({
          cliId,
          coinboxRoot: COINBOX_ROOT,
          coinboxHome: home,
        });
        const clients = new Set(Array.isArray(ws.mcp?.connectedClients) ? ws.mcp.connectedClients : []);
        clients.add(cliId);
        ws.mcp = {
          connected: true,
          connectedAt: new Date().toISOString(),
          connectedClients: Array.from(clients),
        };
        saveWorkspace(ws, home);
        const agents = detectInstalledAgents(secrets);
        const detected = mcpOps.detectMcpConnections({
          agents,
          coinboxRoot: COINBOX_ROOT,
          coinboxHome: home,
        });
        return sendJson(res, 200, {
          ok: true,
          result,
          status: buildMaskedSetupStatus(home),
          detected,
        });
      }

      if (req.method === 'POST' && pathname === '/api/setup/mcp/disconnect') {
        const body = await readRequestBody(req);
        const ws = loadWorkspace(home);
        const secrets = loadSecrets(home);
        const cliId = String(body.cliId || ws.agent.defaultCli || 'claude').trim();
        const result = mcpOps.disconnectMcpFromClient({ cliId });
        const remaining = (Array.isArray(ws.mcp?.connectedClients) ? ws.mcp.connectedClients : []).filter(
          (id) => id !== cliId
        );
        ws.mcp = {
          connected: remaining.length > 0,
          connectedAt: remaining.length > 0 ? ws.mcp.connectedAt : null,
          connectedClients: remaining,
        };
        saveWorkspace(ws, home);
        const agents = detectInstalledAgents(secrets);
        const detected = mcpOps.detectMcpConnections({
          agents,
          coinboxRoot: COINBOX_ROOT,
          coinboxHome: home,
        });
        return sendJson(res, 200, {
          ok: true,
          result,
          status: buildMaskedSetupStatus(home),
          detected,
        });
      }

      if (req.method === 'POST' && pathname === '/api/setup/mcp/test') {
        const result = await mcpOps.testStdioMcpBridge({
          coinboxRoot: COINBOX_ROOT,
          coinboxHome: home,
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/setup/mcp/sync-repo') {
        const body = await readRequestBody(req);
        const found = getGameOrFail(body.gameId);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const out = mcpOps.writeRepoMcpConfig({
          repoPath: found.game.repoPath,
          coinboxRoot: COINBOX_ROOT,
          coinboxHome: home,
        });
        return sendJson(res, 200, out);
      }

      if (req.method === 'GET' && pathname === '/api/setup/cloudflare/wrangler/status') {
        const refresh = reqUrl.searchParams.get('refresh') === '1';
        return sendJson(res, 200, wranglerManager.checkStatus({ forceRefresh: refresh }));
      }

      if (req.method === 'POST' && pathname === '/api/setup/cloudflare/wrangler/login') {
        return sendJson(res, 200, wranglerManager.startLogin());
      }

      if (req.method === 'POST' && pathname === '/api/setup/cloudflare/wrangler/cancel') {
        return sendJson(res, 200, wranglerManager.cancelLogin());
      }

      if (req.method === 'POST' && pathname === '/api/setup/cloudflare/wrangler/connect') {
        const body = await readRequestBody(req);
        const ws = loadWorkspace(home);
        ensureTelemetrySecrets(home);
        ws.cloudflare = {
          ...ws.cloudflare,
          mode: 'cloudflare',
          authMode: 'wrangler',
          accountId: String(body.accountId || ws.cloudflare.accountId || ''),
          accountName: String(body.accountName || ws.cloudflare.accountName || ''),
        };
        saveWorkspace(ws, home);
        return sendJson(res, 200, { ok: true, cloudflare: ws.cloudflare });
      }

      if (req.method === 'POST' && pathname === '/api/setup/cloudflare/setup-via-agent') {
        const body = await readRequestBody(req);
        const ws = loadWorkspace(home);
        const secrets = ensureTelemetrySecrets(home);
        const targetFound = body.gameId ? getGameOrFail(String(body.gameId)) : null;
        const perGame = targetFound?.game || null;
        const defaultNames = perGame
          ? buildGameCloudflareNames(perGame.slug)
          : {
              workerName: 'game-diagnostics',
              serviceName: 'game-diagnostics-server',
              d1DatabaseName: 'game-diagnostics-db',
            };
        const workerDir = perGame
          ? path.join(home, 'cloudflare-workers', perGame.id)
          : path.join(home, 'cloudflare-worker');
        const accountId = String(body.accountId || ws.cloudflare.accountId || '').trim();
        const accountName = String(body.accountName || ws.cloudflare.accountName || '').trim();
        const workerName = slugify(body.workerName || defaultNames.workerName, defaultNames.workerName);
        const serviceName = slugify(body.serviceName || defaultNames.serviceName, defaultNames.serviceName);
        const d1DatabaseName = slugify(body.d1DatabaseName || defaultNames.d1DatabaseName, defaultNames.d1DatabaseName);

        generateWranglerBundle(workerDir, {
          workerName,
          serviceName,
          d1DatabaseName,
          d1DatabaseId: perGame?.cloudflare?.d1DatabaseId || (!perGame ? ws.cloudflare.d1DatabaseId : '') || 'REPLACE_WITH_D1_DATABASE_ID',
          gameKeys: perGame ? { [perGame.appKey]: perGame.id } : secrets.gameKeys || {},
        });

        const cliId = String(body.cliId || ws.agent.defaultCli || 'claude');
        const prompt = buildCloudflareSetupPrompt({
          workerDir,
          coinboxRoot: COINBOX_ROOT,
          gameId: perGame?.id || '',
          accountId,
          accountName,
          workerName,
          serviceName,
          d1DatabaseName,
        });

        const job = jobManager.spawnSubagent({
          game: perGame,
          logDir: path.join(home, 'logs'),
          cliId,
          model: body.model || ws.agent.models?.[cliId] || '',
          customCommand: ws.agent.customCommand,
          yoloMode: ws.agent.yoloMode !== false,
          kind: 'cloudflare_setup',
          title: perGame ? `Cloudflare Setup · ${perGame.name}` : 'Cloudflare Telemetry Setup',
          prompt,
          cwd: workerDir,
          secrets,
          env: {
            COINBOX_HOME: home,
            WRANGLER_HIDE_BANNER: 'true',
            ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}),
            COINBOX_TELEMETRY_SALT: secrets.telemetrySalt,
            COINBOX_MCP_SECRET: secrets.mcpSecret,
          },
        });
        return sendJson(res, 202, { ok: true, job });
      }

      if (req.method === 'GET' && pathname === '/api/fs/browse') {
        const target = reqUrl.searchParams.get('path') || '';
        return sendJson(res, 200, browseDirectory(target));
      }

      if (req.method === 'POST' && pathname === '/api/fs/pick-folder') {
        const body = await readRequestBody(req);
        const result = await pickDirectoryImpl({ initialPath: String(body.initialPath || '') });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/setup/cloudflare/verify') {
        const body = await readRequestBody(req);
        const secrets = loadSecrets(home);
        const token = String(body.apiToken || secrets.cloudflareApiToken || '').trim();
        const verified = await verifyCloudflareToken(token, { fetchImpl: cloudflareFetch });
        if (body.apiToken) {
          secrets.cloudflareApiToken = token;
          saveSecrets(secrets, home);
        }
        return sendJson(res, 200, verified);
      }

      if (req.method === 'POST' && pathname === '/api/setup/cloudflare/deploy') {
        const body = await readRequestBody(req);
        const ws = loadWorkspace(home);
        const secrets = ensureTelemetrySecrets(home);
        const apiToken = String(body.apiToken || secrets.cloudflareApiToken || '').trim();
        const accountId = String(body.accountId || ws.cloudflare.accountId || '').trim();
        const workerName = slugify(body.workerName || ws.cloudflare.workerName || 'game-diagnostics', 'game-diagnostics');
        const serviceName = slugify(body.serviceName || ws.cloudflare.serviceName || 'game-diagnostics-server', 'game-diagnostics-server');
        const d1DatabaseName = slugify(body.d1DatabaseName || ws.cloudflare.d1DatabaseName || 'game-diagnostics-db', 'game-diagnostics-db');

        const deployed = await provisionAndDeployWorker({
          apiToken,
          accountId,
          workerName,
          serviceName,
          d1DatabaseName,
          gameKeys: secrets.gameKeys || {},
          telemetrySalt: secrets.telemetrySalt,
          mcpSecret: secrets.mcpSecret,
          fetchImpl: cloudflareFetch,
        });

        secrets.cloudflareApiToken = apiToken;
        saveSecrets(secrets, home);
        ws.cloudflare = {
          mode: 'cloudflare',
          accountId,
          accountName: String(body.accountName || ws.cloudflare.accountName || ''),
          subdomain: deployed.subdomain,
          workerName: deployed.workerName,
          serviceName: deployed.serviceName,
          workerUrl: deployed.workerUrl,
          ingestUrl: deployed.ingestUrl,
          d1DatabaseId: deployed.d1DatabaseId,
          d1DatabaseName: deployed.d1DatabaseName,
          mcpUrl: deployed.mcpUrl,
          lastDeployedAt: deployed.deployedAt,
        };
        saveWorkspace(ws, home);
        return sendJson(res, 200, { ok: true, deployed, cloudflare: ws.cloudflare });
      }

      if (req.method === 'POST' && pathname === '/api/setup/cloudflare/endpoint') {
        const body = await readRequestBody(req);
        const workerUrl = String(body.workerUrl || '').trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(workerUrl)) {
          return sendJson(res, 400, { error: 'Valid http(s) Worker URL is required.' });
        }
        const ws = loadWorkspace(home);
        const secrets = loadSecrets(home);
        if (body.mcpSecret) secrets.mcpSecret = String(body.mcpSecret).trim();
        let healthOk = false;
        try {
          const hRes = await cloudflareFetch(`${workerUrl}/health`);
          healthOk = hRes.ok;
        } catch {
          healthOk = false;
        }
        ws.cloudflare = {
          ...ws.cloudflare,
          mode: 'endpoint',
          workerUrl,
          ingestUrl: `${workerUrl}/api/v1/ingest`,
          mcpUrl: `${workerUrl}/mcp`,
        };
        saveSecrets(secrets, home);
        saveWorkspace(ws, home);
        return sendJson(res, 200, { ok: true, healthOk, cloudflare: ws.cloudflare });
      }

      if (req.method === 'POST' && pathname === '/api/setup/cloudflare/local') {
        const ws = loadWorkspace(home);
        ensureTelemetrySecrets(home);
        ws.cloudflare = { ...ws.cloudflare, mode: 'local-sqlite' };
        saveWorkspace(ws, home);
        return sendJson(res, 200, { ok: true, cloudflare: ws.cloudflare });
      }

      if (req.method === 'POST' && pathname === '/api/setup/scheduler') {
        const body = await readRequestBody(req);
        const ws = loadWorkspace(home);
        if (typeof body.enabled === 'boolean') ws.scheduler.enabled = body.enabled;
        saveWorkspace(ws, home);
        return sendJson(res, 200, { ok: true, scheduler: ws.scheduler });
      }

      // ----- GAMES -----
      if (req.method === 'GET' && pathname === '/api/games') {
        const ws = loadWorkspace(home);
        const games = ws.games.map((g) => {
          const p = resolveGamePaths(g);
          const inbox = loadInbox(p.automationDir);
          const cfg = loadGameConfig(p.automationDir);
          return {
            ...g,
            unreadAlerts: inbox.alerts.filter((a) => !a.acknowledged).length,
            pendingDirectives: inbox.directives.filter((d) => d.status !== 'resolved').length,
            scheduleHuman: cfg.schedule?.human || 'Manual',
            scheduleEnabled: Boolean(cfg.schedule?.enabled),
            nextRunAt: cfg.schedule?.enabled ? getNextRunPreview(cfg.schedule.cron, cfg.schedule.timezone) : null,
            activeJob: jobManager.getActiveStatusForGame(g.id),
          };
        });
        return sendJson(res, 200, { games, activeGameId: ws.activeGameId });
      }

      if (req.method === 'POST' && pathname === '/api/games/inspect') {
        const body = await readRequestBody(req);
        return sendJson(res, 200, inspectRepoCandidate(body.repoPath));
      }

      if (req.method === 'POST' && pathname === '/api/games') {
        const body = await readRequestBody(req);
        const result = registerGame(
          {
            repoPath: body.repoPath,
            name: body.name,
            slug: body.slug,
            automationDirName: body.automationDirName,
            initFiles: body.initFiles !== false,
            createIfMissing: Boolean(body.createIfMissing),
          },
          home
        );
        const ws = loadWorkspace(home);
        const secrets = loadSecrets(home);
        const usePerGameCf = ws.cloudflare.mode === 'cloudflare' && !result.game.cloudflare?.workerUrl;
        let syncedKeys = false;
        if (
          ws.cloudflare.mode === 'cloudflare' &&
          ws.cloudflare.authMode !== 'wrangler' &&
          secrets.cloudflareApiToken &&
          ws.cloudflare.accountId &&
          ws.cloudflare.d1DatabaseId
        ) {
          try {
            await updateWorkerGameKeys({
              apiToken: secrets.cloudflareApiToken,
              accountId: ws.cloudflare.accountId,
              workerName: ws.cloudflare.workerName,
              serviceName: ws.cloudflare.serviceName,
              d1DatabaseId: ws.cloudflare.d1DatabaseId,
              gameKeys: secrets.gameKeys,
              telemetrySalt: secrets.telemetrySalt,
              mcpSecret: secrets.mcpSecret,
              fetchImpl: cloudflareFetch,
            });
            syncedKeys = true;
          } catch {
            syncedKeys = false;
          }
        }

        let job = null;
        if (body.autoSetupAgent === true) {
          const cliId = String(body.cliId || ws.agent.defaultCli || 'claude');
          const config = loadGameConfig(result.paths.automationDir);
          let cloudflareSetup = null;
          let extraEnv = { COINBOX_HOME: home };

          if (usePerGameCf) {
            const ensured = ensureTelemetrySecrets(home);
            const cfNames = buildGameCloudflareNames(result.game.slug);
            const perGameWorkerDir = path.join(home, 'cloudflare-workers', result.game.id);
            generateWranglerBundle(perGameWorkerDir, {
              ...cfNames,
              d1DatabaseId: 'REPLACE_WITH_D1_DATABASE_ID',
              gameKeys: { [result.game.appKey]: result.game.id },
            });
            cloudflareSetup = {
              workerDir: perGameWorkerDir,
              accountId: ws.cloudflare.accountId || '',
              accountName: ws.cloudflare.accountName || '',
              ...cfNames,
            };
            extraEnv = {
              ...extraEnv,
              WRANGLER_HIDE_BANNER: 'true',
              ...(ws.cloudflare.accountId ? { CLOUDFLARE_ACCOUNT_ID: ws.cloudflare.accountId } : {}),
              COINBOX_TELEMETRY_SALT: ensured.telemetrySalt,
              COINBOX_MCP_SECRET: ensured.mcpSecret,
            };
          }

          const prompt = buildOnboardGamePrompt({
            game: result.game,
            config,
            coinboxRoot: COINBOX_ROOT,
            ingestUrl: result.game.cloudflare?.ingestUrl || (!usePerGameCf ? ws.cloudflare.ingestUrl || '' : ''),
            appKey: result.game.appKey || '',
            folderKind: result.folderKind || 'git_repo',
            gameIdea: String(body.gameIdea || '').trim(),
            createGithubRepo: Boolean(body.createGithubRepo),
            cloudflareSetup,
            inheritedParentGit: result.repoInfo?.git?.inheritedParentGit || '',
          });
          job = jobManager.spawnSubagent({
            game: result.game,
            cliId,
            model: body.model || ws.agent.models?.[cliId] || '',
            customCommand: ws.agent.customCommand,
            yoloMode: ws.agent.yoloMode !== false,
            kind:
              result.folderKind === 'new_folder' || result.folderKind === 'empty_folder'
                ? 'bootstrap_game'
                : 'onboard_game',
            title:
              result.folderKind === 'new_folder' || result.folderKind === 'empty_folder'
                ? `Create Game + Git · ${result.game.name}`
                : result.folderKind === 'project_folder'
                ? `Init Git + Wire Diagnostics · ${result.game.name}`
                : `Wire First-Party Diagnostics · ${result.game.name}`,
            prompt,
            cwd: result.game.repoPath,
            secrets,
            env: extraEnv,
          });
        }

        return sendJson(res, 201, {
          ok: true,
          ...result,
          ingestUrl: result.game.cloudflare?.ingestUrl || (!usePerGameCf ? ws.cloudflare.ingestUrl || '' : ''),
          syncedKeys,
          job,
        });
      }

      const gameDeleteMatch = pathname.match(/^\/api\/games\/([^/]+)$/);
      if (req.method === 'DELETE' && gameDeleteMatch) {
        const out = removeGame(gameDeleteMatch[1], home);
        return sendJson(res, 200, { ok: true, ...out });
      }

      const gameSelectMatch = pathname.match(/^\/api\/games\/([^/]+)\/select$/);
      if (req.method === 'POST' && gameSelectMatch) {
        const found = getGameOrFail(gameSelectMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        found.ws.activeGameId = found.game.id;
        saveWorkspace(found.ws, home);
        return sendJson(res, 200, { ok: true, activeGameId: found.game.id });
      }

      const gameConfigMatch = pathname.match(/^\/api\/games\/([^/]+)\/config$/);
      if (gameConfigMatch) {
        const found = getGameOrFail(gameConfigMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        if (req.method === 'GET') {
          return sendJson(res, 200, { config: loadGameConfig(found.paths.automationDir) });
        }
        if (req.method === 'PUT') {
          const body = await readRequestBody(req);
          const next = body.config && typeof body.config === 'object' ? body.config : body;
          saveGameConfig(next, found.paths.automationDir);
          return sendJson(res, 200, { ok: true, config: next });
        }
      }

      const gameScheduleMatch = pathname.match(/^\/api\/games\/([^/]+)\/schedule$/);
      if (req.method === 'PUT' && gameScheduleMatch) {
        const found = getGameOrFail(gameScheduleMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        const config = loadGameConfig(found.paths.automationDir);
        const prev = config.schedule || {};
        const cron = String(body.cron ?? prev.cron ?? '0 22 * * *').trim() || '0 22 * * *';
        const timezone = String(body.timezone ?? prev.timezone ?? 'UTC').trim() || 'UTC';
        const enabled = typeof body.enabled === 'boolean' ? body.enabled : Boolean(prev.enabled);
        const catchUpMissed = typeof body.catchUpMissed === 'boolean' ? body.catchUpMissed : prev.catchUpMissed !== false;
        const human = String(body.human || formatScheduleHuman(cron)).trim();
        config.schedule = { ...prev, enabled, cron, timezone, human, catchUpMissed };

        let minEffortMinutes = Number(config.runner?.minEffortMinutes ?? config.guardrails?.minEffortMinutes ?? 15);
        if (body.minEffortMinutes !== undefined && body.minEffortMinutes !== null && body.minEffortMinutes !== '') {
          const parsed = Number(body.minEffortMinutes);
          if (Number.isFinite(parsed)) {
            minEffortMinutes = Math.max(0, Math.min(120, Math.round(parsed)));
            config.runner = { ...(config.runner || {}), minEffortMinutes };
            config.guardrails = {
              ...(config.guardrails || {}),
              minEffortMinutes,
              requireIntenseEffort: minEffortMinutes > 0,
            };
          }
        }

        saveGameConfig(config, found.paths.automationDir);
        if (enabled && !found.ws.scheduler?.enabled) {
          found.ws.scheduler = { ...(found.ws.scheduler || {}), enabled: true };
          saveWorkspace(found.ws, home);
        }
        return sendJson(res, 200, {
          ok: true,
          schedule: config.schedule,
          minEffortMinutes,
          nextRunAt: enabled ? getNextRunPreview(cron, timezone) : null,
          globalSchedulerEnabled: Boolean(found.ws.scheduler?.enabled),
        });
      }

      const ciStatusMatch = pathname.match(/^\/api\/games\/([^/]+)\/ci\/status$/);
      if (req.method === 'GET' && ciStatusMatch) {
        const found = getGameOrFail(ciStatusMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const config = loadGameConfig(found.paths.automationDir);
        const secrets = loadSecrets(home);
        const git = getGitStatus(found.paths.repoRoot, found.paths.automationDirName);
        return sendJson(
          res,
          200,
          cOps.getCiWorkflowStatus({
            game: found.game,
            paths: found.paths,
            config,
            ws: found.ws,
            secrets,
            git,
            coinboxHome: home,
          })
        );
      }

      const ciInstallMatch = pathname.match(/^\/api\/games\/([^/]+)\/ci\/install$/);
      if (req.method === 'POST' && ciInstallMatch) {
        const found = getGameOrFail(ciInstallMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req).catch(() => ({}));
        const config = loadGameConfig(found.paths.automationDir);
        const secrets = loadSecrets(home);
        const git = getGitStatus(found.paths.repoRoot, found.paths.automationDirName);
        const result = cOps.installCiWorkflow({
          game: found.game,
          paths: found.paths,
          config,
          ws: found.ws,
          secrets,
          git,
          coinboxHome: home,
          cliId: body?.cliId || '',
          model: body?.model || '',
          cronUtc: body?.cronUtc || '',
          enableSchedule: body?.enableSchedule !== false,
          enableCloudflareDispatch: body?.enableCloudflareDispatch !== false,
          syncSecrets: body?.syncSecrets !== false,
        });
        return sendJson(res, 200, result);
      }

      const ciDeleteMatch = pathname.match(/^\/api\/games\/([^/]+)\/ci$/);
      if (req.method === 'DELETE' && ciDeleteMatch) {
        const found = getGameOrFail(ciDeleteMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        return sendJson(res, 200, cOps.removeCiWorkflow({ repoRoot: found.paths.repoRoot }));
      }

      const cfTriggerMatch = pathname.match(/^\/api\/games\/([^/]+)\/cloudflare\/trigger$/);
      if (cfTriggerMatch) {
        const found = getGameOrFail(cfTriggerMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const cf = found.game.cloudflare || {};
        if (req.method === 'GET') {
          const git = getGitStatus(found.paths.repoRoot, found.paths.automationDirName);
          const repoInfo = parseGithubOwnerRepo(git?.remote || '');
          let live = null;
          const secrets = loadSecrets(home);
          if (cf.workerUrl && secrets.mcpSecret) {
            try {
              const r = await cloudflareFetch(`${cf.workerUrl}/api/v1/dispatch/status`, {
                headers: { Authorization: `Bearer ${secrets.mcpSecret}` },
              });
              if (r.ok) live = await r.json();
            } catch {
              live = null;
            }
          }
          return sendJson(res, 200, {
            ok: true,
            workerConfigured: Boolean(cf.workerUrl && cf.workerName),
            workerUrl: cf.workerUrl || null,
            githubRepo: repoInfo?.slug || cf.trigger?.githubRepo || null,
            trigger: cf.trigger || {
              enabled: false,
              cron: '0 */6 * * *',
              minPlays: 10,
              maxDays: 5,
              cooldownHours: 12,
              githubRepo: repoInfo?.slug || null,
            },
            live,
          });
        }
        if (req.method === 'POST') {
          const body = await readRequestBody(req).catch(() => ({}));
          const secrets = loadSecrets(home);
          const git = getGitStatus(found.paths.repoRoot, found.paths.automationDirName);
          const repoInfo = parseGithubOwnerRepo(git?.remote || '');
          const githubToken =
            String(body.githubToken || '').trim() ||
            secrets.githubToken ||
            resolveActiveGithubToken() ||
            '';
          const out = await triggerFn({
            game: found.game,
            ws: found.ws,
            secrets,
            coinboxHome: home,
            enabled: body.enabled !== false,
            cron: body.cron || '0 */6 * * *',
            minPlays: body.minPlays ?? 10,
            maxDays: body.maxDays ?? 5,
            cooldownHours: body.cooldownHours ?? 12,
            githubRepo: body.githubRepo || repoInfo?.slug || cf.trigger?.githubRepo || '',
            githubToken,
            fetchImpl: cloudflareFetch,
          });
          const targetGame = found.ws.games.find((g) => g.id === found.game.id);
          if (targetGame) {
            targetGame.cloudflare = {
              ...(targetGame.cloudflare || {}),
              trigger: out.trigger,
            };
            saveWorkspace(found.ws, home);
          }
          return sendJson(res, 200, out);
        }
      }

      const onboardMatch = pathname.match(/^\/api\/games\/([^/]+)\/onboard$/);
      if (req.method === 'POST' && onboardMatch) {
        const found = getGameOrFail(onboardMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        const ws = loadWorkspace(home);
        const secrets = loadSecrets(home);
        const cliId = String(body.cliId || ws.agent.defaultCli || 'claude');
        const config = loadGameConfig(found.paths.automationDir);
        const repoInfo = inspectRepoCandidate(found.game.repoPath);
        const usePerGameCf = ws.cloudflare.mode === 'cloudflare' && !found.game.cloudflare?.workerUrl;
        let cloudflareSetup = null;
        let extraEnv = { COINBOX_HOME: home };
        if (usePerGameCf) {
          const ensured = ensureTelemetrySecrets(home);
          const cfNames = buildGameCloudflareNames(found.game.slug);
          const perGameWorkerDir = path.join(home, 'cloudflare-workers', found.game.id);
          generateWranglerBundle(perGameWorkerDir, {
            ...cfNames,
            d1DatabaseId: 'REPLACE_WITH_D1_DATABASE_ID',
            gameKeys: { [found.game.appKey]: found.game.id },
          });
          cloudflareSetup = {
            workerDir: perGameWorkerDir,
            accountId: ws.cloudflare.accountId || '',
            accountName: ws.cloudflare.accountName || '',
            ...cfNames,
          };
          extraEnv = {
            ...extraEnv,
            WRANGLER_HIDE_BANNER: 'true',
            ...(ws.cloudflare.accountId ? { CLOUDFLARE_ACCOUNT_ID: ws.cloudflare.accountId } : {}),
            COINBOX_TELEMETRY_SALT: ensured.telemetrySalt,
            COINBOX_MCP_SECRET: ensured.mcpSecret,
          };
        }
        const prompt = buildOnboardGamePrompt({
          game: found.game,
          config,
          coinboxRoot: COINBOX_ROOT,
          ingestUrl: found.game.cloudflare?.ingestUrl || (!usePerGameCf ? ws.cloudflare.ingestUrl || '' : ''),
          appKey: found.game.appKey || '',
          folderKind: repoInfo.folderKind || 'git_repo',
          cloudflareSetup,
          inheritedParentGit: repoInfo.git?.inheritedParentGit || '',
        });
        const job = jobManager.spawnSubagent({
          game: found.game,
          cliId,
          model: body.model || ws.agent.models?.[cliId] || '',
          customCommand: ws.agent.customCommand,
          yoloMode: ws.agent.yoloMode !== false,
          kind: 'onboard_game',
          title: `Onboard First-Party Diagnostics · ${found.game.name}`,
          prompt,
          cwd: found.game.repoPath,
          secrets,
          env: extraEnv,
        });
        return sendJson(res, 202, { ok: true, job });
      }

      // ----- GAME STATE / INBOX / GIT -----
      const stateMatch = pathname.match(/^\/api\/games\/([^/]+)\/state$/);
      if (req.method === 'GET' && stateMatch) {
        const found = getGameOrFail(stateMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const config = loadGameConfig(found.paths.automationDir);
        const inbox = loadInbox(found.paths.automationDir);
        const historyIndex = loadHistoryIndex(found.paths.automationDir);
        const targetProgression = recomputeTargetsFromHistory(config, historyIndex.runs ?? []);
        const git = getGitStatus(found.paths.repoRoot, found.paths.automationDirName);
        let baseline = null;
        try {
          const baseRes = await pgTelemetry.ensurePlaygamaBaselineOnce({
            automationDir: found.paths.automationDir,
            baselinePath: found.paths.baselinePlayersPath,
            coinboxHome: home,
            config,
            gameName: found.game.name,
          });
          baseline = baseRes?.baseline || null;
        } catch {
          baseline = readJsonSafe(found.paths.baselinePlayersPath, null);
        }
        return sendJson(res, 200, {
          game: found.game,
          config,
          inbox,
          historyIndex,
          targetProgression,
          git,
          baseline: baseline?.metrics
            ? {
                source: baseline.source || 'playgama_mcp_baseline',
                applicationId: baseline.applicationId || null,
                appTitle: baseline.appTitle || null,
                importedAt: baseline.importedAt || null,
                updatedAt: baseline.updatedAt || null,
                fetchedThroughDate: baseline.fetchedThroughDate || null,
                liveStartDate: baseline.liveStartDate || '',
                manualMetrics: Array.isArray(baseline.manualMetrics) ? baseline.manualMetrics : [],
                metrics: baseline.metrics,
              }
            : null,
          playgamaConnected: isPlaygamaConfigured(found.paths.automationDir, home),
          telemetryMode: await detectTelemetryMode(home, found.game.id),
        });
      }

      const baselinePutMatch = pathname.match(/^\/api\/games\/([^/]+)\/baseline$/);
      if (req.method === 'PUT' && baselinePutMatch) {
        const found = getGameOrFail(baselinePutMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        if (!body.metrics || typeof body.metrics !== 'object' || Array.isArray(body.metrics)) {
          return sendJson(res, 400, { error: 'metrics object is required' });
        }
        try {
          const updated = saveManualBaselineMetrics({
            baselinePath: found.paths.baselinePlayersPath,
            metrics: body.metrics,
          });
          return sendJson(res, 200, {
            ok: true,
            baseline: {
              source: updated.source,
              applicationId: updated.applicationId || null,
              appTitle: updated.appTitle || null,
              importedAt: updated.importedAt || null,
              updatedAt: updated.updatedAt || null,
              fetchedThroughDate: updated.fetchedThroughDate || null,
              liveStartDate: updated.liveStartDate || '',
              manualMetrics: updated.manualMetrics || [],
              metrics: updated.metrics,
            },
          });
        } catch (err) {
          return sendJson(res, 400, { error: err?.message || 'Invalid baseline metrics' });
        }
      }

      const alertAckMatch = pathname.match(/^\/api\/games\/([^/]+)\/alerts\/([^/]+)\/ack$/);
      if (req.method === 'POST' && alertAckMatch) {
        const found = getGameOrFail(alertAckMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        const ack = body.acknowledged !== undefined ? Boolean(body.acknowledged) : true;
        return sendJson(res, 200, { ok: true, alert: setAlertAck(alertAckMatch[2], ack, found.paths.automationDir) });
      }

      const alertOutcomeMatch = pathname.match(/^\/api\/games\/([^/]+)\/alerts\/([^/]+)\/outcomes$/);
      if (req.method === 'POST' && alertOutcomeMatch) {
        const found = getGameOrFail(alertOutcomeMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        return sendJson(res, 201, { ok: true, ...addOutcome(alertOutcomeMatch[2], body, found.paths.automationDir) });
      }

      const dirPostMatch = pathname.match(/^\/api\/games\/([^/]+)\/directives$/);
      if (req.method === 'POST' && dirPostMatch) {
        const found = getGameOrFail(dirPostMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        const directive = addDirective({ text: body.text, relatedAlertId: body.relatedAlertId || null }, found.paths.automationDir);
        return sendJson(res, 201, { ok: true, directive });
      }

      const dirResolveMatch = pathname.match(/^\/api\/games\/([^/]+)\/directives\/([^/]+)\/resolve$/);
      if (req.method === 'POST' && dirResolveMatch) {
        const found = getGameOrFail(dirResolveMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        return sendJson(res, 200, {
          ok: true,
          directive: resolveDirective(dirResolveMatch[2], body.resolution || 'Resolved from Coinbox UI', found.paths.automationDir),
        });
      }

      const sessionMatch = pathname.match(/^\/api\/games\/([^/]+)\/sessions\/(.+)$/);
      if (req.method === 'GET' && sessionMatch) {
        const found = getGameOrFail(sessionMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const content = readSessionReport(found.paths.automationDir, sessionMatch[2]);
        if (content === null) return sendJson(res, 404, { error: 'Session report not found' });
        return sendJson(res, 200, { filename: sessionMatch[2], content });
      }

      const mediaMatch = pathname.match(/^\/api\/games\/([^/]+)\/media\/([^/]+)\/([^/]+)$/);
      if (req.method === 'GET' && mediaMatch) {
        const found = getGameOrFail(mediaMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const [, , runId, filename] = mediaMatch;
        if (!RUN_ID_RE.test(runId) || !MEDIA_FILE_RE.test(filename) || filename.includes('..')) {
          return sendJson(res, 400, { error: 'Invalid media identifier' });
        }
        const mediaRoot = path.resolve(found.paths.mediaDir);
        const resolved = path.resolve(mediaRoot, runId, filename);
        if (!resolved.startsWith(`${mediaRoot}${path.sep}`)) {
          return sendJson(res, 400, { error: 'Invalid media path' });
        }
        if (!fs.existsSync(resolved)) return sendJson(res, 404, { error: 'Screenshot not found' });
        const ext = path.extname(resolved).toLowerCase();
        streamFileWithRange(req, res, resolved, MIME_TYPES[ext] || 'application/octet-stream');
        return;
      }

      const gitSyncMatch = pathname.match(/^\/api\/games\/([^/]+)\/git\/sync$/);
      if (req.method === 'POST' && gitSyncMatch) {
        const found = getGameOrFail(gitSyncMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const result = await syncRepo(found.paths.repoRoot, found.paths.automationDir, {
          githubToken: resolveActiveGithubToken({ coinboxHome: home }),
        });
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      const gitPushMatch = pathname.match(/^\/api\/games\/([^/]+)\/git\/push-inbox$/);
      if (req.method === 'POST' && gitPushMatch) {
        const found = getGameOrFail(gitPushMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const result = await pushInbox(found.paths.repoRoot, found.paths.automationDir, {
          githubToken: resolveActiveGithubToken({ coinboxHome: home }),
        });
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      const gitSetupMatch = pathname.match(/^\/api\/games\/([^/]+)\/git\/setup$/);
      if (req.method === 'POST' && gitSetupMatch) {
        const found = getGameOrFail(gitSetupMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        try {
          const result = await initRepoFn({
            repoRoot: found.paths.repoRoot,
            gameName: found.game.name,
            gameSlug: found.game.slug,
            automationDirName: found.paths.automationDirName,
            createGithubRepo: Boolean(body.createGithubRepo),
            privateRepo: body.privateRepo !== false,
            repoName: String(body.repoName || '').trim(),
            coinboxHome: home,
          });
          if (result.remoteUrl) {
            const cfg = loadGameConfig(found.paths.automationDir);
            cfg.repository = {
              ...(cfg.repository || {}),
              url: result.remoteUrl,
              branch: result.branch || cfg.repository?.branch || 'main',
            };
            saveGameConfig(cfg, found.paths.automationDir);
          }
          const git = getGitStatus(found.paths.repoRoot, found.paths.automationDirName);
          return sendJson(res, 200, { ok: true, ...result, git });
        } catch (err) {
          const msg = err?.message || 'Git setup failed.';
          const authRequired =
            Boolean(err?.authRequired) ||
            /sign in to github|not logged in|authentication failed|401/i.test(msg);
          return sendJson(res, 400, { ok: false, authRequired, error: msg });
        }
      }

      // ----- DAILY PLAYERS & TELEMETRY -----
      const dailyMatch = pathname.match(/^\/api\/games\/([^/]+)\/daily-players$/);
      if (req.method === 'GET' && dailyMatch) {
        const found = getGameOrFail(dailyMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const rawDays = (reqUrl.searchParams.get('days') || '14').toLowerCase();
        const days = rawDays === 'all' ? 0 : Math.max(1, Math.min(180, Math.round(Number(rawDays) || 14)));
        const rawTz = Number(reqUrl.searchParams.get('tzOffsetMin') ?? 0);
        const tzOffsetMin = Math.max(-840, Math.min(840, Number.isFinite(rawTz) ? Math.round(rawTz) : 0));
        const nowMs = Date.now();

        let liveResult;
        if (fetchDailyPlayers) {
          liveResult = await fetchDailyPlayers({ game: found.game, days, tzOffsetMin, nowMs });
        } else {
          const offsetMs = tzOffsetMin * 60_000;
          const lookbackDays = days === 0 ? 365 : Math.min(180, Math.max(1, days)) + 2;
          const startEpochMs = Math.floor(nowMs - lookbackDays * 86_400_000);
          const activeCutoffMs = Math.floor(nowMs - 15 * 60_000);
          const safeGameId = String(found.game.id).replace(/'/g, "''");
          const sql = `
            SELECT
              strftime('%Y-%m-%d', (started_at - (${offsetMs})) / 1000, 'unixepoch') AS day,
              LOWER(COALESCE(NULLIF(platform, ''), 'unknown')) AS platform,
              COUNT(DISTINCT user_ref) AS players,
              COUNT(*) AS sessions,
              SUM(CASE WHEN last_event_at >= ${activeCutoffMs} THEN 1 ELSE 0 END) AS active_sessions,
              SUM(ad_interstitials + ad_rewarded) AS ad_shows,
              SUM(duration_ms) AS total_duration_ms,
              MAX(last_event_at) AS last_event_ms
            FROM sessions
            WHERE game_id = '${safeGameId}' AND started_at >= ${startEpochMs}
            GROUP BY day, platform
            ORDER BY day ASC, platform ASC
          `.trim();
          const tRes = await callTelemetryTool('run_readonly_sql', { sql }, { coinboxHome: home, gameId: found.game.id, timeoutMs: 8000 });
          liveResult = tRes.ok
            ? { liveConnected: true, telemetrySource: tRes.source, telemetryError: null, rows: tRes.data?.rows || [] }
            : { liveConnected: false, telemetrySource: tRes.source, telemetryError: tRes.error, rows: [] };
        }

        const config = loadGameConfig(found.paths.automationDir);
        const rows = liveResult.rows || [];
        const liveConnected = Boolean(liveResult.liveConnected);
        const telemetrySource = liveResult.telemetrySource || null;
        const telemetryError = liveResult.telemetryError || null;

        // Detect earliest date live telemetry received any Playgama activity to lock baseline cutoff permanently.
        let firstLivePlaygamaDate = '';
        for (const r of rows) {
          const plat = String(r.platform || '').toLowerCase();
          const day = String(r.day || r.date || '').slice(0, 10);
          const count = (Number(r.players) || 0) + (Number(r.sessions) || 0);
          if (plat === 'playgama' && DATE_STR_RE.test(day) && count > 0) {
            if (!firstLivePlaygamaDate || day < firstLivePlaygamaDate) {
              firstLivePlaygamaDate = day;
            }
          }
        }

        let baseline = readJsonSafe(found.paths.baselinePlayersPath, { liveStartDate: '', days: [] });
        try {
          const baseRes = await pgTelemetry.ensurePlaygamaBaselineOnce({
            automationDir: found.paths.automationDir,
            baselinePath: found.paths.baselinePlayersPath,
            coinboxHome: home,
            config,
            gameName: found.game.name,
            firstLivePlaygamaDate,
            nowMs,
          });
          if (baseRes?.baseline) baseline = baseRes.baseline;
        } catch {
          // fall back to existing baseline file
        }
        if (firstLivePlaygamaDate && typeof pgTelemetry.lockBaselineLiveCutoff === 'function') {
          try {
            const locked = pgTelemetry.lockBaselineLiveCutoff({
              baselinePath: found.paths.baselinePlayersPath,
              firstLivePlaygamaDate,
            });
            if (locked) baseline = locked;
          } catch {
            // ignore cutoff persistence errors
          }
        }

        const enabledPlatforms = (config.platforms || [])
          .filter((p) => p.enabled)
          .map((p) => String(p.id).toLowerCase());
        const series = buildDailyPlayersSeries({
          liveRows: rows,
          baselineRows: baseline?.days || [],
          liveStartDate: baseline?.liveStartDate || '',
          days,
          tzOffsetMin,
          nowMs,
          defaultPlatforms: enabledPlatforms,
        });
        return sendJson(res, 200, {
          ok: true,
          liveConnected,
          telemetrySource,
          telemetryError,
          hasBaseline: Boolean(baseline?.days?.length),
          baselineSource: baseline?.source || null,
          generatedAt: new Date(nowMs).toISOString(),
          ...series,
        });
      }

      const pgImportMatch = pathname.match(/^\/api\/games\/([^/]+)\/playgama\/import-baseline$/);
      if (req.method === 'POST' && pgImportMatch) {
        const found = getGameOrFail(pgImportMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        const config = loadGameConfig(found.paths.automationDir);
        try {
          const resData = await pgTelemetry.ensurePlaygamaBaselineOnce({
            automationDir: found.paths.automationDir,
            baselinePath: found.paths.baselinePlayersPath,
            coinboxHome: home,
            config,
            gameName: found.game.name,
            force: body.force !== undefined ? Boolean(body.force) : true,
          });
          return sendJson(res, 200, { ok: true, ...resData });
        } catch (err) {
          return sendJson(res, 200, { ok: false, imported: false, error: err?.message || 'Playgama import error' });
        }
      }

      const pgAppsMatch = pathname.match(/^\/api\/games\/([^/]+)\/playgama\/applications$/);
      if (req.method === 'GET' && pgAppsMatch) {
        const found = getGameOrFail(pgAppsMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const refresh = reqUrl.searchParams.get('refresh') === '1';
        try {
          const data = await pgTelemetry.listPlaygamaApplications({
            automationDir: found.paths.automationDir,
            coinboxHome: home,
            refresh,
          });
          return sendJson(res, 200, { ok: true, ...data });
        } catch (err) {
          return sendJson(res, 200, { ok: false, configured: true, applications: [], error: err?.message || 'Failed to list Playgama games' });
        }
      }

      const overviewMatch = pathname.match(/^\/api\/games\/([^/]+)\/telemetry\/overview$/);
      if (req.method === 'GET' && overviewMatch) {
        const found = getGameOrFail(overviewMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const tRes = await callTelemetryTool('get_telemetry_overview', { gameId: found.game.id }, { coinboxHome: home });
        return sendJson(res, 200, tRes);
      }

      // ----- PLATFORMS -----
      const platsMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms$/);
      if (req.method === 'GET' && platsMatch) {
        const found = getGameOrFail(platsMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const config = loadGameConfig(found.paths.automationDir);
        return sendJson(res, 200, {
          platforms: discoverGamePlatforms(found.paths.automationDir, config, home),
        });
      }

      const platsAuthStatusMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms\/auth\/status$/);
      if (req.method === 'GET' && platsAuthStatusMatch) {
        const found = getGameOrFail(platsAuthStatusMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        return sendJson(res, 200, { sessions: platformAuth.listSessions(found.game.id) });
      }

      const platAuthStartMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms\/([^/]+)\/auth\/start$/);
      if (req.method === 'POST' && platAuthStartMatch) {
        const found = getGameOrFail(platAuthStartMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const platformId = platAuthStartMatch[2];
        const config = loadGameConfig(found.paths.automationDir);
        const list = discoverGamePlatforms(found.paths.automationDir, config, home);
        const plat = list.find((p) => p.id === platformId);
        if (!plat) return sendJson(res, 404, { error: `Unknown platform: ${platformId}` });
        const session = await platformAuth.startAuth({
          gameId: found.game.id,
          platformId: plat.id,
          platformName: plat.name,
          authMethod: plat.authMethod,
          portalUrl: plat.portalUrl || plat.config?.dashboardUrl || plat.config?.gameUrl || '',
          automationDir: found.paths.automationDir,
          coinboxHome: home,
        });
        return sendJson(res, 200, { ok: session.status !== 'error', session });
      }

      const platAuthCompleteMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms\/([^/]+)\/auth\/complete$/);
      if (req.method === 'POST' && platAuthCompleteMatch) {
        const found = getGameOrFail(platAuthCompleteMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const platformId = platAuthCompleteMatch[2];
        const session = await platformAuth.completeBrowserAuth({
          gameId: found.game.id,
          platformId,
        });
        const config = loadGameConfig(found.paths.automationDir);
        return sendJson(res, 200, {
          ok: true,
          session,
          platforms: discoverGamePlatforms(found.paths.automationDir, config, home),
        });
      }

      const platAuthResetMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms\/([^/]+)\/auth\/reset$/);
      if (req.method === 'POST' && platAuthResetMatch) {
        const found = getGameOrFail(platAuthResetMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const platformId = platAuthResetMatch[2];
        const session = await platformAuth.resetBrowserAuthPage({
          gameId: found.game.id,
          platformId,
        });
        return sendJson(res, 200, { ok: true, session });
      }

      const platAuthCancelMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms\/([^/]+)\/auth\/cancel$/);
      if (req.method === 'POST' && platAuthCancelMatch) {
        const found = getGameOrFail(platAuthCancelMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const platformId = platAuthCancelMatch[2];
        const session = await platformAuth.cancelAuth({
          gameId: found.game.id,
          platformId,
        });
        return sendJson(res, 200, { ok: true, session });
      }

      const platAuthClearMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms\/([^/]+)\/auth$/);
      if (req.method === 'DELETE' && platAuthClearMatch) {
        const found = getGameOrFail(platAuthClearMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const platformId = platAuthClearMatch[2];
        platformAuth.clearAuth({
          automationDir: found.paths.automationDir,
          coinboxHome: home,
          platformId,
        });
        const config = loadGameConfig(found.paths.automationDir);
        return sendJson(res, 200, {
          ok: true,
          platforms: discoverGamePlatforms(found.paths.automationDir, config, home),
        });
      }

      const platWatchMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms\/([^/]+)\/watch$/);
      if (req.method === 'POST' && platWatchMatch) {
        const found = getGameOrFail(platWatchMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const platformId = platWatchMatch[2];
        const config = loadGameConfig(found.paths.automationDir);
        const list = discoverGamePlatforms(found.paths.automationDir, config, home);
        if (!list.some((p) => p.id === platformId)) {
          return sendJson(res, 404, { error: `Unknown platform: ${platformId}` });
        }
        const result = await runWatchForGamePlatform(found, platformId, { force: true });
        return sendJson(res, 200, {
          ok: result.ok,
          result,
          platforms: discoverGamePlatforms(found.paths.automationDir, config, home),
        });
      }

      const platWatchAllMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms\/watch-all$/);
      if (req.method === 'POST' && platWatchAllMatch) {
        const found = getGameOrFail(platWatchAllMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const config = loadGameConfig(found.paths.automationDir);
        const list = discoverGamePlatforms(found.paths.automationDir, config, home);
        const results = {};
        for (const p of list) {
          if (!p.enabled) continue;
          const caps = resolvePlatformCapabilities(p.id, p.config);
          if (!caps.approvalWatch && !caps.rejectionWatch) {
            results[p.id] = { ok: true, skipped: true, action: 'no_approval_gate', platformId: p.id };
            continue;
          }
          results[p.id] = await runWatchForGamePlatform(found, p.id, { force: true });
        }
        return sendJson(res, 200, {
          ok: true,
          results,
          platforms: discoverGamePlatforms(found.paths.automationDir, config, home),
        });
      }

      const platCfgMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms\/([^/]+)\/configure$/);
      if (req.method === 'POST' && platCfgMatch) {
        const found = getGameOrFail(platCfgMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const platformId = platCfgMatch[2];
        const body = await readRequestBody(req);
        const config = loadGameConfig(found.paths.automationDir);
        if (!Array.isArray(config.platforms)) config.platforms = [];
        const builtin = BUILTIN_PLATFORMS.find((b) => b.id === platformId);
        const idx = config.platforms.findIndex((p) => p.id === platformId);
        const base = idx >= 0 ? config.platforms[idx] : { ...(builtin?.defaultConfig || { id: platformId, name: platformId }) };
        const prevAppId = String(base.applicationId || '').trim();
        const updated = { ...base, ...(body.config || {}), id: platformId, enabled: Boolean(body.enabled ?? base.enabled) };
        if (idx >= 0) config.platforms[idx] = updated;
        else config.platforms.push(updated);
        saveGameConfig(config, found.paths.automationDir);

        if (platformId === 'playgama' && updated.enabled) {
          const nextAppId = String(updated.applicationId || '').trim();
          const appChanged = Boolean(nextAppId && nextAppId !== prevAppId);
          try {
            await pgTelemetry.ensurePlaygamaBaselineOnce({
              automationDir: found.paths.automationDir,
              baselinePath: found.paths.baselinePlayersPath,
              coinboxHome: home,
              config,
              gameName: found.game.name,
              force: appChanged,
            });
          } catch {
            // non-fatal during platform save
          }
        }

        const playbook = renderPlatformPlaybook(platformId, found.game.name, updated);
        if (playbook) {
          fs.mkdirSync(found.paths.platformsDir, { recursive: true });
          fs.writeFileSync(path.join(found.paths.platformsDir, `${platformId}.md`), playbook, 'utf8');
        }
        return sendJson(res, 200, {
          ok: true,
          platforms: discoverGamePlatforms(found.paths.automationDir, config, home),
        });
      }

      const platSubagentMatch = pathname.match(/^\/api\/games\/([^/]+)\/platforms\/add-via-subagent$/);
      if (req.method === 'POST' && platSubagentMatch) {
        const found = getGameOrFail(platSubagentMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        const platformName = String(body.platformName || '').trim();
        if (!platformName) return sendJson(res, 400, { error: 'Platform name is required' });
        const platformId = slugify(body.platformId || platformName);
        const ws = loadWorkspace(home);
        const secrets = loadSecrets(home);
        const cliId = String(body.cliId || ws.agent.defaultCli || 'claude');
        const config = loadGameConfig(found.paths.automationDir);
        const prompt = buildAddPlatformPrompt({
          game: found.game,
          config,
          coinboxRoot: COINBOX_ROOT,
          platformName,
          platformId,
          portalUrl: body.portalUrl || '',
          docsUrl: body.docsUrl || '',
          gameId: body.gameId || '',
          notes: body.notes || '',
        });
        const job = jobManager.spawnSubagent({
          game: found.game,
          cliId,
          model: body.model || ws.agent.models?.[cliId] || '',
          customCommand: ws.agent.customCommand,
          yoloMode: ws.agent.yoloMode !== false,
          kind: 'add_platform',
          title: `Add Platform: ${platformName} · ${found.game.name}`,
          prompt,
          cwd: found.game.repoPath,
          secrets,
          env: { COINBOX_HOME: home },
        });
        return sendJson(res, 202, { ok: true, job, platformId });
      }

      // ----- EXPERIMENTS -----
      const expMatch = pathname.match(/^\/api\/games\/([^/]+)\/experiments$/);
      if (req.method === 'GET' && expMatch) {
        const found = getGameOrFail(expMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const config = loadGameConfig(found.paths.automationDir);
        const registryPath = config.experiments?.registryPath || 'src/data/experiments.ts';
        const definitions = readActiveExperiments(found.paths.repoRoot, registryPath);
        const telemetryRes = await callTelemetryTool('get_ab_experiment_report', { gameId: found.game.id }, { coinboxHome: home });
        return sendJson(res, 200, {
          registryPath,
          maxActive: config.guardrails?.maxActiveExperiments ?? 5,
          definitions,
          telemetryConnected: telemetryRes.ok,
          telemetryError: telemetryRes.ok ? null : telemetryRes.error,
          results: telemetryRes.ok ? telemetryRes.data?.experiments || {} : {},
        });
      }

      // ----- REPLAYS -----
      const replaysListMatch = pathname.match(/^\/api\/games\/([^/]+)\/replays$/);
      if (req.method === 'GET' && replaysListMatch) {
        const found = getGameOrFail(replaysListMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const rendered = fs.existsSync(found.paths.replaysDir)
          ? fs
              .readdirSync(found.paths.replaysDir)
              .filter((f) => /\.(webm|mp4)$/i.test(f))
              .map((f) => ({
                file: f,
                size: fs.statSync(path.join(found.paths.replaysDir, f)).size,
                mtime: fs.statSync(path.join(found.paths.replaysDir, f)).mtime.toISOString(),
              }))
              .sort((a, b) => b.mtime.localeCompare(a.mtime))
          : [];
        const tRes = await callTelemetryTool(
          'get_session_facts',
          { gameId: found.game.id, hasReplayOnly: true, limit: 30 },
          { coinboxHome: home }
        );
        return sendJson(res, 200, {
          telemetryConnected: tRes.ok,
          telemetryError: tRes.ok ? null : tRes.error,
          sessions: tRes.ok ? tRes.data?.sessions || [] : [],
          rendered,
        });
      }

      const replayRenderMatch = pathname.match(/^\/api\/games\/([^/]+)\/replays\/render$/);
      if (req.method === 'POST' && replayRenderMatch) {
        const found = getGameOrFail(replayRenderMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const body = await readRequestBody(req);
        const config = loadGameConfig(found.paths.automationDir);
        const traceRes = await callTelemetryTool(
          'get_replay_trace',
          { gameId: found.game.id, sessionRef: body.sessionRef || '', userRef: body.userRef || '' },
          { coinboxHome: home }
        );
        if (!traceRes.ok || !traceRes.data?.ok) {
          return sendJson(res, 404, { error: traceRes.data?.message || traceRes.error || 'Replay trace not found' });
        }
        const buildDir = path.resolve(found.paths.repoRoot, config.replays?.buildDir || config.commands?.buildDir || 'dist');
        const result = await reconstructReplayVideo({
          trace: traceRes.data,
          buildDir,
          outDir: found.paths.replaysDir,
          readySelector: config.replays?.readySelector || 'canvas, #app, #root, body',
          speed: Number(body.speed || 1),
          maxIdleMs: Number(body.maxIdleMs || 0),
          idleSpeed: Number(body.idleSpeed || 8),
          mp4: Boolean(body.mp4),
        });
        return sendJson(res, 200, result);
      }

      const replayFileMatch = pathname.match(/^\/api\/games\/([^/]+)\/replays\/file\/(.+)$/);
      if (req.method === 'GET' && replayFileMatch) {
        const found = getGameOrFail(replayFileMatch[1]);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const filename = replayFileMatch[2];
        if (!REPLAY_FILE_RE.test(filename) || filename.includes('..')) {
          return sendJson(res, 400, { error: 'Invalid replay filename' });
        }
        const root = path.resolve(found.paths.replaysDir);
        const target = path.resolve(root, filename);
        if (!target.startsWith(`${root}${path.sep}`)) return sendJson(res, 400, { error: 'Invalid replay path' });
        if (!fs.existsSync(target)) return sendJson(res, 404, { error: 'Replay file not found' });
        const ext = path.extname(target).toLowerCase();
        streamFileWithRange(req, res, target, MIME_TYPES[ext] || 'application/octet-stream');
        return;
      }

      // ----- AGENTS & SSE -----
      if (req.method === 'GET' && pathname === '/api/agents/jobs') {
        const gameId = reqUrl.searchParams.get('gameId') || null;
        return sendJson(res, 200, { jobs: jobManager.listJobs({ gameId }) });
      }

      const jobGetMatch = pathname.match(/^\/api\/agents\/jobs\/([^/]+)$/);
      if (req.method === 'GET' && jobGetMatch) {
        const job = jobManager.getJob(jobGetMatch[1]);
        if (!job) return sendJson(res, 404, { error: 'Job not found' });
        return sendJson(res, 200, { job });
      }

      const jobCancelMatch = pathname.match(/^\/api\/agents\/jobs\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && jobCancelMatch) {
        return sendJson(res, 200, jobManager.cancelJob(jobCancelMatch[1]));
      }

      const statusMatch = pathname.match(/^\/api\/agents\/status\/([^/]+)$/);
      if (req.method === 'GET' && statusMatch) {
        const gameIdParam = statusMatch[1];
        const found = getGameOrFail(gameIdParam);
        if (!found) {
          return sendJson(res, 200, jobManager.getActiveStatusForGame(gameIdParam));
        }
        const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
        const nowMs = Date.now();
        const cached = agentStatusCache.get(found.game.id);
        if (!fetchAgentStatus && !forceRefresh && cached && nowMs - cached.at < 3000) {
          return sendJson(res, 200, cached.payload);
        }
        const config = loadGameConfig(found.paths.automationDir);
        const activeJob = jobManager.getActiveJobForGame(found.game.id);
        const payload = await (fetchAgentStatus
          ? fetchAgentStatus({
              game: found.game,
              paths: found.paths,
              config,
              activeJob,
              nowMs,
              forceRefresh,
            })
          : probeGameAgentStatus({
              game: found.game,
              paths: found.paths,
              config,
              activeJob,
              nowMs,
            }));
        if (!fetchAgentStatus) {
          agentStatusCache.set(found.game.id, { at: nowMs, payload });
        }
        return sendJson(res, 200, payload);
      }

      if (req.method === 'POST' && pathname === '/api/agents/run') {
        const body = await readRequestBody(req);
        const found = getGameOrFail(body.gameId);
        if (!found) return sendJson(res, 404, { error: 'Game not found' });
        const config = loadGameConfig(found.paths.automationDir);
        if (body.prompt) {
          const ws = loadWorkspace(home);
          const secrets = loadSecrets(home);
          const cliId = String(body.cliId || ws.agent.defaultCli || 'claude');
          const job = jobManager.spawnSubagent({
            game: found.game,
            cliId,
            model: body.model || ws.agent.models?.[cliId] || '',
            customCommand: ws.agent.customCommand,
            yoloMode: ws.agent.yoloMode !== false,
            kind: 'custom',
            title: String(body.title || `Custom Subagent · ${found.game.name}`),
            prompt: String(body.prompt),
            cwd: found.game.repoPath,
            secrets,
            env: { COINBOX_HOME: home },
          });
          return sendJson(res, 202, { ok: true, job });
        }
        const job = spawnIterationForGame(found.game, config, {
          dryRun: Boolean(body.dryRun),
          cliId: body.cliId || '',
          model: body.model || '',
          minEffortMinutes: body.minEffortMinutes,
        });
        return sendJson(res, 202, { ok: true, job });
      }

      if (req.method === 'GET' && pathname === '/api/agents/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        const heartbeat = setInterval(() => {
          try {
            res.write(': keepalive\n\n');
          } catch {
            clearInterval(heartbeat);
            sseClients.delete(res);
          }
        }, 25_000);
        if (typeof heartbeat.unref === 'function') heartbeat.unref();
        req.on('close', () => {
          clearInterval(heartbeat);
          sseClients.delete(res);
        });
        return;
      }

      // ----- STATIC SPA -----
      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        const resolvedUi = path.resolve(uiDir);
        const targetRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        let filePath = path.resolve(resolvedUi, targetRel);
        if (!filePath.startsWith(`${resolvedUi}${path.sep}`)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          filePath = path.join(resolvedUi, 'index.html');
        }
        if (!fs.existsSync(filePath)) {
          res.writeHead(404);
          res.end('Coinbox UI not built. Run npm run build.');
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, err?.status || 400, { error: err?.message || 'Request failed' });
    }
  });

  server.on('close', () => {
    scheduler.stop();
    jobManager.dispose?.();
    githubAuth.cancelLogin?.();
    void platformAuth.cancelAll?.();
    for (const c of sseClients) {
      try {
        c.end();
      } catch {}
    }
    sseClients.clear();
  });

  return server;
}
