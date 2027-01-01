import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadInbox, mergeLocalInboxEdits, saveInbox } from './inbox.mjs';

function execGit(args, { cwd, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        timeout,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

function formatGitError(err, fallback = 'Git operation failed.') {
  const raw = String(err?.stderr || err?.stdout || err?.message || fallback).trim();
  if (!raw) return fallback;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const important = lines.filter((l) => /^(?:fatal|error|remote):/i.test(l));
  const picked = (important.length > 0 ? important.join(' · ') : lines.slice(-2).join(' · ')).trim();
  return picked.length > 260 ? `${picked.slice(0, 257)}…` : picked;
}

export function getGitStatus(repoRoot, automationDirName = '.coinbox') {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    return {
      isGit: false,
      branch: 'none',
      head: '',
      remote: '',
      hasRemote: false,
      dirty: false,
      dirtyCount: 0,
      inboxOnlyDirty: false,
    };
  }
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    let head = '';
    try {
      head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      head = '';
    }
    let remote = '';
    try {
      remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      remote = '';
    }
    const statusOut = execFileSync('git', ['status', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const dirtyFiles = statusOut
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .map((l) => l.slice(3).trim());
    const inboxJsonRel = `${automationDirName}/inbox.json`;
    const inboxMdRel = `${automationDirName}/INBOX.md`;
    const inboxOnlyDirty =
      dirtyFiles.length > 0 &&
      dirtyFiles.every((f) => f === inboxJsonRel || f === inboxMdRel);

    return {
      isGit: true,
      branch,
      head,
      remote,
      hasRemote: Boolean(remote),
      dirty: dirtyFiles.length > 0,
      dirtyCount: dirtyFiles.length,
      inboxOnlyDirty,
    };
  } catch {
    return {
      isGit: false,
      branch: 'none',
      head: '',
      remote: '',
      hasRemote: false,
      dirty: false,
      dirtyCount: 0,
      inboxOnlyDirty: false,
    };
  }
}

function githubAuthArgs(remoteUrl, githubToken) {
  if (!githubToken || !/^https:\/\/github\.com\//i.test(String(remoteUrl || ''))) {
    return [];
  }
  const b64 = Buffer.from(`x-access-token:${githubToken}`, 'utf8').toString('base64');
  return ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}`];
}

async function ensureLocalGitIdentity(repoRoot) {
  let hasName = false;
  let hasEmail = false;
  try {
    const r = await execGit(['config', 'user.name'], { cwd: repoRoot, timeout: 5000 });
    hasName = Boolean(r.stdout.trim());
  } catch {
    hasName = false;
  }
  try {
    const r = await execGit(['config', 'user.email'], { cwd: repoRoot, timeout: 5000 });
    hasEmail = Boolean(r.stdout.trim());
  } catch {
    hasEmail = false;
  }
  if (!hasName) {
    await execGit(['config', 'user.name', 'Coinbox'], { cwd: repoRoot, timeout: 5000 }).catch(() => {});
  }
  if (!hasEmail) {
    await execGit(['config', 'user.email', 'coinbox@localhost'], { cwd: repoRoot, timeout: 5000 }).catch(() => {});
  }
}

export async function syncRepo(repoRoot, automationDir, { githubToken = '' } = {}) {
  const autoName = path.basename(automationDir);
  const git = getGitStatus(repoRoot, autoName);
  if (!git.isGit) {
    return { ok: false, error: 'Repository is not a git repo.' };
  }
  if (!git.hasRemote) {
    return { ok: false, error: 'No git origin remote configured.' };
  }
  if (git.branch === 'HEAD') {
    return { ok: false, error: 'Detached HEAD — switch to a branch before syncing.' };
  }
  const branch = git.branch || 'main';
  const authArgs = githubAuthArgs(git.remote, githubToken);

  try {
    const { stdout: lsOut } = await execGit(
      [...authArgs, 'ls-remote', '--heads', 'origin', branch],
      { cwd: repoRoot, timeout: 20_000 }
    );
    if (!lsOut.trim()) {
      return {
        ok: true,
        remoteEmpty: true,
        output: `Remote branch "${branch}" does not exist yet — click Push to publish.`,
      };
    }
  } catch (err) {
    return { ok: false, error: formatGitError(err, 'Unable to reach Git remote.') };
  }

  const inboxJsonRel = `${autoName}/inbox.json`;
  const inboxMdRel = `${autoName}/INBOX.md`;

  if (git.inboxOnlyDirty) {
    const localInbox = loadInbox(automationDir);
    try {
      await execGit(['checkout', '--', inboxJsonRel, inboxMdRel], { cwd: repoRoot, timeout: 10_000 });
      const { stdout: out } = await execGit(
        [...authArgs, 'pull', '--ff-only', 'origin', branch],
        { cwd: repoRoot, timeout: 60_000 }
      );
      await execGit(['branch', '--set-upstream-to', `origin/${branch}`, branch], {
        cwd: repoRoot,
        timeout: 5000,
      }).catch(() => {});
      const remoteInbox = loadInbox(automationDir);
      const merged = mergeLocalInboxEdits(remoteInbox, localInbox);
      if (JSON.stringify(merged) !== JSON.stringify(remoteInbox)) {
        saveInbox(merged, automationDir);
      }
      return {
        ok: true,
        preservedLocalInboxEdits: true,
        output: out.trim() || 'Already up to date.',
      };
    } catch (err) {
      try {
        saveInbox(localInbox, automationDir);
      } catch {
        // ignore
      }
      return {
        ok: false,
        error: formatGitError(err, 'git pull failed'),
      };
    }
  }

  try {
    const { stdout: out } = await execGit(
      [...authArgs, 'pull', '--ff-only', 'origin', branch],
      { cwd: repoRoot, timeout: 60_000 }
    );
    await execGit(['branch', '--set-upstream-to', `origin/${branch}`, branch], {
      cwd: repoRoot,
      timeout: 5000,
    }).catch(() => {});
    return { ok: true, output: out.trim() || 'Already up to date.' };
  } catch (err) {
    return {
      ok: false,
      error: formatGitError(err, 'git pull failed'),
    };
  }
}

export async function pushInbox(repoRoot, automationDir, { githubToken = '' } = {}) {
  const autoName = path.basename(automationDir);
  const git = getGitStatus(repoRoot, autoName);
  if (!git.isGit) {
    return { ok: false, error: 'Repository is not a git repo.' };
  }
  const branch = git.branch && git.branch !== 'HEAD' ? git.branch : 'main';
  const authArgs = githubAuthArgs(git.remote, githubToken);
  const inboxJsonRel = `${autoName}/inbox.json`;
  const inboxMdRel = `${autoName}/INBOX.md`;
  try {
    const existingInboxFiles = [inboxJsonRel, inboxMdRel].filter((rel) =>
      fs.existsSync(path.join(repoRoot, rel))
    );
    if (existingInboxFiles.length > 0) {
      await execGit(['add', '--', ...existingInboxFiles], { cwd: repoRoot, timeout: 10_000 });
    }
    const { stdout: stagedOut } = await execGit(['diff', '--cached', '--name-only'], {
      cwd: repoRoot,
      timeout: 10_000,
    });
    let committed = false;
    if (stagedOut.trim()) {
      await ensureLocalGitIdentity(repoRoot);
      await execGit(['commit', '-m', 'inbox: update alerts/directives'], {
        cwd: repoRoot,
        timeout: 15_000,
      });
      committed = true;
    }
    if (!git.hasRemote) {
      return {
        ok: true,
        committed,
        pushed: false,
        output: committed
          ? 'Committed locally (no origin remote configured to push).'
          : 'No inbox changes to commit.',
      };
    }
    const { stdout: pushOut } = await execGit(
      [...authArgs, '-c', 'http.postBuffer=524288000', 'push', '-u', 'origin', branch],
      { cwd: repoRoot, timeout: 120_000 }
    );
    return {
      ok: true,
      committed,
      pushed: true,
      output:
        pushOut.trim() ||
        (committed ? 'Inbox updates pushed to origin.' : `Pushed ${branch} to origin.`),
    };
  } catch (err) {
    return {
      ok: false,
      error: formatGitError(err, 'git push failed'),
    };
  }
}
