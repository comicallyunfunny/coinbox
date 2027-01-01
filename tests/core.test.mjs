import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recomputeTargetsFromHistory } from '../packages/core/adaptive-targets.mjs';
import { auditPlatformBuild, bumpPatch } from '../packages/core/build-release.mjs';
import { evaluateEffortGate } from '../packages/core/effort-gate.mjs';
import { recordSession } from '../packages/core/history.mjs';
import {
  addAlert,
  addDirective,
  addOutcome,
  loadInbox,
  mergeLocalInboxEdits,
  resolveDirective,
  setAlertAck,
} from '../packages/core/inbox.mjs';
import { buildContextReport } from '../packages/core/prepare-context.mjs';
import { matchesCron } from '../packages/core/scheduler.mjs';
import { countPlaysSincePublish, evaluateLocalBypass } from '../packages/core/traffic-gate.mjs';
import { browseDirectory, inspectRepoCandidate, loadSecrets, loadWorkspace, registerGame, removeGame } from '../packages/core/workspace.mjs';

function makeTmpDir(prefix = 'coinbox-core-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('workspace registers/removes games and keeps secrets at 0600', () => {
  const home = makeTmpDir('cb-home-');
  const repo = makeTmpDir('cb-game-');
  try {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'space-hopper', version: '1.2.3', scripts: { build: 'vite build', test: 'node --test' } }));
    const res = registerGame({ repoPath: repo, name: 'Space Hopper' }, home);
    assert.equal(res.alreadyRegistered, false);
    assert.ok(fs.existsSync(path.join(repo, '.coinbox', 'config.json')));
    assert.ok(fs.existsSync(path.join(repo, '.coinbox', 'inbox.json')));
    assert.ok(res.game.appKey.startsWith('space_hopper_'));

    const secretsPath = path.join(home, 'secrets.json');
    const mode = fs.statSync(secretsPath).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.equal(loadSecrets(home).gameKeys[res.game.appKey], res.game.id);
    assert.equal(loadWorkspace(home).games.length, 1);

    removeGame(res.game.id, home);
    assert.equal(loadWorkspace(home).games.length, 0);
    assert.equal(Object.keys(loadSecrets(home).gameKeys).length, 0);
    // Repo files remain untouched
    assert.ok(fs.existsSync(path.join(repo, '.coinbox', 'config.json')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('inbox alerts, outcomes, directives, INBOX.md, and mergeLocalInboxEdits', () => {
  const dir = makeTmpDir('cb-inbox-');
  try {
    const a = addAlert({ severity: 'major', title: 'Big ship', summary: 'Updated loop', run: 'run-0001', version: '1.0.1', commit: 'abc123' }, dir);
    assert.equal(a.revertCommand, 'git revert --no-edit abc123');
    addOutcome(a.id, { run: 'run-0002', version: '1.0.2', kind: 'ab_test', verdict: 'win', headline: '+12% playtime' }, dir);
    setAlertAck(a.id, true, dir);
    const d = addDirective({ text: 'Keep treatment', relatedAlertId: a.id }, dir);
    resolveDirective(d.id, 'Done', dir);

    const md = fs.readFileSync(path.join(dir, 'INBOX.md'), 'utf8');
    assert.ok(md.includes('Big ship'));
    assert.ok(md.includes('Done'));

    const merged = mergeLocalInboxEdits(
      { alerts: [{ id: a.id, acknowledged: false }], directives: [{ id: d.id, status: 'pending' }] },
      loadInbox(dir)
    );
    assert.equal(merged.alerts[0].acknowledged, true);
    assert.equal(merged.directives[0].status, 'resolved');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prepare-context inlines only the last 2 sessions and adaptive targets ratchet', () => {
  const home = makeTmpDir('cb-home-');
  const repo = makeTmpDir('cb-ctx-');
  try {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo-game', version: '0.1.0' }));
    const { paths } = registerGame({ repoPath: repo, name: 'Demo Game' }, home);
    for (let i = 1; i <= 4; i++) {
      const f = `.coinbox/history/sessions/run-000${i}-2027-01-0${i}.md`;
      fs.writeFileSync(path.join(repo, f), `# Run ${i}\nSECRET_BODY_${i}\n`);
      recordSession(
        {
          'run-id': `run-000${i}`,
          date: `2027-01-0${i}`,
          version: `0.1.${i}`,
          'session-file': f,
          classification: 'minor',
          summary: `Run ${i}`,
          published: 'true',
          sessions: '30',
          ads: String(2 + i),
        },
        paths.automationDir
      );
    }
    const report = buildContextReport(paths.automationDir);
    assert.ok(report.includes('`run-0005`'));
    assert.ok(!report.includes('SECRET_BODY_1'));
    assert.ok(!report.includes('SECRET_BODY_2'));
    assert.ok(report.includes('SECRET_BODY_3'));
    assert.ok(report.includes('SECRET_BODY_4'));

    const cfg = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));
    const runs = JSON.parse(fs.readFileSync(paths.indexJsonPath, 'utf8')).runs;
    const prog = recomputeTargetsFromHistory(cfg, runs);
    assert.ok(prog.updatedTargets.adShowsPerPlay.ratcheted);
    assert.ok(prog.events.length > 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('effort-gate, traffic-gate, scheduler cron, and build audit', () => {
  const early = evaluateEffortGate({ startEpochSec: 1000, nowEpochSec: 1300, minEffortMinutes: 15, sessionCreated: true, status: 'SUCCESS' });
  assert.equal(early.action, 'continue_effort');
  const done = evaluateEffortGate({
    startEpochSec: 1000,
    nowEpochSec: 2000,
    minEffortMinutes: 15,
    sessionCreated: true,
    status: 'SUCCESS',
    requiredPublishPlatforms: ['playgama'],
    published: true,
    latestReleaseId: 'rel-2',
    startReleaseId: 'rel-1',
  });
  assert.equal(done.action, 'done');

  const { playsSincePublish } = countPlaysSincePublish(
    [
      { bucket_start: '2027-01-01T00:00:00Z', unique_sessions: 4 },
      { bucket_start: '2027-01-01T01:00:00Z', unique_sessions: 7 },
    ],
    '2027-01-01T00:30:00Z'
  );
  assert.equal(playsSincePublish, 7);
  assert.equal(evaluateLocalBypass({ gateCfg: { enabled: true }, inbox: { directives: [{ status: 'pending' }] }, historyIndex: { runs: [] } }).reason, 'pending_directive');

  assert.equal(matchesCron('0 22 * * *', new Date('2027-01-01T22:00:00Z'), 'UTC'), true);
  assert.equal(matchesCron('0 22 * * *', new Date('2027-01-01T22:05:00Z'), 'UTC'), false);
  assert.equal(bumpPatch('1.2.3'), '1.2.4');

  const dist = makeTmpDir('cb-audit-');
  try {
    fs.writeFileSync(path.join(dist, 'index.html'), '<html><body>ok</body></html>');
    assert.equal(auditPlatformBuild(dist, { forbiddenPatterns: ['playgama-bridge'], requiredFiles: ['index.html'] }).ok, true);
    fs.writeFileSync(path.join(dist, 'bad.js'), 'import "playgama-bridge";');
    assert.throws(() => auditPlatformBuild(dist, { forbiddenPatterns: ['playgama-bridge'] }), /Cleanliness audit failed/);
  } finally {
    fs.rmSync(dist, { recursive: true, force: true });
  }
});

test('inspectRepoCandidate classifies folder kinds, browseDirectory lists subdirs, and registerGame can create missing folders', () => {
  const root = makeTmpDir('cb-folders-');
  const home = makeTmpDir('cb-home-');
  try {
    // 1. new_folder (does not exist yet)
    const missingDir = path.join(root, 'brand-new-game');
    const newInfo = inspectRepoCandidate(missingDir);
    assert.equal(newInfo.exists, false);
    assert.equal(newInfo.canCreate, true);
    assert.equal(newInfo.folderKind, 'new_folder');

    // 2. empty_folder
    const emptyDir = path.join(root, 'empty-dir');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyInfo = inspectRepoCandidate(emptyDir);
    assert.equal(emptyInfo.exists, true);
    assert.equal(emptyInfo.folderKind, 'empty_folder');

    // 3. project_folder (has files, no .git)
    const projDir = path.join(root, 'my-proj');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'index.html'), '<html></html>');
    const projInfo = inspectRepoCandidate(projDir);
    assert.equal(projInfo.folderKind, 'project_folder');
    assert.equal(projInfo.fileCount, 1);
    assert.equal(projInfo.hasIndexHtml, true);

    // 4. invalid (points to a file)
    const fileInfo = inspectRepoCandidate(path.join(projDir, 'index.html'));
    assert.equal(fileInfo.exists, false);
    assert.equal(fileInfo.canCreate, false);
    assert.equal(fileInfo.folderKind, 'invalid');

    // 5. git_repo & symlinked directory support
    const gitDir = path.join(root, 'git-proj');
    fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
    fs.symlinkSync(projDir, path.join(root, 'repo-link'));
    const browsed = browseDirectory(root);
    assert.equal(browsed.currentPath, root);
    assert.ok(browsed.dirs.some((d) => d.name === 'my-proj'));
    assert.ok(browsed.dirs.some((d) => d.name === 'git-proj' && d.isGit === true));
    assert.ok(browsed.dirs.some((d) => d.name === 'repo-link'));

    // 6. registerGame with createIfMissing: true creates folder & scaffolds .coinbox
    const created = registerGame({ repoPath: missingDir, name: 'Brand New', createIfMissing: true }, home);
    assert.equal(created.folderKind, 'new_folder');
    assert.ok(fs.existsSync(missingDir));
    assert.ok(fs.existsSync(path.join(missingDir, '.coinbox', 'config.json')));

    // 7. Nested folder inside a parent .git repo must NOT inherit parent git
    const realParentGit = path.join(root, 'parent-monorepo');
    fs.mkdirSync(realParentGit, { recursive: true });
    execFileSync('git', ['init'], { cwd: realParentGit, stdio: 'ignore' });
    const nestedDir = path.join(realParentGit, 'nested-game');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, 'index.html'), '<html></html>');
    const nestedInfo = inspectRepoCandidate(nestedDir);
    assert.equal(nestedInfo.git.isGit, false);
    assert.equal(nestedInfo.git.ownGit, false);
    assert.ok(nestedInfo.git.inheritedParentGit);
    assert.equal(nestedInfo.folderKind, 'project_folder');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
