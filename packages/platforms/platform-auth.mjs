import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { resolveChromeExecutable } from '../core/capture-screenshot.mjs';
import { getCoinboxHome } from '../core/workspace.mjs';

const PLAYGAMA_AUTH_BASE = 'https://developer.playgama.com';
const PLAYGAMA_REGISTER_URL = `${PLAYGAMA_AUTH_BASE}/api/oauth/register`;
const PLAYGAMA_AUTHORIZE_URL = `${PLAYGAMA_AUTH_BASE}/api/oauth/authorize`;
const PLAYGAMA_TOKEN_URL = `${PLAYGAMA_AUTH_BASE}/api/oauth/token`;

export const PLATFORM_LOGIN_URLS = {
  gamepix: 'https://my.gamepix.com/',
  gxgames: 'https://dev.gx.games/',
  gamedistribution: 'https://developer.gamedistribution.com/',
};

const OPERA_SECURITY_URL = 'https://auth.opera.com/account/edit-profile/security';

export function isGoogleAuthUrl(url = '') {
  try {
    const parsed = new URL(String(url || ''));
    const host = parsed.hostname.toLowerCase();
    return host === 'accounts.google.com' || host.endsWith('.accounts.google.com');
  } catch {
    return false;
  }
}

export function getBrowserAuthGuidance(platformId = '', { googleSignInDetected = false } = {}) {
  const id = String(platformId || '').toLowerCase();
  if (id === 'gxgames') {
    if (googleSignInDetected) {
      return {
        hint: 'Google blocks "Continue with Google" inside automated browsers. Return to Opera sign-in and use your Opera email and password instead (if you signed up with Google, add an Opera password in your normal browser or use "Forgot password?" on auth.opera.com).',
        helpUrl: OPERA_SECURITY_URL,
        helpLabel: 'Add Opera Password',
      };
    }
    return {
      hint: 'Sign in with your Opera email and password. Avoid "Continue with Google" — Google blocks sign-in in automated browser windows.',
      helpUrl: OPERA_SECURITY_URL,
      helpLabel: 'Set an Opera password',
    };
  }
  if (googleSignInDetected) {
    return {
      hint: 'Google blocks "Continue with Google" inside automated browsers. Return to the portal sign-in page and use your email and password instead.',
      helpUrl: null,
      helpLabel: null,
    };
  }
  return {
    hint: 'Sign in with email and password. Avoid "Continue with Google" — Google blocks sign-in in automated browser windows.',
    helpUrl: null,
    helpLabel: null,
  };
}

export function getSharedPlatformAuthDir(coinboxHome = getCoinboxHome()) {
  return path.join(getCoinboxHome(coinboxHome), 'platform-auth');
}

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function writeJsonSecure(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on unsupported filesystems
  }
}

function openExternalUrl(url) {
  if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

export class PlatformAuthManager extends EventEmitter {
  constructor() {
    super();
    this.sessions = new Map();
    this.handles = new Map();
  }

  _key(gameId, platformId) {
    return `${gameId}:${platformId}`;
  }

  _setState(key, patch) {
    const prev = this.sessions.get(key) || {};
    const next = {
      ...prev,
      ...patch,
      key,
      updatedAt: new Date().toISOString(),
    };
    this.sessions.set(key, next);
    this.emit('update', next);
    return next;
  }

  listSessions(gameId = null) {
    const all = Array.from(this.sessions.values());
    return gameId ? all.filter((s) => s.gameId === gameId) : all;
  }

  async startAuth({
    gameId,
    platformId,
    platformName,
    authMethod = '',
    portalUrl = '',
    automationDir,
    coinboxHome = getCoinboxHome(),
    fetchImpl = fetch,
    openBrowser = true,
  }) {
    const key = this._key(gameId, platformId);
    await this.cancelAuth({ gameId, platformId });

    const displayName = platformName || platformId;
    const isOAuth = platformId === 'playgama' || authMethod === 'oauth-mcp';

    if (isOAuth) {
      return this._startPlaygamaOAuth({
        key,
        gameId,
        platformId,
        platformName: displayName,
        automationDir,
        coinboxHome,
        fetchImpl,
        openBrowser,
      });
    }

    return this._startBrowserAuth({
      key,
      gameId,
      platformId,
      platformName: displayName,
      portalUrl: portalUrl || PLATFORM_LOGIN_URLS[platformId] || '',
      automationDir,
      coinboxHome,
    });
  }

  async _startPlaygamaOAuth({
    key,
    gameId,
    platformId,
    platformName,
    automationDir,
    coinboxHome,
    fetchImpl,
    openBrowser,
  }) {
    const verifier = base64Url(crypto.randomBytes(32));
    const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
    const state = base64Url(crypto.randomBytes(16));

    this._setState(key, {
      gameId,
      platformId,
      platformName,
      mode: 'oauth',
      status: 'starting',
      authUrl: null,
      portalUrl: PLAYGAMA_AUTH_BASE,
      message: `Registering OAuth client with ${platformName}...`,
      error: null,
    });

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const err = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const retState = url.searchParams.get('state');
      if (err) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(`<h2>${platformName} authorization failed</h2><p>${String(err)}</p>`);
        this._cleanupHandle(key);
        this._setState(key, {
          status: 'error',
          authUrl: null,
          error: `Authorization failed: ${err}`,
          message: `${platformName} authorization failed.`,
        });
        return;
      }
      if (!code || retState !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end('<h2>Invalid callback</h2><p>State mismatch or missing code.</p>');
        this._cleanupHandle(key);
        this._setState(key, {
          status: 'error',
          authUrl: null,
          error: 'Invalid callback state or missing authorization code.',
          message: `${platformName} authorization failed.`,
        });
        return;
      }

      try {
        const handle = this.handles.get(key);
        const params = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: handle?.clientId || '',
          code,
          redirect_uri: handle?.redirectUri || '',
          code_verifier: verifier,
        });
        const tokRes = await fetchImpl(PLAYGAMA_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
        });
        if (!tokRes.ok) {
          const body = await tokRes.text().catch(() => '');
          throw new Error(`Token exchange failed (HTTP ${tokRes.status}): ${body.slice(0, 160)}`);
        }
        const tokens = await tokRes.json();
        const payload = {
          client_id: handle?.clientId || '',
          access_token: tokens.access_token || '',
          refresh_token: tokens.refresh_token || '',
          expires_at: tokens.expires_in ? Date.now() + Number(tokens.expires_in) * 1000 : 0,
          saved_at: new Date().toISOString(),
        };

        const sharedPath = path.join(getSharedPlatformAuthDir(coinboxHome), `${platformId}-token.json`);
        const gamePath = path.join(path.resolve(automationDir), '.runtime', `${platformId}-token.json`);
        writeJsonSecure(sharedPath, payload);
        writeJsonSecure(gamePath, payload);

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<h2>${platformName} connected to Coinbox!</h2><p>You can close this tab and return to the dashboard.</p>`);
        this._cleanupHandle(key);
        this._setState(key, {
          status: 'connected',
          authUrl: null,
          error: null,
          message: `${platformName} connected!`,
        });
      } catch (exchangeErr) {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end(`<h2>Token exchange failed</h2><p>${exchangeErr.message}</p>`);
        this._cleanupHandle(key);
        this._setState(key, {
          status: 'error',
          authUrl: null,
          error: exchangeErr.message,
          message: `${platformName} token exchange failed.`,
        });
      }
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;

    try {
      const regRes = await fetchImpl(PLAYGAMA_REGISTER_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'coinbox-playgama-agent',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          scope: 'mcp',
        }),
      });
      if (!regRes.ok) {
        const body = await regRes.text().catch(() => '');
        throw new Error(`OAuth client registration failed (HTTP ${regRes.status}): ${body.slice(0, 160)}`);
      }
      const reg = await regRes.json();
      const clientId = reg.client_id;
      if (!clientId) throw new Error('Playgama registration did not return client_id.');

      const authUrl = new URL(PLAYGAMA_AUTHORIZE_URL);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('scope', 'mcp');
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);

      const authUrlStr = authUrl.toString();
      this.handles.set(key, { mode: 'oauth', server, clientId, redirectUri });

      if (openBrowser) openExternalUrl(authUrlStr);

      return this._setState(key, {
        status: 'waiting_browser',
        authUrl: authUrlStr,
        error: null,
        message: `Approve ${platformName} in your browser to finish connecting.`,
      });
    } catch (err) {
      try {
        server.close();
      } catch {}
      return this._setState(key, {
        status: 'error',
        authUrl: null,
        error: err.message,
        message: `Failed to start ${platformName} OAuth.`,
      });
    }
  }

  async _startBrowserAuth({
    key,
    gameId,
    platformId,
    platformName,
    portalUrl,
    automationDir,
    coinboxHome,
  }) {
    if (!portalUrl) {
      return this._setState(key, {
        gameId,
        platformId,
        platformName,
        mode: 'browser',
        status: 'error',
        authUrl: null,
        portalUrl: null,
        error: 'Set a Portal / Dashboard URL in Configure first.',
        message: 'Portal URL missing.',
      });
    }

    if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      return this._setState(key, {
        gameId,
        platformId,
        platformName,
        mode: 'browser',
        status: 'error',
        authUrl: null,
        portalUrl,
        error: 'No desktop display detected to open a sign-in browser window.',
        message: 'Desktop display unavailable.',
      });
    }

    this._setState(key, {
      gameId,
      platformId,
      platformName,
      mode: 'browser',
      status: 'starting',
      authUrl: null,
      portalUrl,
      error: null,
      message: `Opening ${platformName} sign-in window...`,
    });

    try {
      const { chromium } = await import('playwright-core');
      const browser = await chromium.launch({
        headless: false,
        executablePath: resolveChromeExecutable(),
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });

      const sharedPath = path.join(getSharedPlatformAuthDir(coinboxHome), `${platformId}-storage.json`);
      const gamePath = path.join(path.resolve(automationDir), '.runtime', `${platformId}-storage.json`);
      const existingState = fs.existsSync(gamePath) ? gamePath : fs.existsSync(sharedPath) ? sharedPath : undefined;

      const context = await browser.newContext({
        viewport: { width: 1280, height: 860 },
        ...(existingState ? { storageState: existingState } : {}),
      });
      const page = await context.newPage();
      await page.goto(portalUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});

      const syncGoogleWarning = () => {
        const cur = this.sessions.get(key);
        if (!cur || cur.status !== 'waiting_user') return;
        const urls = context.pages().map((pg) => {
          try {
            return pg.url();
          } catch {
            return '';
          }
        });
        const onGoogle = urls.some((u) => isGoogleAuthUrl(u));
        if (Boolean(cur.googleSignInDetected) !== onGoogle) {
          const g = getBrowserAuthGuidance(platformId, { googleSignInDetected: onGoogle });
          this._setState(key, {
            googleSignInDetected: onGoogle,
            authHint: g.hint,
            helpUrl: g.helpUrl,
            helpLabel: g.helpLabel,
          });
        }
      };

      const trackPage = (pg) => {
        if (!pg || typeof pg.on !== 'function') return;
        pg.on('framenavigated', (frame) => {
          if (typeof pg.mainFrame !== 'function' || frame === pg.mainFrame()) {
            syncGoogleWarning();
          }
        });
        pg.on('close', syncGoogleWarning);
      };

      trackPage(page);
      if (typeof context.on === 'function') {
        context.on('page', trackPage);
      }

      this.handles.set(key, {
        mode: 'browser',
        browser,
        context,
        page,
        portalUrl,
        automationDir,
        coinboxHome,
        platformId,
        platformName,
      });

      browser.on('disconnected', () => {
        const cur = this.sessions.get(key);
        this.handles.delete(key);
        if (cur && cur.status === 'waiting_user') {
          this._setState(key, {
            status: 'cancelled',
            message: `${platformName} browser window closed before saving.`,
          });
        }
      });

      const guidance = getBrowserAuthGuidance(platformId, { googleSignInDetected: false });
      return this._setState(key, {
        status: 'waiting_user',
        googleSignInDetected: false,
        authHint: guidance.hint,
        helpUrl: guidance.helpUrl,
        helpLabel: guidance.helpLabel,
        error: null,
        message: `Sign in to ${platformName} in the opened browser window, then click "I'm Signed In — Save Session".`,
      });
    } catch (err) {
      return this._setState(key, {
        status: 'error',
        error: err.message,
        message: `Failed to open browser window for ${platformName}.`,
      });
    }
  }

  async resetBrowserAuthPage({ gameId, platformId }) {
    const key = this._key(gameId, platformId);
    const handle = this.handles.get(key);
    if (!handle || handle.mode !== 'browser') {
      throw new Error(`No active browser sign-in session for "${platformId}".`);
    }
    const pages = typeof handle.context.pages === 'function' ? handle.context.pages() : [];
    const openPages = pages.filter((p) => (typeof p.isClosed === 'function' ? !p.isClosed() : true));
    let primaryPage =
      handle.page && (typeof handle.page.isClosed !== 'function' || !handle.page.isClosed())
        ? handle.page
        : openPages.find((p) => !isGoogleAuthUrl(p.url?.() || '')) || openPages[0] || null;
    if (!primaryPage && typeof handle.context.newPage === 'function') {
      primaryPage = await handle.context.newPage();
    }
    handle.page = primaryPage;

    for (const p of openPages) {
      if (p === primaryPage) continue;
      let url = '';
      try {
        url = p.url();
      } catch {
        url = '';
      }
      if (isGoogleAuthUrl(url)) {
        try {
          await p.close();
        } catch {
          // ignore
        }
      }
    }

    if (primaryPage) {
      await primaryPage.bringToFront?.().catch(() => {});
      await primaryPage.goto?.(handle.portalUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    }

    const guidance = getBrowserAuthGuidance(handle.platformId, { googleSignInDetected: false });
    return this._setState(key, {
      status: 'waiting_user',
      googleSignInDetected: false,
      authHint: guidance.hint,
      helpUrl: guidance.helpUrl,
      helpLabel: guidance.helpLabel,
      error: null,
    });
  }

  async completeBrowserAuth({ gameId, platformId }) {
    const key = this._key(gameId, platformId);
    const handle = this.handles.get(key);
    if (!handle || handle.mode !== 'browser') {
      throw new Error(`No active browser sign-in session for "${platformId}".`);
    }
    const pageUrls =
      typeof handle.context.pages === 'function'
        ? handle.context
            .pages()
            .map((p) => {
              try {
                return p.url();
              } catch {
                return '';
              }
            })
            .filter(Boolean)
        : [];
    if (pageUrls.length > 0 && pageUrls.every((u) => isGoogleAuthUrl(u))) {
      throw new Error(
        `Still on Google Sign-In, which Google blocks in automated browsers. Return to ${handle.platformName} and sign in with email and password before saving.`
      );
    }

    const storageState = await handle.context.storageState();
    const sharedPath = path.join(getSharedPlatformAuthDir(handle.coinboxHome), `${handle.platformId}-storage.json`);
    const gamePath = path.join(path.resolve(handle.automationDir), '.runtime', `${handle.platformId}-storage.json`);
    writeJsonSecure(sharedPath, storageState);
    writeJsonSecure(gamePath, storageState);

    this.handles.delete(key);
    try {
      await handle.browser.close();
    } catch {
      // ignore
    }

    return this._setState(key, {
      status: 'connected',
      googleSignInDetected: false,
      authHint: null,
      helpUrl: null,
      helpLabel: null,
      error: null,
      message: `${handle.platformName} session saved!`,
    });
  }

  _cleanupHandle(key) {
    const handle = this.handles.get(key);
    if (!handle) return null;
    this.handles.delete(key);
    if (handle.mode === 'oauth' && handle.server) {
      try {
        handle.server.close();
      } catch {}
    }
    return handle;
  }

  async cancelAuth({ gameId, platformId }) {
    const key = this._key(gameId, platformId);
    const handle = this._cleanupHandle(key);
    if (handle?.mode === 'browser' && handle.browser) {
      try {
        await handle.browser.close();
      } catch {}
    }
    if (this.sessions.has(key)) {
      const cur = this.sessions.get(key);
      if (cur.status === 'waiting_browser' || cur.status === 'waiting_user' || cur.status === 'starting') {
        return this._setState(key, {
          status: 'cancelled',
          authUrl: null,
          message: `${cur.platformName} authentication cancelled.`,
        });
      }
      return cur;
    }
    return { key, gameId, platformId, status: 'cancelled' };
  }

  async cancelAll() {
    for (const key of Array.from(this.handles.keys())) {
      const handle = this._cleanupHandle(key);
      if (handle?.mode === 'browser' && handle.browser) {
        try {
          await handle.browser.close();
        } catch {}
      }
    }
  }

  clearAuth({ automationDir, coinboxHome = getCoinboxHome(), platformId }) {
    const targets = [
      path.join(path.resolve(automationDir), '.runtime', `${platformId}-token.json`),
      path.join(path.resolve(automationDir), '.runtime', `${platformId}-storage.json`),
      path.join(getSharedPlatformAuthDir(coinboxHome), `${platformId}-token.json`),
      path.join(getSharedPlatformAuthDir(coinboxHome), `${platformId}-storage.json`),
    ];
    for (const p of targets) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
    return { ok: true };
  }
}
