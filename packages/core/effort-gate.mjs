function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

/**
 * Generic autonomous iteration effort & publish gate.
 */
export function evaluateEffortGate({
  startEpochSec,
  nowEpochSec = Math.floor(Date.now() / 1000),
  minEffortMinutes = 15,
  sessionCreated = false,
  latestRunClassification = '',
  status = 'UNKNOWN',
  round = 0,
  maxEffortRounds = 6,
  requiredPublishPlatforms = [],
  published = false,
  latestReleaseId = '',
  startReleaseId = '',
  unpublishedCodeChanges = false,
  pendingRejection = null,
}) {
  const start = Number(startEpochSec);
  const now = Number(nowEpochSec);
  const minMin = Math.max(0, Number(minEffortMinutes) || 0);
  const minEffortSec = Math.round(minMin * 60);
  const elapsedSec =
    Number.isFinite(start) && Number.isFinite(now) ? Math.max(0, Math.floor(now - start)) : 0;
  const remainingSec = Math.max(0, minEffortSec - elapsedSec);
  const elapsedMin = round1(elapsedSec / 60);
  const remainingMin = round1(remainingSec / 60);
  const cls = String(latestRunClassification || '').toLowerCase().trim();
  const isSuccess = String(status || '').toUpperCase() === 'SUCCESS';
  const curRound = Math.max(0, Number(round) || 0);
  const maxRounds = Math.max(1, Number(maxEffortRounds) || 6);

  const requirePublish = Array.isArray(requiredPublishPlatforms) && requiredPublishPlatforms.length > 0;
  const hasNewPublishedRelease = Boolean(
    published && latestReleaseId && String(latestReleaseId) !== String(startReleaseId || '')
  );
  const publishSatisfied = !requirePublish || (hasNewPublishedRelease && !unpublishedCodeChanges);
  const rejectionSatisfied = !pendingRejection;

  if (sessionCreated && cls === 'blocked') {
    return {
      action: 'done',
      exitCode: 0,
      reason: 'blocked_run',
      elapsedSec,
      remainingSec,
      elapsedMin,
      remainingMin,
      prompt: '',
    };
  }

  if (isSuccess && sessionCreated && remainingSec === 0 && publishSatisfied && rejectionSatisfied) {
    return {
      action: 'done',
      exitCode: 0,
      reason: requirePublish ? 'min_effort_and_published' : 'min_effort_met',
      elapsedSec,
      remainingSec,
      elapsedMin,
      remainingMin,
      prompt: '',
    };
  }

  if (curRound >= maxRounds) {
    if (isSuccess && sessionCreated && publishSatisfied && rejectionSatisfied) {
      return {
        action: 'done',
        exitCode: 0,
        reason: 'max_rounds_reached',
        elapsedSec,
        remainingSec,
        elapsedMin,
        remainingMin,
        prompt: '',
      };
    }
    return {
      action: 'fail',
      exitCode: 1,
      reason: 'max_rounds_incomplete',
      elapsedSec,
      remainingSec,
      elapsedMin,
      remainingMin,
      prompt: '',
    };
  }

  if (!sessionCreated || !isSuccess) {
    const prompt = [
      'Continue unattended with intense effort from where you left off. The developer is not present to confirm.',
      `Effort clock: ${elapsedMin} min elapsed of ${minMin} min minimum (${remainingMin} min remaining). Do NOT sleep or pad time.`,
      'Complete all remaining phases: verify tests & build, publish to enabled pre-authorized platforms if configured, write/update the session report, call `coinbox record-session`, post a detailed Inbox message, commit cleanly, and push.',
    ].join(' ');
    return {
      action: 'continue_incomplete',
      exitCode: 0,
      reason: 'run_not_finished',
      elapsedSec,
      remainingSec,
      elapsedMin,
      remainingMin,
      prompt,
    };
  }

  if (remainingSec > 0) {
    const prompt = [
      `EARLY FINISH REJECTED — INTENSE EFFORT REQUIRED. Only ${elapsedMin} min of ${minMin} min minimum elapsed (${remainingMin} min remaining). Do NOT wrap up early, do NOT sleep, and do NOT make trivial tweaks.`,
      'Return to deep telemetry, session-fact, replay, screenshot, and code analysis to find and ship additional significant, player-felt improvements.',
      'Strictly obey the A/B testing guardrail for significant gameplay/controls/FTUE/economy/UX/monetization changes.',
      'Verify everything, bump patch version, publish to required platforms, update the session report and Inbox message, commit, tag, and push.',
    ].join('\n');
    return {
      action: 'continue_effort',
      exitCode: 0,
      reason: 'finished_early',
      elapsedSec,
      remainingSec,
      elapsedMin,
      remainingMin,
      prompt,
    };
  }

  if (!rejectionSatisfied) {
    const plat = pendingRejection.platformId || 'platform';
    const keyNote = pendingRejection.rejectionKey ? ` (key=${pendingRejection.rejectionKey})` : '';
    const fixCmd = pendingRejection.fixCommand || `re-submit fixed build to ${plat}`;
    const prompt = [
      `PLATFORM REJECTION FIX NOT YET SUBMITTED for ${plat}${keyNote}.`,
      `1. Ensure the root cause of the QA rejection is fixed and verified across affected viewports.`,
      `2. Run tests, build, and platform cleanliness audits.`,
      `3. Submit fixed build: ${fixCmd}`,
      `4. Resolve the matching Inbox directive, update the session report and Inbox alert, commit, and push.`,
    ].join('\n');
    return {
      action: 'continue_rejection_fix',
      exitCode: 0,
      reason: 'platform_rejection_not_submitted',
      elapsedSec,
      remainingSec,
      elapsedMin,
      remainingMin,
      prompt,
    };
  }

  const reason = unpublishedCodeChanges ? 'unpublished_code_changes' : 'not_published';
  const list = requiredPublishPlatforms.join(', ');
  const prompt = [
    `PUBLISH REQUIRED BEFORE FINISHING (${reason}). Required platforms: ${list}.`,
    'Verify tests and build, upload & publish passing build(s), update the session report and run `coinbox record-session --published true --release-id <new-id>`, update the Inbox message, commit, tag, and push.',
    'Only if publishing fails with an unrecoverable external error (expired auth, quota, outage), record `--classification blocked` and post a blocker Inbox alert.',
  ].join('\n');
  return {
    action: 'continue_publish',
    exitCode: 0,
    reason,
    elapsedSec,
    remainingSec,
    elapsedMin,
    remainingMin,
    prompt,
  };
}
