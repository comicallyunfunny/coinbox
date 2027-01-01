#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveChromeExecutable } from '../core/capture-screenshot.mjs';
import { addAlert } from '../core/inbox.mjs';
import {
  evaluateRejectionAutoFix,
  loadWatchState,
  recordPlatformApprovalMilestone,
  recordPlatformRejection,
  resolvePlatformStoragePath,
  saveWatchState,
} from './watch-state.mjs';

const DEFAULT_DASHBOARD_URL = 'https://developer.gamedistribution.com/';
const DEFAULT_GAMES_URL = 'https://developer.gamedistribution.com/games';
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeRejectionKey(rawStatus = '', feedback = '', updatedAt = '') {
  const norm = `${String(rawStatus).toLowerCase().trim()}|${String(feedback).toLowerCase().replace(/\s+/g, ' ').trim()}|${String(updatedAt).slice(0, 10)}`;
  return `gd-${crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12)}`;
}

export function getGameDistributionPaths(automationDir, coinboxHome = null) {
  const resolved = path.resolve(automationDir);
  const runtimeDir = path.join(resolved, '.runtime');
  return {
    automationDir: resolved,
    repoRoot: path.resolve(resolved, '..'),
    runtimeDir,
    storagePath: resolvePlatformStoragePath(resolved, coinboxHome, 'gamedistribution-storage.json'),
    metaPath: path.join(runtimeDir, 'gamedistribution-meta.json'),
    configPath: path.join(resolved, 'config.json'),
  };
}

function extractFeedback(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of [
    'statusReason',
    'status_reason',
    'rejectionReason',
    'rejection_reason',
    'rejectReason',
    'declineReason',
    'feedback',
    'reviewMessage',
    'review_message',
    'qaMessage',
    'qaFeedback',
    'moderationMessage',
    'reason',
    'comment',
    'notes',
  ]) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim().slice(0, 600);
    if (Array.isArray(v) && v.length > 0) {
      const joined = v
        .map((item) => (typeof item === 'string' ? item : item?.message || item?.reason || ''))
        .filter(Boolean)
        .join('; ')
        .trim();
      if (joined) return joined.slice(0, 600);
    }
  }
  return '';
}

function extractRawStatus(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of [
    'reviewStatus',
    'review_status',
    'publicationStatus',
    'publication_status',
    'qaStatus',
    'qa_status',
    'status',
    'state',
  ]) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    if (v && typeof v === 'object' && typeof v.name === 'string') return v.name.trim();
    if (v && typeof v === 'object' && typeof v.label === 'string') return v.label.trim();
  }
  if (obj.published === true || obj.isPublished === true || obj.isLive === true || obj.approved === true) return 'published';
  if (obj.rejected === true || obj.isRejected === true || obj.declined === true) return 'rejected';
  return '';
}

export function findMatchingGameRecord(node, { gameId = '', gameName = '' } = {}, depth = 0, seen = new Set()) {
  if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) return null;
  seen.add(node);

  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findMatchingGameRecord(item, { gameId, gameName }, depth + 1, seen);
      if (hit) return hit;
    }
    return null;
  }

  const lowerId = String(gameId || '').trim().toLowerCase();
  const idMatch =
    Boolean(lowerId) &&
    (['id', 'md5', 'gameMd5', 'gameId', 'game_id', 'hash', 'uuid', 'uid'].some((k) => {
      const v = node[k];
      return typeof v === 'string' && v.toLowerCase() === lowerId;
    }) ||
      (typeof node.gameUrl === 'string' && node.gameUrl.toLowerCase().includes(lowerId)));

  const cleanName = String(gameName || '').trim();
  const nameRe = cleanName ? new RegExp(escapeRegExp(cleanName).replace(/\s+/g, '\\s+'), 'i') : null;
  const titleMatch =
    Boolean(nameRe) &&
    ['title', 'name', 'gameTitle', 'game_title'].some((k) => {
      const v = node[k];
      return typeof v === 'string' && nameRe.test(v);
    });

  if (idMatch || titleMatch) {
    const rawStatus = extractRawStatus(node);
    const feedback = extractFeedback(node);
    const slug = typeof node.slug === 'string' ? node.slug : '';
    const url = typeof node.url === 'string' ? node.url : typeof node.gameUrl === 'string' ? node.gameUrl : '';
    const updatedAt =
      typeof node.updatedAt === 'string'
        ? node.updatedAt
        : typeof node.updated_at === 'string'
        ? node.updated_at
        : '';
    const reviewStatus = typeof node.reviewStatus === 'number' ? node.reviewStatus : null;
    const activeStatus = typeof node.activeStatus === 'number' ? node.activeStatus : null;
    const publishedAt =
      typeof node.publishedAt === 'string' && node.publishedAt.trim()
        ? node.publishedAt
        : typeof node.publishedDate === 'string' && node.publishedDate.trim()
        ? node.publishedDate
        : null;
    const statusReason = typeof node.statusReason === 'string' ? node.statusReason.trim() : '';
    const numericId = typeof node.id === 'number' ? node.id : null;
    if (reviewStatus !== null || activeStatus !== null || rawStatus || feedback || slug || idMatch) {
      return {
        numericId,
        rawStatus,
        reviewStatus,
        activeStatus,
        publishedAt,
        statusReason,
        feedback: feedback || statusReason,
        slug,
        url,
        updatedAt,
        idMatch,
        titleMatch,
      };
    }
  }

  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') {
      const hit = findMatchingGameRecord(val, { gameId, gameName }, depth + 1, seen);
      if (hit) return hit;
    }
  }
  return null;
}

export async function probeGameDistributionPublicPage(publicUrl = '', gameId = '', gameName = '') {
  if (!publicUrl || !/^https?:\/\//i.test(publicUrl)) {
    return { live: false, statusCode: 0, url: publicUrl, skipped: true };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(publicUrl, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'Coinbox-Watcher/1.0' },
    });
    const text = res.ok ? (await res.text()).slice(0, 100_000) : '';
    const pageTitle = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '';
    const isNotFound = /\b(404|page not found|game not found)\b/i.test(pageTitle);
    const idHit = gameId ? text.toLowerCase().includes(String(gameId).toLowerCase()) : false;
    const nameHit = gameName ? new RegExp(escapeRegExp(gameName).replace(/\s+/g, '\\s+'), 'i').test(text) : false;
    return {
      live: Boolean(res.status === 200 && (idHit || nameHit) && !isNotFound),
      statusCode: res.status,
      url: res.url || publicUrl,
    };
  } catch (err) {
    return {
      live: false,
      statusCode: 0,
      url: publicUrl,
      error: err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function classifyGameDistributionState({
  url = '',
  text = '',
  gameRecord = null,
  rowStatus = null,
  publicProbe = null,
  gameName = '',
} = {}) {
  const u = String(url || '').toLowerCase();
  const t = String(text || '');

  if (
    /\b(captcha|recaptcha|hcaptcha|turnstile|verify you are human|checking your browser|just a moment|access denied|ddos protection)\b/i.test(t) ||
    /\/cdn-cgi\/challenge/i.test(u)
  ) {
    return {
      state: 'captcha_blocked',
      reason: 'Anti-bot or CAPTCHA challenge detected; manual login required.',
    };
  }

  if (publicProbe?.live === true) {
    return {
      state: 'approved',
      source: 'public_page',
      rawStatus: 'published',
      publicUrl: publicProbe.url,
      reason: `GameDistribution public listing is live (${publicProbe.url}).`,
    };
  }

  const isAuthUrl = /(idp\.azerionconnect\.com|accounts\.google\.com|\/login|\/signin|\/sign-in|\/auth|\/oauth|auth\.)/i.test(u);
  const nameHit = gameName ? t.toLowerCase().includes(gameName.toLowerCase()) : false;
  const hasDashboardSignals =
    nameHit ||
    /\b(my games|all games|games list|add new game|new game|quality guidelines|review status|active status|in qa|request revision|upload|analytics|monetization|request activation|dashboard|payouts|earnings)\b/i.test(t);
  const hasLoginFormSignals = /\b(sign in|log in|forgot password|create account|continue with google|remember me)\b/i.test(t);

  if (isAuthUrl || (hasLoginFormSignals && !hasDashboardSignals)) {
    return {
      state: 'auth_required',
      reason: 'GameDistribution developer session expired or not logged in.',
    };
  }

  if (gameRecord && typeof gameRecord === 'object') {
    const revNum = typeof gameRecord.reviewStatus === 'number' ? gameRecord.reviewStatus : null;
    const actNum = typeof gameRecord.activeStatus === 'number' ? gameRecord.activeStatus : null;
    const hasPublishedAt = Boolean(gameRecord.publishedAt);
    const rs = String(rowStatus?.rowReviewStatus || gameRecord.rawStatus || '').trim();
    const rsNorm = rs.replace(/[_-]+/g, ' ');
    const feedback = String(gameRecord.statusReason || gameRecord.feedback || '').trim();

    if (actNum === 1 || hasPublishedAt || /\b(published|approved|released|live|online|accepted)\b/i.test(rsNorm)) {
      return {
        state: 'approved',
        source: 'portal_api',
        rawStatus: rs || (actNum === 1 ? 'Active' : 'Published'),
        reviewStatus: revNum,
        activeStatus: actNum,
        publishedAt: gameRecord.publishedAt || null,
        gameRecord,
        reason: `Portal API reports game is live/published (${rs || `reviewStatus=${revNum}, activeStatus=${actNum}`}).`,
      };
    }

    if (
      revNum === 7 ||
      /\b(awaiting\s+revision|request\s+revision|revision|reject(ed)?|declin(ed)?|disapprov(ed)?|denied|needs?\s+changes?|failed|rework)\b/i.test(rsNorm)
    ) {
      const label = rs || 'Awaiting Revision';
      return {
        state: 'rejected',
        source: 'portal_api',
        rawStatus: label,
        reviewStatus: revNum,
        activeStatus: actNum,
        feedback,
        rejectionKey: makeRejectionKey(label, feedback, gameRecord.updatedAt || ''),
        gameRecord,
        reason: `Portal API reports "${label}" (reviewStatus=${revNum})${feedback ? `: ${feedback}` : '.'}`,
      };
    }

    if (
      revNum === 1 ||
      /\b(in\s+review|in\s+qa|pending|review|submitted|qa|waiting|activation|moderation|processing|testing)\b/i.test(rsNorm)
    ) {
      const label = rs || 'In Review';
      return {
        state: 'in_review',
        source: 'portal_api',
        rawStatus: label,
        reviewStatus: revNum,
        activeStatus: actNum,
        gameRecord,
        reason: `Portal API reports "${label}" (reviewStatus=${revNum}, activeStatus=${actNum}).`,
      };
    }

    if (revNum === 0 || /\b(draft|incomplete|new|created|unsubmitted)\b/i.test(rsNorm)) {
      return {
        state: 'draft',
        source: 'portal_api',
        rawStatus: rs || 'Draft',
        reviewStatus: revNum,
        activeStatus: actNum,
        gameRecord,
        reason: `Portal API reports "${rs || 'Draft'}" (reviewStatus=${revNum}).`,
      };
    }
  }

  if (rowStatus && (rowStatus.rowReviewStatus || rowStatus.rowActiveStatus)) {
    const revText = String(rowStatus.rowReviewStatus || '').trim();
    const actText = String(rowStatus.rowActiveStatus || '').trim();
    if (/^active$/i.test(actText) || /\b(published|approved|released|live)\b/i.test(revText)) {
      return {
        state: 'approved',
        source: 'dom_row',
        rawStatus: revText || actText,
        rowStatus,
        reason: `Portal table row reports "${revText || actText}".`,
      };
    }
    if (
      /\b(awaiting\s+revision|request\s+revision|revision|reject(ed)?|declin(ed)?|disapprov(ed)?|denied|needs?\s+changes?)\b/i.test(revText)
    ) {
      return {
        state: 'rejected',
        source: 'dom_row',
        rawStatus: revText,
        feedback: '',
        rejectionKey: makeRejectionKey(revText, '', rowStatus.rowCreated || ''),
        rowStatus,
        reason: `Portal table row reports "${revText}".`,
      };
    }
    if (/\b(in\s+review|in\s+qa|pending|review|submitted|awaiting\s+review|activation)\b/i.test(revText)) {
      return {
        state: 'in_review',
        source: 'dom_row',
        rawStatus: revText,
        rowStatus,
        reason: `Portal table row reports "${revText}".`,
      };
    }
    if (/\bdraft\b/i.test(revText)) {
      return {
        state: 'draft',
        source: 'dom_row',
        rawStatus: revText,
        rowStatus,
        reason: `Portal table row reports "${revText}".`,
      };
    }
  }

  if (hasDashboardSignals) {
    return {
      state: 'needs_navigation',
      reason: 'Authenticated on GameDistribution Developer Portal, but game status was not detected on this view.',
    };
  }

  return { state: 'unknown', reason: 'Could not determine GameDistribution game status.' };
}

function buildGdPhases(status) {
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

export async function inspectGameDistributionPortal(paths, opts = {}) {
  const config = readJsonSafe(paths.configPath, {});
  const gdCfg = (config.platforms || []).find((p) => p.id === 'gamedistribution') || {};
  const meta = readJsonSafe(paths.metaPath, {});
  const gameId = String(gdCfg.gameId || meta.gameId || '').trim();
  const gameName = String(opts.gameName || config.game?.name || '').trim();
  const publicUrl = String(gdCfg.publicUrl || meta.publicUrl || '').trim();
  const publicProbe = await probeGameDistributionPublicPage(publicUrl, gameId, gameName);

  if (!fs.existsSync(paths.storagePath)) {
    return {
      ok: publicProbe.live,
      exitCode: publicProbe.live ? 0 : 2,
      state: publicProbe.live ? 'approved' : 'unconfigured',
      source: publicProbe.live ? 'public_page' : 'none',
      publicProbe,
      reason: publicProbe.live
        ? `GameDistribution public listing is live (${publicProbe.url}).`
        : 'No saved GameDistribution session found. Sign in via Coinbox → Platforms → GameDistribution.',
    };
  }

  const targetUrl = String(opts.url || meta.gameUrl || gdCfg.gamesUrl || DEFAULT_GAMES_URL);
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromeExecutable(),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      userAgent: DESKTOP_CHROME_UA,
      storageState: paths.storagePath,
    });
    const page = await context.newPage();
    let gameRecord = null;
    page.on('response', async (res) => {
      try {
        const u = res.url();
        const ct = res.headers()['content-type'] || '';
        if (!/gamedistribution\.com/i.test(u) || !ct.includes('json')) return;
        if (res.status() !== 200 && res.status() !== 201) return;
        const body = await res.json();
        const hit = findMatchingGameRecord(body, { gameId, gameName });
        if (hit) {
          gameRecord = {
            ...gameRecord,
            ...hit,
            reviewStatus: hit.reviewStatus !== null ? hit.reviewStatus : (gameRecord?.reviewStatus ?? null),
            activeStatus: hit.activeStatus !== null ? hit.activeStatus : (gameRecord?.activeStatus ?? null),
            feedback: hit.feedback || gameRecord?.feedback || '',
          };
        }
      } catch {
        // ignore
      }
    });

    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    await page.waitForTimeout(1500);

    const readSnap = async () => {
      const text = await page.evaluate(() => (document.body?.innerText || '').slice(0, 20000)).catch(() => '');
      const rowStatus = await page
        .evaluate(
          ({ gid, gname }) => {
            const lowerGid = String(gid || '').toLowerCase();
            const lowerName = String(gname || '').toLowerCase();
            const rows = Array.from(document.querySelectorAll('table tbody tr, [role="row"]'));
            for (const row of rows) {
              const raw = (row.textContent || '').trim().toLowerCase();
              if (!((lowerName && raw.includes(lowerName)) || (lowerGid && raw.includes(lowerGid)))) continue;
              const cells = Array.from(row.querySelectorAll('td, [role="cell"]')).map((c) =>
                (c.textContent || '').replace(/\s+/g, ' ').trim()
              );
              if (cells.length >= 3) {
                return {
                  rowTitle: cells[0] || '',
                  rowReviewStatus: cells[1] || '',
                  rowActiveStatus: cells[2] || '',
                  rowCreated: cells[4] || '',
                };
              }
            }
            return null;
          },
          { gid: gameId, gname: gameName }
        )
        .catch(() => null);
      return { url: page.url(), text, rowStatus };
    };

    let snap = await readSnap();
    let cls = classifyGameDistributionState({
      url: snap.url,
      text: snap.text,
      gameRecord,
      rowStatus: snap.rowStatus,
      publicProbe,
      gameName,
    });

    if (cls.state === 'rejected' && !cls.feedback && gameRecord?.numericId) {
      await page.goto(`${DEFAULT_GAMES_URL}/${gameRecord.numericId}`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(1000);
      snap = await readSnap();
      cls = classifyGameDistributionState({
        url: snap.url,
        text: snap.text,
        gameRecord,
        rowStatus: snap.rowStatus,
        publicProbe,
        gameName,
      });
    }

    const exitCode = cls.state === 'captcha_blocked' ? 4 : cls.state === 'auth_required' ? 3 : 0;
    return { ok: exitCode === 0, exitCode, ...cls, url: snap.url, publicProbe, gameRecord };
  } finally {
    await browser.close();
  }
}

export async function runGameDistributionWatchCycle({
  automationDir,
  coinboxHome = null,
  gameName = '',
  gameId = '',
  force = false,
  notifyStatus = false,
  nowMs = Date.now(),
  inspectFn = inspectGameDistributionPortal,
  publicProbeFn = probeGameDistributionPublicPage,
} = {}) {
  const paths = getGameDistributionPaths(automationDir, coinboxHome);
  const state = loadWatchState(automationDir, 'gamedistribution');
  const config = readJsonSafe(paths.configPath, {});
  const gdCfg = (config.platforms || []).find((p) => p.id === 'gamedistribution') || {};
  const resolvedGameId = String(gdCfg.gameId || gameId || '').trim();
  const resolvedGameName = String(gameName || config.game?.name || '').trim();
  const publicUrl = String(gdCfg.publicUrl || '').trim();
  const dashboardUrl = String(gdCfg.dashboardUrl || DEFAULT_DASHBOARD_URL);
  const nowIso = new Date(nowMs).toISOString();

  // Unconfigured fallback: still check public page if provided
  if (inspectFn === inspectGameDistributionPortal && !fs.existsSync(paths.storagePath)) {
    const publicProbe = await publicProbeFn(publicUrl, resolvedGameId, resolvedGameName);
    if (publicProbe?.live) {
      state.status = 'approved';
      state.currentPhase = 'live';
      state.headline = 'Live on GameDistribution (public page)';
      state.detail = publicProbe.url || publicUrl;
      state.phases = buildGdPhases('approved');
      state.checkedAt = nowIso;
      const mRes = recordPlatformApprovalMilestone({
        automationDir,
        milestoneKey: `gamedistribution:approved:${resolvedGameId || 'live'}`,
        severity: 'info',
        title: `GameDistribution Approved${resolvedGameName ? ` — ${resolvedGameName}` : ''} Is Live`,
        summary: `Detected live GameDistribution listing at ${publicProbe.url || publicUrl}.`,
        why: 'GameDistribution watcher confirmed the public game page is live.',
        state,
        nowMs,
      });
      saveWatchState(automationDir, 'gamedistribution', state);
      return {
        ok: true,
        action: mRes.recorded ? 'approved' : 'already_approved',
        inboxChanged: mRes.recorded,
        shouldTriggerAutoFix: false,
        watchState: state,
        exitCode: 0,
      };
    }
    state.status = 'unconfigured';
    state.headline = 'GameDistribution session not connected';
    state.detail = 'Click Sign In on the GameDistribution card to save a browser session.';
    state.checkedAt = nowIso;
    state.phases = buildGdPhases('idle');
    saveWatchState(automationDir, 'gamedistribution', state);
    return {
      ok: true,
      action: 'unconfigured',
      inboxChanged: false,
      shouldTriggerAutoFix: false,
      watchState: state,
      exitCode: 2,
    };
  }

  const info = await inspectFn(paths, { gameName: resolvedGameName });

  if (info.state === 'auth_required' || info.state === 'captcha_blocked') {
    state.status = info.state;
    state.headline =
      info.state === 'captcha_blocked' ? 'Blocked by CAPTCHA — manual login required' : 'GameDistribution login expired — re-auth needed';
    state.detail = info.reason || '';
    state.checkedAt = nowIso;
    let inboxChanged = false;
    if (state.lastAuthAlertState !== info.state || force) {
      addAlert(
        {
          severity: 'blocker',
          title:
            info.state === 'captcha_blocked'
              ? `GameDistribution Watcher Blocked by CAPTCHA${resolvedGameName ? ` — ${resolvedGameName}` : ''}`
              : `GameDistribution Login Expired${resolvedGameName ? ` — ${resolvedGameName}` : ''}`,
          summary:
            info.state === 'captcha_blocked'
              ? 'GameDistribution presented a CAPTCHA/anti-bot challenge; manual sign-in required.'
              : 'Re-authenticate in Coinbox → Platforms → GameDistribution → Sign In.',
          why: 'The GameDistribution watcher cannot read the developer portal status until authentication is refreshed.',
        },
        automationDir
      );
      state.lastAuthAlertState = info.state;
      inboxChanged = true;
    }
    saveWatchState(automationDir, 'gamedistribution', state);
    return {
      ok: false,
      action: info.state,
      reason: info.reason,
      inboxChanged,
      shouldTriggerAutoFix: false,
      watchState: state,
      exitCode: info.state === 'captcha_blocked' ? 4 : 3,
    };
  }

  state.lastAuthAlertState = null;

  if (info.state === 'approved') {
    state.status = 'approved';
    state.currentPhase = 'live';
    state.headline = `Live on GameDistribution (${info.rawStatus || 'published'})`;
    state.detail = info.reason || '';
    state.phases = buildGdPhases('approved');
    state.checkedAt = nowIso;
    if (state.activeRejection) {
      const oldKey = state.activeRejection.rejectionKey;
      if (oldKey && !state.handledRejections.includes(oldKey)) {
        state.handledRejections = [...state.handledRejections.slice(-49), oldKey];
      }
      state.activeRejection = null;
    }
    const mRes = recordPlatformApprovalMilestone({
      automationDir,
      milestoneKey: `gamedistribution:approved:${resolvedGameId || 'live'}`,
      severity: 'info',
      title: `GameDistribution Approved${resolvedGameName ? ` — ${resolvedGameName}` : ''} Is Live`,
      summary: `GameDistribution status is "${info.rawStatus || 'published'}".`,
      why: 'GameDistribution watcher detected approval/publication on the portal.',
      body: [
        `**Status**: \`${info.rawStatus || 'published'}\` (via \`${info.source || 'portal'}\`)`,
        resolvedGameId ? `**Game ID**: \`${resolvedGameId}\`` : '',
        `**Portal URL**: ${info.url || dashboardUrl}`,
        publicUrl ? `**Public URL**: ${info.publicUrl || publicUrl}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      state,
      nowMs,
    });
    saveWatchState(automationDir, 'gamedistribution', state);
    return {
      ok: true,
      action: mRes.recorded ? 'approved' : 'already_approved',
      rawStatus: info.rawStatus || 'published',
      source: info.source || 'portal',
      inboxChanged: mRes.recorded,
      shouldTriggerAutoFix: false,
      watchState: state,
      exitCode: 0,
    };
  }

  if (info.state === 'rejected') {
    const rejKey = info.rejectionKey || makeRejectionKey(info.rawStatus || 'rejected', info.feedback || '', nowIso);
    const feedback = info.feedback
      ? String(info.feedback).slice(0, 600)
      : 'Check the GameDistribution Developer Portal for QA revision notes.';
    const rejectionObj = {
      rejectionKey: rejKey,
      phase: 'in_review',
      code: String(info.rawStatus || 'REJECTED').toUpperCase().replace(/\s+/g, '_'),
      summary: feedback,
      fixable: true,
    };

    const rec = recordPlatformRejection({
      automationDir,
      platformId: 'gamedistribution',
      platformName: 'GameDistribution',
      gameId: resolvedGameId || gameId,
      rejection: rejectionObj,
      state,
      nowMs,
    });

    state.status = 'rejected';
    state.currentPhase = 'in_review';
    state.headline = `Rejected: ${info.rawStatus || 'Awaiting Revision'}`;
    state.detail = feedback;
    state.phases = buildGdPhases('rejected');
    state.checkedAt = nowIso;

    const autoFixEnabled = gdCfg.autoFixRejections !== false;
    const maxAttempts = Math.max(1, Number(gdCfg.maxRejectionAutoFixAttempts ?? 2));
    const cooldownMs = Math.max(0, Number(gdCfg.rejectionAutoFixCooldownMinutes ?? 60)) * 60 * 1000;
    const autoFix = autoFixEnabled
      ? evaluateRejectionAutoFix(state.activeRejection, {
          maxAttempts,
          cooldownMs,
          nowMs,
          isDuplicate: rec.duplicate,
        })
      : { trigger: false, reason: 'disabled_in_config', rejectionKey: rejKey, attempt: 0 };

    saveWatchState(automationDir, 'gamedistribution', state);
    return {
      ok: false,
      action: rec.duplicate ? 'rejection_already_reported' : 'rejection_detected',
      rawStatus: info.rawStatus || 'rejected',
      rejectionKey: rejKey,
      rejection: state.activeRejection,
      alertId: rec.alertId,
      directiveId: rec.directiveId,
      shouldTriggerAutoFix: Boolean(autoFix.trigger),
      autoFixReason: autoFix.reason,
      autoFixAttempt: autoFix.attempt,
      inboxChanged: rec.recorded,
      watchState: state,
      exitCode: 0,
    };
  }

  const isReview = info.state === 'in_review';
  state.status = isReview ? 'waiting_review' : 'idle';
  state.currentPhase = isReview ? 'in_review' : info.state === 'draft' ? 'submitted' : null;
  state.headline = isReview ? `In GameDistribution review (${info.rawStatus || 'In Review'})` : info.reason || `Status: ${info.state || 'unknown'}`;
  state.detail = info.reason || '';
  state.phases = buildGdPhases(state.status);
  state.checkedAt = nowIso;
  let inboxChanged = false;
  if (notifyStatus) {
    addAlert(
      {
        severity: 'info',
        title: `GameDistribution Status Check: ${info.state}`,
        summary: info.reason || `Current portal status: ${info.state}.`,
        why: 'Manual status check notification requested.',
      },
      automationDir
    );
    inboxChanged = true;
  }
  saveWatchState(automationDir, 'gamedistribution', state);
  return {
    ok: true,
    action: info.state || 'unknown',
    rawStatus: info.rawStatus || null,
    reason: info.reason || '',
    inboxChanged,
    shouldTriggerAutoFix: false,
    watchState: state,
    exitCode: 0,
  };
}
