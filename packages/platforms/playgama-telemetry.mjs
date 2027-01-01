import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPlaygamaConfigured, PlaygamaMcpClient } from './playgama-mcp.mjs';
import { parseMcpToolPayload } from './playgama-watch.mjs';

const DATE_STR_RE = /^\d{4}-\d{2}-\d{2}$/;
const AD_EVENT_RE = /^(?:advertisement_(?:interstitial|rewarded)_opened|ad_(?:interstitial|rewarded)|platform_ad_(?:interstitial|rewarded)(?:_shown)?|(?:interstitial|rewarded)_shown)$/i;
const MARKER_RETRY_MS = 24 * 60 * 60 * 1000;
const BASELINE_SCHEMA_VERSION = 2;

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function loadBaselineFile(baselinePath) {
  if (!baselinePath) return null;
  const raw = readJsonSafe(baselinePath, null);
  if (!raw || typeof raw !== 'object') return null;
  return {
    version: Number(raw.version || 1),
    source: raw.source || '',
    applicationId: raw.applicationId || '',
    appTitle: raw.appTitle || '',
    importedAt: raw.importedAt || null,
    updatedAt: raw.updatedAt || null,
    fetchedThroughDate: raw.fetchedThroughDate || null,
    liveStartDate: DATE_STR_RE.test(String(raw.liveStartDate || '')) ? String(raw.liveStartDate) : '',
    manualMetrics: Array.isArray(raw.manualMetrics) ? raw.manualMetrics.map(String) : [],
    metrics: raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : null,
    days: Array.isArray(raw.days) ? raw.days : [],
  };
}

export function saveBaselineFile(baselinePath, data) {
  writeJsonAtomic(baselinePath, data);
  return data;
}

function getImportMarkerPath(automationDir) {
  return path.join(path.resolve(automationDir), '.runtime', 'playgama-baseline-import.json');
}

export function deriveBaselineMetricsFromPlaygama({ analytics = null, errorsRes = null } = {}) {
  const ov = analytics?.overview || null;
  const sess = ov?.sessions || null;
  const allTop = Array.isArray(ov?.top_events) ? ov.top_events : [];

  const findEventSessions = (name) => {
    const hit = allTop.find((e) => e?.event_name === name);
    return toFiniteNumberOrNull(hit?.unique_sessions);
  };

  const totalSessions = toFiniteNumberOrNull(ov?.unique_sessions);
  const initStartedSessions = findEventSessions('core_initialization_started');
  const gameReadySessions = findEventSessions('platform_message_game_ready');
  const gameplay30sSessions = findEventSessions('gameplay_30s');
  const avgDurSec = toFiniteNumberOrNull(sess?.avg_duration_seconds);

  const avgPlaytimeMinutes =
    avgDurSec !== null ? Math.round((avgDurSec / 60) * 10) / 10 : null;

  const denom =
    initStartedSessions !== null && initStartedSessions > 0 && gameReadySessions !== null && gameReadySessions > 0
      ? Math.max(initStartedSessions, gameReadySessions)
      : gameReadySessions !== null && gameReadySessions > 0
      ? gameReadySessions
      : totalSessions !== null && totalSessions > 0
      ? totalSessions
      : null;
  const bounceRatePercent =
    denom !== null && gameplay30sSessions !== null
      ? Math.max(0, Math.min(100, Math.round(((denom - gameplay30sSessions) / denom) * 1000) / 10))
      : null;

  let adCount = 0;
  let sawAdEvent = false;
  for (const e of allTop) {
    if (e?.event_name && AD_EVENT_RE.test(String(e.event_name))) {
      sawAdEvent = true;
      adCount += Math.max(0, Number(e.event_count) || 0);
    }
  }
  const adShowsPerPlay =
    sawAdEvent && totalSessions !== null && totalSessions > 0
      ? Math.round((adCount / totalSessions) * 100) / 100
      : null;

  return {
    adShowsPerPlay,
    avgPlaytimeMinutes,
    bounceRatePercent,
    retentionPercent: null,
    users: toFiniteNumberOrNull(ov?.unique_users),
    sessions: totalSessions,
    errors: toFiniteNumberOrNull(errorsRes?.totals?.occurrences),
  };
}

/**
 * Permanently locks the Playgama baseline cutoff to the earliest date live telemetry
 * received a Playgama session, pruning any overlapping Playgama baseline rows (>= cutoff).
 */
export function lockBaselineLiveCutoff({ baselinePath, firstLivePlaygamaDate = '' } = {}) {
  const existing = loadBaselineFile(baselinePath);
  if (!existing) return null;
  const candidate = String(firstLivePlaygamaDate || '').slice(0, 10);
  if (!DATE_STR_RE.test(candidate)) return existing;
  if (!String(existing.source || '').toLowerCase().includes('playgama')) return existing;

  const nextCutoff =
    existing.liveStartDate && existing.liveStartDate <= candidate
      ? existing.liveStartDate
      : candidate;

  const prevLen = existing.days.length;
  const prunedDays = existing.days.filter((d) => {
    const plat = String(d?.platform || '').toLowerCase();
    const date = String(d?.date || d?.day || '').slice(0, 10);
    if (plat === 'playgama' && DATE_STR_RE.test(date) && date >= nextCutoff) {
      return false;
    }
    return true;
  });

  const changed = nextCutoff !== existing.liveStartDate || prunedDays.length !== prevLen;
  if (!changed) return existing;

  const updated = {
    ...existing,
    liveStartDate: nextCutoff,
    days: prunedDays,
  };
  saveBaselineFile(baselinePath, updated);
  return updated;
}

export function saveManualBaselineMetrics({ baselinePath, metrics = {}, nowMs = Date.now() } = {}) {
  if (!baselinePath) throw new Error('baselinePath is required');
  const existing = loadBaselineFile(baselinePath) || {
    version: BASELINE_SCHEMA_VERSION,
    source: 'manual_baseline',
    applicationId: '',
    appTitle: '',
    importedAt: null,
    updatedAt: null,
    fetchedThroughDate: null,
    liveStartDate: '',
    manualMetrics: [],
    metrics: {},
    days: [],
  };

  const nextMetrics = {
    adShowsPerPlay: null,
    avgPlaytimeMinutes: null,
    bounceRatePercent: null,
    retentionPercent: null,
    users: null,
    sessions: null,
    errors: null,
    ...(existing.metrics || {}),
  };
  const manualSet = new Set(Array.isArray(existing.manualMetrics) ? existing.manualMetrics : []);

  for (const [key, rawVal] of Object.entries(metrics || {})) {
    if (rawVal === '' || rawVal === null || rawVal === undefined) {
      nextMetrics[key] = null;
      manualSet.delete(key);
      continue;
    }
    const num = Number(rawVal);
    if (!Number.isFinite(num)) {
      throw new Error(`Invalid numeric value for ${key}`);
    }
    const prevVal = existing.metrics?.[key];
    const unchanged = typeof prevVal === 'number' && Number.isFinite(prevVal) && prevVal === num;
    nextMetrics[key] = num;
    if (!unchanged) {
      manualSet.add(key);
    }
  }

  const keepPlaygamaSource = String(existing.source || '').toLowerCase().includes('playgama');
  const updated = {
    ...existing,
    version: BASELINE_SCHEMA_VERSION,
    source: keepPlaygamaSource ? existing.source : 'manual_baseline',
    updatedAt: new Date(nowMs).toISOString(),
    manualMetrics: Array.from(manualSet),
    metrics: nextMetrics,
  };
  saveBaselineFile(baselinePath, updated);
  return updated;
}

/**
 * Performs a ONE-TIME historical baseline fetch from Playgama MCP per game/applicationId
 * and persists it to history/daily-players-baseline.json. Subsequent calls return the
 * cached file with zero MCP calls.
 */
export async function ensurePlaygamaBaselineOnce({
  automationDir,
  baselinePath = null,
  coinboxHome = null,
  config = {},
  gameName = '',
  firstLivePlaygamaDate = '',
  force = false,
  nowMs = Date.now(),
  callToolFn = null,
  isConfiguredFn = null,
} = {}) {
  const resolvedBaselinePath =
    baselinePath || path.join(path.resolve(automationDir), 'history', 'daily-players-baseline.json');
  const markerPath = getImportMarkerPath(automationDir);
  const pgCfg = (config?.platforms || []).find((p) => p.id === 'playgama') || {};
  const configuredAppId = String(pgCfg.applicationId || '').trim();
  const validCutoff = DATE_STR_RE.test(String(firstLivePlaygamaDate || '').slice(0, 10))
    ? String(firstLivePlaygamaDate).slice(0, 10)
    : '';

  let existing = loadBaselineFile(resolvedBaselinePath);
  const marker = readJsonSafe(markerPath, null);

  if (!force) {
    const hasPlaygamaBaseline = Boolean(
      existing && String(existing.source || '').toLowerCase().includes('playgama')
    );
    const needsV2Upgrade = Boolean(
      existing &&
        existing.source === 'playgama_mcp_baseline' &&
        Number(existing.version || 1) < BASELINE_SCHEMA_VERSION &&
        (!Array.isArray(existing.manualMetrics) || existing.manualMetrics.length === 0)
    );
    const sameAppId =
      !configuredAppId || !existing?.applicationId || existing.applicationId === configuredAppId;
    if (hasPlaygamaBaseline && sameAppId && !needsV2Upgrade) {
      if (validCutoff) {
        existing = lockBaselineLiveCutoff({
          baselinePath: resolvedBaselinePath,
          firstLivePlaygamaDate: validCutoff,
        });
      }
      return { imported: false, cached: true, baseline: existing };
    }

    if (!needsV2Upgrade && marker && marker.configuredAppId === configuredAppId) {
      const attemptedMs = Date.parse(marker.attemptedAt || marker.importedAt || '') || 0;
      if (marker.status === 'imported' || marker.status === 'no_match') {
        return { imported: false, skipped: true, reason: marker.status, baseline: existing };
      }
      if (marker.status === 'error' && nowMs - attemptedMs < MARKER_RETRY_MS) {
        return { imported: false, skipped: true, reason: 'error_backoff', baseline: existing };
      }
    }
  }

  const configured = isConfiguredFn
    ? isConfiguredFn(automationDir, coinboxHome)
    : isPlaygamaConfigured(automationDir, coinboxHome);
  if (!configured) {
    return { imported: false, skipped: true, reason: 'unconfigured', baseline: existing };
  }

  try {
    const resolved = await resolvePlaygamaApplicationId({
      automationDir,
      coinboxHome,
      config,
      gameName,
      refresh: force,
      callToolFn,
      isConfiguredFn,
    });
    if (!resolved.applicationId) {
      writeJsonAtomic(markerPath, {
        status: 'no_match',
        configuredAppId,
        attemptedAt: new Date(nowMs).toISOString(),
      });
      return { imported: false, skipped: true, reason: 'no_application_id', baseline: existing };
    }

    const invoke = makeInvoker({ automationDir, coinboxHome, callToolFn });
    const appId = resolved.applicationId;
    const range30 = computeDateRange(30, nowMs);
    const windows = buildWindows(90, nowMs);
    const byDay = new Map();

    for (const w of windows) {
      const tsRes = await invoke('get_game_telemetry_timeseries', {
        applicationId: appId,
        dateFrom: w.dateFrom,
        dateTo: w.dateTo,
        granularity: '1d',
        limit: 500,
      });
      const points = Array.isArray(tsRes?.points) ? tsRes.points : [];
      for (const pt of points) {
        const day = String(pt?.bucket_start || pt?.date || '').slice(0, 10);
        if (!DATE_STR_RE.test(day)) continue;
        const players = Math.max(0, Math.round(Number(pt?.unique_users) || 0));
        const sessions = Math.max(0, Math.round(Number(pt?.unique_sessions) || 0));
        const prev = byDay.get(day);
        byDay.set(day, {
          date: day,
          platform: 'playgama',
          players: prev ? Math.max(prev.players, players) : players,
          sessions: prev ? Math.max(prev.sessions, sessions) : sessions,
        });
      }
    }

    const [analytics, errorsRes] = await Promise.all([
      invoke('get_game_telemetry_analytics', {
        applicationId: appId,
        dateFrom: range30.dateFrom,
        dateTo: range30.dateTo,
        eventLimit: 50,
      }).catch(() => null),
      invoke('get_game_errors', {
        applicationId: appId,
        dateFrom: range30.dateFrom,
        dateTo: range30.dateTo,
        limit: 10,
      }).catch(() => null),
    ]);

    const derivedMetrics = deriveBaselineMetricsFromPlaygama({ analytics, errorsRes });
    const existingManual = Array.isArray(existing?.manualMetrics) ? existing.manualMetrics : [];
    const mergedMetrics = { ...derivedMetrics };
    const preservedManual = [];
    for (const key of existingManual) {
      const manualVal = existing?.metrics?.[key];
      if (mergedMetrics[key] === null && typeof manualVal === 'number' && Number.isFinite(manualVal)) {
        mergedMetrics[key] = manualVal;
        preservedManual.push(key);
      }
    }
    const effectiveCutoff =
      validCutoff && existing?.liveStartDate && existing.liveStartDate <= validCutoff
        ? existing.liveStartDate
        : validCutoff || existing?.liveStartDate || '';

    const nonPlaygamaDays = (existing?.days || []).filter(
      (d) => String(d?.platform || '').toLowerCase() !== 'playgama'
    );
    const playgamaDays = Array.from(byDay.values())
      .filter((d) => !effectiveCutoff || d.date < effectiveCutoff)
      .sort((a, b) => a.date.localeCompare(b.date));

    const fetchedThroughDate =
      playgamaDays.length > 0
        ? playgamaDays[playgamaDays.length - 1].date
        : range30.dateTo;

    const importedAt = new Date(nowMs).toISOString();
    const baseline = {
      version: BASELINE_SCHEMA_VERSION,
      source: 'playgama_mcp_baseline',
      applicationId: appId,
      appTitle: resolved.appTitle || gameName || appId,
      importedAt,
      updatedAt: importedAt,
      fetchedThroughDate,
      liveStartDate: effectiveCutoff,
      manualMetrics: preservedManual,
      metrics: mergedMetrics,
      days: [...nonPlaygamaDays, ...playgamaDays].sort(
        (a, b) => String(a.date).localeCompare(String(b.date)) || String(a.platform).localeCompare(String(b.platform))
      ),
    };

    saveBaselineFile(resolvedBaselinePath, baseline);
    writeJsonAtomic(markerPath, {
      status: 'imported',
      applicationId: appId,
      configuredAppId,
      importedAt,
    });
    return { imported: true, baseline };
  } catch (err) {
    writeJsonAtomic(markerPath, {
      status: 'error',
      configuredAppId,
      attemptedAt: new Date(nowMs).toISOString(),
      error: err?.message || 'Playgama baseline import failed',
    });
    return { imported: false, error: err?.message || 'Playgama baseline import failed', baseline: existing };
  }
}

const APPS_TTL_MS = 5 * 60 * 1000;
const DATA_TTL_MS = 60 * 1000;
const cache = new Map();

function getCached(key, ttlMs, refresh) {
  if (refresh) return null;
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > ttlMs) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function setCached(key, value) {
  cache.set(key, { ts: Date.now(), value });
  return value;
}

function normalizeTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function shiftDateUtc(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

/**
 * Returns inclusive YYYY-MM-DD range clamped to Playgama's 31-day maximum span.
 */
export function computeDateRange(days = 14, nowMs = Date.now()) {
  const clamped = Math.max(1, Math.min(31, Number(days) || 14));
  const dateTo = new Date(nowMs).toISOString().slice(0, 10);
  const dateFrom = shiftDateUtc(dateTo, -(clamped - 1));
  return { dateFrom, dateTo, days: clamped };
}

function buildWindows(days = 14, nowMs = Date.now()) {
  const targetDays = days === 0 ? 90 : Math.max(1, Math.min(90, Number(days) || 14));
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const windows = [];
  let end = today;
  let remaining = targetDays;
  while (remaining > 0 && windows.length < 3) {
    const chunk = Math.min(31, remaining);
    const start = shiftDateUtc(end, -(chunk - 1));
    windows.push({ dateFrom: start, dateTo: end });
    remaining -= chunk;
    end = shiftDateUtc(start, -1);
  }
  return windows.reverse();
}

function makeInvoker({ automationDir, coinboxHome, callToolFn }) {
  const client = callToolFn ? null : new PlaygamaMcpClient(automationDir, coinboxHome);
  return async (toolName, args = {}) => {
    const raw = callToolFn ? await callToolFn(toolName, args) : await client.callTool(toolName, args);
    return parseMcpToolPayload(raw);
  };
}

function toFiniteNumberOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export async function listPlaygamaApplications({
  automationDir,
  coinboxHome = null,
  refresh = false,
  callToolFn = null,
  isConfiguredFn = null,
} = {}) {
  const configured = isConfiguredFn ? isConfiguredFn(automationDir, coinboxHome) : isPlaygamaConfigured(automationDir, coinboxHome);
  if (!configured) {
    return { configured: false, applications: [] };
  }
  const cacheKey = `pg-apps:${coinboxHome || ''}:${automationDir || ''}`;
  if (!callToolFn) {
    const hit = getCached(cacheKey, APPS_TTL_MS, refresh);
    if (hit) return hit;
  }
  const invoke = makeInvoker({ automationDir, coinboxHome, callToolFn });
  const raw = await invoke('list_applications', { limit: 50 });
  const arr = Array.isArray(raw?.list)
    ? raw.list
    : Array.isArray(raw?.applications)
    ? raw.applications
    : Array.isArray(raw)
    ? raw
    : [];
  const applications = arr
    .filter((a) => a && a.id)
    .map((a) => ({
      id: String(a.id),
      title: String(a.title || a.id),
      status: String(a.status || 'UNKNOWN'),
      updatedAt: a.updatedAt || null,
    }));
  const result = { configured: true, applications };
  if (!callToolFn) setCached(cacheKey, result);
  return result;
}

export async function resolvePlaygamaApplicationId({
  automationDir,
  coinboxHome = null,
  config = {},
  gameName = '',
  refresh = false,
  callToolFn = null,
  isConfiguredFn = null,
} = {}) {
  const configured = isConfiguredFn ? isConfiguredFn(automationDir, coinboxHome) : isPlaygamaConfigured(automationDir, coinboxHome);
  if (!configured) {
    return { configured: false, applicationId: '', autoMatched: false, appTitle: '', appStatus: '', applications: [] };
  }
  const pgCfg = (config?.platforms || []).find((p) => p.id === 'playgama') || {};
  const explicitId = String(pgCfg.applicationId || '').trim();
  let applications = [];
  try {
    const res = await listPlaygamaApplications({ automationDir, coinboxHome, refresh, callToolFn, isConfiguredFn });
    applications = res.applications || [];
  } catch {
    applications = [];
  }

  if (explicitId) {
    const found = applications.find((a) => a.id === explicitId);
    return {
      configured: true,
      applicationId: explicitId,
      autoMatched: false,
      appTitle: found?.title || gameName || '',
      appStatus: found?.status || '',
      applications,
    };
  }

  const targetNorm = normalizeTitle(gameName || config?.game?.name || config?.game?.slug || '');
  if (targetNorm) {
    const match = applications.find((a) => normalizeTitle(a.title) === targetNorm);
    if (match) {
      return {
        configured: true,
        applicationId: match.id,
        autoMatched: true,
        appTitle: match.title,
        appStatus: match.status,
        applications,
      };
    }
  }

  return { configured: true, applicationId: '', autoMatched: false, appTitle: '', appStatus: '', applications };
}

export async function fetchPlaygamaDailyPoints({
  automationDir,
  coinboxHome = null,
  config = {},
  gameName = '',
  days = 14,
  refresh = false,
  nowMs = Date.now(),
  callToolFn = null,
  isConfiguredFn = null,
} = {}) {
  const resolved = await resolvePlaygamaApplicationId({
    automationDir,
    coinboxHome,
    config,
    gameName,
    refresh,
    callToolFn,
    isConfiguredFn,
  });
  if (!resolved.configured) {
    return { ok: true, available: false, reason: 'unconfigured', rows: [] };
  }
  if (!resolved.applicationId) {
    return { ok: true, available: false, reason: 'no_application_id', rows: [] };
  }

  const cacheKey = `pg-daily:${resolved.applicationId}:${days}`;
  if (!callToolFn) {
    const hit = getCached(cacheKey, DATA_TTL_MS, refresh);
    if (hit) return hit;
  }

  const invoke = makeInvoker({ automationDir, coinboxHome, callToolFn });
  const windows = buildWindows(days, nowMs);
  const byDay = new Map();

  for (const w of windows) {
    const tsRes = await invoke('get_game_telemetry_timeseries', {
      applicationId: resolved.applicationId,
      dateFrom: w.dateFrom,
      dateTo: w.dateTo,
      granularity: '1d',
      limit: 500,
    });
    const points = Array.isArray(tsRes?.points) ? tsRes.points : [];
    for (const pt of points) {
      const day = String(pt?.bucket_start || pt?.date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      const players = Math.max(0, Math.round(Number(pt?.unique_users) || 0));
      const sessions = Math.max(0, Math.round(Number(pt?.unique_sessions) || 0));
      const lastEventMs = pt?.processed_at ? Date.parse(pt.processed_at) || 0 : 0;
      const prev = byDay.get(day);
      byDay.set(day, {
        day,
        platform: 'playgama',
        players: prev ? Math.max(prev.players, players) : players,
        sessions: prev ? Math.max(prev.sessions, sessions) : sessions,
        active_sessions: 0,
        ad_shows: 0,
        total_duration_ms: 0,
        last_event_ms: Math.max(prev?.last_event_ms || 0, lastEventMs),
      });
    }
  }

  const result = {
    ok: true,
    available: true,
    applicationId: resolved.applicationId,
    autoMatched: resolved.autoMatched,
    appTitle: resolved.appTitle,
    appStatus: resolved.appStatus,
    rows: Array.from(byDay.values()).sort((a, b) => a.day.localeCompare(b.day)),
  };
  if (!callToolFn) setCached(cacheKey, result);
  return result;
}

/**
 * Merges primary telemetry rows (Cloudflare/SQLite) with Playgama MCP rows per (day, platform).
 * Uses Math.max for overlapping (day, 'playgama') rows to avoid double-counting while filling gaps.
 */
export function mergeDailyRowsWithPlaygama(primaryRows = [], playgamaRows = []) {
  const map = new Map();
  for (const r of primaryRows || []) {
    const day = String(r.day || r.date || '').slice(0, 10);
    const platform = String(r.platform || 'unknown').toLowerCase();
    if (!day) continue;
    map.set(`${day}:${platform}`, { ...r, day, platform });
  }
  for (const pg of playgamaRows || []) {
    const day = String(pg.day || pg.date || '').slice(0, 10);
    const platform = 'playgama';
    if (!day) continue;
    const key = `${day}:${platform}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { ...pg, day, platform });
    } else {
      map.set(key, {
        ...existing,
        players: Math.max(Number(existing.players) || 0, Number(pg.players) || 0),
        sessions: Math.max(Number(existing.sessions) || 0, Number(pg.sessions) || 0),
        last_event_ms: Math.max(Number(existing.last_event_ms) || 0, Number(pg.last_event_ms) || 0),
      });
    }
  }
  return Array.from(map.values()).sort((a, b) => a.day.localeCompare(b.day) || a.platform.localeCompare(b.platform));
}

const SKIP_TOP_EVENTS = new Set(['core_ping', 'core_initialization_started', 'core_session_end', 'performance_sample']);

export async function fetchPlaygamaDashboardData({
  automationDir,
  coinboxHome = null,
  config = {},
  gameName = '',
  days = 14,
  refresh = false,
  nowMs = Date.now(),
  callToolFn = null,
  isConfiguredFn = null,
} = {}) {
  const resolved = await resolvePlaygamaApplicationId({
    automationDir,
    coinboxHome,
    config,
    gameName,
    refresh,
    callToolFn,
    isConfiguredFn,
  });
  if (!resolved.configured) {
    return { ok: true, available: false, reason: 'unconfigured' };
  }
  if (!resolved.applicationId) {
    return { ok: true, available: false, reason: 'no_application_id' };
  }

  const range = computeDateRange(days, nowMs);
  const cacheKey = `pg-dash:${resolved.applicationId}:${range.dateFrom}:${range.dateTo}`;
  if (!callToolFn) {
    const hit = getCached(cacheKey, DATA_TTL_MS, refresh);
    if (hit) return hit;
  }

  const invoke = makeInvoker({ automationDir, coinboxHome, callToolFn });
  const appId = resolved.applicationId;

  const [analytics, timeseries, errorsRes, qualState, qualTraffic, pubRes] = await Promise.all([
    invoke('get_game_telemetry_analytics', {
      applicationId: appId,
      dateFrom: range.dateFrom,
      dateTo: range.dateTo,
      eventLimit: 50,
    }).catch(() => null),
    invoke('get_game_telemetry_timeseries', {
      applicationId: appId,
      dateFrom: range.dateFrom,
      dateTo: range.dateTo,
      granularity: '1d',
      limit: 500,
    }).catch(() => null),
    invoke('get_game_errors', {
      applicationId: appId,
      dateFrom: range.dateFrom,
      dateTo: range.dateTo,
      limit: 10,
    }).catch(() => null),
    invoke('get_qualification_state', { applicationId: appId }).catch(() => null),
    invoke('get_qualification_traffic', { applicationId: appId }).catch(() => null),
    invoke('get_publications', { applicationId: appId }).catch(() => null),
  ]);

  const ov = analytics?.overview || null;
  const sess = ov?.sessions || null;
  const allTop = Array.isArray(ov?.top_events) ? ov.top_events : [];

  const findEventSessions = (name) => {
    const hit = allTop.find((e) => e?.event_name === name);
    return toFiniteNumberOrNull(hit?.unique_sessions);
  };

  const gameReadySessions = findEventSessions('platform_message_game_ready');
  const gameplay30sSessions = findEventSessions('gameplay_30s');
  const gameplay60sSessions = findEventSessions('gameplay_60s');
  const pct = (part, total) =>
    part !== null && total !== null && total > 0 ? Math.round((part / total) * 100) : null;

  const avgDurSec = toFiniteNumberOrNull(sess?.avg_duration_seconds);
  const p50DurSec = toFiniteNumberOrNull(sess?.p50_duration_seconds);
  const p95DurSec = toFiniteNumberOrNull(sess?.p95_duration_seconds);

  const errTotals = errorsRes?.totals || null;
  const summary = {
    users: toFiniteNumberOrNull(ov?.unique_users),
    sessions: toFiniteNumberOrNull(ov?.unique_sessions),
    events: toFiniteNumberOrNull(ov?.event_count),
    avgPlaytimeMin: avgDurSec !== null ? Math.round((avgDurSec / 60) * 10) / 10 : null,
    p50PlaytimeMin: p50DurSec !== null ? Math.round((p50DurSec / 60) * 10) / 10 : null,
    p95PlaytimeMin: p95DurSec !== null ? Math.round((p95DurSec / 60) * 10) / 10 : null,
    gameReadySessions,
    gameplay30sSessions,
    gameplay60sSessions,
    reached30sPct: pct(gameplay30sSessions, gameReadySessions),
    reached60sPct: pct(gameplay60sSessions, gameReadySessions),
    errorOccurrences: toFiniteNumberOrNull(errTotals?.occurrences),
    errorGroups: toFiniteNumberOrNull(errTotals?.error_groups),
    errorSessions: toFiniteNumberOrNull(errTotals?.sessions),
    processedAt: ov?.processed_at || null,
  };

  const filteredEvents = allTop.filter((e) => e?.event_name && !SKIP_TOP_EVENTS.has(e.event_name));
  const topEvents = (filteredEvents.length > 0 ? filteredEvents : allTop).slice(0, 8).map((e) => ({
    kind: String(e.event_kind || 'custom'),
    name: String(e.event_name || ''),
    count: toFiniteNumberOrNull(e.event_count),
    sessions: toFiniteNumberOrNull(e.unique_sessions),
    users: toFiniteNumberOrNull(e.unique_users),
  }));

  const dailyPoints = (Array.isArray(timeseries?.points) ? timeseries.points : []).map((pt) => ({
    date: String(pt?.bucket_start || pt?.date || '').slice(0, 10),
    users: toFiniteNumberOrNull(pt?.unique_users),
    sessions: toFiniteNumberOrNull(pt?.unique_sessions),
    events: toFiniteNumberOrNull(pt?.event_count),
  }));

  const errors = (Array.isArray(errorsRes?.errors) ? errorsRes.errors : []).slice(0, 10).map((err) => ({
    fingerprint: String(err.fingerprint || ''),
    type: String(err.type || 'error'),
    message: String(err.message || '').slice(0, 240),
    occurrences: toFiniteNumberOrNull(err.occurrences),
    sessions: toFiniteNumberOrNull(err.sessions),
    players: toFiniteNumberOrNull(err.players),
    firstSeenAt: err.first_seen_at || null,
    lastSeenAt: err.last_seen_at || null,
    versions: Array.isArray(err.game_versions) ? err.game_versions.slice(0, 5) : [],
    platforms: Array.isArray(err.platforms) ? err.platforms.slice(0, 5) : [],
  }));

  const site = qualState?.site || null;
  const trafficRuns = Array.isArray(qualTraffic?.runs) ? qualTraffic.runs : [];
  const latestRun = trafficRuns[0] || null;
  const qualification = {
    siteUrl: site?.url || site?.link || null,
    siteStatus: site?.status || null,
    contentCheck: qualState?.contentCheck || null,
    trafficActive: Boolean(qualTraffic?.current),
    latestTrafficRun: latestRun
      ? {
          id: latestRun.id || null,
          status: latestRun.status || null,
          kind: latestRun.kind || null,
          progress: toFiniteNumberOrNull(latestRun.progress),
        }
      : null,
  };

  const pubList = Array.isArray(pubRes)
    ? pubRes
    : Array.isArray(pubRes?.publications)
    ? pubRes.publications
    : Array.isArray(pubRes?.items)
    ? pubRes.items
    : [];
  const publications = pubList.map((p) => ({
    platform: String(p.platform || ''),
    status: String(p.status || ''),
    releaseId: p.releaseId || null,
    updatedAt: p.updatedAt || p.startedAt || null,
  }));

  const result = {
    ok: true,
    available: true,
    applicationId: appId,
    autoMatched: resolved.autoMatched,
    appTitle: resolved.appTitle || gameName || appId,
    appStatus: resolved.appStatus || '',
    period: {
      dateFrom: range.dateFrom,
      dateTo: range.dateTo,
      days: range.days,
    },
    generatedAt: analytics?.generated_at || new Date(nowMs).toISOString(),
    summary,
    topEvents,
    dailyPoints,
    errors,
    qualification,
    publications,
  };
  if (!callToolFn) setCached(cacheKey, result);
  return result;
}
