import fs from 'node:fs';
import path from 'node:path';
import { recomputeTargetsFromHistory } from './adaptive-targets.mjs';

function parseOptionalNumber(val) {
  if (val === undefined || val === null || val === '' || val === 'na' || val === 'null') {
    return null;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function escapeCell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function formatNum(value, suffix = '') {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return 'n/a';
  return `${Number(value)}${suffix}`;
}

export function loadHistoryIndex(automationDir) {
  const indexJsonPath = path.join(automationDir, 'history', 'index.json');
  if (!fs.existsSync(indexJsonPath)) return { version: 1, runs: [] };
  try {
    const data = JSON.parse(fs.readFileSync(indexJsonPath, 'utf8'));
    return { version: 1, runs: Array.isArray(data.runs) ? data.runs : [] };
  } catch {
    return { version: 1, runs: [] };
  }
}

export function renderHistoryMarkdown(indexData) {
  const runs = [...(indexData.runs ?? [])].sort((a, b) =>
    String(a.runId).localeCompare(String(b.runId))
  );
  const lines = [
    '| Run | Date | Ver | Type | Published | Ads/Play | Avg Min | Bounce % | Ret % | Sess/Users | Err | Summary |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of runs) {
    const sessUsers =
      r.sessions !== null && r.sessions !== undefined
        ? `${r.sessions}/${r.users ?? '?'}`
        : 'n/a';
    lines.push(
      `| ${escapeCell(r.runId)} | ${escapeCell(r.date)} | ${escapeCell(
        r.version || '-'
      )} | ${escapeCell(r.classification)} | ${r.published ? 'yes' : 'no'} | ${escapeCell(
        formatNum(r.metrics?.adShowsPerPlay)
      )} | ${escapeCell(formatNum(r.metrics?.avgPlaytimeMinutes))} | ${escapeCell(
        formatNum(r.metrics?.bounceRatePercent, '%')
      )} | ${escapeCell(formatNum(r.metrics?.retentionPercent, '%'))} | ${escapeCell(
        sessUsers
      )} | ${escapeCell(r.errors ?? 'n/a')} | ${escapeCell(r.summary)} |`
    );
  }
  return `${lines.join('\n')}\n`;
}

export function listSessionFiles(automationDir) {
  const sessionsDir = path.join(automationDir, 'history', 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];
  return fs
    .readdirSync(sessionsDir)
    .filter((f) => f.endsWith('.md'))
    .sort((a, b) => {
      const ma = a.match(/^run-(\d+)/i);
      const mb = b.match(/^run-(\d+)/i);
      const na = ma ? Number.parseInt(ma[1], 10) : -1;
      const nb = mb ? Number.parseInt(mb[1], 10) : -1;
      if (na !== nb) return na - nb;
      return a.localeCompare(b);
    });
}

export function readSessionReport(automationDir, filename) {
  const SESSION_FILE_RE = /^run-[0-9a-zA-Z._-]+\.md$/;
  if (!SESSION_FILE_RE.test(filename) || filename.includes('..')) {
    throw new Error('Invalid session filename');
  }
  const sessionsDir = path.resolve(automationDir, 'history', 'sessions');
  const resolved = path.resolve(sessionsDir, filename);
  if (!resolved.startsWith(`${sessionsDir}${path.sep}`)) {
    throw new Error('Invalid session path');
  }
  if (!fs.existsSync(resolved)) return null;
  return fs.readFileSync(resolved, 'utf8');
}

export function recordSession(options, automationDir) {
  const dir = path.resolve(automationDir);
  const repoRoot = path.resolve(dir, '..');

  const runId = options['run-id'] || options.runId;
  if (!runId) {
    throw new Error('--run-id is required (e.g. --run-id run-0001)');
  }
  const sessionFile = options['session-file'] || options.sessionFile;
  if (!sessionFile) {
    throw new Error('--session-file is required');
  }

  const candidatePaths = [
    path.isAbsolute(sessionFile) ? sessionFile : path.join(repoRoot, sessionFile),
    path.join(dir, 'history', 'sessions', path.basename(sessionFile)),
  ];
  const exists = candidatePaths.some((p) => fs.existsSync(p));
  if (!exists) {
    throw new Error(`Session file does not exist: ${sessionFile}`);
  }

  const indexJsonPath = path.join(dir, 'history', 'index.json');
  const indexMdPath = path.join(dir, 'history', 'index.md');
  fs.mkdirSync(path.dirname(indexJsonPath), { recursive: true });

  const indexData = loadHistoryIndex(dir);

  const entry = {
    runId,
    date: options.date || new Date().toISOString().slice(0, 10),
    version: options.version || '',
    classification: options.classification || 'minor',
    published: String(options.published).toLowerCase() === 'true',
    commit: options.commit || '',
    archiveId: options['archive-id'] || options.archiveId || '',
    releaseId: options['release-id'] || options.releaseId || '',
    sessionFile: path.basename(sessionFile),
    summary: options.summary || '',
    notes: options.notes || '',
    sessions: parseOptionalNumber(options.sessions),
    users: parseOptionalNumber(options.users),
    errors: parseOptionalNumber(options.errors),
    metrics: {
      adShowsPerPlay: parseOptionalNumber(options.ads),
      avgPlaytimeMinutes: parseOptionalNumber(options['playtime-min'] ?? options.playtimeMin),
      bounceRatePercent: parseOptionalNumber(options['bounce-pct'] ?? options.bouncePct),
      retentionPercent: parseOptionalNumber(options['retention-pct'] ?? options.retentionPct),
    },
    recordedAt: new Date().toISOString(),
  };

  const existingIdx = indexData.runs.findIndex((r) => r.runId === runId);
  if (existingIdx >= 0) {
    const prev = indexData.runs[existingIdx];
    indexData.runs[existingIdx] = {
      ...prev,
      ...entry,
      commit: entry.commit || prev.commit || '',
      archiveId: entry.archiveId || prev.archiveId || '',
      releaseId: entry.releaseId || prev.releaseId || '',
      notes: entry.notes || prev.notes || '',
      summary: entry.summary || prev.summary || '',
      sessions: entry.sessions ?? prev.sessions ?? null,
      users: entry.users ?? prev.users ?? null,
      errors: entry.errors ?? prev.errors ?? null,
      metrics: {
        adShowsPerPlay: entry.metrics.adShowsPerPlay ?? prev.metrics?.adShowsPerPlay ?? null,
        avgPlaytimeMinutes:
          entry.metrics.avgPlaytimeMinutes ?? prev.metrics?.avgPlaytimeMinutes ?? null,
        bounceRatePercent:
          entry.metrics.bounceRatePercent ?? prev.metrics?.bounceRatePercent ?? null,
        retentionPercent:
          entry.metrics.retentionPercent ?? prev.metrics?.retentionPercent ?? null,
      },
    };
  } else {
    indexData.runs.push(entry);
  }

  indexData.runs.sort((a, b) => String(a.runId).localeCompare(String(b.runId)));

  const configPath = path.join(dir, 'config.json');
  if (fs.existsSync(configPath)) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const { updatedTargets, runSnapshots } = recomputeTargetsFromHistory(config, indexData.runs);
    for (const r of indexData.runs) {
      r.targets = { ...(runSnapshots[r.runId] ?? {}) };
    }
    let configChanged = false;
    for (const [k, updated] of Object.entries(updatedTargets)) {
      if (config.targets?.[k] && Number(config.targets[k].value) !== Number(updated.value)) {
        config.targets[k].value = updated.value;
        configChanged = true;
      }
    }
    if (configChanged) {
      fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    }
  }

  fs.writeFileSync(indexJsonPath, `${JSON.stringify(indexData, null, 2)}\n`, 'utf8');
  fs.writeFileSync(indexMdPath, renderHistoryMarkdown(indexData), 'utf8');
  return indexData.runs.find((r) => r.runId === runId) ?? entry;
}
