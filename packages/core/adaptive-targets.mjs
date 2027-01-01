export function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

export function computeNextTargetForMetric(metricDef, currentVal, activeTargetVal, sessions) {
  const adaptive = metricDef?.adaptive;
  if (!adaptive || adaptive.enabled === false) {
    return { nextTarget: activeTargetVal, changed: false };
  }
  if (
    currentVal === null ||
    currentVal === undefined ||
    currentVal === '' ||
    !Number.isFinite(Number(currentVal)) ||
    sessions === null ||
    sessions === undefined ||
    sessions === '' ||
    !Number.isFinite(Number(sessions))
  ) {
    return { nextTarget: activeTargetVal, changed: false };
  }

  const minSessions = Number.isFinite(Number(adaptive.minSessionsForRatchet))
    ? Number(adaptive.minSessionsForRatchet)
    : 20;
  if (Number(sessions) < minSessions) {
    return { nextTarget: activeTargetVal, changed: false };
  }

  const baselineValue = Number.isFinite(Number(metricDef.baselineValue))
    ? Number(metricDef.baselineValue)
    : Number(metricDef.value);
  const current = Number(currentVal);
  const minStep = Number.isFinite(Number(adaptive.minStep)) ? Number(adaptive.minStep) : 0;
  const relativeStep = Number.isFinite(Number(adaptive.relativeStep))
    ? Number(adaptive.relativeStep)
    : 0;
  const triggerFraction = Number.isFinite(Number(adaptive.triggerFraction))
    ? Number(adaptive.triggerFraction)
    : 0.5;
  const monotonic = adaptive.monotonic !== false;

  const desiredStep = Math.max(minStep, Math.abs(current) * relativeStep);
  const triggerGap = desiredStep * triggerFraction;

  if (metricDef.operator === '>') {
    const gapToTarget = activeTargetVal - current;
    if (gapToTarget >= triggerGap) {
      return { nextTarget: activeTargetVal, changed: false };
    }
    let candidate = round1(current + desiredStep);
    if (Number.isFinite(Number(adaptive.hardCeiling))) {
      candidate = Math.min(Number(adaptive.hardCeiling), candidate);
    }
    const nextTarget = monotonic
      ? Math.max(baselineValue, activeTargetVal, candidate)
      : Math.max(baselineValue, candidate);
    return {
      nextTarget,
      changed: nextTarget !== activeTargetVal,
      desiredStep,
      triggerGap,
      gapToTarget,
    };
  }

  if (metricDef.operator === '<') {
    const gapToTarget = current - activeTargetVal;
    if (gapToTarget >= triggerGap) {
      return { nextTarget: activeTargetVal, changed: false };
    }
    let candidate = round1(current - desiredStep);
    if (Number.isFinite(Number(adaptive.hardFloor))) {
      candidate = Math.max(Number(adaptive.hardFloor), candidate);
    }
    const nextTarget = monotonic
      ? Math.min(baselineValue, activeTargetVal, candidate)
      : Math.min(baselineValue, candidate);
    return {
      nextTarget,
      changed: nextTarget !== activeTargetVal,
      desiredStep,
      triggerGap,
      gapToTarget,
    };
  }

  return { nextTarget: activeTargetVal, changed: false };
}

export function recomputeTargetsFromHistory(config, runs) {
  const targetDefs = config?.targets ?? {};
  const entries = Object.entries(targetDefs);
  const state = {};
  for (const [key, def] of entries) {
    const baselineValue = Number.isFinite(Number(def.baselineValue))
      ? Number(def.baselineValue)
      : Number(def.value);
    state[key] = {
      baselineValue,
      activeTarget: baselineValue,
      ratchetCount: 0,
    };
  }

  const sortedRuns = [...(runs ?? [])].sort((a, b) =>
    String(a.runId).localeCompare(String(b.runId))
  );
  const runSnapshots = {};
  const events = [];

  for (const run of sortedRuns) {
    const snap = {};
    for (const [key, def] of entries) {
      const res = computeNextTargetForMetric(
        def,
        run?.metrics?.[key],
        state[key].activeTarget,
        run?.sessions
      );
      if (res.changed) {
        events.push({
          runId: run.runId,
          date: run.date || '',
          version: run.version || '',
          metricKey: key,
          label: def.label || key,
          operator: def.operator,
          unit: def.unit || '',
          from: state[key].activeTarget,
          to: res.nextTarget,
          triggeredByValue: Number(run.metrics[key]),
          sessions: Number(run.sessions),
        });
        state[key].activeTarget = res.nextTarget;
        state[key].ratchetCount += 1;
      }
      snap[key] = state[key].activeTarget;
    }
    runSnapshots[run.runId] = snap;
  }

  const updatedTargets = {};
  for (const [key, def] of entries) {
    updatedTargets[key] = {
      ...def,
      baselineValue: state[key].baselineValue,
      value: state[key].activeTarget,
      ratcheted: state[key].activeTarget !== state[key].baselineValue,
      ratchetCount: state[key].ratchetCount,
    };
  }

  return { updatedTargets, runSnapshots, events };
}
