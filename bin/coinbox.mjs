#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildIterationPrompt } from '../packages/agents/prompts.mjs';
import { AgentJobManager } from '../packages/agents/spawner.mjs';
import { recomputeTargetsFromHistory } from '../packages/core/adaptive-targets.mjs';
import { buildRelease } from '../packages/core/build-release.mjs';
import { captureScreenshot } from '../packages/core/capture-screenshot.mjs';
import { configureGameCloudflareTrigger } from '../packages/cloudflare/provisioner.mjs';
import {
  getCiWorkflowStatus,
  installCiWorkflow,
  parseGithubOwnerRepo,
  removeCiWorkflow,
} from '../packages/core/ci-workflow.mjs';
import {
  getDaemonStatus,
  installDaemon,
  startDaemon,
  stopDaemon,
  uninstallDaemon,
} from '../packages/core/daemon.mjs';
import { loadGameConfig, saveGameConfig } from '../packages/core/game-config.mjs';
import { getGitStatus } from '../packages/core/git-ops.mjs';
import { initAndPublishGameRepo, resolveActiveGithubToken } from '../packages/core/github-auth.mjs';
import { loadHistoryIndex, readSessionReport, recordSession } from '../packages/core/history.mjs';
import {
  addAlert,
  addDirective,
  addOutcome,
  loadInbox,
  resolveDirective,
  setAlertAck,
} from '../packages/core/inbox.mjs';
import { buildContextReport } from '../packages/core/prepare-context.mjs';
import { evaluateTrafficGate } from '../packages/core/traffic-gate.mjs';
import {
  getCoinboxHome,
  getGameById,
  loadSecrets,
  loadWorkspace,
  registerGame,
  resolveGamePaths,
  saveWorkspace,
  slugify,
} from '../packages/core/workspace.mjs';
import {
  BUILTIN_PLATFORMS,
  discoverGamePlatforms,
  renderPlatformPlaybook,
  resolvePlatformCapabilities,
} from '../packages/platforms/catalog.mjs';
import { runPlatformWatch } from '../packages/platforms/watcher-runner.mjs';
import { reconstructReplayVideo } from '../packages/replays/reconstructor.mjs';
import { createCoinboxServer } from '../packages/server/index.mjs';
import { createTelemetryServers } from '../packages/telemetry/local-server.mjs';
import { callTelemetryTool, runStdioBridge, testStdioMcpBridge } from '../packages/telemetry/mcp-bridge.mjs';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const k = t.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = 'true';
      }
    } else {
      positional.push(t);
    }
  }
  return { positional, flags };
}

function requireGame(gameFlag) {
  const game = getGameById(gameFlag || undefined);
  if (!game) {
    throw new Error(gameFlag ? `Game not found: ${gameFlag}` : 'No games registered yet. Run `coinbox init <path>`.');
  }
  return { game, paths: resolveGamePaths(game) };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0] || 'serve';

  if (cmd === 'serve') {
    const port = Number(flags.port || process.env.PORT || 4310);
    const server = createCoinboxServer({ coinboxHome: getCoinboxHome(), enableScheduler: true });
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      const fallback = setTimeout(() => process.exit(0), 1000);
      fallback.unref?.();
      server.closeAllConnections?.();
      server.close(() => {
        clearTimeout(fallback);
        process.exit(0);
      });
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const url = `http://127.0.0.1:${addr.port}`;
      process.stdout.write(`Coinbox running at ${url}\n`);
      if (flags['no-open'] !== 'true') {
        execFile('xdg-open', [url], () => {});
      }
    });
    return;
  }

  if (cmd === 'init') {
    const repoPath = positional[1] || process.cwd();
    const res = registerGame({ repoPath, name: flags.name, slug: flags.slug });
    process.stdout.write(`${JSON.stringify({ ok: true, ...res }, null, 2)}\n`);
    return;
  }

  if (cmd === 'context') {
    const { paths } = requireGame(flags.game);
    process.stdout.write(buildContextReport(paths.automationDir));
    return;
  }

  if (cmd === 'gate') {
    const { game, paths } = requireGame(flags.game);
    const res = await evaluateTrafficGate({
      automationDir: paths.automationDir,
      gameId: game.id,
      force: flags.force === 'true',
      ignoreBypass: flags['ignore-bypass'] === 'true',
      telemetryCall: (tool, args) => callTelemetryTool(tool, args),
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exit(res.allow ? 0 : 10);
  }

  if (cmd === 'inbox') {
    const sub = positional[1] || 'list';
    const { paths } = requireGame(flags.game);
    if (sub === 'list') {
      process.stdout.write(`${JSON.stringify(loadInbox(paths.automationDir), null, 2)}\n`);
    } else if (sub === 'add') {
      process.stdout.write(`${JSON.stringify({ ok: true, alert: addAlert(flags, paths.automationDir) }, null, 2)}\n`);
    } else if (sub === 'ack') {
      process.stdout.write(`${JSON.stringify({ ok: true, alert: setAlertAck(positional[2], true, paths.automationDir) }, null, 2)}\n`);
    } else if (sub === 'directive') {
      process.stdout.write(`${JSON.stringify({ ok: true, directive: addDirective(flags, paths.automationDir) }, null, 2)}\n`);
    } else if (sub === 'resolve-directive') {
      process.stdout.write(`${JSON.stringify({ ok: true, directive: resolveDirective(positional[2], flags.resolution || '', paths.automationDir) }, null, 2)}\n`);
    } else if (sub === 'add-outcome') {
      process.stdout.write(`${JSON.stringify({ ok: true, ...addOutcome(positional[2], flags, paths.automationDir) }, null, 2)}\n`);
    } else {
      throw new Error(`Unknown inbox command: ${sub}`);
    }
    return;
  }

  if (cmd === 'record-session') {
    const { paths } = requireGame(flags.game);
    const entry = recordSession(flags, paths.automationDir);
    process.stdout.write(`${JSON.stringify({ ok: true, entry }, null, 2)}\n`);
    return;
  }

  if (cmd === 'release') {
    const { paths } = requireGame(flags.game);
    const res = buildRelease({
      repoRoot: paths.repoRoot,
      automationDir: paths.automationDir,
      bumpPatchVersion: flags['bump-patch'] === 'true',
      explicitVersion: flags.version || null,
      skipE2e: flags['skip-e2e'] === 'true',
      noZip: flags['no-zip'] === 'true',
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'screenshot') {
    const { paths } = requireGame(flags.game);
    const cfg = loadGameConfig(paths.automationDir);
    const scene = (cfg.screenshots?.scenes || []).find((s) => s.id === flags.scene);
    const res = await captureScreenshot({
      repoRoot: paths.repoRoot,
      outPath: flags.out || path.join(paths.mediaDir, `shot-${Date.now()}.png`),
      previewCommand: cfg.commands?.preview || 'npm run preview',
      viewport: flags.viewport || scene?.viewport || '1280x720',
      mobile: flags.mobile === 'true' || Boolean(scene?.mobile),
      query: flags.query || '',
      readySelector: cfg.screenshots?.readySelector || 'canvas, #app, #root, body',
      steps: scene?.steps || [],
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'replay') {
    const { game, paths } = requireGame(flags.game);
    const cfg = loadGameConfig(paths.automationDir);
    const traceRes = await callTelemetryTool('get_replay_trace', {
      gameId: game.id,
      sessionRef: flags['session-ref'] || '',
      userRef: flags['user-ref'] || '',
    });
    if (!traceRes.ok || !traceRes.data?.ok) {
      throw new Error(traceRes.data?.message || traceRes.error || 'Replay not found');
    }
    const res = await reconstructReplayVideo({
      trace: traceRes.data,
      buildDir: path.resolve(paths.repoRoot, cfg.replays?.buildDir || cfg.commands?.buildDir || 'dist'),
      outDir: paths.replaysDir,
      readySelector: cfg.replays?.readySelector || 'canvas, #app, #root, body',
      speed: Number(flags.speed || 1),
      maxIdleMs: Number(flags['max-idle-ms'] || 0),
      mp4: flags.mp4 === 'true',
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'mcp') {
    if (positional[1] === 'test' || flags.test === 'true') {
      const coinboxRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
      const result = await testStdioMcpBridge({ coinboxRoot, coinboxHome: getCoinboxHome() });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exit(result.ok ? 0 : 1);
    }
    await runStdioBridge(getCoinboxHome());
    return;
  }

  if (cmd === 'telemetry-server') {
    const srv = createTelemetryServers();
    const info = await srv.listen();
    process.stdout.write(`[coinbox-telemetry] ingest=http://${info.host}:${info.ingestPort}/api/v1/ingest mcp=http://${info.host}:${info.mcpPort}/mcp\n`);
    return;
  }

  if (cmd === 'cloudflare') {
    const sub = positional[1] || 'save';
    if (sub === 'trigger') {
      const { game } = requireGame(flags.game);
      const home = getCoinboxHome();
      const ws = loadWorkspace(home);
      const secrets = loadSecrets(home);
      const paths = resolveGamePaths(game);
      const git = getGitStatus(paths.repoRoot, paths.automationDirName);
      const repoInfo = parseGithubOwnerRepo(git?.remote || '');
      const enabled = flags.disable === 'true' ? false : true;
      const githubToken = secrets.githubToken || resolveActiveGithubToken() || '';
      const out = await configureGameCloudflareTrigger({
        game,
        ws,
        secrets,
        coinboxHome: home,
        enabled,
        cron: flags.cron || '0 */6 * * *',
        minPlays: Number(flags['min-plays'] || 10),
        maxDays: Number(flags['max-days'] || 5),
        cooldownHours: Number(flags['cooldown-hours'] || 12),
        githubRepo: flags.repo || repoInfo?.slug || game.cloudflare?.trigger?.githubRepo || '',
        githubToken,
      });
      const target = ws.games.find((g) => g.id === game.id);
      if (target) {
        target.cloudflare = { ...(target.cloudflare || {}), trigger: out.trigger };
        saveWorkspace(ws, home);
      }
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return;
    }
    if (sub !== 'save') {
      throw new Error(`Unknown cloudflare command: ${sub}. Use: save | trigger`);
    }
    const workerUrl = String(flags['worker-url'] || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(workerUrl)) {
      throw new Error('Missing valid --worker-url <https://...>');
    }
    const home = getCoinboxHome();
    const ws = loadWorkspace(home);
    const subMatch = workerUrl.match(/^https?:\/\/[^.]+\.([^.]+)\.workers\.dev$/i);
    const subdomain = subMatch ? subMatch[1] : (ws.cloudflare.subdomain || '');
    const accountId = flags['account-id'] || ws.cloudflare.accountId || '';
    const accountName = flags['account-name'] || ws.cloudflare.accountName || '';
    const cfObj = {
      mode: 'cloudflare',
      accountId,
      accountName,
      subdomain,
      workerName: flags['worker-name'] || ws.cloudflare.workerName || 'game-diagnostics',
      serviceName: flags['service-name'] || ws.cloudflare.serviceName || 'game-diagnostics-server',
      d1DatabaseName: flags['d1-name'] || ws.cloudflare.d1DatabaseName || 'game-diagnostics-db',
      d1DatabaseId: flags['d1-id'] || ws.cloudflare.d1DatabaseId || '',
      workerUrl,
      ingestUrl: `${workerUrl}/api/v1/ingest`,
      mcpUrl: `${workerUrl}/mcp`,
      lastDeployedAt: new Date().toISOString(),
    };

    if (flags.game) {
      const targetGame = ws.games.find((g) => g.id === flags.game || g.slug === flags.game);
      if (!targetGame) {
        throw new Error(`Game not found: ${flags.game}`);
      }
      targetGame.cloudflare = {
        ...(targetGame.cloudflare || {}),
        ...cfObj,
      };
      ws.cloudflare = {
        ...ws.cloudflare,
        mode: 'cloudflare',
        ...(accountId ? { accountId } : {}),
        ...(accountName ? { accountName } : {}),
        ...(subdomain ? { subdomain } : {}),
      };
      saveWorkspace(ws, home);
      process.stdout.write(`${JSON.stringify({ ok: true, gameId: targetGame.id, cloudflare: targetGame.cloudflare }, null, 2)}\n`);
      return;
    }

    ws.cloudflare = {
      ...ws.cloudflare,
      ...cfObj,
    };
    saveWorkspace(ws, home);
    process.stdout.write(`${JSON.stringify({ ok: true, cloudflare: ws.cloudflare }, null, 2)}\n`);
    return;
  }

  if (cmd === 'watch') {
    const { game, paths } = requireGame(flags.game);
    const config = loadGameConfig(paths.automationDir);
    const home = getCoinboxHome();
    const force = flags.force === 'true';
    if (flags.platform) {
      const res = await runPlatformWatch({
        game,
        config,
        platformId: flags.platform,
        automationDir: paths.automationDir,
        coinboxHome: home,
        force,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      process.exit(res.exitCode ?? (res.ok ? 0 : 1));
    }
    const list = discoverGamePlatforms(paths.automationDir, config, home);
    const results = {};
    for (const p of list) {
      if (!p.enabled) continue;
      const caps = resolvePlatformCapabilities(p.id, p.config);
      if (!caps.approvalWatch && !caps.rejectionWatch) {
        results[p.id] = { ok: true, skipped: true, action: 'no_approval_gate' };
        continue;
      }
      results[p.id] = await runPlatformWatch({
        game,
        config,
        platformId: p.id,
        automationDir: paths.automationDir,
        coinboxHome: home,
        force,
      });
    }
    process.stdout.write(`${JSON.stringify({ ok: true, results }, null, 2)}\n`);
    return;
  }

  if (cmd === 'git') {
    const sub = positional[1] || 'publish';
    if (sub !== 'publish') {
      throw new Error(`Unknown git command: ${sub}. Use publish`);
    }
    const { game, paths } = requireGame(flags.game);
    const res = await initAndPublishGameRepo({
      repoRoot: paths.repoRoot,
      gameName: game.name,
      gameSlug: game.slug,
      automationDirName: paths.automationDirName,
      createGithubRepo: flags['local-only'] !== 'true',
      privateRepo: flags.public !== 'true',
      repoName: flags.name || '',
      coinboxHome: getCoinboxHome(),
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'portals') {
    const sub = positional[1] || 'list';
    const { game, paths } = requireGame(flags.game);
    const home = getCoinboxHome();
    const config = loadGameConfig(paths.automationDir);

    if (sub === 'list') {
      const platforms = discoverGamePlatforms(paths.automationDir, config, home);
      process.stdout.write(`${JSON.stringify({ ok: true, gameId: game.id, platforms }, null, 2)}\n`);
      return;
    }

    if (sub === 'add') {
      const rawId = positional[2] || flags.id || flags.platform;
      if (!rawId) {
        throw new Error('Usage: coinbox portals add <platformId> [--game <id>]');
      }
      const platformId = slugify(rawId);
      const builtin = BUILTIN_PLATFORMS.find((p) => p.id === platformId);
      if (!Array.isArray(config.platforms)) config.platforms = [];
      const idx = config.platforms.findIndex((p) => p.id === platformId);
      const base =
        idx >= 0
          ? config.platforms[idx]
          : builtin
          ? { ...builtin.defaultConfig }
          : {
              id: platformId,
              name: flags.name || rawId,
              enabled: true,
              buildCommand: 'npm run build',
              buildDir: `dist-${platformId}`,
              archivePath: `dist-${platformId}.zip`,
              reviewType: 'MANUAL',
              queueEnabled: true,
              keepOnlyNewestInQueue: true,
              watchEnabled: true,
              playbook: `${paths.automationDirName}/platforms/${platformId}.md`,
            };

      const overrides = {};
      if (flags['app-id']) overrides.applicationId = flags['app-id'];
      if (flags['game-id']) overrides.gameId = flags['game-id'];
      if (flags.url) overrides.publicUrl = flags.url;
      if (flags['build-command']) overrides.buildCommand = flags['build-command'];
      if (flags['archive-path']) overrides.archivePath = flags['archive-path'];

      const updated = { ...base, ...overrides, id: platformId, enabled: true };
      if (idx >= 0) config.platforms[idx] = updated;
      else config.platforms.push(updated);
      saveGameConfig(config, paths.automationDir);

      const playbook = renderPlatformPlaybook(platformId, game.name, updated);
      let playbookPath = null;
      if (playbook) {
        fs.mkdirSync(paths.platformsDir, { recursive: true });
        playbookPath = path.join(paths.platformsDir, `${platformId}.md`);
        fs.writeFileSync(playbookPath, playbook, 'utf8');
      }

      process.stdout.write(
        `${JSON.stringify({ ok: true, gameId: game.id, platform: updated, playbookPath }, null, 2)}\n`
      );
      return;
    }

    throw new Error(`Unknown portals command: ${sub}. Use: list | add <platformId>`);
  }

  if (cmd === 'run') {
    const { game, paths } = requireGame(flags.game);
    const home = getCoinboxHome();
    const ws = loadWorkspace(home);
    const secrets = loadSecrets(home);
    const config = loadGameConfig(paths.automationDir);
    const dryRun = flags['dry-run'] === 'true';
    const cliId = flags.cli || ws.agent?.defaultCli || 'claude';
    const model = flags.model || ws.agent?.models?.[cliId] || '';
    const rawMinEff =
      flags['min-effort-minutes'] !== undefined
        ? Number(flags['min-effort-minutes'])
        : Number(config.runner?.minEffortMinutes ?? config.guardrails?.minEffortMinutes ?? 15);
    const minEff = dryRun ? 0 : (Number.isFinite(rawMinEff) ? Math.max(0, Math.round(rawMinEff)) : 15);
    const coinboxRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

    const prompt = buildIterationPrompt({
      game,
      config,
      coinboxBin: `node ${path.join(coinboxRoot, 'bin', 'coinbox.mjs')}`,
      minEffortMinutes: minEff,
      dryRun,
    });
    const mcpUrl = game.cloudflare?.mcpUrl || ws.cloudflare?.mcpUrl || '';
    const manager = new AgentJobManager({ storePath: path.join(home, 'agent-jobs.json') });

    await new Promise((resolve) => {
      let startedJobId = null;
      manager.on('job:log', ({ jobId, entry }) => {
        if (startedJobId && jobId !== startedJobId) return;
        const stream = entry.stream === 'stderr' ? process.stderr : process.stdout;
        stream.write(`${entry.line}\n`);
      });
      manager.on('job:update', (job) => {
        if (startedJobId && job.id !== startedJobId) return;
        if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
          process.exitCode = job.status === 'succeeded' ? 0 : job.exitCode || 1;
          resolve();
        }
      });

      const job = manager.spawnSubagent({
        game,
        cliId,
        model,
        customCommand: ws.agent?.customCommand || '',
        yoloMode: ws.agent?.yoloMode !== false,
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
        effortGateOpts: dryRun
          ? null
          : {
              enabled: true,
              minEffortMinutes: minEff,
              maxEffortRounds: config.runner?.maxEffortRounds ?? 6,
            },
      });
      startedJobId = job.id;
    });
    return;
  }

  if (cmd === 'report') {
    const { game, paths } = requireGame(flags.game);
    const historyIndex = loadHistoryIndex(paths.automationDir);
    const runs = historyIndex.runs || [];
    const targetRun = flags.run
      ? runs.find((r) => r.runId === flags.run)
      : runs[runs.length - 1] || null;
    if (!targetRun) {
      throw new Error(flags.run ? `Run not found: ${flags.run}` : 'No recorded runs found yet.');
    }
    const inbox = loadInbox(paths.automationDir);
    const alert =
      (inbox.alerts || []).find((a) => a.runId === targetRun.runId) ||
      (inbox.alerts || []).find((a) => targetRun.version && a.version === targetRun.version) ||
      null;
    const sessionMarkdown = targetRun.sessionFile
      ? readSessionReport(paths.automationDir, targetRun.sessionFile)
      : null;

    if ((flags.format || 'md').toLowerCase() === 'json') {
      process.stdout.write(
        `${JSON.stringify({ ok: true, gameId: game.id, run: targetRun, alert, sessionMarkdown }, null, 2)}\n`
      );
      return;
    }

    const m = targetRun.metrics || {};
    const lines = [
      `# ${game.name} — Patch Notes (${targetRun.runId}${targetRun.version ? ` · v${targetRun.version}` : ''})`,
      '',
      `- **Date**: ${targetRun.date || 'unknown'}`,
      `- **Type**: ${targetRun.classification || 'minor'}`,
      `- **Published**: ${targetRun.published ? 'yes' : 'no'}`,
      targetRun.commit ? `- **Commit**: \`${targetRun.commit}\`` : '',
      '',
      '## Metrics',
      `- Ads / Play: ${m.adShowsPerPlay ?? 'n/a'}`,
      `- Avg Playtime: ${m.avgPlaytimeMinutes ?? 'n/a'} min`,
      `- Bounce Rate: ${m.bounceRatePercent ?? 'n/a'}%`,
      `- Retention: ${m.retentionPercent ?? 'n/a'}%`,
      '',
      targetRun.summary ? `## Summary\n${targetRun.summary}\n` : '',
      alert?.outcomes?.length
        ? `## Measured Outcomes\n${alert.outcomes.map((o) => `- **${o.verdict.toUpperCase()}**: ${o.headline}`).join('\n')}\n`
        : '',
      targetRun.commit ? `## Revert\n\`\`\`bash\ncoinbox revert ${targetRun.commit} --game ${game.id}\n\`\`\`\n` : '',
    ].filter((l) => l !== '');
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  if (cmd === 'revert') {
    const ref = positional[1] || flags.ref;
    if (!ref) {
      throw new Error('Usage: coinbox revert <alertId|commit> [--game <id>] [--apply]');
    }
    const { game, paths } = requireGame(flags.game);
    const inbox = loadInbox(paths.automationDir);
    const alert = (inbox.alerts || []).find((a) => a.id === ref || a.runId === ref) || null;
    const commit = alert?.commit || ref;
    const label = alert?.version ? `v${alert.version} (${commit})` : commit;

    if (flags.apply === 'true') {
      const dirty = String(
        execFileSync('git', ['status', '--porcelain'], { cwd: paths.repoRoot, encoding: 'utf8' }) || ''
      ).trim();
      if (dirty) {
        throw new Error('Working tree has uncommitted changes — commit or stash before running revert --apply.');
      }
      const out = String(
        execFileSync('git', ['revert', '--no-edit', commit], { cwd: paths.repoRoot, encoding: 'utf8' }) || ''
      ).trim();
      process.stdout.write(`${JSON.stringify({ ok: true, applied: true, gameId: game.id, commit, output: out }, null, 2)}\n`);
      return;
    }

    const directive = addDirective(
      {
        text: `Revert change ${label} (verify tests & build, bump patch version, and republish).`,
        relatedAlertId: alert?.id || null,
      },
      paths.automationDir
    );
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          applied: false,
          gameId: game.id,
          commit,
          revertCommand: `git revert --no-edit ${commit}`,
          directive,
        },
        null,
        2
      )}\n`
    );
    return;
  }

  if (cmd === 'targets') {
    const { game, paths } = requireGame(flags.game);
    const config = loadGameConfig(paths.automationDir);
    if (flags.set) {
      const eqIdx = String(flags.set).indexOf('=');
      if (eqIdx <= 0) {
        throw new Error('Usage: coinbox targets --set <metricKey=value> [--baseline]');
      }
      const key = String(flags.set).slice(0, eqIdx).trim();
      const rawVal = String(flags.set).slice(eqIdx + 1).trim();
      const numVal = Number(rawVal);
      if (!Number.isFinite(numVal)) {
        throw new Error(`Target value must be a finite number (got "${rawVal}").`);
      }
      if (!config.targets) config.targets = {};
      if (!config.targets[key]) {
        throw new Error(`Unknown target metric: ${key}. Available: ${Object.keys(config.targets).join(', ')}`);
      }
      config.targets[key].value = numVal;
      if (flags.baseline === 'true') {
        config.targets[key].baselineValue = numVal;
      }
      saveGameConfig(config, paths.automationDir);
      process.stdout.write(
        `${JSON.stringify({ ok: true, gameId: game.id, metric: key, target: config.targets[key] }, null, 2)}\n`
      );
      return;
    }
    const historyIndex = loadHistoryIndex(paths.automationDir);
    const progression = recomputeTargetsFromHistory(config, historyIndex.runs || []);
    process.stdout.write(
      `${JSON.stringify({ ok: true, gameId: game.id, targets: progression.updatedTargets, events: progression.events }, null, 2)}\n`
    );
    return;
  }

  if (cmd === 'daemon') {
    const sub = positional[1] || 'status';
    const coinboxRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const opts = {
      coinboxHome: getCoinboxHome(),
      coinboxRoot,
      port: Number(flags.port || process.env.PORT || 4310),
    };
    let result;
    if (sub === 'status') result = getDaemonStatus(opts);
    else if (sub === 'install') result = installDaemon(opts);
    else if (sub === 'uninstall') result = uninstallDaemon(opts);
    else if (sub === 'start') result = startDaemon(opts);
    else if (sub === 'stop') result = stopDaemon(opts);
    else throw new Error(`Unknown daemon command: ${sub}. Use: status | install | uninstall | start | stop`);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (cmd === 'ci') {
    const sub = positional[1] || 'status';
    const { game, paths } = requireGame(flags.game);
    const home = getCoinboxHome();
    const ws = loadWorkspace(home);
    const secrets = loadSecrets(home);
    const config = loadGameConfig(paths.automationDir);
    const git = getGitStatus(paths.repoRoot, paths.automationDirName);
    if (sub === 'status') {
      process.stdout.write(
        `${JSON.stringify(getCiWorkflowStatus({ game, paths, config, ws, secrets, git, coinboxHome: home }), null, 2)}\n`
      );
      return;
    }
    if (sub === 'init' || sub === 'install') {
      const res = installCiWorkflow({
        game,
        paths,
        config,
        ws,
        secrets,
        git,
        coinboxHome: home,
        cliId: flags.cli || '',
        model: flags.model || '',
        enableCloudflareDispatch: flags['no-cloudflare-dispatch'] !== 'true',
        syncSecrets: flags['no-secrets'] !== 'true',
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }
    if (sub === 'remove' || sub === 'uninstall') {
      process.stdout.write(`${JSON.stringify(removeCiWorkflow({ repoRoot: paths.repoRoot }), null, 2)}\n`);
      return;
    }
    throw new Error(`Unknown ci command: ${sub}. Use: status | init | remove`);
  }

  throw new Error(
    `Unknown command: ${cmd}. Use serve | init | portals | run | report | revert | targets | daemon | ci | context | gate | inbox | record-session | release | screenshot | replay | mcp | telemetry-server | cloudflare | watch | git`
  );
}

main().catch((err) => {
  process.stderr.write(`Error: ${err?.message || err}\n`);
  process.exit(1);
});
