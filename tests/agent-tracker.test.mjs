import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentJobManager } from '../packages/agents/spawner.mjs';
import {
  classifyAgentProcesses,
  describeToolCall,
  probeLocalGameAgentStatus,
  summarizeAgentTranscript,
} from '../packages/agents/tracker.mjs';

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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
