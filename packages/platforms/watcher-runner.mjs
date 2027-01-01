import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolvePlatformCapabilities } from './catalog.mjs';
import { runGameDistributionWatchCycle } from './gamedistribution-watch.mjs';
import { runGamePixWatchCycle } from './gamepix-watch.mjs';
import { runPlaygamaWatchCycle } from './playgama-watch.mjs';
import {
  evaluateRejectionAutoFix,
  loadWatchState,
  markWatchAutoFixState,
  recordPlatformRejection,
  saveWatchState,
} from './watch-state.mjs';

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 60_000, maxBuffer: 2 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err || null,
      });
    });
  });
}

async function runCustomPlatformWatch({
  platformId,
  platformName,
  platformCfg,
  automationDir,
  gameId = '',
  nowMs = Date.now(),
}) {
  const nowIso = new Date(nowMs).toISOString();
  const state = loadWatchState(automationDir, platformId);
  const scriptRel = platformCfg.watchScript || platformCfg.publishScript || '';
  if (!scriptRel) {
    state.status = 'idle';
    state.headline = 'No watch script configured';
    state.detail = 'Add watchScript or publishScript in platform config to enable automated checks.';
    state.checkedAt = nowIso;
    saveWatchState(automationDir, platformId, state);
    return {
      ok: true,
      action: 'unconfigured',
      inboxChanged: false,
      shouldTriggerAutoFix: false,
      watchState: state,
      exitCode: 2,
    };
  }

  const repoRoot = path.resolve(automationDir, '..');
  const scriptPath = path.isAbsolute(scriptRel) ? scriptRel : path.resolve(repoRoot, scriptRel);
  if (!fs.existsSync(scriptPath)) {
    state.status = 'error';
    state.headline = 'Watch script not found';
    state.detail = scriptPath;
    state.checkedAt = nowIso;
    saveWatchState(automationDir, platformId, state);
    return {
      ok: false,
      action: 'script_missing',
      reason: `Watch script not found: ${scriptPath}`,
      inboxChanged: false,
      shouldTriggerAutoFix: false,
      watchState: state,
      exitCode: 1,
    };
  }

  const res = await execFileAsync(process.execPath, [scriptPath, 'watch', '--automation-dir', automationDir], {
    cwd: repoRoot,
  });
  let parsed = null;
  const lastLine = res.stdout.trim().split('\n').filter(Boolean).pop() || '';
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    parsed = null;
  }

  state.checkedAt = nowIso;
  if (res.code === 2) {
    state.status = 'unconfigured';
    state.headline = `${platformName} not authenticated`;
    state.detail = parsed?.reason || parsed?.message || 'Sign in first.';
    saveWatchState(automationDir, platformId, state);
    return { ok: true, action: 'unconfigured', inboxChanged: false, shouldTriggerAutoFix: false, watchState: state, exitCode: 2 };
  }
  if (res.code === 3) {
    state.status = 'auth_required';
    state.headline = `${platformName} auth expired`;
    state.detail = parsed?.reason || parsed?.message || 'Re-authenticate required.';
    saveWatchState(automationDir, platformId, state);
    return { ok: false, action: 'auth_required', inboxChanged: false, shouldTriggerAutoFix: false, watchState: state, exitCode: 3 };
  }
  if (res.code === 4) {
    state.status = 'captcha_blocked';
    state.headline = `${platformName} blocked by CAPTCHA`;
    state.detail = parsed?.reason || parsed?.message || 'Manual login required.';
    saveWatchState(automationDir, platformId, state);
    return { ok: false, action: 'captcha_blocked', inboxChanged: false, shouldTriggerAutoFix: false, watchState: state, exitCode: 4 };
  }
  if (res.code === 5 || parsed?.status === 'rejected' || parsed?.action === 'rejected') {
    const summary = parsed?.summary || parsed?.reason || res.stderr.trim() || 'Rejection reported by custom watcher script.';
    const rejKey = parsed?.rejectionKey || `${platformId}-rej-${nowIso.slice(0, 10)}`;
    const rec = recordPlatformRejection({
      automationDir,
      platformId,
      platformName,
      gameId,
      rejection: {
        rejectionKey: rejKey,
        phase: parsed?.phase || 'in_review',
        code: parsed?.code || 'CUSTOM_REJECTED',
        summary,
        fixable: parsed?.fixable !== false,
      },
      state,
      nowMs,
    });
    state.status = 'rejected';
    state.headline = `Rejected on ${platformName}`;
    state.detail = summary;
    const autoFix =
      platformCfg.autoFixRejections !== false
        ? evaluateRejectionAutoFix(state.activeRejection, {
            maxAttempts: Math.max(1, Number(platformCfg.maxRejectionAutoFixAttempts ?? 2)),
            cooldownMs: Math.max(0, Number(platformCfg.rejectionAutoFixCooldownMinutes ?? 60)) * 60 * 1000,
            nowMs,
            isDuplicate: rec.duplicate,
          })
        : { trigger: false, reason: 'disabled_in_config' };
    saveWatchState(automationDir, platformId, state);
    return {
      ok: false,
      action: rec.duplicate ? 'rejection_already_reported' : 'rejection_detected',
      rejection: state.activeRejection,
      shouldTriggerAutoFix: Boolean(autoFix.trigger),
      autoFixReason: autoFix.reason,
      inboxChanged: rec.recorded,
      watchState: state,
      exitCode: 5,
    };
  }
  if (res.code !== 0) {
    state.status = 'error';
    state.headline = `${platformName} check failed`;
    state.detail = parsed?.error || res.stderr.trim() || `Exit code ${res.code}`;
    saveWatchState(automationDir, platformId, state);
    return { ok: false, action: 'error', reason: state.detail, inboxChanged: false, shouldTriggerAutoFix: false, watchState: state, exitCode: res.code };
  }

  const nextStatus = parsed?.status || parsed?.action || 'idle';
  state.status = ['approved', 'waiting_review', 'in_progress', 'idle'].includes(nextStatus) ? nextStatus : 'idle';
  state.headline = parsed?.headline || parsed?.reason || `${platformName}: ${state.status}`;
  state.detail = parsed?.detail || '';
  saveWatchState(automationDir, platformId, state);
  return {
    ok: true,
    action: state.status,
    inboxChanged: Boolean(parsed?.inboxChanged),
    shouldTriggerAutoFix: false,
    watchState: state,
    exitCode: 0,
  };
}

export async function runPlatformWatch({
  game,
  config = {},
  platformId,
  automationDir,
  coinboxHome = null,
  force = false,
  nowMs = Date.now(),
  onTriggerAutoFix = null,
  deps = {},
} = {}) {
  const platformCfg = (config?.platforms || []).find((p) => p.id === platformId) || { id: platformId };
  const platformName = platformCfg.name || platformId;
  const capabilities = resolvePlatformCapabilities(platformId, platformCfg);

  if (!capabilities.approvalWatch && !capabilities.rejectionWatch) {
    return {
      ok: true,
      skipped: true,
      action: 'no_approval_gate',
      platformId,
      capabilities,
      reason: capabilities.note || 'Platform has no approval or rejection gate.',
      inboxChanged: false,
      shouldTriggerAutoFix: false,
      watchState: {
        version: 1,
        platformId,
        status: 'not_applicable',
        headline: 'Direct publish · No approval gate',
        detail: capabilities.note || 'No approval or rejection gate.',
        checkedAt: new Date(nowMs).toISOString(),
        currentPhase: null,
        phases: [],
        approvedAt: null,
        activeRejection: null,
      },
      exitCode: 0,
    };
  }

  const gameName = game?.name || config?.game?.name || '';
  const gameId = game?.id || '';
  let result;

  if (platformId === 'playgama') {
    const fn = deps.runPlaygamaWatchCycle || runPlaygamaWatchCycle;
    result = await fn({
      automationDir,
      coinboxHome,
      gameName,
      gameId,
      force,
      nowMs,
      ...(deps.playgama || {}),
    });
  } else if (platformId === 'gamepix') {
    const fn = deps.runGamePixWatchCycle || runGamePixWatchCycle;
    result = await fn({
      automationDir,
      coinboxHome,
      gameName,
      gameId,
      force,
      nowMs,
      ...(deps.gamepix || {}),
    });
  } else if (platformId === 'gamedistribution') {
    const fn = deps.runGameDistributionWatchCycle || runGameDistributionWatchCycle;
    result = await fn({
      automationDir,
      coinboxHome,
      gameName,
      gameId,
      force,
      nowMs,
      ...(deps.gamedistribution || {}),
    });
  } else {
    result = await runCustomPlatformWatch({
      platformId,
      platformName,
      platformCfg,
      automationDir,
      gameId,
      nowMs,
    });
  }

  let autoFixJob = null;
  if (result?.shouldTriggerAutoFix && onTriggerAutoFix && result?.rejection?.rejectionKey) {
    markWatchAutoFixState({
      automationDir,
      platformId,
      rejectionKey: result.rejection.rejectionKey,
      status: 'triggered',
      nowMs,
    });
    try {
      autoFixJob = await onTriggerAutoFix({
        game,
        config,
        platformId,
        platformName,
        rejectionKey: result.rejection.rejectionKey,
        rejectionSummary: result.rejection.summary || '',
        phase: result.rejection.phase || null,
      });
    } catch (err) {
      markWatchAutoFixState({
        automationDir,
        platformId,
        rejectionKey: result.rejection.rejectionKey,
        status: 'failed',
        error: err?.message || String(err),
        nowMs,
      });
    }
  }

  return {
    ...result,
    platformId,
    capabilities,
    skipped: false,
    ...(autoFixJob ? { autoFixJob } : {}),
  };
}
