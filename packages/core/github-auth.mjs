import { execFileSync, spawn } from 'node:child_process';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCoinboxHome, loadSecrets, saveSecrets, slugify } from './workspace.mjs';

const DEVICE_CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/;
const DEVICE_URL_RE = /https:\/\/github\.com\/login\/device\b/;
const AUTH_ERROR_RE = /sign in to github|not logged in|authentication failed|could not authenticate|bad credentials|401/i;

function makeAuthHeader(token) {
  const b64 = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
  return `http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}`;
}

function makeAuthError(message) {
  const err = new Error(message);
  err.authRequired = true;
  return err;
}

export function resolveGhBinary({ execImpl = execFileSync, checkFs = execImpl === execFileSync } = {}) {
  try {
    const out = String(
      execImpl('which', ['gh'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      }) || ''
    ).trim();
    if (out) return out;
  } catch {
    // fall through to well-known locations
  }
  if (!checkFs) return null;
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'gh'),
    '/usr/local/bin/gh',
    '/opt/homebrew/bin/gh',
    '/usr/bin/gh',
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

export function readGhHostsUsername(
  hostsPath = path.join(os.homedir(), '.config', 'gh', 'hosts.yml')
) {
  try {
    if (!hostsPath || !fs.existsSync(hostsPath)) return null;
    const raw = fs.readFileSync(hostsPath, 'utf8');
    const blockMatch = raw.match(/(?:^|\n)github\.com:\s*\n((?:[ \t]+[^\n]*\n?)*)/);
    if (!blockMatch) return null;
    const userMatch = blockMatch[1].match(/^\s+user:\s*([^\s#]+)/m);
    return userMatch ? userMatch[1].trim() : null;
  } catch {
    return null;
  }
}

export function isGhInstalled({ execImpl = execFileSync } = {}) {
  return Boolean(resolveGhBinary({ execImpl }));
}

export function resolveActiveGithubToken({
  coinboxHome = getCoinboxHome(),
  execImpl = execFileSync,
} = {}) {
  const secrets = loadSecrets(coinboxHome);
  if (secrets?.githubToken) return String(secrets.githubToken).trim();
  const ghBin = resolveGhBinary({ execImpl });
  if (!ghBin) return '';
  try {
    return String(
      execImpl(ghBin, ['auth', 'token'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 6000,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      }) || ''
    ).trim();
  } catch {
    return '';
  }
}

export function getGithubStatus({
  coinboxHome = getCoinboxHome(),
  execImpl = execFileSync,
  hostsPath = undefined,
} = {}) {
  const ghBin = resolveGhBinary({ execImpl });
  const ghInstalled = Boolean(ghBin);
  if (ghBin) {
    // Fast local check (<100ms, no network call)
    try {
      const tokenOut = String(
        execImpl(ghBin, ['auth', 'token'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 6000,
          env: { ...process.env, GH_PROMPT_DISABLED: '1' },
        }) || ''
      ).trim();
      if (tokenOut) {
        let username = readGhHostsUsername(hostsPath);
        if (!username) {
          try {
            const out = String(
              execImpl(ghBin, ['auth', 'status'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: 12000,
                env: { ...process.env, GH_PROMPT_DISABLED: '1' },
              }) || ''
            );
            const m = out.match(/account\s+([A-Za-z0-9-]+)/i);
            username = m ? m[1] : null;
          } catch (err) {
            const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
            const m = combined.match(/account\s+([A-Za-z0-9-]+)/i);
            username = m ? m[1] : null;
          }
        }
        return { ghInstalled: true, connected: true, method: 'gh', username };
      }
    } catch {
      // fall back to gh auth status
    }

    try {
      const out = execImpl(ghBin, ['auth', 'status'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 12000,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      });
      const text = String(out || '');
      const m = text.match(/account\s+([A-Za-z0-9-]+)/i);
      let username = m ? m[1] : readGhHostsUsername(hostsPath);
      if (!username) {
        try {
          username = String(
            execImpl(ghBin, ['api', 'user', '--jq', '.login'], {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
              timeout: 6000,
            }) || ''
          ).trim() || null;
        } catch {
          username = null;
        }
      }
      return { ghInstalled: true, connected: true, method: 'gh', username };
    } catch (err) {
      // gh auth status sometimes writes info to stderr even when exit code is 0, or fails when logged out
      const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
      if (/Logged in to github\.com/i.test(combined)) {
        const m = combined.match(/account\s+([A-Za-z0-9-]+)/i);
        return {
          ghInstalled: true,
          connected: true,
          method: 'gh',
          username: m ? m[1] : readGhHostsUsername(hostsPath),
        };
      }
    }
  }

  const secrets = loadSecrets(coinboxHome);
  if (secrets?.githubToken) {
    return {
      ghInstalled,
      connected: true,
      method: 'token',
      username: secrets.githubUsername || null,
    };
  }

  return { ghInstalled, connected: false, method: null, username: null };
}

export class GithubAuthManager extends EventEmitter {
  constructor({
    coinboxHome = getCoinboxHome(),
    execImpl = execFileSync,
    spawnImpl = spawn,
    cacheTtlMs = 8000,
  } = {}) {
    super();
    this.coinboxHome = coinboxHome;
    this.execImpl = execImpl;
    this.spawnImpl = spawnImpl;
    this.cacheTtlMs = cacheTtlMs;
    this.proc = null;
    this._enterTimer = null;
    this._safetyTimer = null;
    this.state = {
      ghInstalled: false,
      connected: false,
      method: null,
      username: null,
      inProgress: false,
      deviceCode: null,
      verificationUrl: null,
      error: null,
      lastCheckedAt: 0,
    };
  }

  getState() {
    return {
      ghInstalled: this.state.ghInstalled,
      connected: this.state.connected,
      method: this.state.method,
      username: this.state.username,
      inProgress: this.state.inProgress,
      deviceCode: this.state.deviceCode,
      verificationUrl: this.state.verificationUrl,
      error: this.state.error,
      lastCheckedAt: this.state.lastCheckedAt || null,
    };
  }

  checkStatus({ forceRefresh = false } = {}) {
    const age = Date.now() - (this.state.lastCheckedAt || 0);
    if (!forceRefresh && this.state.lastCheckedAt > 0 && age < this.cacheTtlMs) {
      return this.getState();
    }
    const status = getGithubStatus({
      coinboxHome: this.coinboxHome,
      execImpl: this.execImpl,
    });
    this.state.ghInstalled = status.ghInstalled;
    this.state.connected = status.connected;
    this.state.method = status.method;
    this.state.username = status.username;
    this.state.lastCheckedAt = Date.now();
    return this.getState();
  }

  _clearTimers() {
    if (this._enterTimer) {
      clearTimeout(this._enterTimer);
      this._enterTimer = null;
    }
    if (this._safetyTimer) {
      clearTimeout(this._safetyTimer);
      this._safetyTimer = null;
    }
  }

  async startLogin({ spawnImpl = this.spawnImpl, waitForCodeMs = 3500 } = {}) {
    if (this.state.inProgress) return this.getState();
    const ghBin = resolveGhBinary({ execImpl: this.execImpl });
    if (!ghBin) {
      this.state.ghInstalled = false;
      this.state.error = 'GitHub CLI (gh) is not installed. Use a personal access token instead.';
      this.emit('update', this.getState());
      return this.getState();
    }

    this._clearTimers();
    this.state.ghInstalled = true;
    this.state.inProgress = true;
    this.state.deviceCode = null;
    this.state.verificationUrl = 'https://github.com/login/device';
    this.state.error = null;
    this.emit('update', this.getState());

    let child;
    let sentEnter = false;
    let lastYesPromptAt = 0;
    let resolveReady;
    let readySettled = false;
    const settleReady = () => {
      if (readySettled) return;
      readySettled = true;
      resolveReady?.();
    };
    const readyPromise = new Promise((resolve) => {
      resolveReady = resolve;
      const t = setTimeout(settleReady, Math.max(0, Number(waitForCodeMs) || 0));
      if (typeof t.unref === 'function') t.unref();
    });

    try {
      child = spawnImpl(
        ghBin,
        ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--scopes', 'repo', '--web'],
        {
          env: { ...process.env, NO_COLOR: '1', BROWSER: 'echo' },
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
    } catch (err) {
      this.state.inProgress = false;
      this.state.deviceCode = null;
      this.state.verificationUrl = null;
      this.state.error = err?.message || 'Failed to launch gh auth login.';
      this.emit('update', this.getState());
      settleReady();
      return this.getState();
    }

    const writeStdinSafe = (str) => {
      if (!child?.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(str);
      } catch {
        // ignore
      }
    };

    const sendEnterOnce = () => {
      if (sentEnter) return;
      sentEnter = true;
      writeStdinSafe('\n');
    };

    this._enterTimer = setTimeout(sendEnterOnce, 400);
    if (typeof this._enterTimer.unref === 'function') this._enterTimer.unref();

    // Never leave inProgress stuck indefinitely if the user abandons the browser flow
    this._safetyTimer = setTimeout(() => {
      if (this.proc === child) {
        this.state.error = 'GitHub sign-in timed out. Click Sign in to try again.';
        this.cancelLogin();
      }
    }, 5 * 60 * 1000);
    if (typeof this._safetyTimer.unref === 'function') this._safetyTimer.unref();

    const handleChunk = (chunk) => {
      const text = String(chunk || '');
      let changed = false;
      const codeMatch = text.match(DEVICE_CODE_RE);
      if (codeMatch && codeMatch[1] && this.state.deviceCode !== codeMatch[1]) {
        this.state.deviceCode = codeMatch[1];
        changed = true;
      }
      const urlMatch = text.match(DEVICE_URL_RE);
      if (urlMatch && urlMatch[0] && this.state.verificationUrl !== urlMatch[0]) {
        this.state.verificationUrl = urlMatch[0];
        changed = true;
      }
      if (/\([yY]\/[nN]\)|re-authenticate|authenticate git/i.test(text)) {
        const now = Date.now();
        if (now - lastYesPromptAt > 500) {
          lastYesPromptAt = now;
          writeStdinSafe('y\n');
        }
      } else if (/press enter/i.test(text)) {
        sendEnterOnce();
      }
      if (changed) {
        this.emit('update', this.getState());
        if (this.state.deviceCode) settleReady();
      }
    };

    this.proc = child;
    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);
    child.on('error', (err) => {
      this._clearTimers();
      this.proc = null;
      this.state.inProgress = false;
      this.state.deviceCode = null;
      this.state.verificationUrl = null;
      this.state.error = err?.message || 'Failed to run gh auth login.';
      this.emit('update', this.getState());
      settleReady();
    });
    child.on('close', (code) => {
      this._clearTimers();
      this.proc = null;
      this.state.inProgress = false;
      this.state.deviceCode = null;
      this.state.verificationUrl = null;
      if (code === 0) {
        this.state.error = null;
        this.state.lastCheckedAt = 0;
        this.checkStatus({ forceRefresh: true });
        this.emit('update', this.getState());
        settleReady();
        // Run gh auth setup-git asynchronously so the UI flips to connected immediately
        setImmediate(() => {
          try {
            this.execImpl(ghBin, ['auth', 'setup-git'], {
              encoding: 'utf8',
              stdio: ['ignore', 'ignore', 'ignore'],
              timeout: 5000,
            });
          } catch {
            // best-effort
          }
        });
        return;
      } else if (!this.state.error) {
        this.state.error = `GitHub login exited with code ${code}.`;
      }
      this.emit('update', this.getState());
      settleReady();
    });

    await readyPromise;
    return this.getState();
  }

  cancelLogin() {
    this._clearTimers();
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.state.inProgress = false;
    this.state.deviceCode = null;
    this.state.verificationUrl = null;
    this.emit('update', this.getState());
    return this.getState();
  }

  async saveToken({ token, fetchImpl = fetch } = {}) {
    const clean = String(token || '').trim();
    if (!clean) {
      throw new Error('GitHub token is required.');
    }
    const res = await fetchImpl('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${clean}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'coinbox',
      },
    });
    if (!res.ok) {
      throw new Error(
        res.status === 401
          ? 'GitHub token was rejected (401 Unauthorized).'
          : `GitHub verification failed (HTTP ${res.status}).`
      );
    }
    const user = await res.json();
    const username = String(user?.login || '').trim();
    const secrets = loadSecrets(this.coinboxHome);
    secrets.githubToken = clean;
    secrets.githubUsername = username;
    saveSecrets(secrets, this.coinboxHome);
    this.state.lastCheckedAt = 0;
    this.state.error = null;
    const next = this.checkStatus({ forceRefresh: true });
    this.emit('update', next);
    return next;
  }

  disconnect() {
    const secrets = loadSecrets(this.coinboxHome);
    secrets.githubToken = '';
    secrets.githubUsername = '';
    saveSecrets(secrets, this.coinboxHome);
    this.state.lastCheckedAt = 0;
    this.state.error = null;
    const next = this.checkStatus({ forceRefresh: true });
    this.emit('update', next);
    return next;
  }
}

function ensureGitignore(repoRoot, automationDirName = '.coinbox') {
  const gitignorePath = path.join(repoRoot, '.gitignore');
  const required = [
    'node_modules/',
    'dist/',
    '__pycache__/',
    '*.pyc',
    `${automationDirName}/.runtime/`,
    `${automationDirName}/logs/`,
    '.env',
  ];
  let existing = '';
  if (fs.existsSync(gitignorePath)) {
    existing = fs.readFileSync(gitignorePath, 'utf8');
  }
  const existingLines = new Set(
    existing
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
  );
  const missing = required.filter((entry) => !existingLines.has(entry));
  if (missing.length === 0) return false;
  const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(gitignorePath, `${existing}${prefix}${missing.join('\n')}\n`, 'utf8');
  return true;
}

function ensureLocalGitIdentity(repoRoot, execImpl = execFileSync) {
  let hasName = false;
  let hasEmail = false;
  try {
    hasName = Boolean(
      String(
        execImpl('git', ['config', 'user.name'], {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }) || ''
      ).trim()
    );
  } catch {
    hasName = false;
  }
  try {
    hasEmail = Boolean(
      String(
        execImpl('git', ['config', 'user.email'], {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }) || ''
      ).trim()
    );
  } catch {
    hasEmail = false;
  }
  if (!hasName) {
    execImpl('git', ['config', 'user.name', 'Coinbox'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
  }
  if (!hasEmail) {
    execImpl('git', ['config', 'user.email', 'coinbox@localhost'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
  }
}

export async function initAndPublishGameRepo({
  repoRoot,
  gameName = '',
  gameSlug = '',
  automationDirName = '.coinbox',
  createGithubRepo = false,
  privateRepo = true,
  repoName = '',
  coinboxHome = getCoinboxHome(),
  execImpl = execFileSync,
  fetchImpl = fetch,
} = {}) {
  const root = path.resolve(String(repoRoot || ''));
  if (!root || !fs.existsSync(root)) {
    throw new Error(`Game folder does not exist: ${root}`);
  }

  ensureGitignore(root, automationDirName);

  const hasOwnGit = fs.existsSync(path.join(root, '.git'));
  let initializedGit = false;
  if (!hasOwnGit) {
    execImpl('git', ['init', '-b', 'main'], { cwd: root, encoding: 'utf8' });
    ensureLocalGitIdentity(root, execImpl);
    execImpl('git', ['add', '-A'], { cwd: root, encoding: 'utf8' });
    let hasStaged = false;
    try {
      const staged = execImpl('git', ['diff', '--cached', '--name-only'], {
        cwd: root,
        encoding: 'utf8',
      });
      hasStaged = Boolean(String(staged || '').trim());
    } catch {
      hasStaged = false;
    }
    const commitArgs = hasStaged
      ? ['commit', '-m', 'chore: initialize game repository']
      : ['commit', '--allow-empty', '-m', 'chore: initialize game repository'];
    execImpl('git', commitArgs, { cwd: root, encoding: 'utf8' });
    initializedGit = true;
  }

  let branch = 'main';
  try {
    branch =
      String(
        execImpl('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }) || ''
      ).trim() || 'main';
  } catch {
    branch = 'main';
  }

  let remoteUrl = '';
  try {
    remoteUrl = String(
      execImpl('git', ['remote', 'get-url', 'origin'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }) || ''
    ).trim();
  } catch {
    remoteUrl = '';
  }

  let createdRemote = false;
  let pushed = false;

  if (createGithubRepo && !remoteUrl) {
    const targetName = slugify(repoName || gameSlug || path.basename(root), 'game');
    const ghBin = resolveGhBinary({ execImpl });
    const ghStatus = getGithubStatus({ coinboxHome, execImpl });
    if (ghStatus.connected && ghStatus.method === 'gh' && ghBin) {
      try {
        execImpl(ghBin, ['auth', 'setup-git'], {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'ignore', 'ignore'],
          timeout: 5000,
        });
      } catch {
        // best-effort
      }
      try {
        execImpl(
          ghBin,
          [
            'repo',
            'create',
            targetName,
            privateRepo ? '--private' : '--public',
            '--source=.',
            '--remote=origin',
          ],
          {
            cwd: root,
            encoding: 'utf8',
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
          }
        );
      } catch (err) {
        const msg = String(err?.stderr || err?.stdout || err?.message || 'GitHub repo creation failed.').trim();
        if (AUTH_ERROR_RE.test(msg)) throw makeAuthError(msg);
        throw new Error(msg);
      }
      createdRemote = true;
      const ghToken = resolveActiveGithubToken({ coinboxHome, execImpl });
      const pushAuthArgs = ghToken ? ['-c', makeAuthHeader(ghToken)] : [];
      try {
        execImpl(
          'git',
          [...pushAuthArgs, '-c', 'http.postBuffer=524288000', 'push', '-u', 'origin', branch],
          {
            cwd: root,
            encoding: 'utf8',
            maxBuffer: 10 * 1024 * 1024,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          }
        );
        pushed = true;
      } catch (err) {
        const msg = String(err?.stderr || err?.stdout || err?.message || 'Git push failed.').trim();
        if (AUTH_ERROR_RE.test(msg)) throw makeAuthError(msg);
        throw new Error(msg);
      }
      try {
        remoteUrl = String(
          execImpl('git', ['remote', 'get-url', 'origin'], {
            cwd: root,
            encoding: 'utf8',
          }) || ''
        ).trim();
      } catch {
        remoteUrl = '';
      }
    } else {
      const secrets = loadSecrets(coinboxHome);
      if (!secrets?.githubToken) {
        throw makeAuthError('Sign in to GitHub first to publish a remote repository.');
      }
      const res = await fetchImpl('https://api.github.com/user/repos', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secrets.githubToken}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'coinbox',
        },
        body: JSON.stringify({
          name: targetName,
          private: Boolean(privateRepo),
          description: gameName || targetName,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg = body?.message || `GitHub repo creation failed (HTTP ${res.status}).`;
        if (res.status === 401 || AUTH_ERROR_RE.test(msg)) throw makeAuthError(msg);
        throw new Error(msg);
      }
      const repoData = await res.json();
      const cloneUrl = String(repoData?.clone_url || '').trim();
      if (!cloneUrl) {
        throw new Error('GitHub did not return a repository clone URL.');
      }
      // Clean HTTPS origin without embedding any secret token in .git/config
      execImpl('git', ['remote', 'add', 'origin', cloneUrl], {
        cwd: root,
        encoding: 'utf8',
      });
      remoteUrl = cloneUrl;
      createdRemote = true;

      try {
        execImpl(
          'git',
          ['-c', makeAuthHeader(secrets.githubToken), '-c', 'http.postBuffer=524288000', 'push', '-u', 'origin', branch],
          {
            cwd: root,
            encoding: 'utf8',
            maxBuffer: 10 * 1024 * 1024,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          }
        );
      } catch (err) {
        const msg = String(err?.stderr || err?.stdout || err?.message || 'Git push failed.').trim();
        if (AUTH_ERROR_RE.test(msg)) throw makeAuthError(msg);
        throw new Error(msg);
      }
      pushed = true;
    }
  } else if (createGithubRepo && remoteUrl) {
    // Recover from a previously created empty remote by pushing initial branch if missing
    const activeToken = resolveActiveGithubToken({ coinboxHome, execImpl });
    const authArgs =
      activeToken && /^https:\/\/github\.com\//i.test(remoteUrl)
        ? ['-c', makeAuthHeader(activeToken)]
        : [];
    let hasRemoteBranch = false;
    try {
      const lsOut = String(
        execImpl('git', [...authArgs, 'ls-remote', '--heads', 'origin', branch], {
          cwd: root,
          encoding: 'utf8',
          timeout: 20_000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        }) || ''
      ).trim();
      hasRemoteBranch = Boolean(lsOut);
    } catch {
      hasRemoteBranch = false;
    }
    if (!hasRemoteBranch) {
      try {
        execImpl(
          'git',
          [...authArgs, '-c', 'http.postBuffer=524288000', 'push', '-u', 'origin', branch],
          {
            cwd: root,
            encoding: 'utf8',
            maxBuffer: 10 * 1024 * 1024,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          }
        );
        pushed = true;
      } catch (err) {
        const msg = String(err?.stderr || err?.stdout || err?.message || 'Git push failed.').trim();
        if (AUTH_ERROR_RE.test(msg)) throw makeAuthError(msg);
        throw new Error(msg);
      }
    }
  }

  return {
    ok: true,
    initializedGit,
    createdRemote,
    pushed,
    branch,
    remoteUrl,
  };
}
