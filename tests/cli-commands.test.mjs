import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const BIN = path.resolve(process.cwd(), 'bin', 'coinbox.mjs');

function runCli(args, env) {
  return execFileSync('node', [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('CLI commands: init, portals add/list, targets read/set, report, and revert directive', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-cli-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-cli-repo-'));
  const env = { COINBOX_HOME: home };

  try {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'cli-demo', version: '0.1.0' }));
    fs.writeFileSync(path.join(repo, 'index.html'), '<h1>Demo</h1>\n');

    // 1. init
    const initOut = JSON.parse(runCli(['init', repo, '--name', 'CLI Demo'], env));
    assert.equal(initOut.ok, true);
    assert.equal(initOut.game.id, 'cli-demo');

    // 2. portals add + list
    const addOut = JSON.parse(
      runCli(['portals', 'add', 'playgama', '--game', 'cli-demo', '--app-id', 'app-123'], env)
    );
    assert.equal(addOut.ok, true);
    assert.equal(addOut.platform.id, 'playgama');
    assert.equal(addOut.platform.applicationId, 'app-123');
    assert.ok(fs.existsSync(addOut.playbookPath));

    const listOut = JSON.parse(runCli(['portals', 'list', '--game', 'cli-demo'], env));
    assert.equal(listOut.ok, true);
    assert.equal(listOut.platforms.find((p) => p.id === 'playgama').enabled, true);

    // 3. targets read + set
    const setOut = JSON.parse(
      runCli(['targets', '--game', 'cli-demo', '--set', 'avgPlaytimeMinutes=10.5', '--baseline'], env)
    );
    assert.equal(setOut.ok, true);
    assert.equal(setOut.target.value, 10.5);
    assert.equal(setOut.target.baselineValue, 10.5);

    const targetsOut = JSON.parse(runCli(['targets', '--game', 'cli-demo'], env));
    assert.equal(targetsOut.targets.avgPlaytimeMinutes.value, 10.5);

    // 4. record-session + report (md + json)
    const sFile = path.join(repo, '.coinbox', 'history', 'sessions', 'run-0001.md');
    fs.writeFileSync(sFile, '# Session 1\nTuned wave 2.\n');
    runCli(
      [
        'record-session',
        '--game', 'cli-demo',
        '--run-id', 'run-0001',
        '--date', '2027-01-01',
        '--version', '0.1.0',
        '--session-file', sFile,
        '--classification', 'major',
        '--published', 'true',
        '--commit', 'abc1234',
        '--ads', '3.1',
        '--playtime-min', '9.2',
        '--bounce-pct', '19.5',
        '--summary', 'Smoothed wave 2 burst',
      ],
      env
    );

    const mdReport = runCli(['report', '--game', 'cli-demo'], env);
    assert.ok(mdReport.includes('CLI Demo — Patch Notes (run-0001'));
    assert.ok(mdReport.includes('Smoothed wave 2 burst'));
    assert.ok(mdReport.includes('coinbox revert abc1234 --game cli-demo'));

    const jsonReport = JSON.parse(runCli(['report', '--game', 'cli-demo', '--format', 'json'], env));
    assert.equal(jsonReport.run.runId, 'run-0001');
    assert.equal(jsonReport.run.metrics.adShowsPerPlay, 3.1);

    // 5. revert (safe directive mode)
    const revOut = JSON.parse(runCli(['revert', 'abc1234', '--game', 'cli-demo'], env));
    assert.equal(revOut.ok, true);
    assert.equal(revOut.applied, false);
    assert.equal(revOut.commit, 'abc1234');
    assert.ok(revOut.directive.text.includes('abc1234'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
