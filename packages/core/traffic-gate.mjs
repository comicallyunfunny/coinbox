import { addAlert, loadInbox } from './inbox.mjs';
import { loadHistoryIndex } from './history.mjs';
import { loadGameConfig } from './game-config.mjs';

export function countPlaysSincePublish(points, publishedAtIso) {
  const pubMs = publishedAtIso ? Date.parse(publishedAtIso) : NaN;
  let playsSincePublish = 0;
  let bucketsIncluded = 0;
  for (const p of Array.isArray(points) ? points : []) {
    const ts = Date.parse(p?.bucket_start || '');
    const sessions = Number(p?.unique_sessions ?? 0);
    if (!Number.isFinite(ts) || !Number.isFinite(sessions)) continue;
    if (Number.isFinite(pubMs) && ts < pubMs) continue;
    playsSincePublish += sessions;
    bucketsIncluded++;
  }
  return { playsSincePublish, bucketsIncluded };
}

export function evaluateLocalBypass({
  gateCfg,
  inbox,
  historyIndex,
  force = false,
  ignoreBypass = false,
  maxDaysOverride = null,
  nowMs = Date.now(),
}) {
  if (force) return { allow: true, reason: 'forced' };
  if (gateCfg?.enabled === false) return { allow: true, reason: 'gate_disabled' };

  if (!ignoreBypass && gateCfg?.bypassBeforeUtc) {
    const untilMs = Date.parse(gateCfg.bypassBeforeUtc);
    if (Number.isFinite(untilMs) && nowMs < untilMs) {
      return { allow: true, reason: 'bypass_window_active', bypassBeforeUtc: gateCfg.bypassBeforeUtc };
    }
  }

  if (gateCfg?.bypassOnPendingDirective !== false) {
    const pending = (inbox?.directives ?? []).filter((d) => d.status !== 'resolved');
    if (pending.length > 0) {
      return { allow: true, reason: 'pending_directive', pendingDirectiveCount: pending.length };
    }
  }

  const maxDays =
    maxDaysOverride !== null && Number.isFinite(maxDaysOverride)
      ? maxDaysOverride
      : Number(gateCfg?.maxDaysWithoutRun ?? 5);
  if (Number.isFinite(maxDays) && maxDays > 0) {
    const runs = [...(historyIndex?.runs ?? [])].sort((a, b) =>
      String(a.runId).localeCompare(String(b.runId))
    );
    const lastRun = runs[runs.length - 1];
    const lastTs = lastRun?.recordedAt
      ? Date.parse(lastRun.recordedAt)
      : lastRun?.date
      ? Date.parse(`${lastRun.date}T00:00:00Z`)
      : NaN;
    if (Number.isFinite(lastTs)) {
      const elapsedHours = (nowMs - lastTs) / 3_600_000;
      if (elapsedHours >= maxDays * 24 - 1) {
        return {
          allow: true,
          reason: 'max_days_elapsed',
          daysSinceLastRun: Number((elapsedHours / 24).toFixed(2)),
          maxDaysWithoutRun: maxDays,
          lastRunId: lastRun.runId,
        };
      }
    } else {
      // No runs recorded yet — allow first run immediately
      return { allow: true, reason: 'no_previous_runs' };
    }
  }

  return null;
}

export function recordTrafficGateSkipAlert(gateResult, automationDir) {
  const plays = Number(gateResult?.playsSincePublish ?? 0);
  const minPlays = Number(gateResult?.minPlays ?? 10);
  const maxDays = Number(gateResult?.maxDaysWithoutRun ?? 5);
  const version = String(gateResult?.version || '').trim();
  const body = [
    `- **Plays since last publish**: \`${plays}\` / \`${minPlays}\` required`,
    `- **Last release date**: \`${gateResult?.publishedAt || 'unknown'}\``,
    `- **Max days without run**: \`${maxDays}\` days`,
    `- **Reason**: \`${gateResult?.reason || 'insufficient_plays'}\``,
    '',
    'To run anyway before the threshold is reached, submit an Inbox directive or trigger a forced run from the dashboard.',
  ].join('\n');

  return addAlert(
    {
      severity: 'info',
      title: `Scheduled Run Skipped — Traffic Gate (${plays}/${minPlays} plays${version ? ` · v${version}` : ''})`,
      summary: `Traffic gate skipped this run: ${plays}/${minPlays} plays since last release (${maxDays}-day floor still active).`,
      why: `Traffic gate requires >=${minPlays} plays since the last publish (or >=${maxDays} days since last run, or a pending Inbox directive).`,
      version,
      body,
    },
    automationDir
  );
}

export async function evaluateTrafficGate({
  automationDir,
  gameId,
  telemetryCall,
  force = false,
  ignoreBypass = false,
  notifyInbox = false,
  nowMs = Date.now(),
}) {
  const config = loadGameConfig(automationDir);
  const inbox = loadInbox(automationDir);
  const historyIndex = loadHistoryIndex(automationDir);
  const gateCfg = config.trafficGate || { enabled: true, minPlaysSinceLastRelease: 10, maxDaysWithoutRun: 5 };
  const minPlays = Number(gateCfg.minPlaysSinceLastRelease ?? 10);
  const maxDays = Number(gateCfg.maxDaysWithoutRun ?? 5);

  const local = evaluateLocalBypass({
    gateCfg,
    inbox,
    historyIndex,
    force,
    ignoreBypass,
    nowMs,
  });
  if (local) return local;

  if (typeof telemetryCall !== 'function') {
    return { allow: true, reason: 'telemetry_not_configured' };
  }

  const runs = [...(historyIndex.runs ?? [])].sort((a, b) =>
    String(a.runId).localeCompare(String(b.runId))
  );
  const lastPub = [...runs].reverse().find((r) => r.published);
  const publishedAt = lastPub?.recordedAt || (lastPub?.date ? `${lastPub.date}T00:00:00Z` : '');
  const dateFrom = publishedAt
    ? publishedAt.slice(0, 10)
    : new Date(nowMs - 7 * 86_400_000).toISOString().slice(0, 10);
  const dateTo = new Date(nowMs).toISOString().slice(0, 10);

  const res = await telemetryCall('get_timeseries', {
    gameId,
    dateFrom,
    dateTo,
    granularity: '30m',
  });
  if (!res?.ok) {
    return { allow: true, reason: 'telemetry_unavailable', error: res?.error || null };
  }

  const points = Array.isArray(res.data?.points) ? res.data.points : [];
  const { playsSincePublish, bucketsIncluded } = countPlaysSincePublish(points, publishedAt);
  const allow = playsSincePublish >= minPlays;
  const result = {
    allow,
    reason: allow ? 'sufficient_plays' : 'insufficient_plays',
    playsSincePublish,
    minPlays,
    maxDaysWithoutRun: maxDays,
    bucketsIncluded,
    publishedAt,
    version: lastPub?.version || '',
  };
  if (!allow && notifyInbox) {
    const alert = recordTrafficGateSkipAlert(result, automationDir);
    result.inboxAlertId = alert.id;
    result.inboxChanged = true;
  }
  return result;
}
