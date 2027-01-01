import fs from 'node:fs';
import path from 'node:path';
import { recomputeTargetsFromHistory } from './adaptive-targets.mjs';
import { createDefaultGameConfig } from './game-config.mjs';
import { listSessionFiles, loadHistoryIndex } from './history.mjs';
import { loadInbox } from './inbox.mjs';

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readText(filePath, fallback = '') {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return fallback;
  }
}

function formatLocalTime(date, tz = 'UTC') {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function extractRunNumber(filename) {
  const m = String(filename || '').match(/^run-(\d+)/i);
  return m ? Number.parseInt(m[1], 10) : -1;
}

function computeNextRunId(sessionFiles, indexData) {
  let maxNum = 0;
  for (const f of sessionFiles) {
    const n = extractRunNumber(f);
    if (n > maxNum) maxNum = n;
  }
  for (const run of indexData?.runs ?? []) {
    const n = extractRunNumber(run.runId);
    if (n > maxNum) maxNum = n;
  }
  return `run-${String(maxNum + 1).padStart(4, '0')}`;
}

export function readActiveExperiments(repoRoot, registryRelPath = 'src/data/experiments.ts') {
  const expPath = path.resolve(repoRoot, registryRelPath);
  if (!fs.existsSync(expPath)) return [];
  const raw = readText(expPath, '');
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const marker = 'export const EXPERIMENTS';
  const startIdx = stripped.indexOf(marker);
  if (startIdx < 0) return [];
  const braceStart = stripped.indexOf('{', startIdx);
  if (braceStart < 0) return [];

  const active = [];
  const idRe = /id\s*:\s*['"]([^'"]+)['"]/;
  const blockRe = /(\w+)\s*:\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g;
  const body = stripped.slice(braceStart + 1);
  let m;
  while ((m = blockRe.exec(body)) !== null) {
    const block = m[2];
    if (!/\bactive\s*:\s*true\b/.test(block)) continue;
    const idMatch = block.match(idRe);
    const id = idMatch ? idMatch[1] : m[1];
    const descMatch = block.match(/description\s*:\s*['"]([^'"]+)['"]/);
    const defaultMatch = block.match(/defaultVariant\s*:\s*['"]([^'"]+)['"]/);
    const variantsMatch = block.match(/variants\s*:\s*\[([\s\S]*?)\]/);
    const variants = [];
    if (variantsMatch) {
      const vRe = /\{\s*id\s*:\s*['"]([^'"]+)['"]\s*,\s*weight\s*:\s*(\d+)/g;
      let vm;
      while ((vm = vRe.exec(variantsMatch[1])) !== null) {
        variants.push({ id: vm[1], weight: Number(vm[2]) });
      }
    }
    active.push({
      id,
      description: descMatch ? descMatch[1] : '',
      defaultVariant: defaultMatch ? defaultMatch[1] : variants[0]?.id || 'control',
      variants,
    });
  }
  return active;
}

function readPlatformQueues(automationDir) {
  const runtimeDir = path.join(automationDir, '.runtime');
  if (!fs.existsSync(runtimeDir)) return [];
  const queues = [];
  for (const file of fs.readdirSync(runtimeDir)) {
    if (!file.endsWith('-queue.json')) continue;
    const data = readJson(path.join(runtimeDir, file), null);
    if (!data) continue;
    if (data.pending || data.activeRejection || data.lastSubmitted) {
      queues.push({
        platformId: file.replace(/-queue\.json$/, ''),
        ...data,
      });
    }
  }
  return queues;
}

export function buildContextReport(automationDir) {
  const dir = path.resolve(automationDir);
  const repoRoot = path.resolve(dir, '..');
  const autoName = path.basename(dir);
  const config = readJson(path.join(dir, 'config.json'), createDefaultGameConfig());
  const inbox = loadInbox(dir);
  const indexData = loadHistoryIndex(dir);
  const indexMd = readText(path.join(dir, 'history', 'index.md'), '_No runs recorded yet._\n');
  const sessionsDir = path.join(dir, 'history', 'sessions');
  const sessionFiles = listSessionFiles(dir);

  const inlineCount = Math.max(1, Number(config.history?.inlineRecentSessions ?? 2) || 2);
  const recentFiles = sessionFiles.slice(-inlineCount);
  const olderFiles = sessionFiles.slice(0, Math.max(0, sessionFiles.length - inlineCount));

  const now = new Date();
  const nextRunId = computeNextRunId(sessionFiles, indexData);
  const pendingDirectives = (inbox.directives ?? []).filter((d) => d.status !== 'resolved');
  const unreadAlerts = (inbox.alerts ?? []).filter((a) => !a.acknowledged);
  const tz = config.schedule?.timezone || 'UTC';

  const lines = [];
  lines.push(`# Autonomous Iteration Briefing — ${config.game?.name ?? 'Web Game'}`);
  lines.push('');
  lines.push('## Run Metadata');
  lines.push(`- **Next Run ID**: \`${nextRunId}\``);
  lines.push(`- **UTC Time**: ${now.toISOString()}`);
  lines.push(`- **Local Time (${tz})**: ${formatLocalTime(now, tz)}`);
  lines.push(`- **Schedule**: ${config.schedule?.human ?? 'Manual'} (\`${config.schedule?.cron ?? ''}\`)`);
  const preAuthPlatforms = (config.platforms ?? []).filter((p) => p.enabled && p.preAuthorizedPublish);
  lines.push(
    `- **Standing Publish Consent**: ${
      preAuthPlatforms.length > 0
        ? `YES for ${preAuthPlatforms.map((p) => p.name || p.id).join(', ')} (once all tests/builds/checks pass)`
        : 'NONE configured yet'
    }`
  );
  lines.push('');

  const { updatedTargets } = recomputeTargetsFromHistory(config, indexData.runs ?? []);
  lines.push('## Metric Targets (No Stop Condition)');
  for (const [, target] of Object.entries(updatedTargets ?? {})) {
    const extra = Array.isArray(target.includes) && target.includes.length
      ? ` (includes: ${target.includes.join(', ')})`
      : '';
    lines.push(`- **${target.label}**: \`${target.operator} ${target.value} ${target.unit}\`${extra}`);
  }
  lines.push('');

  lines.push('## Guardrails');
  const g = config.guardrails ?? {};
  lines.push(`- Anti-bloat & anti-UI-clutter: \`${Boolean(g.preventFeatureBloatAndUiClutter)}\``);
  lines.push(`- Check history for oscillation: \`${Boolean(g.checkHistoryForOscillation)}\``);
  lines.push(`- Mandatory A/B test for significant changes: \`${Boolean(g.requireAbTestForSignificantChanges)}\` (max ${Number(g.maxActiveExperiments ?? 5)} active)`);
  if (g.lowTrafficMode) {
    lines.push(`- Low-traffic operating mode: \`true\` (directional calls from ~${Number(g.lowTrafficMinReadoutSessions ?? 10)}–20 exposed sessions + session facts)`);
  }
  lines.push(`- Intense effort standard: \`${Boolean(g.requireIntenseEffort)}\` (minimum \`${Number(g.minEffortMinutes ?? config.runner?.minEffortMinutes ?? 15)}\` minutes)`);
  lines.push(`- Conservative major changes: \`${Boolean(g.requireConservativeMajorChanges)}\``);
  lines.push(`- Alert Inbox on major changes (proceed without waiting): \`${Boolean(g.alertInboxOnMajorChanges)}\``);
  lines.push(`- Require tests & build before publish: \`${Boolean(g.requireTestsBeforePublish)}\``);
  lines.push('');

  const baselineFile = readJson(path.join(dir, 'history', 'daily-players-baseline.json'), null);
  const bm = baselineFile?.metrics || null;
  if (bm && typeof bm === 'object') {
    const entries = Object.entries(bm).filter(
      ([k, v]) =>
        ['adShowsPerPlay', 'avgPlaytimeMinutes', 'bounceRatePercent', 'retentionPercent'].includes(k) &&
        typeof v === 'number' &&
        Number.isFinite(v)
    );
    if (entries.length > 0) {
      const summary = entries.map(([k, v]) => `${k}=${v}`).join(', ');
      lines.push('## Starting Baseline Metrics');
      lines.push(`- Source: \`${baselineFile.source || 'baseline'}\` (${summary})`);
      lines.push('');
    }
  }

  lines.push('## Commands');
  const cmds = config.commands || {};
  if (cmds.test) lines.push(`- Test: \`${cmds.test}\``);
  if (cmds.build) lines.push(`- Build: \`${cmds.build}\``);
  if (cmds.e2e) lines.push(`- E2E: \`${cmds.e2e}\``);
  lines.push('');

  lines.push('## Enabled Platforms');
  const enabledPlatforms = (config.platforms ?? []).filter((p) => p.enabled);
  if (enabledPlatforms.length === 0) {
    lines.push('_None enabled yet._');
  } else {
    for (const p of enabledPlatforms) {
      const idStr = p.applicationId ?? p.gameId ?? 'n/a';
      lines.push(
        `- **${p.name}** (\`${p.id}\`): id=\`${idStr}\`, preAuthorizedPublish=\`${Boolean(
          p.preAuthorizedPublish
        )}\`${p.playbook ? `, playbook=\`${p.playbook}\`` : ''}`
      );
    }
  }
  lines.push('');

  const expPath = config.experiments?.registryPath || 'src/data/experiments.ts';
  const activeExperiments = readActiveExperiments(repoRoot, expPath);
  lines.push(`## Active A/B Experiments (\`${expPath}\`)`);
  if (activeExperiments.length === 0) {
    lines.push('_None active._');
  } else {
    for (const exp of activeExperiments) {
      const arms = exp.variants.map((v) => `${v.id} (${v.weight}%)`).join(' / ');
      lines.push(`- **\`${exp.id}\`**${arms ? ` — ${arms}` : ''}${exp.description ? `: ${exp.description}` : ''}`);
    }
  }
  lines.push('');

  const queues = readPlatformQueues(dir);
  if (queues.length > 0) {
    lines.push('## Platform Review Queues & Rejections');
    for (const q of queues) {
      lines.push(`### ${q.platformId}`);
      lines.push(`- **Portal State**: \`${q.lastKnownPortalState || 'unknown'}\``);
      if (q.lastSubmitted) {
        lines.push(`- **Last Submitted**: \`v${q.lastSubmitted.appVersion || '?'}\` (\`${q.lastSubmitted.versionCode || 'n/a'}\`)`);
      }
      if (q.pending) {
        const paused = q.pending.pausedReason ? ` — PAUSED (\`${q.pending.pausedReason}\`)` : ' — waiting for review completion';
        lines.push(`- **Queued Build**: \`v${q.pending.appVersion || '?'}\`${paused}`);
      }
      if (q.activeRejection) {
        lines.push(`- **ACTIVE REJECTION (\`${q.activeRejection.rejectionKey}\`)**: ${q.activeRejection.summary}`);
      }
    }
    lines.push('');
  }

  lines.push('## Pending Developer Directives (Handle FIRST)');
  if (pendingDirectives.length === 0) {
    lines.push('_None pending._');
  } else {
    for (const d of pendingDirectives) {
      const rel = d.relatedAlertId ? ` (related alert: \`${d.relatedAlertId}\`)` : '';
      lines.push(`- **[\`${d.id}\`]** (${d.createdAt ?? 'unknown'})${rel}: ${d.text}`);
    }
  }
  lines.push('');

  lines.push(`## Unread Inbox Alerts (${unreadAlerts.length})`);
  if (unreadAlerts.length === 0) {
    lines.push('_No unread alerts._');
  } else {
    for (const a of unreadAlerts) {
      lines.push(
        `- **[\`${String(a.severity ?? 'info').toUpperCase()}\`]** \`${a.id}\` — ${a.title} (${a.version ? `v${a.version}` : 'no version'}${a.commit ? `, ${a.commit}` : ''})`
      );
    }
  }
  lines.push('');

  const measuredOutcomes = [];
  const awaitingOutcome = [];
  for (const a of inbox.alerts ?? []) {
    if (Array.isArray(a.outcomes) && a.outcomes.length > 0) {
      for (const o of a.outcomes) measuredOutcomes.push({ alert: a, outcome: o });
    } else if (a.commit && a.version && a.runId && a.runId !== 'run-0000') {
      awaitingOutcome.push(a);
    }
  }

  lines.push("## Measured Outcomes (What Worked & What Didn't)");
  if (measuredOutcomes.length === 0) {
    lines.push('_No measured outcomes recorded yet._');
  } else {
    for (const { alert, outcome } of measuredOutcomes.slice(0, 12)) {
      const verdict = String(outcome.verdict ?? 'inconclusive').toUpperCase();
      lines.push(`- **[${verdict}]** \`${alert.id}\` (${alert.runId || '-'}, v${alert.version || '-'}): ${outcome.headline}`);
    }
  }
  lines.push('');

  lines.push('## Shipped Messages Awaiting Impact Readout');
  if (awaitingOutcome.length === 0) {
    lines.push('_None awaiting readout._');
  } else {
    lines.push('Record measured impact with `coinbox inbox add-outcome <alert-id> ...`:');
    for (const a of awaitingOutcome.slice(0, 8)) {
      lines.push(`- \`${a.id}\` (\`${a.runId}\`, v${a.version}) — ${a.title}`);
    }
  }
  lines.push('');

  lines.push('## Compact History Index (All Runs)');
  lines.push(indexMd.trim());
  lines.push('');

  lines.push(`## Recent Full Sessions (Last ${recentFiles.length} of ${sessionFiles.length} Inlined)`);
  if (recentFiles.length === 0) {
    lines.push('_No session reports found yet._');
  } else {
    for (const file of recentFiles) {
      const fullPath = path.join(sessionsDir, file);
      const relPath = path.relative(repoRoot, fullPath);
      lines.push('');
      lines.push(`### Session File: \`${relPath}\``);
      lines.push('---');
      lines.push(readText(fullPath).trim());
      lines.push('---');
    }
  }
  lines.push('');

  lines.push('## Older Sessions (NOT Inlined — Read On Demand Only)');
  if (olderFiles.length === 0) {
    lines.push('_None._');
  } else {
    lines.push('Read any of these only if `history/index.md` indicates it touched the area you are modifying:');
    for (const file of olderFiles) {
      lines.push(`- \`${autoName}/history/sessions/${file}\``);
    }
  }
  lines.push('');

  return lines.join('\n');
}
