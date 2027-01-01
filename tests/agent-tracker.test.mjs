import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentJobManager } from '../packages/agents/spawner.mjs';
import {
  classifyAgentProcesses,
  describeToolCall,
  probeLocalGameAgentStatus,
  readActiveTranscriptTail,
  summarizeAgentTranscript,
} from '../packages/agents/tracker.mjs';
import { addAlert, loadInbox } from '../packages/core/inbox.mjs';

test('describeToolCall formats commands, file ops, and MCP calls cleanly', () => {
  assert.equal(
    describeToolCall({ name: 'run_command', args: { toolSummary: 'Unit test execution', CommandLine: 'npm test' } }),
    'Unit test execution'
  );
  assert.equal(
    describeToolCall({ name: 'run_command', args: { CommandLine: 'npm run build' } }),
    'Running npm'
  );
  assert.equal(
    describeToolCall({ name: 'edit_file', args: { Path: '/tmp/game/src/player.ts' } }),
    'Editing player.ts'
  );
  assert.equal(
    describeToolCall({ name: 'write_file', args: { Path: '/tmp/game/README.md' } }),
    'Writing README.md'
  );
  assert.equal(
    describeToolCall({ name: 'read_file', args: { Path: '/tmp/game/package.json' } }),
    'Inspecting package.json'
  );
  assert.equal(
    describeToolCall({ name: 'call_mcp_tool', args: { ServerName: 'playgama-mcp', ToolName: 'get_archive_status' } }),
    'Playgama: get_archive_status'
  );
  assert.equal(
    describeToolCall({ name: 'call_mcp_tool', args: { ServerName: 'coinbox', ToolName: 'get_telemetry_overview' } }),
    'Telemetry: get_telemetry_overview'
  );
  assert.equal(describeToolCall({ name: 'enter_plan_mode', args: {} }), 'Planning next steps');
  assert.equal(describeToolCall({ name: 'update_steps', args: { steps: [] } }), null);
});

test('summarizeAgentTranscript parses steps, tool calls, latest note, and background task state', () => {
  const longNote = `Completed analysis of frame timing and reduced GC pauses across ${'x'.repeat(200)}`;
  const jsonl = [
    JSON.stringify({
      step_index: 3,
      created_at: '2027-01-01T10:00:00Z',
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'update_steps', args: { steps: [{ title: 'Tune spawn curve', status: 'in_progress' }] } },
        { name: 'edit_file', args: { Path: '/games/star-hopper/src/spawner.ts' } },
      ],
    }),
    JSON.stringify({
      step_index: 4,
      created_at: '2027-01-01T10:01:00Z',
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Command is running as a background task',
    }),
    JSON.stringify({
      step_index: 5,
      created_at: '2027-01-01T10:02:00Z',
      type: 'PLANNER_RESPONSE',
      content: longNote,
    }),
  ].join('\n');

  const summary = summarizeAgentTranscript(jsonl);
  assert.equal(summary.stepCount, 5);
  assert.equal(summary.lastActivityAt, '2027-01-01T10:02:00Z');
  assert.equal(summary.inProgressStep, 'Tune spawn curve');
  assert.equal(summary.currentAction, 'Editing spawner.ts');
  assert.equal(summary.waitingOnBackgroundTask, true);
  assert.ok(summary.latestNote.endsWith('…'));
  assert.ok(summary.latestNote.length <= 180);

  const cleared = summarizeAgentTranscript(
    `${jsonl}\n${JSON.stringify({ step_index: 6, type: 'SYSTEM_MESSAGE', content: 'Task finished' })}`
  );
  assert.equal(cleared.waitingOnBackgroundTask, false);
  assert.equal(cleared.stepCount, 6);
});

test('classifyAgentProcesses scopes by repoPath/cwd and ignores unrelated processes', () => {
  const cwdMap = {
    101: '/games/star-hopper',
    202: '/games/other-game',
    303: '/games/star-hopper',
  };
  const psLines = [
    '101 42 agy -p iterate --model gemini',
    '202 99 claude -p fix bug',
    '999 5 grep agy -p',
    '998 5 bash -c echo agy -p',
    '997 5 node -e console.log(1)',
  ];
  const matched = classifyAgentProcesses(psLines, {
    repoPath: '/games/star-hopper',
    gameId: 'star-hopper',
    selfPid: 555,
    readCwdImpl: (pid) => cwdMap[pid] || '',
  });
  assert.equal(matched.active, true);
  assert.equal(matched.cliId, 'agy');
  assert.equal(matched.pid, 101);
  assert.equal(matched.elapsedSec, 42);

  const wrongGame = classifyAgentProcesses(['202 99 claude -p fix bug'], {
    repoPath: '/games/star-hopper',
    gameId: 'star-hopper',
    selfPid: 555,
    readCwdImpl: (pid) => cwdMap[pid] || '',
  });
  assert.equal(wrongGame.active, false);

  const coinboxWatch = classifyAgentProcesses(['303 12 node bin/coinbox.mjs watch --game star-hopper'], {
    repoPath: '/games/star-hopper',
    gameId: 'star-hopper',
    selfPid: 555,
    readCwdImpl: (pid) => cwdMap[pid] || '',
  });
  assert.equal(coinboxWatch.active, true);
  assert.equal(coinboxWatch.kind, 'platform_watch');

  const dryRun = classifyAgentProcesses(['303 7 bash run-local.sh --dry-run'], {
    repoPath: '/games/star-hopper',
    gameId: 'star-hopper',
    selfPid: 555,
    readCwdImpl: (pid) => cwdMap[pid] || '',
  });
  assert.equal(dryRun.active, true);
  assert.equal(dryRun.kind, 'dry_run');

  const rejFix = classifyAgentProcesses(['303 15 bash run-local.sh --fix-playgama-rejection rej-42'], {
    repoPath: '/games/star-hopper',
    gameId: 'star-hopper',
    selfPid: 555,
    readCwdImpl: (pid) => cwdMap[pid] || '',
  });
  assert.equal(rejFix.active, true);
  assert.equal(rejFix.kind, 'rejection_autofix');
  assert.equal(rejFix.rejectionKey, 'rej-42');
});

test('probeLocalGameAgentStatus merges matching transcript, git status, version, and active rejection', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-trk-repo-'));
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-trk-brain-'));
  const autoDir = path.join(repo, '.coinbox');
  fs.mkdirSync(path.join(autoDir, '.runtime'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'star-hopper', version: '1.4.2' }));
  fs.writeFileSync(
    path.join(autoDir, '.runtime', 'playgama-watch-state.json'),
    JSON.stringify({
      platformId: 'playgama',
      currentPhase: 'moderation',
      activeRejection: { rejectionKey: 'pg-rej-9', autoFixStatus: 'queued', autoFixAttempts: 1, detectedAt: '2027-01-01T10:00:00Z' },
    })
  );

  // Initialize git repo and leave one modified file
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'game.js'), 'console.log(1);\n');
  execFileSync('git', ['add', 'game.js'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'game.js'), 'console.log(2);\n');

  // Matching transcript (older mtime than unrelated transcript!)
  const matchLogDir = path.join(brainDir, 'conv-match', '.system_generated', 'logs');
  fs.mkdirSync(matchLogDir, { recursive: true });
  const matchFile = path.join(matchLogDir, 'transcript_full.jsonl');
  fs.writeFileSync(
    matchFile,
    [
      JSON.stringify({ step_index: 1, type: 'GENERIC', content: `Working inside ${repo}/src` }),
      JSON.stringify({
        step_index: 2,
        created_at: '2027-01-01T10:05:00Z',
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: { Path: `${repo}/game.js` } }],
        content: 'Adjusted jump arc physics.',
      }),
    ].join('\n')
  );

  // Newer UNRELATED transcript (must NOT be picked!)
  const otherLogDir = path.join(brainDir, 'conv-other', '.system_generated', 'logs');
  fs.mkdirSync(otherLogDir, { recursive: true });
  const otherFile = path.join(otherLogDir, 'transcript_full.jsonl');
  fs.writeFileSync(
    otherFile,
    [
      JSON.stringify({ step_index: 1, type: 'GENERIC', content: 'Working inside /unrelated/repo/coinbox' }),
      JSON.stringify({
        step_index: 99,
        created_at: '2027-01-01T10:09:00Z',
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { toolSummary: 'WRONG REPO ACTION' } }],
      }),
    ].join('\n')
  );
  const nowSec = Date.now() / 1000;
  fs.utimesSync(matchFile, nowSec - 10, nowSec - 10);
  fs.utimesSync(otherFile, nowSec, nowSec);

  try {
    const status = await probeLocalGameAgentStatus({
      game: { id: 'star-hopper', name: 'Star Hopper', slug: 'star-hopper', repoPath: repo },
      paths: { repoRoot: repo, automationDir: autoDir },
      config: { schedule: { enabled: true, human: 'Daily at 10:00 PM' } },
      activeJob: {
        id: 'job-1',
        status: 'running',
        kind: 'iteration',
        title: 'Agent Run · Star Hopper',
        cliId: 'agy',
        model: 'gemini-pro',
        pid: 12345,
        round: 0,
        startedAt: new Date(Date.now() - 30_000).toISOString(),
        currentAction: 'Starting agent process...',
        latestNote: '',
      },
      brainDir,
    });

    assert.equal(status.active, true);
    assert.equal(status.source, 'coinbox');
    assert.equal(status.workingVersion, '1.4.2');
    assert.equal(status.currentAction, 'Editing game.js');
    assert.equal(status.stepCount, 2);
    assert.equal(status.latestNote, 'Adjusted jump arc physics.');
    assert.ok(status.modifiedFiles.includes('game.js'));
    assert.equal(status.activeRejection.rejectionKey, 'pg-rej-9');
    assert.equal(status.nextSchedule, 'Daily at 10:00 PM');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('AgentJobManager persists jobs, reconciles dead running PIDs on restart, and reloads logs from disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-jobs-'));
  const storePath = path.join(dir, 'agent-jobs.json');
  const logPath = path.join(dir, 'job-old.log');
  fs.writeFileSync(
    logPath,
    [
      '[2027-01-01T10:00:00.000Z] [system] Launching claude (round 0)...',
      '[2027-01-01T10:00:05.000Z] [stdout] Checking telemetry metrics',
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    storePath,
    JSON.stringify({
      version: 1,
      jobs: [
        {
          id: 'job-old',
          gameId: 'star-hopper',
          kind: 'iteration',
          title: 'Agent Run · Star Hopper',
          cliId: 'claude',
          model: 'sonnet',
          status: 'running',
          startedAt: '2027-01-01T10:00:00.000Z',
          finishedAt: null,
          pid: 999999,
          round: 0,
          currentAction: 'Running tests',
          latestNote: '',
          exitCode: null,
          logPath,
          logCount: 2,
        },
      ],
    })
  );

  try {
    const mgr = new AgentJobManager({ storePath });
    const list = mgr.listJobs({ gameId: 'star-hopper' });
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'failed');
    assert.equal(list[0].currentAction, 'Interrupted (server restarted)');

    const detail = mgr.getJob('job-old');
    assert.equal(detail.logs.length, 2);
    assert.equal(detail.logs[1].line, 'Checking telemetry metrics');
    mgr.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentJobManager reconciles detached running jobs on exit and supports cancel on detached jobs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-detach-'));
  const autoDir = path.join(dir, '.coinbox');
  const logsDir = path.join(autoDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const storePath = path.join(dir, 'agent-jobs.json');
  const startedAt = new Date(Date.now() - 60_000).toISOString();

  fs.writeFileSync(
    storePath,
    JSON.stringify({
      version: 1,
      jobs: [
        {
          id: 'job-ok',
          gameId: 'star-hopper',
          kind: 'iteration',
          title: 'Agent Run · Star Hopper',
          cliId: 'agy',
          model: 'gemini-pro',
          status: 'running',
          startedAt,
          finishedAt: null,
          pid: 11111,
          round: 0,
          currentAction: 'Working...',
          logPath: path.join(logsDir, 'job-ok.log'),
          automationDir: autoDir,
          logCount: 0,
        },
        {
          id: 'job-fail',
          gameId: 'other-game',
          kind: 'iteration',
          title: 'Agent Run · Other',
          cliId: 'claude',
          model: 'sonnet',
          status: 'running',
          startedAt,
          finishedAt: null,
          pid: 22222,
          round: 0,
          currentAction: 'Working...',
          logPath: path.join(dir, 'other', '.coinbox', 'logs', 'job-fail.log'),
          logCount: 0,
        },
        {
          id: 'job-cancel',
          gameId: 'cancel-game',
          kind: 'iteration',
          title: 'Agent Run · Cancel',
          cliId: 'claude',
          model: 'sonnet',
          status: 'running',
          startedAt,
          finishedAt: null,
          pid: 33333,
          round: 0,
          currentAction: 'Working...',
          logPath: path.join(dir, 'cancel', '.coinbox', 'logs', 'job-cancel.log'),
          logCount: 0,
        },
      ],
    })
  );

  const alive = new Set([11111, 22222, 33333]);
  const mgr = new AgentJobManager({
    storePath,
    isPidAliveImpl: (pid) => alive.has(Number(pid)),
  });
  const updates = [];
  mgr.on('job:update', (j) => updates.push(j));

  try {
    // All three start alive -> stay running
    assert.equal(mgr.listJobs().every((j) => j.status === 'running'), true);

    // job-ok writes an Inbox alert and exits cleanly -> succeeded
    addAlert({ severity: 'info', title: 'Run complete', summary: 'Shipped v1.1.0' }, autoDir);
    alive.delete(11111);
    const afterOk = mgr.listJobs({ gameId: 'star-hopper' })[0];
    assert.equal(afterOk.status, 'succeeded');
    assert.equal(afterOk.currentAction, 'Completed');
    assert.ok(updates.some((u) => u.id === 'job-ok' && u.status === 'succeeded'));

    // job-fail exits without any completion artifacts -> failed
    alive.delete(22222);
    const afterFail = mgr.listJobs({ gameId: 'other-game' })[0];
    assert.equal(afterFail.status, 'failed');
    assert.equal(afterFail.currentAction, 'Process exited (detached)');

    // cancelJob on a detached dead PID immediately transitions to cancelled
    alive.delete(33333);
    const cancelRes = mgr.cancelJob('job-cancel');
    assert.equal(cancelRes.ok, true);
    const afterCancel = mgr.getJob('job-cancel');
    assert.equal(afterCancel.status, 'cancelled');
    assert.ok(updates.some((u) => u.id === 'job-cancel' && u.status === 'cancelled'));
  } finally {
    mgr.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentJobManager parses pretty-printed agy JSON output and posts fallback Inbox alert only when missing', async () => {
  const repo1 = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-agy-1-'));
  const repo2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-agy-2-'));

  const makeSpawn = (onBeforeClose) => () => {
    const child = new EventEmitter();
    child.pid = 44444;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      onBeforeClose?.();
      const prettyJson = JSON.stringify(
        {
          conversation_id: 'conv-multiline-123',
          status: 'SUCCESS',
          response: 'All checks passed and release shipped.',
        },
        null,
        2
      );
      const mid = Math.floor(prettyJson.length / 2);
      child.stdout.emit('data', Buffer.from(prettyJson.slice(0, mid)));
      child.stdout.emit('data', Buffer.from(prettyJson.slice(mid)));
      child.emit('close', 0);
    });
    return child;
  };

  try {
    // 1. Iteration did NOT post an Inbox alert -> fallback alert is created
    const mgr1 = new AgentJobManager({ spawnImpl: makeSpawn() });
    const done1 = new Promise((resolve) => {
      mgr1.on('job:update', (j) => {
        if (j.status !== 'running') resolve(j);
      });
    });
    const j1 = mgr1.spawnSubagent({
      game: { id: 'g1', name: 'Star Hopper', repoPath: repo1, automationDirName: '.coinbox' },
      cliId: 'agy',
      kind: 'iteration',
      title: 'Agent Run · g1',
      prompt: 'test',
      cwd: repo1,
    });
    const final1 = await done1;
    assert.equal(final1.id, j1.id);
    assert.equal(final1.status, 'succeeded');
    assert.equal(final1.conversationId, 'conv-multiline-123');
    const alerts1 = loadInbox(path.join(repo1, '.coinbox')).alerts;
    assert.equal(alerts1.length, 1);
    assert.match(alerts1[0].title, /No Report Posted/);
    mgr1.dispose();

    // 2. Iteration DID post an Inbox alert -> no duplicate fallback alert
    const mgr2 = new AgentJobManager({
      spawnImpl: makeSpawn(() => {
        addAlert({ severity: 'major', title: 'Custom Report', summary: 'Shipped v1.2.0' }, path.join(repo2, '.coinbox'));
      }),
    });
    const done2 = new Promise((resolve) => {
      mgr2.on('job:update', (j) => {
        if (j.status !== 'running') resolve(j);
      });
    });
    mgr2.spawnSubagent({
      game: { id: 'g2', name: 'Star Hopper', repoPath: repo2, automationDirName: '.coinbox' },
      cliId: 'agy',
      kind: 'iteration',
      title: 'Agent Run · g2',
      prompt: 'test',
      cwd: repo2,
    });
    await done2;
    const alerts2 = loadInbox(path.join(repo2, '.coinbox')).alerts;
    assert.equal(alerts2.length, 1);
    assert.equal(alerts2[0].title, 'Custom Report');
    mgr2.dispose();
  } finally {
    fs.rmSync(repo1, { recursive: true, force: true });
    fs.rmSync(repo2, { recursive: true, force: true });
  }
});

test('readActiveTranscriptTail matches head only and rejects conversations started before the job', () => {
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-brain-guard-'));
  const nowMs = Date.now();
  const startedAtMs = nowMs - 60_000;

  try {
    // 1. Newer unrelated chat whose HEAD is for coinbox and TAIL (past 12KB head slice) mentions star-hopper
    const unrelatedDir = path.join(brainDir, 'conv-unrelated', '.system_generated', 'logs');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    const unrelatedFile = path.join(unrelatedDir, 'transcript_full.jsonl');
    const filler = JSON.stringify({
      step_index: 1,
      type: 'GENERIC',
      content: `Working on coinbox server ${'x'.repeat(14000)}`,
    });
    fs.writeFileSync(
      unrelatedFile,
      [
        JSON.stringify({
          step_index: 1,
          created_at: new Date(startedAtMs + 5_000).toISOString(),
          type: 'USER_REQUEST',
          content: 'Working inside /home/dev/repo/coinbox',
        }),
        filler,
        JSON.stringify({
          step_index: 2,
          created_at: new Date(nowMs - 1_000).toISOString(),
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { toolSummary: 'HIJACKED ACTION' } }],
          content: 'Inspecting /home/dev/repo/star-hopper (star-hopper)',
        }),
      ].join('\n')
    );

    // 2. Older chat mentioning star-hopper in HEAD, but started 20 minutes BEFORE job
    const olderDir = path.join(brainDir, 'conv-older', '.system_generated', 'logs');
    fs.mkdirSync(olderDir, { recursive: true });
    const olderFile = path.join(olderDir, 'transcript_full.jsonl');
    fs.writeFileSync(
      olderFile,
      [
        JSON.stringify({
          step_index: 1,
          created_at: new Date(startedAtMs - 20 * 60_000).toISOString(),
          type: 'USER_REQUEST',
          content: 'Improve /home/dev/repo/star-hopper',
        }),
        JSON.stringify({
          step_index: 2,
          created_at: new Date(nowMs - 2_000).toISOString(),
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { toolSummary: 'STALE CHAT ACTION' } }],
        }),
      ].join('\n')
    );

    const rejected = readActiveTranscriptTail({
      brainDir,
      repoPath: '/home/dev/repo/star-hopper',
      gameName: 'Star Hopper',
      gameSlug: 'star-hopper',
      startedAtMs,
      nowMs,
      allowUnmatchedFallback: true,
    });
    assert.equal(rejected, '');

    // 3. Matching conversation started right when the job launched
    const validDir = path.join(brainDir, 'conv-valid', '.system_generated', 'logs');
    fs.mkdirSync(validDir, { recursive: true });
    const validFile = path.join(validDir, 'transcript_full.jsonl');
    fs.writeFileSync(
      validFile,
      [
        JSON.stringify({
          step_index: 1,
          created_at: new Date(startedAtMs + 1_000).toISOString(),
          type: 'USER_REQUEST',
          content: 'Improve /home/dev/repo/star-hopper',
        }),
        JSON.stringify({
          step_index: 2,
          created_at: new Date(nowMs - 3_000).toISOString(),
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'edit_file', args: { Path: '/home/dev/repo/star-hopper/src/game.ts' } }],
        }),
      ].join('\n')
    );

    const matched = readActiveTranscriptTail({
      brainDir,
      repoPath: '/home/dev/repo/star-hopper',
      gameName: 'Star Hopper',
      gameSlug: 'star-hopper',
      startedAtMs,
      nowMs,
      allowUnmatchedFallback: true,
    });
    assert.ok(matched.includes('edit_file'));
    assert.equal(matched.includes('HIJACKED ACTION'), false);
    assert.equal(matched.includes('STALE CHAT ACTION'), false);
  } finally {
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});
