import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // ignore on unsupported filesystems
  }
}

export function getPlatformQueuePaths(automationDir, platformId) {
  const resolved = path.resolve(automationDir);
  const runtimeDir = path.join(resolved, '.runtime');
  const queueDir = path.join(runtimeDir, `${platformId}-queue`);
  return {
    automationDir: resolved,
    repoRoot: path.resolve(resolved, '..'),
    runtimeDir,
    queueDir,
    queuePath: path.join(runtimeDir, `${platformId}-queue.json`),
    queuedZipPath: path.join(queueDir, 'latest.zip'),
  };
}

export function loadPlatformQueue(automationDir, platformId) {
  const { queuePath } = getPlatformQueuePaths(automationDir, platformId);
  const raw = readJsonSafe(queuePath, null);
  return {
    version: 1,
    platformId,
    lastKnownPortalState: raw?.lastKnownPortalState || 'unknown',
    lastCheck: raw?.lastCheck || null,
    lastSubmitted: raw?.lastSubmitted || null,
    lastAuthAlertState: raw?.lastAuthAlertState || null,
    pending: raw?.pending || null,
    activeRejection: raw?.activeRejection || null,
    handledRejections: Array.isArray(raw?.handledRejections) ? raw.handledRejections : [],
  };
}

export function savePlatformQueue(automationDir, platformId, queue) {
  const { queuePath } = getPlatformQueuePaths(automationDir, platformId);
  writeJsonSafe(queuePath, { ...queue, version: 1, platformId }, 0o600);
  return queue;
}

export function enqueuePlatformBuild(
  automationDir,
  platformId,
  { zipPath, appVersion = '', commit = '', runId = '', notes = '', pausedReason = null, fixesRejectionKey = null } = {}
) {
  const paths = getPlatformQueuePaths(automationDir, platformId);
  const resolvedZip = path.isAbsolute(zipPath) ? zipPath : path.resolve(paths.repoRoot, zipPath);
  if (!fs.existsSync(resolvedZip)) {
    throw new Error(`Build archive not found: ${resolvedZip}`);
  }
  fs.mkdirSync(paths.queueDir, { recursive: true, mode: 0o700 });
  const tmpZip = `${paths.queuedZipPath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
  if (path.resolve(resolvedZip) !== path.resolve(paths.queuedZipPath)) {
    fs.copyFileSync(resolvedZip, tmpZip);
    fs.renameSync(tmpZip, paths.queuedZipPath);
  }

  const queue = loadPlatformQueue(automationDir, platformId);
  const prevVersion = queue.pending?.appVersion ? String(queue.pending.appVersion).trim() : '';
  const prevSuperseded = Array.isArray(queue.pending?.supersededVersions)
    ? queue.pending.supersededVersions
    : [];
  const nextVersion = String(appVersion || '').trim();
  const supersededVersions =
    prevVersion && prevVersion !== nextVersion
      ? [...prevSuperseded, prevVersion].slice(-20)
      : prevSuperseded;

  queue.pending = {
    appVersion: nextVersion,
    commit: String(commit || '').trim(),
    runId: String(runId || '').trim(),
    notes: String(notes || '').slice(0, 500),
    zipPath: paths.queuedZipPath,
    zipSize: fs.statSync(resolvedZip).size,
    queuedAt: new Date().toISOString(),
    attempts: 0,
    pausedReason: pausedReason || null,
    fixesRejectionKey: fixesRejectionKey || null,
    supersededVersions,
  };
  savePlatformQueue(automationDir, platformId, queue);
  return { queue, pending: queue.pending };
}

export function clearPlatformPendingQueue(automationDir, platformId) {
  const paths = getPlatformQueuePaths(automationDir, platformId);
  const queue = loadPlatformQueue(automationDir, platformId);
  queue.pending = null;
  savePlatformQueue(automationDir, platformId, queue);
  try {
    if (fs.existsSync(paths.queuedZipPath)) fs.unlinkSync(paths.queuedZipPath);
  } catch {
    // ignore
  }
  return queue;
}
