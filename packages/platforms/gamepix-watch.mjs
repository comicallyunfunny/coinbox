#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { addAlert } from '../core/inbox.mjs';
import {
  clearGamePixPendingQueue,
  getGamePixPaths,
  inspectGamePixPortal,
  loadGamePixQueue,
  recordGamePixRejection,
  saveGamePixQueue,
  uploadToGamePix,
} from './gamepix-publish.mjs';
import {
  evaluateRejectionAutoFix,
  loadWatchState,
  recordPlatformApprovalMilestone,
  saveWatchState,
} from './watch-state.mjs';

const IDLE_RECHECK_MS = 6 * 60 * 60 * 1000;

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function shouldCheckGamePixPortal(queue, { force = false, nowMs = Date.now() } = {}) {
  if (force) return { check: true, reason: 'forced' };
  if (queue.pending && !queue.pending.pausedReason) {
    return { check: true, reason: 'pending_build_queued' };
  }
  if (queue.lastKnownPortalState === 'review_in_progress') {
    return { check: true, reason: 'review_in_progress' };
  }
  if (queue.lastKnownPortalState === 'unknown' && queue.lastSubmitted) {
    return { check: true, reason: 'unknown_after_submission' };
  }
  if (queue.activeRejection) {
    return { check: true, reason: 'active_rejection_tracking' };
  }
  const lastCheckMs = queue.lastCheck?.at ? Date.parse(queue.lastCheck.at) : 0;
  if (!lastCheckMs || nowMs - lastCheckMs >= IDLE_RECHECK_MS) {
    return { check: true, reason: 'periodic_health_check' };
  }
  return { check: false, reason: 'idle_skipped' };
}

function buildGamePixPhases(status) {
  if (status === 'approved') {
    return [
      { id: 'submitted', label: 'Submitted', status: 'passed' },
      { id: 'in_review', label: 'In Review', status: 'passed' },
      { id: 'live', label: 'Live', status: 'passed' },
    ];
  }
  if (status === 'rejected') {
    return [
      { id: 'submitted', label: 'Submitted', status: 'passed' },
      { id: 'in_review', label: 'In Review', status: 'rejected' },
      { id: 'live', label: 'Live', status: 'pending' },
    ];
  }
  if (status === 'waiting_review') {
    return [
      { id: 'submitted', label: 'Submitted', status: 'passed' },
      { id: 'in_review', label: 'In Review', status: 'active' },
      { id: 'live', label: 'Live', status: 'pending' },
    ];
  }
  return [
    { id: 'submitted', label: 'Submitted', status: 'pending' },
    { id: 'in_review', label: 'In Review', status: 'pending' },
    { id: 'live', label: 'Live', status: 'pending' },
  ];
}

export async function runGamePixWatchCycle({
  automationDir,
  coinboxHome = null,
  gameName = '',
  gameId = '',
  force = false,
  nowMs = Date.now(),
  inspectFn = inspectGamePixPortal,
  uploadFn = uploadToGamePix,
} = {}) {
  const paths = getGamePixPaths(automationDir, coinboxHome);
  const queue = loadGamePixQueue(automationDir);
  const watchState = loadWatchState(automationDir, 'gamepix');
  const checkDecision = shouldCheckGamePixPortal(queue, { force, nowMs });

  if (!checkDecision.check) {
    return {
      ok: true,
      action: 'idle_skipped',
      reason: checkDecision.reason,
      inboxChanged: false,
      shouldTriggerAutoFix: false,
      queue,
      watchState,
      exitCode: 0,
    };
  }

  const nowIso = new Date(nowMs).toISOString();
  const prevPortalState = queue.lastKnownPortalState;
  const info = await inspectFn(paths, { screenshotName: 'gamepix-watch.png' });

  if (info.state === 'unconfigured') {
    watchState.status = 'unconfigured';
    watchState.headline = 'GamePix session not connected';
    watchState.detail = 'Click Sign In on the GamePix card to save a browser session.';
    watchState.checkedAt = nowIso;
    watchState.phases = buildGamePixPhases('idle');
    saveWatchState(automationDir, 'gamepix', watchState);
    return {
      ok: true,
      action: 'unconfigured',
      reason: info.reason,
      inboxChanged: false,
      shouldTriggerAutoFix: false,
      watchState,
      exitCode: 2,
    };
  }

  if (info.state === 'auth_required' || info.state === 'captcha_blocked') {
    queue.lastCheck = { at: nowIso, state: info.state };
    watchState.status = info.state;
    watchState.headline =
      info.state === 'captcha_blocked' ? 'Blocked by CAPTCHA — manual login required' : 'GamePix login expired — re-auth needed';
    watchState.detail = info.reason || '';
    watchState.checkedAt = nowIso;
    let inboxChanged = false;
    if (queue.lastAuthAlertState !== info.state || force) {
      addAlert(
        {
          severity: 'blocker',
          title:
            info.state === 'captcha_blocked'
              ? `GamePix Watcher Blocked by CAPTCHA${gameName ? ` — ${gameName}` : ''}`
              : `GamePix Login Expired — Watcher Paused${gameName ? ` (${gameName})` : ''}`,
          summary:
            info.state === 'captcha_blocked'
              ? 'GamePix presented a CAPTCHA/anti-bot challenge; manual sign-in required.'
              : 'Re-authenticate in Coinbox → Platforms → GamePix → Sign In.',
          why: 'The GamePix watcher cannot check review completion or drain queued builds until authentication is refreshed.',
        },
        automationDir
      );
      queue.lastAuthAlertState = info.state;
      watchState.lastAuthAlertState = info.state;
      inboxChanged = true;
    }
    saveGamePixQueue(queue, automationDir);
    saveWatchState(automationDir, 'gamepix', watchState);
    return {
      ok: false,
      action: info.state,
      reason: info.reason,
      inboxChanged,
      shouldTriggerAutoFix: false,
      watchState,
      exitCode: info.state === 'captcha_blocked' ? 4 : 3,
    };
  }

  queue.lastAuthAlertState = null;
  watchState.lastAuthAlertState = null;

  if (info.state === 'review_in_progress') {
    queue.lastKnownPortalState = 'review_in_progress';
    queue.lastCheck = { at: nowIso, state: 'review_in_progress', currentBuildId: info.currentBuildId || null };
    saveGamePixQueue(queue, automationDir);

    watchState.status = 'waiting_review';
    watchState.currentPhase = 'in_review';
    watchState.headline = info.currentBuildId
      ? `Build ${info.currentBuildId} under GamePix review`
      : 'Build under GamePix review';
    watchState.detail = queue.pending?.appVersion
      ? `Newer build v${queue.pending.appVersion} queued locally.`
      : 'Waiting for GamePix QA verdict.';
    watchState.phases = buildGamePixPhases('waiting_review');
    watchState.checkedAt = nowIso;
    saveWatchState(automationDir, 'gamepix', watchState);
    return {
      ok: true,
      action: 'waiting_review',
      currentBuildId: info.currentBuildId || null,
      pendingVersion: queue.pending?.appVersion || null,
      inboxChanged: false,
      shouldTriggerAutoFix: false,
      watchState,
      exitCode: 0,
    };
  }

  if (info.state === 'rejected' && info.rejection) {
    queue.lastCheck = { at: nowIso, state: 'rejected', rejectionKey: info.rejection.rejectionKey };
    saveGamePixQueue(queue, automationDir);
    const rec = recordGamePixRejection(info.rejection, {
      automationDir,
      gameId,
    });
    const latestQueue = loadGamePixQueue(automationDir);

    const cfg = readJsonSafe(path.join(automationDir, 'config.json'), {});
    const gpxCfg = (cfg.platforms || []).find((p) => p.id === 'gamepix') || {};
    const autoFixEnabled = gpxCfg.autoFixRejections !== false;
    const maxAttempts = Math.max(1, Number(gpxCfg.maxRejectionAutoFixAttempts ?? 2));
    const cooldownMs = Math.max(0, Number(gpxCfg.rejectionAutoFixCooldownMinutes ?? 60)) * 60 * 1000;

    // Mirror rejection into normalized watchState
    watchState.status = 'rejected';
    watchState.currentPhase = 'in_review';
    watchState.headline = `Rejected (${info.rejection.versionCode || 'latest build'})`;
    watchState.detail = info.rejection.summary;
    watchState.phases = buildGamePixPhases('rejected');
    watchState.checkedAt = nowIso;
    if (!watchState.activeRejection || watchState.activeRejection.rejectionKey !== info.rejection.rejectionKey) {
      watchState.activeRejection = {
        rejectionKey: info.rejection.rejectionKey,
        phase: 'in_review',
        code: info.rejection.versionCode || 'GAMEPIX_REJECTED',
        summary: info.rejection.summary,
        fixable: true,
        detectedAt: nowIso,
        status: 'pending_fix',
        alertId: rec.alertId || null,
        directiveId: rec.directiveId || null,
        autoFixAttempts: 0,
        autoFixStatus: null,
        lastAutoFixAt: null,
        lastAutoFixError: null,
      };
    }

    const autoFix = autoFixEnabled
      ? evaluateRejectionAutoFix(watchState.activeRejection, {
          maxAttempts,
          cooldownMs,
          nowMs,
          isDuplicate: rec.duplicate,
        })
      : { trigger: false, reason: 'disabled_in_config', rejectionKey: info.rejection.rejectionKey, attempt: 0 };

    saveWatchState(automationDir, 'gamepix', watchState);
    return {
      ok: false,
      action: rec.duplicate ? 'rejection_already_reported' : 'rejection_detected',
      rejection: watchState.activeRejection,
      rejectionKey: info.rejection.rejectionKey,
      alertId: rec.alertId,
      directiveId: rec.directiveId,
      shouldTriggerAutoFix: Boolean(autoFix.trigger),
      autoFixReason: autoFix.reason,
      autoFixAttempt: autoFix.attempt,
      inboxChanged: Boolean(rec.recorded),
      queue: latestQueue,
      watchState,
      exitCode: 0,
    };
  }

  if (info.state === 'ready' || info.state === 'ready_for_new_release') {
    const newState = info.state === 'ready_for_new_release' ? 'live_no_draft' : 'draft_editable';
    queue.lastKnownPortalState = newState;
    queue.lastCheck = { at: nowIso, state: newState, currentBuildId: info.currentBuildId || null };

    let inboxChanged = false;
    // Detect approval transition when moving from review_in_progress -> live_no_draft
    if (newState === 'live_no_draft' && (prevPortalState === 'review_in_progress' || queue.lastSubmitted)) {
      const milestoneKey = `gamepix:approved:${queue.lastSubmitted?.versionCode || queue.lastSubmitted?.appVersion || info.currentBuildId || 'live'}`;
      const mRes = recordPlatformApprovalMilestone({
        automationDir,
        milestoneKey,
        severity: 'info',
        title: `GamePix Approved${gameName ? ` — ${gameName}` : ''} Is Live`,
        summary: `GamePix review completed; portal is live with no pending draft${info.currentBuildId ? ` (${info.currentBuildId})` : ''}.`,
        why: 'The GamePix watcher detected a transition to live/approved state.',
        state: watchState,
        nowMs,
      });
      if (mRes.recorded) inboxChanged = true;
    }

    // Clear prior rejection once live with no draft
    if (newState === 'live_no_draft' && (queue.activeRejection || watchState.activeRejection)) {
      const oldKey = queue.activeRejection?.rejectionKey || watchState.activeRejection?.rejectionKey;
      if (oldKey && !queue.handledRejections.includes(oldKey)) {
        queue.handledRejections = [...queue.handledRejections.slice(-49), oldKey];
      }
      if (oldKey && !watchState.handledRejections.includes(oldKey)) {
        watchState.handledRejections = [...watchState.handledRejections.slice(-49), oldKey];
      }
      queue.activeRejection = null;
      watchState.activeRejection = null;
    }

    // Drain queued build if ready and unpaused
    if (queue.pending && !queue.pending.pausedReason) {
      if (!queue.pending.zipPath || !fs.existsSync(queue.pending.zipPath)) {
        queue.pending.pausedReason = 'missing_zip';
        saveGamePixQueue(queue, automationDir);
        addAlert(
          {
            severity: 'blocker',
            title: `GamePix Queued Build Missing ZIP (v${queue.pending.appVersion || '?'})`,
            summary: `Queued zip was not found at ${queue.pending.zipPath}.`,
          },
          automationDir
        );
        watchState.status = 'error';
        watchState.headline = 'Queued build archive missing';
        watchState.checkedAt = nowIso;
        saveWatchState(automationDir, 'gamepix', watchState);
        return { ok: false, action: 'queued_zip_missing', inboxChanged: true, shouldTriggerAutoFix: false, watchState, exitCode: 1 };
      }

      const pendingSnap = { ...queue.pending };
      saveGamePixQueue(queue, automationDir);
      const uploadRes = await uploadFn(paths, {
        zip: pendingSnap.zipPath,
        notes: pendingSnap.notes,
        appVersion: pendingSnap.appVersion,
        commit: pendingSnap.commit,
        runId: pendingSnap.runId,
        submit: true,
        queue: false,
      });

      const uploadedResult = uploadRes?.result || uploadRes;
      if (uploadedResult?.status === 'submitted') {
        queue.lastKnownPortalState = 'review_in_progress';
        queue.lastSubmitted = {
          appVersion: pendingSnap.appVersion,
          versionCode: uploadedResult.versionCode || null,
          commit: pendingSnap.commit,
          runId: pendingSnap.runId,
          submittedAt: nowIso,
        };
        saveGamePixQueue(queue, automationDir);
        clearGamePixPendingQueue(automationDir);

        addAlert(
          {
            severity: 'info',
            title: `GamePix Queued Build v${pendingSnap.appVersion || 'latest'} Submitted`,
            summary: `Previous review completed; submitted newest queued build v${pendingSnap.appVersion || 'latest'}.`,
            why: 'The GamePix watcher detected the portal was ready for a new release.',
            run: pendingSnap.runId || '',
            version: pendingSnap.appVersion || '',
            commit: pendingSnap.commit || '',
          },
          automationDir
        );
        watchState.status = 'waiting_review';
        watchState.currentPhase = 'in_review';
        watchState.headline = `Submitted queued build v${pendingSnap.appVersion || 'latest'}`;
        watchState.phases = buildGamePixPhases('waiting_review');
        watchState.checkedAt = nowIso;
        saveWatchState(automationDir, 'gamepix', watchState);
        return {
          ok: true,
          action: 'submitted_queued',
          appVersion: pendingSnap.appVersion,
          versionCode: uploadedResult.versionCode || null,
          inboxChanged: true,
          shouldTriggerAutoFix: false,
          watchState,
          exitCode: 0,
        };
      }
    }

    saveGamePixQueue(queue, automationDir);
    watchState.status = newState === 'live_no_draft' ? 'approved' : 'idle';
    watchState.currentPhase = newState === 'live_no_draft' ? 'live' : 'submitted';
    watchState.headline = newState === 'live_no_draft' ? 'Live on GamePix' : 'Draft ready for upload';
    watchState.detail = info.reason || '';
    watchState.phases = buildGamePixPhases(watchState.status);
    watchState.checkedAt = nowIso;
    saveWatchState(automationDir, 'gamepix', watchState);
    return {
      ok: true,
      action: newState === 'live_no_draft' ? 'approved' : 'portal_ready_no_queue',
      state: newState,
      currentBuildId: info.currentBuildId || null,
      inboxChanged,
      shouldTriggerAutoFix: false,
      watchState,
      exitCode: 0,
    };
  }

  queue.lastCheck = { at: nowIso, state: info.state || 'unknown' };
  saveGamePixQueue(queue, automationDir);
  watchState.status = 'idle';
  watchState.headline = `GamePix status: ${info.state || 'unknown'}`;
  watchState.detail = info.reason || '';
  watchState.checkedAt = nowIso;
  saveWatchState(automationDir, 'gamepix', watchState);
  return {
    ok: true,
    action: info.state || 'unknown',
    reason: info.reason,
    inboxChanged: false,
    shouldTriggerAutoFix: false,
    watchState,
    exitCode: 0,
  };
}
