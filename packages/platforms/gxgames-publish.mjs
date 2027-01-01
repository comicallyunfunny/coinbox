#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveChromeExecutable } from '../core/capture-screenshot.mjs';
import { resolvePlatformStoragePath } from './watch-state.mjs';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_DASHBOARD_URL = 'https://dev.gx.games/';

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function getGxGamesPaths(automationDir, coinboxHome = null) {
  const resolved = path.resolve(automationDir);
  const runtimeDir = path.join(resolved, '.runtime');
  return {
    automationDir: resolved,
    repoRoot: path.resolve(resolved, '..'),
    runtimeDir,
    storagePath: resolvePlatformStoragePath(resolved, coinboxHome, 'gxgames-storage.json'),
    metaPath: path.join(runtimeDir, 'gxgames-meta.json'),
    configPath: path.join(resolved, 'config.json'),
  };
}

export function formatGxVersion(rawVersion = '') {
  const s = String(rawVersion || '').trim().replace(/^v/i, '');
  const parts = s.split('.').map((p) => p.replace(/[^0-9]/g, '')).filter(Boolean);
  if (parts.length === 0) return '1.0.0.0';
  while (parts.length < 4) parts.push('0');
  return parts.slice(0, 4).join('.');
}

export function assertCleanGxGamesArchive(zipPath) {
  const resolved = path.resolve(String(zipPath || ''));
  if (!fs.existsSync(resolved)) throw new Error(`Archive not found at ${resolved}`);
  const listing = execFileSync('unzip', ['-Z1', resolved], { encoding: 'utf8' });
  const entries = listing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const requiredFile of ['index.html', 'runner.json', 'runner.js']) {
    if (!entries.includes(requiredFile)) {
      throw new Error(`Invalid GX.games archive (${resolved}): ${requiredFile} missing at archive root.`);
    }
  }
  const forbidden = entries.find((e) => /playgama|gamepix/i.test(e));
  if (forbidden) {
    throw new Error(`GX.games archive rejected: contains forbidden entry "${forbidden}".`);
  }
  return resolved;
}

export function classifyGxGamesPageState({
  url = '',
  text = '',
  hasFileInput = false,
  hasChooseFileButton = false,
  hasPushToLiveButton = false,
  hasSubmitButton = false,
  sessionStatus = null,
} = {}) {
  const u = String(url || '').toLowerCase();
  const t = String(text || '');

  if (
    /\b(captcha|recaptcha|hcaptcha|turnstile|verify you are human|checking your browser|just a moment|access denied|ddos protection)\b/i.test(t) ||
    /\/cdn-cgi\/challenge/i.test(u)
  ) {
    return { state: 'captcha_blocked', reason: 'Anti-bot or CAPTCHA challenge detected; manual login required.' };
  }
  if (sessionStatus && sessionStatus.isAuthenticated === false) {
    return { state: 'auth_required', reason: 'GX Dev / Opera session is not authenticated.' };
  }
  const isAuthUrl = /(auth\.opera\.com|\/login|\/signin|\/sign-in|\/auth|\/oauth|accounts\.google\.com)/i.test(u);
  const hasDashboardSignals = /\b(my games|studio|games|upload new game|new game|publish & updates|custom upload|builds|releases|dashboard)\b/i.test(t);
  const hasLoginFormSignals = /\b(sign in|log in|opera account|forgot password|create account|continue with google)\b/i.test(t);
  if (isAuthUrl || (hasLoginFormSignals && !hasDashboardSignals && !hasFileInput && !hasChooseFileButton)) {
    return { state: 'auth_required', reason: 'GX Dev / Opera session expired or not logged in.' };
  }
  if (/\b(under review|pending review|in review|waiting for review|in moderation)\b/i.test(t) && !hasFileInput && !hasChooseFileButton) {
    return { state: 'review_in_progress', reason: 'A previous build is under review on GX.games.' };
  }
  if (hasFileInput || hasChooseFileButton) {
    return {
      state: 'ready',
      reason: hasChooseFileButton ? '"Choose file" control is available.' : 'File upload input is available.',
      hasPushToLiveButton: Boolean(hasPushToLiveButton),
      hasSubmitButton: Boolean(hasSubmitButton || hasPushToLiveButton),
    };
  }
  return { state: 'needs_navigation', reason: 'Authenticated on GX Dev; navigate to game upload page.' };
}

export async function loginGxGames(paths) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ headless: false, executablePath: resolveChromeExecutable(), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    await page.goto(DEFAULT_DASHBOARD_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
    process.stderr.write(
      'Sign in to GX Dev (Opera) using your Opera email and password in the opened browser (avoid "Continue with Google" — Google blocks sign-in in automated browsers; add an Opera password at https://auth.opera.com/account/edit-profile/security if needed), then press Enter here...\n'
    );
    await new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      rl.question('', () => {
        rl.close();
        resolve();
      });
    });
    fs.mkdirSync(path.dirname(paths.storagePath), { recursive: true, mode: 0o700 });
    await context.storageState({ path: paths.storagePath });
    try { fs.chmodSync(paths.storagePath, 0o600); } catch {}
    return { ok: true, status: 'logged_in', storagePath: paths.storagePath };
  } finally {
    await browser.close();
  }
}

export async function inspectGxGamesPortal(paths, opts = {}) {
  if (!fs.existsSync(paths.storagePath)) {
    return { ok: false, state: 'unconfigured', reason: 'No saved GX Dev session found.', exitCode: 2 };
  }
  const config = readJsonSafe(paths.configPath, {});
  const gxgCfg = (config.platforms || []).find((p) => p.id === 'gxgames') || {};
  const targetUrl = String(opts.url || gxgCfg.gameUrl || gxgCfg.dashboardUrl || DEFAULT_DASHBOARD_URL);
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: resolveChromeExecutable(), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, storageState: paths.storagePath });
    const page = await context.newPage();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    const text = await page.evaluate(() => (document.body?.innerText || '').slice(0, 12000)).catch(() => '');
    const hasFileInput = (await page.locator('input[type="file"]').count().catch(() => 0)) > 0;
    const hasChooseFileButton = await page.locator('button').filter({ hasText: /^choose file$/i }).first().isVisible().catch(() => false);
    const hasPushToLiveButton = await page.locator('button').filter({ hasText: /^push to live$/i }).first().isVisible().catch(() => false);
    const cls = classifyGxGamesPageState({ url: page.url(), text, hasFileInput, hasChooseFileButton, hasPushToLiveButton });
    return { ok: cls.state !== 'auth_required' && cls.state !== 'captcha_blocked', ...cls, url: page.url(), exitCode: cls.state === 'captcha_blocked' ? 4 : cls.state === 'auth_required' ? 3 : 0 };
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'status';
  const autoIdx = args.indexOf('--automation-dir');
  const automationDir = autoIdx >= 0 && args[autoIdx + 1] ? args[autoIdx + 1] : path.join(process.cwd(), '.coinbox');
  const paths = getGxGamesPaths(automationDir);
  (async () => {
    if (cmd === 'status') {
      process.stdout.write(`${JSON.stringify({ ok: true, configured: fs.existsSync(paths.storagePath) }, null, 2)}\n`);
    } else if (cmd === 'login') {
      process.stdout.write(`${JSON.stringify(await loginGxGames(paths), null, 2)}\n`);
    } else if (cmd === 'inspect') {
      const res = await inspectGxGamesPortal(paths);
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      process.exit(res.exitCode || 0);
    } else {
      throw new Error(`Unknown command: ${cmd}`);
    }
  })().catch((err) => {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  });
}
