#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { addAlert } from '../core/inbox.mjs';
import { isPlaygamaConfigured, PlaygamaMcpClient } from './playgama-mcp.mjs';
import { resolvePlaygamaApplicationId } from './playgama-telemetry.mjs';
import {
  evaluateRejectionAutoFix,
  loadWatchState,
  recordPlatformApprovalMilestone,
  recordPlatformRejection,
  saveWatchState,
} from './watch-state.mjs';

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function makeRejectionKey(phase, code, detail = '') {
  const norm = `${phase}|${code}|${String(detail).toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 300)}`;
  return `pg-${crypto.createHash('sha256').update(norm).digest('hex').slice(0, 14)}`;
}

/**
 * Normalizes MCP tool responses (content text JSON, structuredContent, or plain objects).
 */
export function parseMcpToolPayload(result) {
  if (result == null) return null;
  if (result.isError) {
    const errText = Array.isArray(result.content)
      ? result.content.map((c) => c?.text || '').filter(Boolean).join('\n')
      : String(result.error || 'MCP tool error');
    const err = new Error(errText || 'Playgama MCP tool returned an error');
    err.isMcpError = true;
    throw err;
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  if (Array.isArray(result.content)) {
    const textChunk = result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string');
    if (textChunk) {
      try {
        return JSON.parse(textChunk.text);
      } catch {
        return { text: textChunk.text };
      }
    }
  }
  return result;
}

function pickLatestArchiveId({ application, launchSteps, publications }) {
  if (launchSteps?.archiveId) return String(launchSteps.archiveId);
  if (Array.isArray(application?.archives) && application.archives.length > 0) {
    const sorted = [...application.archives].sort((a, b) => {
      const ta = Date.parse(a?.createdAt || a?.uploadedAt || 0) || 0;
      const tb = Date.parse(b?.createdAt || b?.uploadedAt || 0) || 0;
      return tb - ta;
    });
    const id = sorted[0]?.id || sorted[0]?.archiveId;
    if (id) return String(id);
  }
  if (Array.isArray(publications) && publications.length > 0) {
    const archId = publications[0]?.archive?.id || publications[0]?.archiveId;
    if (archId) return String(archId);
  }
  if (application?.activeArchives?.PLAYGAMA?.id) return String(application.activeArchives.PLAYGAMA.id);
  if (application?.activeArchives?.PLAYGAMA_SANDBOX?.id) return String(application.activeArchives.PLAYGAMA_SANDBOX.id);
  return '';
}

function findPublication(publications, platformKey) {
  const list = Array.isArray(publications)
    ? publications
    : Array.isArray(publications?.publications)
    ? publications.publications
    : Array.isArray(publications?.items)
    ? publications.items
    : [];
  const matches = list.filter((p) => String(p?.platform || '').toUpperCase() === platformKey);
  if (!matches.length) return null;
  matches.sort((a, b) => {
    const ta = Date.parse(a?.updatedAt || a?.startedAt || 0) || 0;
    const tb = Date.parse(b?.updatedAt || b?.startedAt || 0) || 0;
    return tb - ta;
  });
  return matches[0];
}

function getLatestModerationTask(moderationComments) {
  const list = Array.isArray(moderationComments)
    ? moderationComments
    : Array.isArray(moderationComments?.tasks)
    ? moderationComments.tasks
    : Array.isArray(moderationComments?.items)
    ? moderationComments.items
    : [];
  if (!list.length) return null;
  return list[0];
}

function extractModerationText(task) {
  if (!task || typeof task !== 'object') return '';
  const parts = [];
  if (typeof task.message === 'string' && task.message.trim()) parts.push(task.message.trim());
  if (typeof task.reason === 'string' && task.reason.trim()) parts.push(task.reason.trim());
  if (typeof task.verdictMessage === 'string' && task.verdictMessage.trim()) parts.push(task.verdictMessage.trim());
  const comments = Array.isArray(task.comments)
    ? task.comments
    : Array.isArray(task.messages)
    ? task.messages
    : [];
  for (const c of comments.slice(0, 5)) {
    const text = typeof c === 'string' ? c.trim() : String(c?.text || c?.body || c?.message || '').trim();
    if (text) parts.push(text);
  }
  return parts.join('\n').slice(0, 800);
}

/**
 * Pure 4-phase Playgama approval & rejection classifier grounded in Playgama MCP contracts.
 */
export function classifyPlaygamaMultiPhaseState({
  application = null,
  launchSteps = null,
  archiveStatus = null,
  qualificationState = null,
  submissionState = null,
  publications = null,
  moderationComments = null,
  archiveId = '',
} = {}) {
  const sandboxPub = findPublication(publications, 'PLAYGAMA_SANDBOX');
  const catalogPub = findPublication(publications, 'PLAYGAMA');
  const latestTask = getLatestModerationTask(moderationComments);
  const autoReviewPlatforms = Array.isArray(application?.autoReviewPlatforms) ? application.autoReviewPlatforms : [];
  const isCatalogLive =
    catalogPub?.status === 'PUBLISHED' ||
    Boolean(application?.activeArchives?.PLAYGAMA) ||
    autoReviewPlatforms.length > 0;

  const milestones = [];
  let rejection = null;

  // --- Phase 1: Archive QA ---
  let archivePhase = { id: 'archive_qa', label: 'Archive QA', status: 'pending', detail: '' };
  if (archiveStatus && typeof archiveStatus === 'object') {
    const processing = String(archiveStatus.processing || '').toUpperCase();
    const stateStatus = String(archiveStatus.state?.status || '').toUpperCase();
    const stateReason = String(archiveStatus.state?.reason || '').trim();
    const stateMsg = String(archiveStatus.state?.message || '').trim();
    if (processing === 'FAILED') {
      const code = String(archiveStatus.errorCode || 'ARCHIVE_UNPACK_FAILED');
      const summary = String(archiveStatus.errorMessage || 'Archive unpacking failed on Playgama.').trim();
      archivePhase = { id: 'archive_qa', label: 'Archive QA', status: 'rejected', detail: summary };
      rejection = {
        phase: 'archive_qa',
        code,
        summary,
        fixable: true,
        rejectionKey: makeRejectionKey('archive_qa', code, summary),
      };
    } else if (processing === 'PENDING' || stateStatus === 'CHECKING') {
      archivePhase = { id: 'archive_qa', label: 'Archive QA', status: 'active', detail: 'Playgama is checking the uploaded archive.' };
    } else if (stateStatus === 'PROBLEM') {
      const code = stateReason || 'ARCHIVE_PROBLEM';
      const summary = stateMsg || `Archive check reported ${code}.`;
      archivePhase = { id: 'archive_qa', label: 'Archive QA', status: 'rejected', detail: summary };
      rejection = {
        phase: 'archive_qa',
        code,
        summary,
        fixable: true,
        rejectionKey: makeRejectionKey('archive_qa', code, summary),
      };
    } else if (stateStatus === 'NOT_CHECKED') {
      archivePhase = {
        id: 'archive_qa',
        label: 'Archive QA',
        status: 'active',
        detail: stateMsg || 'Archive check was inconclusive; retry status check.',
      };
    } else if (stateStatus === 'PASSED' || (processing === 'DONE' && !stateStatus)) {
      archivePhase = { id: 'archive_qa', label: 'Archive QA', status: 'passed', detail: archiveId ? `Archive ${archiveId} passed QA.` : 'Archive passed QA.' };
    }
  } else if (isCatalogLive) {
    archivePhase = { id: 'archive_qa', label: 'Archive QA', status: 'passed', detail: 'Live catalog archive active.' };
  }

  // --- Phase 2: Qualification ---
  let qualPhase = { id: 'qualification', label: 'Qualification', status: 'pending', detail: '' };
  const siteStatus = String(qualificationState?.site?.status || '').toUpperCase();
  const contentCheck = String(qualificationState?.contentCheck || '').toUpperCase();
  const contentCheckMsg = String(qualificationState?.contentCheckMessage || '').trim();
  const verdictHandoverOff = Boolean(qualificationState?.verdictHandoverOff);

  if (siteStatus === 'BLOCKED') {
    const summary = 'Playgama blocked this game’s qualification page. Only Playgama support can reopen it.';
    qualPhase = { id: 'qualification', label: 'Qualification', status: 'blocked', detail: summary };
    if (!rejection) {
      rejection = {
        phase: 'qualification',
        code: 'QUALIFICATION_SITE_BLOCKED',
        summary,
        fixable: false,
        rejectionKey: makeRejectionKey('qualification', 'QUALIFICATION_SITE_BLOCKED', summary),
      };
    }
  } else if (contentCheck === 'BAD_CONTENT_QUALITY') {
    const summary =
      contentCheckMsg ||
      'Playgama content review marked this game as BAD_CONTENT_QUALITY. No new build of this game changes this verdict.';
    qualPhase = { id: 'qualification', label: 'Qualification', status: 'rejected', detail: summary };
    if (!rejection) {
      rejection = {
        phase: 'qualification',
        code: 'BAD_CONTENT_QUALITY',
        summary,
        fixable: false,
        rejectionKey: makeRejectionKey('qualification', 'BAD_CONTENT_QUALITY', summary),
      };
    }
  } else if (contentCheck === 'LOAD_FAILED') {
    const summary =
      contentCheckMsg ||
      'Playgama reviewer could not load or start gameplay on the qualification page. Fix loading/Play flow, upload a new build, and republish.';
    qualPhase = { id: 'qualification', label: 'Qualification', status: 'rejected', detail: summary };
    if (!rejection) {
      rejection = {
        phase: 'qualification',
        code: 'LOAD_FAILED',
        summary,
        fixable: true,
        rejectionKey: makeRejectionKey('qualification', 'LOAD_FAILED', qualificationState?.contentCheckFailedAt || summary),
      };
    }
  } else if (sandboxPub?.status === 'FAILED') {
    const summary = 'Qualification sandbox publication failed on Playgama. A new publish starts over.';
    qualPhase = { id: 'qualification', label: 'Qualification', status: 'rejected', detail: summary };
    if (!rejection) {
      rejection = {
        phase: 'qualification',
        code: 'SANDBOX_PUBLISH_FAILED',
        summary,
        fixable: true,
        rejectionKey: makeRejectionKey('qualification', 'SANDBOX_PUBLISH_FAILED', sandboxPub.releaseId || sandboxPub.id || summary),
      };
    }
  } else if (contentCheck === 'PASSED' || isCatalogLive) {
    qualPhase = {
      id: 'qualification',
      label: 'Qualification',
      status: 'passed',
      detail: isCatalogLive ? 'Graduated to catalog.' : 'Content check passed.',
    };
    if (contentCheck === 'PASSED') {
      milestones.push({
        key: 'playgama:qualification:content_passed',
        severity: 'info',
        title: 'Playgama Qualification Content Check Passed',
        summary: 'Playgama finished reviewing the qualification build and marked contentCheck PASSED.',
        why: 'Multi-phase Playgama watcher detected a qualification milestone.',
        body: (qualificationState?.site?.url || qualificationState?.site?.link)
          ? `**Qualification Page**: ${qualificationState.site.url || qualificationState.site.link}`
          : '',
      });
    }
  } else if (contentCheck === 'WAITING' || sandboxPub?.status === 'IN_PROGRESS' || qualificationState?.site?.url || qualificationState?.site?.link) {
    qualPhase = {
      id: 'qualification',
      label: 'Qualification',
      status: 'active',
      detail:
        sandboxPub?.status === 'IN_PROGRESS'
          ? 'Publishing qualification sandbox build...'
          : contentCheck === 'WAITING'
          ? 'Waiting on Playgama qualification content check (~1 business day).'
          : 'Qualification page is live; building traffic/targets.',
    };
  }

  // --- Phase 3: Catalog Moderation ---
  let modPhase = { id: 'moderation', label: 'Moderation', status: 'pending', detail: '' };
  const subReason = String(submissionState?.reason || '').toUpperCase();
  const subMsg = String(submissionState?.message || '').trim();
  const taskStatus = String(latestTask?.status || latestTask?.state || '').toUpperCase();
  const taskNotes = extractModerationText(latestTask);
  const taskUpdatedAt = String(latestTask?.updatedAt || latestTask?.createdAt || '');
  const catalogPublishedAtMs = Date.parse(catalogPub?.updatedAt || catalogPub?.startedAt || 0) || 0;
  const taskUpdatedAtMs = Date.parse(taskUpdatedAt || 0) || 0;
  const taskIsNewerThanLive = !catalogPublishedAtMs || !taskUpdatedAtMs || taskUpdatedAtMs > catalogPublishedAtMs;

  if (subReason === 'ORGANIZATION_BANNED') {
    const summary = subMsg || 'Organization is banned from Playgama moderation.';
    modPhase = { id: 'moderation', label: 'Moderation', status: 'blocked', detail: summary };
    if (!rejection) {
      rejection = {
        phase: 'moderation',
        code: 'ORGANIZATION_BANNED',
        summary,
        fixable: false,
        rejectionKey: makeRejectionKey('moderation', 'ORGANIZATION_BANNED', summary),
      };
    }
  } else if (
    taskIsNewerThanLive &&
    /(REJECT|DECLIN|POSTPON|CHANGES_REQUESTED|NEED.*FIX|FAIL)/i.test(taskStatus)
  ) {
    const summary = taskNotes || subMsg || `Moderation task returned status ${taskStatus}.`;
    modPhase = { id: 'moderation', label: 'Moderation', status: 'rejected', detail: summary };
    if (!rejection) {
      rejection = {
        phase: 'moderation',
        code: taskStatus || 'MODERATION_REJECTED',
        summary,
        fixable: true,
        rejectionKey: makeRejectionKey('moderation', taskStatus, `${taskUpdatedAt}|${summary}`),
      };
    }
  } else if (isCatalogLive) {
    modPhase = { id: 'moderation', label: 'Moderation', status: 'passed', detail: 'Approved for Playgama catalog.' };
  } else if (/(PENDING|IN_REVIEW|REVIEW|OPEN|WAITING|MODERATION)/i.test(taskStatus)) {
    modPhase = {
      id: 'moderation',
      label: 'Moderation',
      status: 'active',
      detail: `In moderation review (${taskStatus}).`,
    };
  } else if (submissionState?.catalogAvailable === true || submissionState?.allowed === true) {
    modPhase = {
      id: 'moderation',
      label: 'Moderation',
      status: 'active',
      detail: verdictHandoverOff
        ? 'Eligible for catalog review (handover off — submit manually in Playgama Console).'
        : 'Eligible for Playgama catalog moderation.',
    };
    milestones.push({
      key: 'playgama:moderation:eligible',
      severity: 'info',
      title: 'Playgama Game Ready for Catalog Moderation',
      summary: verdictHandoverOff
        ? 'Qualification targets open moderation, but handover is turned off — submit manually in the Playgama console.'
        : 'Playgama reports this game is eligible for catalog moderation.',
      why: 'Multi-phase Playgama watcher detected moderation eligibility.',
      body: subMsg ? `**Details**: ${subMsg}` : '',
    });
  } else if (subReason === 'COOLDOWN' || subReason.includes('COOLDOWN')) {
    const summary = subMsg || 'Game is in a moderation cooldown after a failed review.';
    modPhase = { id: 'moderation', label: 'Moderation', status: 'rejected', detail: summary };
    if (!rejection) {
      rejection = {
        phase: 'moderation',
        code: subReason,
        summary,
        fixable: true,
        rejectionKey: makeRejectionKey('moderation', subReason, summary),
      };
    }
  } else if (subMsg) {
    modPhase = { id: 'moderation', label: 'Moderation', status: 'pending', detail: subMsg };
  }

  // --- Phase 4: Catalog Live ---
  let livePhase = { id: 'catalog_live', label: 'Catalog Live', status: 'pending', detail: '' };
  if (catalogPub?.status === 'FAILED') {
    const summary = 'Playgama catalog publication failed. A new publish starts over.';
    livePhase = { id: 'catalog_live', label: 'Catalog Live', status: 'rejected', detail: summary };
    if (!rejection) {
      rejection = {
        phase: 'catalog_live',
        code: 'CATALOG_PUBLISH_FAILED',
        summary,
        fixable: true,
        rejectionKey: makeRejectionKey('catalog_live', 'CATALOG_PUBLISH_FAILED', catalogPub.releaseId || catalogPub.id || summary),
      };
    }
  } else if (catalogPub?.status === 'IN_PROGRESS') {
    livePhase = { id: 'catalog_live', label: 'Catalog Live', status: 'active', detail: 'Publishing to Playgama catalog...' };
  } else if (isCatalogLive) {
    livePhase = { id: 'catalog_live', label: 'Catalog Live', status: 'passed', detail: 'Live on Playgama catalog.' };
    milestones.push({
      key: 'playgama:catalog_live:approved',
      severity: 'info',
      title: 'Playgama Approved — Game Is Live in Catalog',
      summary: 'Playgama catalog publication is live (PUBLISHED).',
      why: 'Multi-phase Playgama watcher confirmed all approval phases completed.',
      body: catalogPub?.releaseId ? `**Release ID**: \`${catalogPub.releaseId}\`` : '',
    });
  }

  const phases = [archivePhase, qualPhase, modPhase, livePhase];

  let status = 'idle';
  let currentPhase = null;
  let headline = 'Awaiting first archive upload';
  let detail = '';

  if (rejection) {
    status = rejection.fixable === false && (rejection.code === 'ORGANIZATION_BANNED' || rejection.code === 'QUALIFICATION_SITE_BLOCKED')
      ? 'blocked'
      : 'rejected';
    currentPhase = rejection.phase;
    headline = `${phases.find((p) => p.id === rejection.phase)?.label || rejection.phase} ${status === 'blocked' ? 'blocked' : 'rejected'}: ${rejection.code}`;
    detail = rejection.summary;
  } else if (livePhase.status === 'passed') {
    status = 'approved';
    currentPhase = 'catalog_live';
    headline = 'Live on Playgama catalog';
    detail = livePhase.detail;
  } else if (modPhase.status === 'active') {
    status = /(PENDING|IN_REVIEW|REVIEW|OPEN|WAITING|MODERATION)/i.test(taskStatus) ? 'waiting_review' : 'in_progress';
    currentPhase = 'moderation';
    headline = status === 'waiting_review' ? 'In catalog moderation review' : 'Eligible for catalog moderation';
    detail = modPhase.detail;
  } else if (qualPhase.status === 'active') {
    status = contentCheck === 'WAITING' ? 'waiting_review' : 'in_progress';
    currentPhase = 'qualification';
    headline = contentCheck === 'WAITING' ? 'Waiting on qualification check' : 'In qualification phase';
    detail = qualPhase.detail;
  } else if (archivePhase.status === 'active') {
    status = 'in_progress';
    currentPhase = 'archive_qa';
    headline = 'Archive QA check in progress';
    detail = archivePhase.detail;
  } else if (archivePhase.status === 'passed') {
    status = 'in_progress';
    currentPhase = qualPhase.status === 'passed' ? 'moderation' : 'qualification';
    headline = qualPhase.status === 'passed' ? 'Qualification passed · Awaiting catalog review' : 'Archive QA passed · Ready for qualification';
    detail = modPhase.detail || qualPhase.detail || archivePhase.detail;
  }

  return {
    status,
    currentPhase,
    headline,
    detail,
    phases,
    rejection,
    milestones,
    archiveId: archiveId || null,
  };
}

export async function runPlaygamaWatchCycle({
  automationDir,
  coinboxHome = null,
  gameName = '',
  gameId = '',
  force = false,
  nowMs = Date.now(),
  callToolFn = null,
  isConfiguredFn = null,
} = {}) {
  const nowIso = new Date(nowMs).toISOString();
  const state = loadWatchState(automationDir, 'playgama');
  const config = readJsonSafe(path.join(automationDir, 'config.json'), {});
  const pgCfg = (config.platforms || []).find((p) => p.id === 'playgama') || {};
  let applicationId = String(pgCfg.applicationId || '').trim();
  const configured = isConfiguredFn ? isConfiguredFn(automationDir, coinboxHome) : isPlaygamaConfigured(automationDir, coinboxHome);

  if (!configured) {
    state.status = 'unconfigured';
    state.headline = 'Playgama OAuth not connected';
    state.detail = 'Click Sign In on the Playgama card to authorize MCP access.';
    state.checkedAt = nowIso;
    saveWatchState(automationDir, 'playgama', state);
    return {
      ok: true,
      action: 'unconfigured',
      watchState: state,
      inboxChanged: false,
      shouldTriggerAutoFix: false,
      exitCode: 2,
    };
  }

  if (!applicationId) {
    const resolved = await resolvePlaygamaApplicationId({
      automationDir,
      coinboxHome,
      config,
      gameName,
      callToolFn,
      isConfiguredFn,
    }).catch(() => null);
    if (resolved?.applicationId) {
      applicationId = resolved.applicationId;
    }
  }

  if (!applicationId) {
    state.status = 'idle';
    state.headline = 'Application ID not configured';
    state.detail = 'Set your Playgama Application ID in Configure to enable 4-phase watching.';
    state.checkedAt = nowIso;
    saveWatchState(automationDir, 'playgama', state);
    return {
      ok: true,
      action: 'needs_config',
      watchState: state,
      inboxChanged: false,
      shouldTriggerAutoFix: false,
      exitCode: 0,
    };
  }

  const client = callToolFn ? null : new PlaygamaMcpClient(automationDir, coinboxHome);
  const invoke = async (toolName, args) => {
    const raw = callToolFn ? await callToolFn(toolName, args) : await client.callTool(toolName, args);
    return parseMcpToolPayload(raw);
  };

  try {
    const [application, launchSteps, qualificationState, publications, moderationComments] = await Promise.all([
      invoke('get_application', { applicationId }).catch((e) => {
        if (/401|unauthorized|oauth|token/i.test(e?.message || '')) throw e;
        return null;
      }),
      invoke('get_launch_steps', { applicationId }).catch((e) => {
        if (/401|unauthorized|oauth|token/i.test(e?.message || '')) throw e;
        return null;
      }),
      invoke('get_qualification_state', { applicationId }).catch((e) => {
        if (/401|unauthorized|oauth|token/i.test(e?.message || '')) throw e;
        return null;
      }),
      invoke('get_publications', { applicationId }).catch((e) => {
        if (/401|unauthorized|oauth|token/i.test(e?.message || '')) throw e;
        return null;
      }),
      invoke('list_moderation_comments', { applicationId }).catch((e) => {
        if (/401|unauthorized|oauth|token/i.test(e?.message || '')) throw e;
        return null;
      }),
    ]);

    const archiveId = pickLatestArchiveId({ application, launchSteps, publications });
    let archiveStatus = null;
    let submissionState = null;

    if (archiveId) {
      [archiveStatus, submissionState] = await Promise.all([
        invoke('get_archive_status', { applicationId, archiveId }).catch((e) => {
          if (/401|unauthorized|oauth|token/i.test(e?.message || '')) throw e;
          return null;
        }),
        invoke('get_submission_state', { applicationId, archiveId }).catch((e) => {
          if (/401|unauthorized|oauth|token/i.test(e?.message || '')) throw e;
          return null;
        }),
      ]);
    }

    state.lastAuthAlertState = null;
    const classified = classifyPlaygamaMultiPhaseState({
      application,
      launchSteps,
      archiveStatus,
      qualificationState,
      submissionState,
      publications,
      moderationComments,
      archiveId,
    });

    state.status = classified.status;
    state.currentPhase = classified.currentPhase;
    state.headline = classified.headline;
    state.detail = classified.detail;
    state.phases = classified.phases;
    state.checkedAt = nowIso;

    let inboxChanged = false;
    for (const ms of classified.milestones) {
      const mRes = recordPlatformApprovalMilestone({
        automationDir,
        milestoneKey: ms.key,
        title: ms.title,
        summary: ms.summary,
        why: ms.why,
        body: ms.body,
        severity: ms.severity || 'info',
        state,
        nowMs,
      });
      if (mRes.recorded) inboxChanged = true;
    }

    if (classified.rejection) {
      const rec = recordPlatformRejection({
        automationDir,
        platformId: 'playgama',
        platformName: 'Playgama',
        gameId: gameId || applicationId,
        rejection: classified.rejection,
        state,
        nowMs,
      });
      if (rec.recorded) inboxChanged = true;

      const autoFixEnabled = pgCfg.autoFixRejections !== false;
      const maxAttempts = Math.max(1, Number(pgCfg.maxRejectionAutoFixAttempts ?? 2));
      const cooldownMs = Math.max(0, Number(pgCfg.rejectionAutoFixCooldownMinutes ?? 60)) * 60 * 1000;
      const autoFix = autoFixEnabled
        ? evaluateRejectionAutoFix(state.activeRejection, {
            maxAttempts,
            cooldownMs,
            nowMs,
            isDuplicate: rec.duplicate,
          })
        : { trigger: false, reason: 'disabled_in_config', rejectionKey: classified.rejection.rejectionKey, attempt: 0 };

      saveWatchState(automationDir, 'playgama', state);
      return {
        ok: false,
        action: rec.duplicate ? 'rejection_already_reported' : classified.status === 'blocked' ? 'blocked_detected' : 'rejection_detected',
        rejection: state.activeRejection,
        alertId: rec.alertId,
        directiveId: rec.directiveId,
        shouldTriggerAutoFix: Boolean(autoFix.trigger),
        autoFixReason: autoFix.reason,
        autoFixAttempt: autoFix.attempt,
        inboxChanged,
        watchState: state,
        exitCode: 0,
      };
    }

    // Clear active rejection if the game moved past it cleanly
    if (state.activeRejection && (classified.status === 'approved' || classified.status === 'in_progress' || classified.status === 'waiting_review')) {
      const oldKey = state.activeRejection.rejectionKey;
      if (oldKey && !state.handledRejections.includes(oldKey)) {
        state.handledRejections = [...state.handledRejections.slice(-49), oldKey];
      }
      state.activeRejection = null;
    }

    saveWatchState(automationDir, 'playgama', state);
    return {
      ok: true,
      action: classified.status,
      inboxChanged,
      shouldTriggerAutoFix: false,
      watchState: state,
      exitCode: 0,
    };
  } catch (err) {
    const msg = err?.message || String(err);
    const isAuthError = /401|unauthorized|oauth|refresh failed|not configured/i.test(msg);
    state.checkedAt = nowIso;
    if (isAuthError) {
      state.status = 'auth_required';
      state.headline = 'Playgama OAuth expired — re-auth needed';
      state.detail = msg;
      let inboxChanged = false;
      if (state.lastAuthAlertState !== 'auth_required' || force) {
        addAlert(
          {
            severity: 'blocker',
            title: `Playgama Login Expired${gameName ? ` — ${gameName}` : ''}`,
            summary: 'Re-authenticate in Coinbox → Platforms → Playgama → Re-auth.',
            why: 'The multi-phase Playgama watcher cannot read archive, qualification, or moderation status until OAuth is refreshed.',
          },
          automationDir
        );
        state.lastAuthAlertState = 'auth_required';
        inboxChanged = true;
      }
      saveWatchState(automationDir, 'playgama', state);
      return {
        ok: false,
        action: 'auth_required',
        reason: msg,
        inboxChanged,
        shouldTriggerAutoFix: false,
        watchState: state,
        exitCode: 3,
      };
    }

    state.status = 'error';
    state.headline = 'Playgama watcher check failed';
    state.detail = msg;
    saveWatchState(automationDir, 'playgama', state);
    return {
      ok: false,
      action: 'error',
      reason: msg,
      inboxChanged: false,
      shouldTriggerAutoFix: false,
      watchState: state,
      exitCode: 1,
    };
  }
}
