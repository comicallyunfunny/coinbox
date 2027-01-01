import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const OAUTH_URL_RE = /https:\/\/dash\.cloudflare\.com\/oauth2\/auth[^\s"'<>]+/;

export function resolveWranglerInvocation({ execImpl = execFileSync } = {}) {
  const localBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'wrangler');
  if (fs.existsSync(localBin)) {
    return { cmd: localBin, prefixArgs: [] };
  }
  try {
    const resolved = execImpl('which', ['wrangler'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    if (resolved) {
      return { cmd: resolved, prefixArgs: [] };
    }
  } catch {
    // fall through to npx
  }
  return { cmd: 'npx', prefixArgs: ['--yes', 'wrangler'] };
}

function emptyWranglerStatus() {
  return {
    loggedIn: false,
    email: null,
    authType: null,
    accounts: [],
    permissions: [],
    hasWorkersWrite: false,
    hasD1Write: false,
  };
}

export function getWranglerStatus({ execImpl = execFileSync } = {}) {
  try {
    const { cmd, prefixArgs } = resolveWranglerInvocation({ execImpl });
    const stdout = execImpl(cmd, [...prefixArgs, 'whoami', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 12000,
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
    });
    const text = String(stdout || '');
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) return emptyWranglerStatus();
    const parsed = JSON.parse(text.slice(start, end + 1));
    const permissions = Array.isArray(parsed?.tokenPermissions) ? parsed.tokenPermissions : [];
    const accounts = Array.isArray(parsed?.accounts)
      ? parsed.accounts.map((a) => ({
          id: String(a.id || ''),
          name: String(a.name || a.id || ''),
        }))
      : [];
    return {
      loggedIn: Boolean(parsed?.loggedIn),
      email: parsed?.email || null,
      authType: parsed?.authType || null,
      accounts,
      permissions,
      hasWorkersWrite: permissions.some((p) => String(p).startsWith('workers')),
      hasD1Write: permissions.some((p) => String(p).startsWith('d1')),
    };
  } catch {
    return emptyWranglerStatus();
  }
}

export class WranglerLoginManager extends EventEmitter {
  constructor({ execImpl = execFileSync, spawnImpl = spawn, cacheTtlMs = 8000 } = {}) {
    super();
    this.execImpl = execImpl;
    this.spawnImpl = spawnImpl;
    this.cacheTtlMs = cacheTtlMs;
    this.proc = null;
    this.state = {
      inProgress: false,
      authUrl: null,
      error: null,
      lastCheckedAt: 0,
      wrangler: emptyWranglerStatus(),
    };
  }

  getState() {
    return {
      inProgress: this.state.inProgress,
      authUrl: this.state.authUrl,
      error: this.state.error,
      lastCheckedAt: this.state.lastCheckedAt || null,
      wrangler: this.state.wrangler,
    };
  }

  checkStatus({ forceRefresh = false } = {}) {
    const age = Date.now() - (this.state.lastCheckedAt || 0);
    if (!forceRefresh && this.state.lastCheckedAt > 0 && age < this.cacheTtlMs) {
      return this.getState();
    }
    this.state.wrangler = getWranglerStatus({ execImpl: this.execImpl });
    this.state.lastCheckedAt = Date.now();
    return this.getState();
  }

  startLogin({ spawnImpl = this.spawnImpl } = {}) {
    if (this.state.inProgress) return this.getState();

    const { cmd, prefixArgs } = resolveWranglerInvocation({ execImpl: this.execImpl });
    this.state.inProgress = true;
    this.state.authUrl = null;
    this.state.error = null;
    this.emit('update', this.getState());

    const handleChunk = (chunk) => {
      const text = String(chunk || '');
      const m = text.match(OAUTH_URL_RE);
      if (m && m[0] && this.state.authUrl !== m[0]) {
        this.state.authUrl = m[0];
        this.emit('update', this.getState());
      }
    };

    let child;
    try {
      child = spawnImpl(cmd, [...prefixArgs, 'login'], {
        env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.state.inProgress = false;
      this.state.authUrl = null;
      this.state.error = err?.message || 'Failed to launch wrangler login.';
      this.emit('update', this.getState());
      return this.getState();
    }

    this.proc = child;
    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);
    child.on('error', (err) => {
      this.proc = null;
      this.state.inProgress = false;
      this.state.authUrl = null;
      this.state.error = err?.message || 'Failed to run wrangler login.';
      this.emit('update', this.getState());
    });
    child.on('close', (code) => {
      this.proc = null;
      this.state.inProgress = false;
      this.state.authUrl = null;
      if (code === 0) {
        this.state.wrangler = getWranglerStatus({ execImpl: this.execImpl });
        this.state.lastCheckedAt = Date.now();
        this.state.error = null;
      } else if (!this.state.error) {
        this.state.error = `Cloudflare login exited with code ${code}.`;
      }
      this.emit('update', this.getState());
    });

    return this.getState();
  }

  cancelLogin() {
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.state.inProgress = false;
    this.state.authUrl = null;
    this.emit('update', this.getState());
    return this.getState();
  }
}

export function updateWranglerBundleGameKeys(workerDir, gameKeys = {}) {
  const tomlPath = path.join(path.resolve(workerDir), 'wrangler.toml');
  if (!fs.existsSync(tomlPath)) return false;
  const raw = fs.readFileSync(tomlPath, 'utf8');
  const nextVal = `GAME_KEYS = '${JSON.stringify(gameKeys || {})}'`;
  const updated = /^GAME_KEYS\s*=.*$/m.test(raw)
    ? raw.replace(/^GAME_KEYS\s*=.*$/m, nextVal)
    : raw;
  const tmp = `${tomlPath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
  fs.writeFileSync(tmp, updated, 'utf8');
  fs.renameSync(tmp, tomlPath);
  return true;
}
