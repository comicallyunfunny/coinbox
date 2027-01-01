import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
}

function readGameName(automationDir, fallback = 'Web Game') {
  try {
    const cfgPath = path.join(automationDir, 'config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg?.game?.name) return String(cfg.game.name);
    }
  } catch {
    // ignore
  }
  return fallback;
}

export function loadInbox(automationDir) {
  const jsonPath = path.join(automationDir, 'inbox.json');
  if (!fs.existsSync(jsonPath)) {
    return { version: 1, alerts: [], directives: [] };
  }
  const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  return {
    version: 1,
    alerts: Array.isArray(data.alerts) ? data.alerts : [],
    directives: Array.isArray(data.directives) ? data.directives : [],
  };
}

export function renderInboxMarkdown(inbox, gameName = 'Web Game') {
  const unread = inbox.alerts.filter((a) => !a.acknowledged);
  const read = inbox.alerts.filter((a) => a.acknowledged);
  const pendingDir = inbox.directives.filter((d) => d.status !== 'resolved');
  const resolvedDir = inbox.directives.filter((d) => d.status === 'resolved');

  const lines = [
    `# ${gameName} — Autonomous Agent Inbox`,
    '',
    '> Synced automatically from `inbox.json`. Open the visual dashboard anytime with `coinbox`.',
    '',
    `## Pending Directives for Next Run (${pendingDir.length})`,
    '',
  ];

  if (pendingDir.length === 0) {
    lines.push('_No pending directives._');
  } else {
    for (const d of pendingDir) {
      const rel = d.relatedAlertId ? ` (re: \`${d.relatedAlertId}\`)` : '';
      lines.push(`- [ ] **\`${d.id}\`** (${d.createdAt})${rel}: ${d.text}`);
    }
  }

  lines.push('', `## Unread Alerts (${unread.length})`, '');
  if (unread.length === 0) {
    lines.push('_All caught up! No unread alerts._');
  } else {
    for (const a of unread) {
      const sev = String(a.severity || 'info').toUpperCase();
      lines.push(`### [${sev}] ${a.title}`);
      lines.push(`- **ID**: \`${a.id}\` | **Created**: ${a.createdAt}`);
      if (a.runId || a.version || a.commit) {
        lines.push(
          `- **Run**: \`${a.runId || '-'}\` | **Version**: \`${a.version || '-'}\` | **Commit**: \`${a.commit || '-'}\``
        );
      }
      if (a.summary) lines.push(`- **Summary**: ${a.summary}`);
      if (a.why) lines.push(`- **Why**: ${a.why}`);
      if (Array.isArray(a.files) && a.files.length) {
        lines.push(`- **Files**: ${a.files.map((f) => `\`${f}\``).join(', ')}`);
      }
      if (Array.isArray(a.outcomes) && a.outcomes.length) {
        lines.push('');
        for (const o of a.outcomes) {
          const verdict = String(o.verdict || 'inconclusive').toUpperCase();
          const kind = o.kind === 'ab_test' ? 'A/B Test' : 'Before vs After';
          const ver = o.versionMeasured ? ` · v${o.versionMeasured}` : '';
          lines.push(
            `> **Measured Impact [${verdict} · ${kind} · ${o.recordedByRun || '-'}${ver}]**: ${o.headline}${o.details ? ` — ${o.details}` : ''}`
          );
        }
      }
      if (a.body) {
        lines.push('', a.body.trim(), '');
      }
      if (a.revertCommand) {
        lines.push(`- **Revert**: \`${a.revertCommand}\``);
      }
      if (Array.isArray(a.screenshots) && a.screenshots.length) {
        lines.push('- **Visual Changes (Before / After)**:');
        for (const s of a.screenshots) {
          const rel = String(s.path || '').replace(/^(\.coinbox|automation)\//, '');
          lines.push(`  - ![${s.label || 'Screenshot'}](${rel})`);
        }
      }
      lines.push('');
    }
  }

  if (read.length > 0) {
    lines.push(`## Acknowledged Alerts (${read.length})`, '');
    for (const a of read) {
      const sev = String(a.severity || 'info').toUpperCase();
      lines.push(`- [x] **[${sev}]** \`${a.id}\` — ${a.title} (${a.runId || a.createdAt})`);
    }
    lines.push('');
  }

  if (resolvedDir.length > 0) {
    lines.push(`## Resolved Directives (${resolvedDir.length})`, '');
    for (const d of resolvedDir) {
      lines.push(
        `- [x] **\`${d.id}\`**: ${d.text} — _${d.resolution || 'resolved'}_ (${d.resolvedAt || ''})`
      );
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function saveInbox(inbox, automationDir, gameName) {
  fs.mkdirSync(automationDir, { recursive: true });
  const jsonPath = path.join(automationDir, 'inbox.json');
  const mdPath = path.join(automationDir, 'INBOX.md');
  const title = gameName || readGameName(automationDir);
  fs.writeFileSync(jsonPath, `${JSON.stringify(inbox, null, 2)}\n`, 'utf8');
  fs.writeFileSync(mdPath, renderInboxMarkdown(inbox, title), 'utf8');
  return inbox;
}

function parseScreenshots(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const eq = entry.indexOf('=');
      if (eq > 0) {
        return { label: entry.slice(0, eq).trim(), path: entry.slice(eq + 1).trim() };
      }
      return { label: path.basename(entry), path: entry };
    })
    .filter((s) => s.path);
}

export function addAlert(opts, automationDir) {
  const inbox = loadInbox(automationDir);
  const files = opts.files
    ? Array.isArray(opts.files)
      ? opts.files
      : String(opts.files).split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const screenshots = Array.isArray(opts.screenshots)
    ? opts.screenshots
    : parseScreenshots(opts.screenshots);
  let body = typeof opts.body === 'string' ? opts.body : '';
  const bodyFile = opts['body-file'] || opts.bodyFile;
  if (bodyFile) {
    body = fs.readFileSync(path.resolve(bodyFile), 'utf8');
  }
  const alert = {
    id: opts.id || makeId('alert'),
    severity: ['major', 'blocker', 'info'].includes(opts.severity) ? opts.severity : 'info',
    title: opts.title || 'Untitled alert',
    summary: opts.summary || '',
    why: opts.why || '',
    body,
    runId: opts.run || opts.runId || '',
    version: opts.version || '',
    commit: opts.commit || '',
    files,
    screenshots,
    outcomes: [],
    revertCommand:
      opts.revert ||
      opts.revertCommand ||
      (opts.commit ? `git revert --no-edit ${opts.commit}` : ''),
    acknowledged: false,
    createdAt: new Date().toISOString(),
  };
  inbox.alerts.unshift(alert);
  saveInbox(inbox, automationDir);
  return alert;
}

export function setAlertAck(alertId, acknowledged, automationDir) {
  const inbox = loadInbox(automationDir);
  const alert = inbox.alerts.find((a) => a.id === alertId);
  if (!alert) throw new Error(`Alert not found: ${alertId}`);
  alert.acknowledged = Boolean(acknowledged);
  alert.acknowledgedAt = alert.acknowledged ? new Date().toISOString() : null;
  saveInbox(inbox, automationDir);
  return alert;
}

export function addDirective(opts, automationDir) {
  const text = String(opts.text ?? '').trim();
  if (!text) throw new Error('Directive text is required');
  const inbox = loadInbox(automationDir);
  const directive = {
    id: opts.id || makeId('dir'),
    text,
    relatedAlertId: opts['related-alert'] || opts.relatedAlertId || null,
    status: 'pending',
    createdAt: new Date().toISOString(),
    resolvedAt: null,
    resolution: null,
  };
  inbox.directives.unshift(directive);
  saveInbox(inbox, automationDir);
  return directive;
}

export function addOutcome(alertId, opts, automationDir) {
  const headline = String(opts.headline ?? '').trim();
  if (!headline) throw new Error('Outcome headline is required');
  const inbox = loadInbox(automationDir);
  const alert = inbox.alerts.find((a) => a.id === alertId);
  if (!alert) throw new Error(`Alert not found: ${alertId}`);
  if (!Array.isArray(alert.outcomes)) alert.outcomes = [];

  const verdictRaw = String(opts.verdict || 'inconclusive').toLowerCase();
  const verdict = ['win', 'loss', 'mixed', 'inconclusive'].includes(verdictRaw)
    ? verdictRaw
    : 'inconclusive';
  const kind = opts.kind === 'ab_test' ? 'ab_test' : 'before_after';

  const outcome = {
    id: opts.id || makeId('out'),
    recordedByRun: opts.run || opts.recordedByRun || '',
    versionMeasured: opts.version || opts.versionMeasured || '',
    kind,
    verdict,
    headline,
    details: String(opts.details || '').trim(),
    recordedAt: new Date().toISOString(),
  };
  alert.outcomes.push(outcome);
  saveInbox(inbox, automationDir);
  return { alert, outcome };
}

export function resolveDirective(directiveId, resolution = '', automationDir) {
  const inbox = loadInbox(automationDir);
  const dir = inbox.directives.find((d) => d.id === directiveId);
  if (!dir) throw new Error(`Directive not found: ${directiveId}`);
  dir.status = 'resolved';
  dir.resolvedAt = new Date().toISOString();
  dir.resolution = resolution || 'Completed';
  saveInbox(inbox, automationDir);
  return dir;
}

export function mergeLocalInboxEdits(remoteInbox, localInbox) {
  const remoteAlerts = Array.isArray(remoteInbox?.alerts) ? remoteInbox.alerts : [];
  const localAlerts = Array.isArray(localInbox?.alerts) ? localInbox.alerts : [];
  const remoteDirs = Array.isArray(remoteInbox?.directives) ? remoteInbox.directives : [];
  const localDirs = Array.isArray(localInbox?.directives) ? localInbox.directives : [];

  const localAlertById = new Map(localAlerts.map((a) => [a.id, a]));
  const localDirById = new Map(localDirs.map((d) => [d.id, d]));

  const mergedAlerts = remoteAlerts.map((ra) => {
    const la = localAlertById.get(ra.id);
    if (!la) return ra;
    const next = { ...ra };
    if (la.acknowledged !== undefined) {
      next.acknowledged = Boolean(la.acknowledged);
      if (la.acknowledgedAt) next.acknowledgedAt = la.acknowledgedAt;
      else if (!la.acknowledged) delete next.acknowledgedAt;
    }
    return next;
  });

  const seenDirIds = new Set();
  const mergedDirs = remoteDirs.map((rd) => {
    seenDirIds.add(rd.id);
    if (rd.status === 'resolved') return rd;
    const ld = localDirById.get(rd.id);
    if (ld && ld.status === 'resolved') return ld;
    return rd;
  });
  for (const ld of localDirs) {
    if (!seenDirIds.has(ld.id)) {
      mergedDirs.push(ld);
    }
  }

  return { version: 1, alerts: mergedAlerts, directives: mergedDirs };
}
