import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromeExecutable } from '../core/capture-screenshot.mjs';

export const REPLAY_SCHEMA_VERSION = 1;

export const REPLAY_OP = {
  PM: 1,
  PD: 2,
  PU: 3,
  CL: 4,
  KD: 5,
  KU: 6,
  RS: 7,
  SC: 8,
  AD: 9,
  ST: 10,
  VS: 11,
  FC: 13,
  EP: 14,
  AS: 15,
  WH: 16,
  OK: 17,
};

export const REPLAY_PAUSE_REASON = [
  'unknown',
  'portal_pause',
  'ad_open',
  'hidden',
  'focus_lost',
];

export const REPLAY_KEY_TABLE = [
  'KeyW', 'KeyA', 'KeyS', 'KeyD',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Space', 'ShiftLeft', 'ShiftRight', 'Enter', 'Escape',
  'KeyE', 'KeyF', 'KeyM', 'KeyP', 'KeyQ', 'KeyR',
  'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4',
  'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
];

export function anonymizeRef(ref, prefix = 'anon') {
  const s = String(ref || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  if (!s) return `${prefix}_unknown`;
  return `${prefix}_${s.slice(0, 8)}`;
}

export function formatAspectRatio(vw, vh) {
  const w = Math.max(1, Math.round(Number(vw) || 1280));
  const h = Math.max(1, Math.round(Number(vh) || 720));
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const g = gcd(w, h);
  const rw = Math.round(w / g);
  const rh = Math.round(h / g);
  if (rw <= 21 && rh <= 21) return `${rw}:${rh}`;
  return `${(w / h).toFixed(2)}:1`;
}

export function computeVideoDimensions(vw, vh, maxWidth = 1280, maxHeight = 960) {
  const srcW = Math.max(2, Math.round(Number(vw) || 1280));
  const srcH = Math.max(2, Math.round(Number(vh) || 720));
  const scale = Math.min(1, maxWidth / srcW, maxHeight / srcH);
  const even = (n) => Math.max(2, Math.floor(n / 2) * 2);
  return { width: even(srcW * scale), height: even(srcH * scale) };
}

export function resolveReplayPlaybackOptions(flags = {}) {
  const rawSpeed =
    flags.speed !== undefined && flags.speed !== false && flags.speed !== '' ? Number(flags.speed) : 1;
  const speed = Number.isFinite(rawSpeed) ? Math.max(0.25, Math.min(8, rawSpeed)) : 1;

  let maxIdleMs = 0;
  const rawMaxIdle = flags.maxIdleMs ?? flags['max-idle-ms'];
  if (rawMaxIdle !== undefined && rawMaxIdle !== false && rawMaxIdle !== '') {
    const parsedIdle = Number(rawMaxIdle);
    if (Number.isFinite(parsedIdle) && parsedIdle > 0) {
      maxIdleMs = Math.max(500, parsedIdle);
    }
  }

  const rawIdleSpeed = flags.idleSpeed ?? flags['idle-speed'];
  const idleSpeed =
    rawIdleSpeed !== undefined && Number.isFinite(Number(rawIdleSpeed))
      ? Math.max(1.5, Math.min(32, Number(rawIdleSpeed)))
      : 8;

  let maxDurationMs = 600_000;
  const rawMaxDur = flags.maxDurationSec ?? flags['max-duration-sec'];
  if (rawMaxDur !== undefined && rawMaxDur !== false && rawMaxDur !== '') {
    const parsedDur = Number(rawMaxDur);
    if (parsedDur === 0) maxDurationMs = Infinity;
    else if (Number.isFinite(parsedDur)) maxDurationMs = Math.max(5000, parsedDur * 1000);
  }

  return { speed, maxIdleMs, idleSpeed, maxDurationMs };
}

export function buildPostSpeedFilterGraph({
  totalDurationSec,
  speed = 1,
  idleSpeed = 8,
  idleSegments = [],
} = {}) {
  const fmt = (n) => String(Number(n.toFixed(3)));
  const total = Math.max(0, Number(totalDurationSec) || 0);
  if (total <= 0) return null;

  const clamped = [];
  for (const seg of idleSegments || []) {
    const startSec = Math.max(0, Math.min(total, Number(seg?.startSec) || 0));
    const endSec = Math.max(0, Math.min(total, Number(seg?.endSec) || 0));
    if (endSec - startSec >= 0.1) clamped.push({ startSec, endSec });
  }
  clamped.sort((a, b) => a.startSec - b.startSec);

  const mergedIdle = [];
  for (const seg of clamped) {
    const prev = mergedIdle[mergedIdle.length - 1];
    if (prev && seg.startSec <= prev.endSec + 0.05) prev.endSec = Math.max(prev.endSec, seg.endSec);
    else mergedIdle.push({ ...seg });
  }

  if (speed === 1 && mergedIdle.length === 0) return null;

  if (mergedIdle.length === 0) {
    return {
      filterComplex: `[0:v]setpts=PTS/${fmt(speed)},fps=25[vout]`,
      segmentCount: 1,
      idleSegmentCount: 0,
      expectedDurationSec: total / speed,
    };
  }

  const effIdleRate = Math.max(speed, idleSpeed);
  const segments = [];
  let cursor = 0;
  for (const idle of mergedIdle) {
    if (idle.startSec - cursor >= 0.04) {
      segments.push({ startSec: cursor, endSec: idle.startSec, rate: speed, isIdle: false });
    }
    if (idle.endSec - idle.startSec >= 0.04) {
      segments.push({ startSec: idle.startSec, endSec: idle.endSec, rate: effIdleRate, isIdle: true });
    }
    cursor = idle.endSec;
  }
  if (total - cursor >= 0.04) {
    segments.push({ startSec: cursor, endSec: total, rate: speed, isIdle: false });
  }
  if (segments.length === 0) return null;

  let filterComplex;
  if (segments.length === 1) {
    const s = segments[0];
    filterComplex = `[0:v]trim=start=${fmt(s.startSec)}:end=${fmt(s.endSec)},setpts=(PTS-STARTPTS)/${fmt(s.rate)},fps=25[vout]`;
  } else {
    const chains = segments.map(
      (s, i) =>
        `[0:v]trim=start=${fmt(s.startSec)}:end=${fmt(s.endSec)},setpts=(PTS-STARTPTS)/${fmt(s.rate)},fps=25[v${i}]`
    );
    const labels = segments.map((_, i) => `[v${i}]`).join('');
    chains.push(`${labels}concat=n=${segments.length}:v=1:a=0[vout]`);
    filterComplex = chains.join(';');
  }

  const expectedDurationSec = segments.reduce((acc, s) => acc + (s.endSec - s.startSec) / s.rate, 0);
  return {
    filterComplex,
    segmentCount: segments.length,
    idleSegmentCount: segments.filter((s) => s.isIdle).length,
    expectedDurationSec,
  };
}

export function normalizeReplayTrace(trace) {
  const init = trace?.init || {};
  const chunks = Array.isArray(trace?.chunks)
    ? [...trace.chunks].sort((a, b) => Number(a.seq) - Number(b.seq))
    : [];
  const ops = [];
  const warnings = [];
  let expected = 0;
  const missingSeqs = [];
  for (const ch of chunks) {
    const seqNum = Number(ch.seq);
    if (Number.isFinite(seqNum) && seqNum > expected) {
      for (let m = expected; m < seqNum && missingSeqs.length < 20; m++) missingSeqs.push(m);
    }
    if (Number.isFinite(seqNum)) expected = Math.max(expected, seqNum + 1);
  }
  if (missingSeqs.length > 0) {
    warnings.push(`Missing replay chunk seqs: ${missingSeqs.join(', ')}`);
  }

  let lastAbsT = 0;
  for (const ch of chunks) {
    let t = Math.max(lastAbsT, Math.round(Number(ch.t0) || 0));
    for (let i = 0; i < (ch.ops || []).length; i++) {
      const tuple = ch.ops[i];
      if (!Array.isArray(tuple) || tuple.length < 2) continue;
      const dt = Math.max(0, Math.round(Number(tuple[0]) || 0));
      const op = Number(tuple[1]);
      if (i > 0) t += dt;
      else if (Number(ch.t0) === 0 && lastAbsT > 0) t += dt;
      lastAbsT = t;
      ops.push({ tMs: t, op, args: tuple.slice(2) });
    }
  }

  const targets = Array.isArray(init.targets) && init.targets.length ? init.targets : ['other', 'canvas', 'button'];
  const scrollTargets = Array.isArray(init.scroll_targets) ? init.scroll_targets : ['other'];
  const scenes = Array.isArray(init.scenes) && init.scenes.length ? init.scenes : ['home', 'play', 'pause', 'gameover'];

  return {
    ok: true,
    status: 'ready',
    anonymizedUserId: trace?.anonymizedUserId || 'anon_local',
    anonymizedSessionId: trace?.anonymizedSessionId || 'sess_local',
    init,
    targets,
    scrollTargets,
    scenes,
    ops,
    totalDurationMs: lastAbsT,
    chunkCount: chunks.length,
    platform: trace?.platform || 'web',
    gameVersion: trace?.gameVersion || init.bv || null,
    warnings,
  };
}

export function detectGridBotClicks(timeline = []) {
  const clicks = timeline.filter(
    (e) => e && e.type === 'click' && Number.isFinite(e.x) && Number.isFinite(e.y)
  );
  if (clicks.length < 8) return false;
  const clusterCount = (vals) => {
    const sorted = [...vals].sort((a, b) => a - b);
    let clusters = 1;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] - sorted[i - 1] > 4) clusters += 1;
    }
    return clusters;
  };
  const xs = clusterCount(clicks.map((c) => Math.round(c.x)));
  const ys = clusterCount(clicks.map((c) => Math.round(c.y)));
  return xs >= 2 && ys >= 2 && xs * ys <= clicks.length + 2 && xs <= 8 && ys <= 10;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2',
};

function startStaticServer(buildDir) {
  return new Promise((resolve, reject) => {
    const root = path.resolve(buildDir);
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'index.html';
      const target = path.resolve(root, rel);
      if (!target.startsWith(root)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(target).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

function probeVideoDurationSec(videoFile) {
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', videoFile],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const n = Number(out.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

const FALLBACK_OVERLAY_SCRIPT = `
(() => {
  if (window.__replayPlayer) return;
  const cfg = window.__REPLAY_CONFIG__ || {};
  const mount = () => {
    if (window.__replayPlayer || !document.body) return;
    const root = document.createElement('div');
    root.id = 'replay-overlay-root';
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:999999;overflow:hidden;font-family:monospace;';
    const cursor = document.createElement('div');
    cursor.style.cssText = 'position:fixed;left:0;top:0;transform:translate(-100px,-100px);';
    cursor.innerHTML = cfg.isMobile
      ? '<div style="width:24px;height:24px;border-radius:50%;border:3px solid #38bdf8;background:rgba(56,189,248,0.28);transform:translate(-50%,-50%)"></div>'
      : '<svg width="24" height="24" viewBox="0 0 24 24"><path d="M3 2L19 11L11.5 13L8.5 21L3 2Z" fill="#fde047" stroke="#0f172a" stroke-width="1.8"/></svg>';
    const hud = document.createElement('div');
    hud.style.cssText = 'position:fixed;top:8px;right:8px;padding:4px 10px;border-radius:999px;background:rgba(2,6,23,0.82);border:1px solid #38bdf8;color:#e0f2fe;font-size:11px;font-weight:700;';
    const overlay = document.createElement('div');
    overlay.style.cssText = 'display:none;position:fixed;inset:0;background:rgba(2,6,23,0.6);align-items:center;justify-content:center;';
    const badge = document.createElement('div');
    badge.style.cssText = 'padding:10px 18px;border-radius:10px;background:#0f172a;border:2px solid #f59e0b;color:#fef3c7;font-size:13px;font-weight:800;';
    overlay.appendChild(badge);
    const pill = document.createElement('div');
    pill.style.cssText = 'display:none;position:fixed;top:38px;left:50%;transform:translateX(-50%);padding:4px 12px;border-radius:999px;background:rgba(15,23,42,0.88);color:#e2e8f0;font-size:11px;font-weight:700;';
    root.append(cursor, hud, overlay, pill);
    document.body.appendChild(root);
    let state = { timeMs: 0, totalMs: cfg.totalDurationMs || 0, scene: 'HOME', vw: cfg.vw || 1280, vh: cfg.vh || 720 };
    const drawHud = () => {
      const fmt = (ms) => { const s = Math.max(0, Math.floor(ms/1000)); return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0'); };
      hud.textContent = 'REPLAY • ' + (cfg.anonymizedUserId||'anon') + ' • ' + state.vw + 'x' + state.vh + ' • ' + fmt(state.timeMs) + '/' + fmt(state.totalMs) + ' • ' + state.scene.toUpperCase();
    };
    drawHud();
    window.__replayPlayer = {
      setCursor: (x, y, _pt, pressed) => { cursor.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + (pressed?0.85:1) + ')'; },
      flashClick: (x, y, label) => {
        const ring = document.createElement('div');
        ring.style.cssText = 'position:fixed;left:'+x+'px;top:'+y+'px;width:12px;height:12px;border-radius:50%;border:3px solid #fde047;transform:translate(-50%,-50%) scale(1);opacity:1;transition:transform .4s,opacity .4s;';
        root.appendChild(ring);
        requestAnimationFrame(() => { ring.style.transform = 'translate(-50%,-50%) scale(4)'; ring.style.opacity = '0'; });
        setTimeout(() => ring.remove(), 450);
        if (label && label !== 'other') {
          const tag = document.createElement('div');
          tag.textContent = label;
          tag.style.cssText = 'position:fixed;left:'+(x+12)+'px;top:'+Math.max(8,y-24)+'px;padding:2px 6px;border-radius:4px;background:#0f172a;color:#fef08a;font-size:10px;';
          root.appendChild(tag); setTimeout(() => tag.remove(), 800);
        }
      },
      setKeyBadge: () => {},
      setHudStatus: (p) => { state = { ...state, ...p }; drawHud(); },
      setActivityState: (s, detail, elapsedMs) => {
        const secs = elapsedMs >= 1000 ? ' • ' + Math.floor(elapsedMs/1000) + 's' : '';
        if (s === 'active') { overlay.style.display = 'none'; pill.style.display = 'none'; cursor.style.opacity = '1'; }
        else if (s === 'ad' || s === 'portal_paused' || s === 'tab_hidden') {
          pill.style.display = 'none'; overlay.style.display = 'flex'; cursor.style.opacity = '0.35';
          badge.textContent = s === 'ad' ? 'AD PLAYING' + (detail ? ' ('+detail+')':'') + secs : s === 'portal_paused' ? 'PORTAL PAUSED'+secs : 'TAB HIDDEN'+secs;
        } else {
          overlay.style.display = 'none'; pill.style.display = 'block'; cursor.style.opacity = '0.5';
          pill.textContent = s === 'unfocused' ? 'WINDOW UNFOCUSED'+secs : s === 'cursor_out' ? 'CURSOR OUTSIDE FRAME'+secs : 'USER IDLE'+secs;
        }
      },
      applyScroll: (name, top) => { const el = document.querySelector('[data-replay-scroll="'+name+'"]') || document.getElementById(name); if (el) el.scrollTop = top; },
      flashOtherKey: () => {},
      reconcileState: () => 0,
    };
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
`;

export async function reconstructReplayVideo({
  trace,
  buildDir,
  gameUrl = '',
  outDir,
  readySelector = 'canvas, #app, #root, body',
  speed = 1,
  maxIdleMs = 0,
  idleSpeed = 8,
  maxDurationSec = 600,
  mp4 = false,
  onProgress = () => {},
}) {
  const replay = trace?.ops ? trace : normalizeReplayTrace(trace);
  if (!replay.ok) throw new Error('Invalid replay trace');
  if (!gameUrl && !fs.existsSync(path.join(buildDir, 'index.html'))) {
    throw new Error(`Game build not found at ${buildDir}/index.html`);
  }

  const opts = resolveReplayPlaybackOptions({ speed, maxIdleMs, idleSpeed, maxDurationSec });
  fs.mkdirSync(outDir, { recursive: true });
  const tmpVideoDir = path.join(outDir, `.tmp-${process.pid}-${Date.now()}`);
  fs.mkdirSync(tmpVideoDir, { recursive: true });

  const vw = Math.max(320, Math.round(Number(replay.init.vw) || 1280));
  const vh = Math.max(240, Math.round(Number(replay.init.vh) || 720));
  const dpr = Math.min(2, Math.max(1, Number(replay.init.dpr) || 1));
  const isMobile = Boolean(replay.init.mob);
  const videoSize = computeVideoDimensions(vw, vh, 1280, 960);
  const aspectRatio = formatAspectRatio(vw, vh);

  const staticSrv = gameUrl ? null : await startStaticServer(buildDir);
  const targetUrl = gameUrl || staticSrv.url;
  const executablePath = resolveChromeExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--mute-audio'],
  });

  const baseName = `${replay.anonymizedUserId}-${replay.anonymizedSessionId}`;
  const keyframes = [];
  const timeline = [];
  const pauseSummary = [];
  const recordedIdleWindows = [];
  const warnings = [...(replay.warnings || [])];
  let videoPath = '';
  let mp4Path = null;
  let clicksReplayed = 0;
  let eventsReplayed = 0;
  let postSpeedApplied = false;

  try {
    const context = await browser.newContext({
      viewport: { width: vw, height: vh },
      deviceScaleFactor: dpr,
      isMobile,
      hasTouch: isMobile || Boolean(replay.init.coarse),
      recordVideo: { dir: tmpVideoDir, size: videoSize },
    });
    const page = await context.newPage();

    await page.route(/(playgama\.com|gamepix\.com|gamemonetize\.com|gamedistribution\.com|gpx\.io)/i, (route) => {
      if (/\.js(\?|$)/i.test(route.request().url())) {
        return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.addInitScript(
      (cfg) => {
        window.__REPLAY_CONFIG__ = cfg;
      },
      {
        seed: Number(replay.init.seed || 1) >>> 0,
        stateSnapshot: replay.init.state_s || replay.init.save_s || {},
        abMap: replay.init.ab_map || {},
        isMobile,
        isCoarse: Boolean(replay.init.coarse),
        anonymizedUserId: replay.anonymizedUserId,
        anonymizedSessionId: replay.anonymizedSessionId,
        totalDurationMs: replay.totalDurationMs,
        vw,
        vh,
      }
    );

    onProgress('Loading game build...');
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector(readySelector, { timeout: 15000 }).catch(() => {});
    await page.addScriptTag({ content: FALLBACK_OVERLAY_SCRIPT }).catch(() => {});
    const recordStartEpochMs = Date.now();
    await page.waitForTimeout(400);

    const kfBoot = path.join(outDir, `${baseName}-01-boot.png`);
    await page.screenshot({ path: kfBoot }).catch(() => {});
    keyframes.push(kfBoot);

    let currentScene = replay.scenes[0] || 'home';
    let tabHidden = replay.init.vis === 0;
    let windowFocused = replay.init.foc !== 0;
    let cursorInside = true;
    let portalPaused = false;
    let adDetail = '';
    let stateEnteredTMs = 0;

    const resolveState = () => {
      if (adDetail) return { state: 'ad', detail: adDetail };
      if (tabHidden) return { state: 'tab_hidden', detail: '' };
      if (portalPaused) return { state: 'portal_paused', detail: '' };
      if (!windowFocused) return { state: 'unfocused', detail: '' };
      if (!cursorInside) return { state: 'cursor_out', detail: '' };
      return { state: 'active', detail: '' };
    };

    const syncOverlay = async (tMs) => {
      const cur = resolveState();
      await page
        .evaluate(
          ({ state, detail, elapsedMs }) => window.__replayPlayer?.setActivityState(state, detail, elapsedMs),
          { state: cur.state, detail: cur.detail, elapsedMs: cur.state === 'active' ? 0 : Math.max(0, tMs - stateEnteredTMs) }
        )
        .catch(() => {});
    };

    let prevT = 0;
    let lastPointerUp = null;
    const endMs = Number.isFinite(opts.maxDurationMs)
      ? Math.min(replay.totalDurationMs || opts.maxDurationMs, opts.maxDurationMs)
      : replay.totalDurationMs || Infinity;

    for (const ev of replay.ops) {
      if (ev.tMs > endMs) break;
      const gapMs = Math.max(0, ev.tMs - prevT);
      if (gapMs >= 3000) {
        const cur = resolveState();
        pauseSummary.push({
          startMs: prevT,
          endMs: ev.tMs,
          durationMs: gapMs,
          reason: cur.state === 'active' ? 'idle' : cur.state,
          ...(cur.detail ? { detail: cur.detail } : {}),
        });
      }
      if (gapMs > 0) {
        if (opts.maxIdleMs > 0 && gapMs > opts.maxIdleMs) {
          const idleStart = Date.now();
          await page.waitForTimeout(Math.min(gapMs, 2000));
          recordedIdleWindows.push({ startEpochMs: idleStart, endEpochMs: Date.now() });
        } else {
          await page.waitForTimeout(Math.min(gapMs, 8000));
        }
      }
      prevT = ev.tMs;

      const [a0, a1, a2, a3] = ev.args;
      if (ev.op === REPLAY_OP.PM) {
        const x = Number(a0) || 0;
        const y = Number(a1) || 0;
        await page.mouse.move(x, y).catch(() => {});
        await page.evaluate(({ x, y, pt }) => window.__replayPlayer?.setCursor(x, y, pt, false), { x, y, pt: Number(a2) || 0 }).catch(() => {});
      } else if (ev.op === REPLAY_OP.PD) {
        const x = Number(a0) || 0;
        const y = Number(a1) || 0;
        await page.mouse.move(x, y).catch(() => {});
        await page.mouse.down().catch(() => {});
        await page.evaluate(({ x, y, pt }) => window.__replayPlayer?.setCursor(x, y, pt, true), { x, y, pt: Number(a3) || 0 }).catch(() => {});
      } else if (ev.op === REPLAY_OP.PU) {
        const x = Number(a0) || 0;
        const y = Number(a1) || 0;
        await page.mouse.move(x, y).catch(() => {});
        await page.mouse.up().catch(() => {});
        await page.evaluate(({ x, y, pt }) => window.__replayPlayer?.setCursor(x, y, pt, false), { x, y, pt: Number(a2) || 0 }).catch(() => {});
        lastPointerUp = { tMs: ev.tMs, x, y };
      } else if (ev.op === REPLAY_OP.CL) {
        const x = Number(a0) || 0;
        const y = Number(a1) || 0;
        const target = replay.targets[Number(a2) || 0] || 'other';
        const label = a3 ? `${target}:${a3}` : target;
        clicksReplayed += 1;
        timeline.push({ tMs: ev.tMs, type: 'click', x, y, target: label });
        await page.evaluate(({ x, y, label }) => window.__replayPlayer?.flashClick(x, y, label), { x, y, label }).catch(() => {});
        const matchedPu = lastPointerUp && ev.tMs - lastPointerUp.tMs <= 350 && Math.hypot(x - lastPointerUp.x, y - lastPointerUp.y) <= 24;
        if (!matchedPu) await page.mouse.click(x, y).catch(() => {});
      } else if (ev.op === REPLAY_OP.KD) {
        const code = REPLAY_KEY_TABLE[Number(a0)];
        if (code) {
          await page.keyboard.down(code).catch(() => {});
          await page.evaluate((c) => window.__replayPlayer?.setKeyBadge(c, true), code).catch(() => {});
        }
      } else if (ev.op === REPLAY_OP.KU) {
        const code = REPLAY_KEY_TABLE[Number(a0)];
        if (code) {
          await page.keyboard.up(code).catch(() => {});
          await page.evaluate((c) => window.__replayPlayer?.setKeyBadge(c, false), code).catch(() => {});
        }
      } else if (ev.op === REPLAY_OP.RS) {
        const nextW = Math.max(320, Math.round(Number(a0) || vw));
        const nextH = Math.max(240, Math.round(Number(a1) || vh));
        await page.setViewportSize({ width: nextW, height: nextH }).catch(() => {});
        await page.evaluate(({ w, h }) => window.__replayPlayer?.setHudStatus({ vw: w, vh: h }), { w: nextW, h: nextH }).catch(() => {});
      } else if (ev.op === REPLAY_OP.SC) {
        currentScene = replay.scenes[Number(a0) || 0] || 'home';
        timeline.push({ tMs: ev.tMs, type: 'scene', scene: currentScene });
        await page.evaluate(({ t, total, s }) => window.__replayPlayer?.setHudStatus({ timeMs: t, totalMs: total, scene: s }), {
          t: ev.tMs,
          total: replay.totalDurationMs,
          s: currentScene,
        }).catch(() => {});
      } else if (ev.op === REPLAY_OP.VS) {
        tabHidden = Number(a0) === 0;
        stateEnteredTMs = ev.tMs;
        await syncOverlay(ev.tMs);
      } else if (ev.op === REPLAY_OP.FC) {
        if (Number(a0) === 0) windowFocused = false;
        else if (Number(a0) === 1) windowFocused = true;
        else if (Number(a0) === 2) cursorInside = false;
        else if (Number(a0) === 3) cursorInside = true;
        stateEnteredTMs = ev.tMs;
        await syncOverlay(ev.tMs);
      } else if (ev.op === REPLAY_OP.EP) {
        const paused = Number(a0) === 1;
        const reason = REPLAY_PAUSE_REASON[Number(a1)] || 'unknown';
        if (reason === 'hidden') tabHidden = paused;
        else if (reason === 'ad_open') adDetail = paused ? 'AD' : '';
        else portalPaused = paused;
        stateEnteredTMs = ev.tMs;
        await syncOverlay(ev.tMs);
      } else if (ev.op === REPLAY_OP.AS) {
        adDetail = Number(a0) === 1 ? 'REWARDED' : Number(a0) === 2 ? 'PORTAL AD' : 'INTERSTITIAL';
        stateEnteredTMs = ev.tMs;
        await syncOverlay(ev.tMs);
      } else if (ev.op === REPLAY_OP.AD) {
        adDetail = '';
        stateEnteredTMs = ev.tMs;
        await syncOverlay(ev.tMs);
      } else if (ev.op === REPLAY_OP.WH) {
        const target = replay.scrollTargets[Number(a0) || 0] || 'other';
        await page.evaluate(({ name, top }) => window.__replayPlayer?.applyScroll(name, top), { name: target, top: Number(a1) || 0 }).catch(() => {});
      } else if (ev.op === REPLAY_OP.OK) {
        await page.evaluate(() => window.__replayPlayer?.flashOtherKey()).catch(() => {});
      }

      if (eventsReplayed % 10 === 0) {
        await page.evaluate(({ t, total, s }) => window.__replayPlayer?.setHudStatus({ timeMs: t, totalMs: total, scene: s }), {
          t: ev.tMs,
          total: replay.totalDurationMs,
          s: currentScene,
        }).catch(() => {});
      }
      eventsReplayed += 1;
    }

    await page.waitForTimeout(350);
    const kfEnd = path.join(outDir, `${baseName}-02-end.png`);
    await page.screenshot({ path: kfEnd }).catch(() => {});
    keyframes.push(kfEnd);

    const video = page.video();
    const recordEndEpochMs = Date.now();
    await context.close();

    if (video) {
      const rawVideoPath = await video.path();
      const rawDurationSec =
        probeVideoDurationSec(rawVideoPath) ?? Math.max(0.1, (recordEndEpochMs - recordStartEpochMs) / 1000);
      const zeroEpoch = recordEndEpochMs - rawDurationSec * 1000;
      const idleSegments = recordedIdleWindows.map((w) => ({
        startSec: (w.startEpochMs - zeroEpoch) / 1000,
        endSec: (w.endEpochMs - zeroEpoch) / 1000,
      }));
      const fg = buildPostSpeedFilterGraph({
        totalDurationSec: rawDurationSec,
        speed: opts.speed,
        idleSpeed: opts.idleSpeed,
        idleSegments,
      });

      videoPath = path.join(outDir, `${baseName}.webm`);
      if (!fg) {
        fs.copyFileSync(rawVideoPath, videoPath);
      } else {
        try {
          execFileSync(
            'ffmpeg',
            ['-y', '-i', rawVideoPath, '-filter_complex', fg.filterComplex, '-map', '[vout]', '-an', '-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-deadline', 'realtime', '-cpu-used', '6', videoPath],
            { stdio: 'ignore' }
          );
          postSpeedApplied = true;
        } catch {
          fs.copyFileSync(rawVideoPath, videoPath);
          warnings.push('ffmpeg_post_speed_failed_kept_1x');
        }
      }
      if (mp4) {
        const candidateMp4 = videoPath.replace(/\.webm$/i, '.mp4');
        try {
          execFileSync('ffmpeg', ['-y', '-i', videoPath, '-movflags', '+faststart', '-pix_fmt', 'yuv420p', candidateMp4], { stdio: 'ignore' });
          mp4Path = candidateMp4;
        } catch {
          mp4Path = null;
        }
      }
      fs.rmSync(rawVideoPath, { force: true });
    }
  } finally {
    await browser.close().catch(() => {});
    staticSrv?.server?.close();
    fs.rmSync(tmpVideoDir, { recursive: true, force: true });
  }

  return {
    ok: true,
    status: 'reconstructed',
    anonymizedUserId: replay.anonymizedUserId,
    anonymizedSessionId: replay.anonymizedSessionId,
    videoPath,
    mp4Path,
    videoFile: videoPath ? path.basename(videoPath) : null,
    mp4File: mp4Path ? path.basename(mp4Path) : null,
    keyframes: keyframes.map((k) => path.basename(k)),
    viewport: `${vw}x${vh}`,
    aspectRatio,
    totalDurationMs: replay.totalDurationMs,
    eventsReplayed,
    clicksReplayed,
    postSpeedApplied,
    warnings,
    pauseSummary,
    botPatternDetected: detectGridBotClicks(timeline),
    timeline: timeline.slice(0, 60),
  };
}
