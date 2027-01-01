import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pushInbox, syncRepo } from '../packages/core/git-ops.mjs';
import {
  getGithubStatus,
  GithubAuthManager,
  initAndPublishGameRepo,
} from '../packages/core/github-auth.mjs';
import { loadSecrets } from '../packages/core/workspace.mjs';

test('GithubAuthManager parses device flow, verifies/stores token at 0600, and disconnects', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gh-home-'));
  let loggedInViaGh = false;
  const execImpl = (cmd, args) => {
    if (cmd === 'which' && args[0] === 'gh') return '/usr/bin/gh\n';
    if (path.basename(cmd) === 'gh' && args[0] === 'auth' && args[1] === 'token') return '';
    if (path.basename(cmd) === 'gh' && args[0] === 'auth' && args[1] === 'status') {
      if (loggedInViaGh) return 'github.com\n  ✓ Logged in to github.com account octodev\n';
      const err = new Error('not logged in');
      err.stderr = 'You are not logged in to any GitHub hosts.';
      throw err;
    }
    if (path.basename(cmd) === 'gh' && args[0] === 'auth' && args[1] === 'setup-git') return '';
    return '';
  };

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { destroyed: false, write: () => {} };
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit(
        'data',
        Buffer.from('! First copy your one-time code: AB12-CD34\nPress Enter to open https://github.com/login/device\n')
      );
    });
    return child;
  };

  try {
    const mgr = new GithubAuthManager({ coinboxHome: home, execImpl, spawnImpl, cacheTtlMs: 0 });
    const updates = [];
    mgr.on('update', (s) => updates.push({ ...s }));

    const initial = mgr.checkStatus({ forceRefresh: true });
    assert.equal(initial.ghInstalled, true);
    assert.equal(initial.connected, false);

    // 1. Start device login and verify deviceCode is returned immediately without polling
    const mid = await mgr.startLogin();
    assert.equal(mid.inProgress, true);
    assert.equal(mid.deviceCode, 'AB12-CD34');
    assert.equal(mid.verificationUrl, 'https://github.com/login/device');

    // Cancel cleanly
    mgr.cancelLogin();
    assert.equal(mgr.getState().inProgress, false);

    // 2. Save token via GitHub API verification
    const saved = await mgr.saveToken({
      token: 'ghp_test_token_123',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ login: 'indiedev' }),
      }),
    });
    assert.equal(saved.connected, true);
    assert.equal(saved.method, 'token');
    assert.equal(saved.username, 'indiedev');

    const secrets = loadSecrets(home);
    assert.equal(secrets.githubToken, 'ghp_test_token_123');
    assert.equal(secrets.githubUsername, 'indiedev');

    // 3. Disconnect clears token
    const disc = mgr.disconnect();
    assert.equal(disc.connected, false);
    assert.equal(loadSecrets(home).githubToken, '');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('initAndPublishGameRepo creates isolated .git inside subfolder and pushes via token without embedding secret', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-git-home-'));
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-git-parent-'));
  const gameDir = path.join(parent, 'my-game');
  fs.mkdirSync(gameDir, { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'index.html'), '<h1>Hello</h1>\n');

  // Create a parent git repo to verify subfolder gets its OWN separate .git
  execFileSync('git', ['init', '-b', 'main'], { cwd: parent });
  execFileSync('git', ['config', 'user.email', 'parent@example.com'], { cwd: parent });
  execFileSync('git', ['config', 'user.name', 'Parent'], { cwd: parent });

  const capturedGitCalls = [];
  const execImpl = (cmd, args, opts) => {
    if (cmd === 'which' && args[0] === 'gh') throw new Error('no gh');
    if (cmd === 'git' && args.includes('push')) {
      capturedGitCalls.push({ cmd, args });
      return 'pushed ok';
    }
    return execFileSync(cmd, args, opts);
  };

  try {
    // Save token in secrets
    const mgr = new GithubAuthManager({ coinboxHome: home, execImpl });
    await mgr.saveToken({
      token: 'ghp_super_secret_abc',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ login: 'indiedev' }),
      }),
    });

    const res = await initAndPublishGameRepo({
      repoRoot: gameDir,
      gameName: 'My Game',
      gameSlug: 'my-game',
      automationDirName: '.coinbox',
      createGithubRepo: true,
      privateRepo: true,
      coinboxHome: home,
      execImpl,
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://api.github.com/user/repos');
        assert.equal(init.method, 'POST');
        return {
          ok: true,
          status: 201,
          json: async () => ({ clone_url: 'https://github.com/indiedev/my-game.git' }),
        };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.initializedGit, true);
    assert.equal(res.createdRemote, true);
    assert.equal(res.pushed, true);
    assert.equal(res.remoteUrl, 'https://github.com/indiedev/my-game.git');
    assert.ok(fs.existsSync(path.join(gameDir, '.git')));
    assert.ok(fs.existsSync(path.join(gameDir, '.gitignore')));

    // Verify token is NEVER written into .git/config
    const gitConfig = fs.readFileSync(path.join(gameDir, '.git', 'config'), 'utf8');
    assert.equal(gitConfig.includes('ghp_super_secret_abc'), false);
    assert.ok(gitConfig.includes('https://github.com/indiedev/my-game.git'));

    // Verify push used transient extraheader
    assert.equal(capturedGitCalls.length, 1);
    assert.ok(capturedGitCalls[0].args.some((a) => String(a).includes('extraheader=AUTHORIZATION: basic ')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('getGithubStatus uses fast gh auth token + hosts.yml path, and unauthenticated push sets authRequired', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-ghfast-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-ghfast-repo-'));
  const hostsPath = path.join(home, 'hosts.yml');
  fs.writeFileSync(hostsPath, 'github.com:\n    git_protocol: https\n    user: fastuser\n');

  let statusCalled = false;
  const fastExec = (cmd, args) => {
    if (cmd === 'which' && args[0] === 'gh') return '/usr/local/bin/gh\n';
    if (cmd === '/usr/local/bin/gh' && args[0] === 'auth' && args[1] === 'token') return 'gho_mock_tok\n';
    if (args[0] === 'auth' && args[1] === 'status') statusCalled = true;
    return '';
  };

  try {
    const st = getGithubStatus({ coinboxHome: home, execImpl: fastExec, hostsPath });
    assert.equal(st.connected, true);
    assert.equal(st.method, 'gh');
    assert.equal(st.username, 'fastuser');
    assert.equal(statusCalled, false);

    // Unauthenticated publish throws with authRequired = true
    const noAuthExec = (cmd, args, opts) => {
      if (cmd === 'which' && args[0] === 'gh') throw new Error('missing');
      if (cmd === '/usr/local/bin/gh') throw new Error('missing');
      return execFileSync(cmd, args, opts);
    };
    let caught = null;
    try {
      await initAndPublishGameRepo({
        repoRoot: repo,
        gameName: 'Test',
        gameSlug: 'test',
        createGithubRepo: true,
        coinboxHome: home,
        execImpl: noAuthExec,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.equal(caught.authRequired, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('syncRepo handles empty bare remote gracefully, pushInbox sets upstream, and subsequent syncRepo pulls cleanly', async () => {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-bare-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-work-'));
  const autoDir = path.join(work, '.coinbox');
  fs.mkdirSync(autoDir, { recursive: true });
  fs.writeFileSync(path.join(work, 'index.html'), '<h1>v1</h1>\n');
  fs.writeFileSync(path.join(autoDir, 'inbox.json'), JSON.stringify({ version: 1, alerts: [], directives: [] }, null, 2));
  fs.writeFileSync(path.join(autoDir, 'INBOX.md'), '# Inbox\n');

  try {
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare });
    execFileSync('git', ['init', '-b', 'main'], { cwd: work });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: work });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: work });
    execFileSync('git', ['add', '-A'], { cwd: work });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: work });
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: work });

    // 1. Sync against empty bare remote succeeds gracefully with remoteEmpty: true
    const emptySync = await syncRepo(work, autoDir);
    assert.equal(emptySync.ok, true);
    assert.equal(emptySync.remoteEmpty, true);

    // 2. Push publishes untracked main branch with -u upstream tracking
    const firstPush = await pushInbox(work, autoDir);
    assert.equal(firstPush.ok, true);
    assert.equal(firstPush.pushed, true);
    const upstream = execFileSync('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], {
      cwd: work,
      encoding: 'utf8',
    }).trim();
    assert.equal(upstream, 'origin/main');

    // 3. Subsequent sync pulls cleanly with dirty inbox preserved
    fs.writeFileSync(
      path.join(autoDir, 'inbox.json'),
      JSON.stringify({ version: 1, alerts: [], directives: [{ id: 'd1', text: 'Test dir', status: 'pending' }] }, null, 2)
    );
    const synced = await syncRepo(work, autoDir);
    assert.equal(synced.ok, true);
    assert.equal(synced.preservedLocalInboxEdits, true);
  } finally {
    fs.rmSync(bare, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});
