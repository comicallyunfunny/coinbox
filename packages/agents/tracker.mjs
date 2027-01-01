import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function normalizeDir(p) {
  if (!p) return '';
  return path.resolve(String(p)).replace(/\/+$/, '');
}

function readProcCwdSafe(pid) {
  if (!pid || !Number.isFinite(Number(pid))) return '';
  try {
    return normalizeDir(fs.readlinkSync(`/proc/${pid}/cwd`));
  } catch {
    return '';
  }
}

function isSubPathOrEqual(candidate, root) {
  if (!candidate || !root) return false;
  const c = normalizeDir(candidate);
  const r = normalizeDir(root);
  return c === r || c.startsWith(`${r}${path.sep}`);
}

function hasFlagValue(cmd, flag, value) {
  if (!cmd || !value) return false;
  const escaped = String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\s)${flag}(?:=|\\s+)${escaped}(?:\\s|$)`);
  return re.test(cmd);
}

export function describeToolCall(tc) {
  if (!tc || typeof tc !== 'object') return null;
  const name = String(tc.name || '');
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  if (name === 'run_command') {
    if (args.toolSummary && String(args.toolSummary).trim()) {
      return String(args.toolSummary).trim();
    }
    const cmd = String(args.CommandLine || '').trim();
    const first = cmd.split(/\s+/)[0] || '';
    return first ? `Running ${first}` : 'Running command';
  }
  if (name === 'edit_file') {
    return args.Path ? `Editing ${path.basename(String(args.Path))}` : 'Editing file';
  }
  if (name === 'write_file') {
    return args.Path ? `Writing ${path.basename(String(args.Path))}` : 'Writing file';
  }
  if (name === 'read_file') {
    return args.Path ? `Inspecting ${path.basename(String(args.Path))}` : 'Inspecting file';
  }
  if (name === 'call_mcp_tool') {
    const srv = String(args.ServerName || 'MCP');
    const tool = String(args.ToolName || 'tool');
    const lower = srv.toLowerCase();
    const label = lower.includes('playgama')
      ? 'Playgama'
      : lower.includes('coinbox') || lower.includes('telemetry')
      ? 'Telemetry'
      : srv;
    return `${label}: ${tool}`;
  }
  if (name === 'enter_plan_mode') {
    return 'Planning next steps';
  }
  if (name === 'exit_plan_mode' || name === 'update_steps') {
    return null;
  }
  return name ? `Running ${name}` : null;
}

export function summarizeAgentTranscript(rawJsonl = '') {
  const lines = String(rawJsonl || '')
    .split(/\r?\n/)
    .filter((l) => l.trim().startsWith('{'));

  let stepCount = 0;
  let lastActivityAt = null;
  let inProgressStep = null;
  let currentAction = null;
  let latestNote = null;
  let lastBackgroundMarker = null;

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (Number.isFinite(Number(entry.step_index)) && Number(entry.step_index) > stepCount) {
      stepCount = Number(entry.step_index);
    }
    if (entry.created_at) {
      lastActivityAt = String(entry.created_at);
    }

    if (entry.type === 'SYSTEM_MESSAGE') {
      lastBackgroundMarker = false;
    } else if (entry.type === 'GENERIC') {
      const content = String(entry.content || '');
      if (
        String(entry.status || '').toUpperCase() === 'RUNNING' ||
        /running as a background task/i.test(content)
      ) {
        lastBackgroundMarker = true;
      } else {
        lastBackgroundMarker = false;
      }
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      if (Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          if (tc?.name === 'update_steps' && Array.isArray(tc.args?.steps)) {
            const active = tc.args.steps.find((s) => s && s.status === 'in_progress' && s.title);
            inProgressStep = active ? String(active.title) : null;
          }
          const desc = describeToolCall(tc);
          if (desc) currentAction = desc;
        }
      }
      if (typeof entry.content === 'string') {
        const cleaned = entry.content
          .replace(/`/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned.length > 0) {
          latestNote = cleaned.length > 180 ? `${cleaned.slice(0, 177)}…` : cleaned;
        }
      }
    }
  }

  const waitingOnBackgroundTask = lastBackgroundMarker === true;
  if (!currentAction && inProgressStep) {
    currentAction = inProgressStep;
  }

  return {
    currentAction,
    latestNote,
    inProgressStep,
    waitingOnBackgroundTask,
    stepCount,
    lastActivityAt,
  };
}

export function classifyAgentProcesses(
  psLines = [],
  {
    repoPath = '',
    gameId = '',
    gameSlug = '',
    selfPid = process.pid,
    readCwdImpl = null,
  } = {}
) {
  const normRepo = repoPath ? normalizeDir(repoPath) : '';
  const hasScope = Boolean(normRepo || gameId || gameSlug);
  const readCwd = readCwdImpl || readProcCwdSafe;

  const procs = [];
  for (const entry of psLines || []) {
    if (entry && typeof entry === 'object') {
      procs.push({
        pid: Number(entry.pid) || null,
        elapsedSec: Math.max(0, Number(entry.elapsedSec) || 0),
        cmd: String(entry.cmd || ''),
        cwd: entry.cwd ? normalizeDir(entry.cwd) : '',
      });
      continue;
    }
    const line = String(entry || '').trim();
    if (!line) continue;
    const m = line.match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m) {
      procs.push({
        pid: Number(m[1]),
        elapsedSec: Math.max(0, Number(m[2]) || 0),
        cmd: m[3],
        cwd: '',
      });
    }
  }

  const realProcs = procs.filter((p) => {
    const c = p.cmd;
    if (!c) return false;
    if (selfPid && p.pid === selfPid) return false;
    if (/^\s*(grep|pgrep)\b/.test(c)) return false;
    if (/^\s*(bash|sh)\s+-c\b/.test(c)) return false;
    if (c.includes('node -e ')) return false;
    return true;
  });

  const scopedProcs = hasScope
    ? realProcs.filter((p) => {
        if (normRepo && p.cmd.includes(normRepo)) return true;
        if (gameId && hasFlagValue(p.cmd, '--game', gameId)) return true;
        if (gameSlug && hasFlagValue(p.cmd, '--game', gameSlug)) return true;
        if (normRepo) {
          const cwd = p.cwd || readCwd(p.pid);
          if (cwd && isSubPathOrEqual(cwd, normRepo)) return true;
        }
        return false;
      })
    : realProcs;

  // 1) run-local.sh wrapper
  const runLocal = scopedProcs.find((p) => /run-local\.sh\b/.test(p.cmd));
  if (runLocal) {
    const rejMatch = runLocal.cmd.match(/--fix-([a-z0-9_-]+)-rejection\s+([A-Za-z0-9_-]+)/i);
    if (rejMatch) {
      const plat = rejMatch[1];
      const rejKey = rejMatch[2];
      return {
        active: true,
        kind: 'rejection_autofix',
        label: `Auto-Fix Agent (${plat})`,
        detail: `Fixing rejection ${rejKey}`,
        cliId: null,
        rejectionKey: rejKey,
        pid: runLocal.pid,
        elapsedSec: runLocal.elapsedSec,
      };
    }
    if (/--dry-run\b/.test(runLocal.cmd)) {
      return {
        active: true,
        kind: 'dry_run',
        label: 'Read-only run',
        detail: 'Read-only evaluation',
        cliId: null,
        rejectionKey: null,
        pid: runLocal.pid,
        elapsedSec: runLocal.elapsedSec,
      };
    }
    return {
      active: true,
      kind: 'iteration',
      label: 'Autonomous Iteration Agent',
      detail: 'Autonomous improvement run',
      cliId: null,
      rejectionKey: null,
      pid: runLocal.pid,
      elapsedSec: runLocal.elapsedSec,
    };
  }

  // 2) coinbox CLI (run / watch)
  const coinboxCli = scopedProcs.find(
    (p) => /(?:bin\/coinbox\.mjs|\bcoinbox)\s+(run|watch)\b/.test(p.cmd)
  );
  if (coinboxCli) {
    if (/\bwatch\b/.test(coinboxCli.cmd)) {
      return {
        active: true,
        kind: 'platform_watch',
        label: 'Platform Watcher',
        detail: 'Checking portal approval status',
        cliId: null,
        rejectionKey: null,
        pid: coinboxCli.pid,
        elapsedSec: coinboxCli.elapsedSec,
      };
    }
    if (/--dry-run\b/.test(coinboxCli.cmd)) {
      return {
        active: true,
        kind: 'dry_run',
        label: 'Read-only run',
        detail: 'coinbox run --dry-run',
        cliId: null,
        rejectionKey: null,
        pid: coinboxCli.pid,
        elapsedSec: coinboxCli.elapsedSec,
      };
    }
    return {
      active: true,
      kind: 'iteration',
      label: 'Autonomous Iteration Agent',
      detail: 'coinbox run',
      cliId: null,
      rejectionKey: null,
      pid: coinboxCli.pid,
      elapsedSec: coinboxCli.elapsedSec,
    };
  }

  // 3) headless AI CLIs
  const cliChecks = [
    { re: /\bagy\b.*\s-p\b/, cliId: 'agy', label: 'Antigravity Agent', detail: 'Active agy session' },
    { re: /\bclaude\b.*\s(?:-p|--print)\b/, cliId: 'claude', label: 'Claude Code Agent', detail: 'Active claude session' },
    { re: /\bcodex\s+exec\b/, cliId: 'codex', label: 'Codex Agent', detail: 'Active codex session' },
    { re: /\bgemini\b.*\s-p\b/, cliId: 'gemini', label: 'Gemini Agent', detail: 'Active gemini session' },
    { re: /\bopencode\s+run\b/, cliId: 'opencode', label: 'OpenCode Agent', detail: 'Active opencode session' },
  ];
  for (const check of cliChecks) {
    const proc = scopedProcs.find((p) => check.re.test(p.cmd));
    if (proc) {
      return {
        active: true,
        kind: 'agent_process',
        label: check.label,
        detail: check.detail,
        cliId: check.cliId,
        rejectionKey: null,
        pid: proc.pid,
        elapsedSec: proc.elapsedSec,
      };
    }
  }

  // 4) standalone watcher scripts
  const watchProc = scopedProcs.find((p) => /(?:playgama|gamepix|gamedistribution)-watch\.mjs\b/.test(p.cmd));
  if (watchProc) {
    return {
      active: true,
      kind: 'platform_watch',
      label: 'Platform Watcher',
      detail: 'Checking portal status',
      cliId: null,
      rejectionKey: null,
      pid: watchProc.pid,
      elapsedSec: watchProc.elapsedSec,
    };
  }

  return {
    active: false,
    kind: 'idle',
    label: 'Agent Idle',
    detail: '',
    cliId: null,
    rejectionKey: null,
    pid: null,
    elapsedSec: 0,
  };
}

function readFileSlice(filePath, start, length) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function readTailLines(filePath, size, maxBytes = 65536, maxLines = 40) {
  const readLen = Math.min(maxBytes, size);
  if (readLen <= 0) return '';
  const content = readFileSlice(filePath, size - readLen, readLen);
  const lines = content.split(/\r?\n/);
  return lines.slice(-maxLines).join('\n');
}

function transcriptMatchesGame(sampleText, { repoPath = '', gameName = '', gameSlug = '' } = {}) {
  if (!sampleText) return false;
  const normRepo = repoPath ? normalizeDir(repoPath) : '';
  if (normRepo && sampleText.includes(normRepo)) return true;
  if (normRepo) {
    const base = path.basename(normRepo);
    if (base.length >= 4 && sampleText.includes(`/${base}/`)) return true;
  }
  if (gameSlug && gameSlug.length >= 4 && sampleText.toLowerCase().includes(gameSlug.toLowerCase())) {
    return true;
  }
  if (gameName && gameName.length >= 4 && sampleText.toLowerCase().includes(gameName.toLowerCase())) {
    return true;
  }
  return false;
}

function readFirstEntryTimestampMs(headText) {
  if (!headText) return 0;
  const firstLine = String(headText)
    .split(/\r?\n/)
    .find((l) => l.trim().startsWith('{'));
  if (!firstLine) return 0;
  try {
    const entry = JSON.parse(firstLine);
    const ts = Date.parse(entry?.created_at || '');
    return Number.isFinite(ts) ? ts : 0;
  } catch {
    return 0;
  }
}

export function readActiveTranscriptTail({
  brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
  conversationId = '',
  repoPath = '',
  gameName = '',
  gameSlug = '',
  startedAtMs = 0,
  nowMs = Date.now(),
  allowUnmatchedFallback = false,
} = {}) {
  try {
    if (!brainDir || !fs.existsSync(brainDir)) return '';

    if (conversationId) {
      const direct = path.join(brainDir, String(conversationId), '.system_generated', 'logs', 'transcript_full.jsonl');
      if (fs.existsSync(direct)) {
        const st = fs.statSync(direct);
        return readTailLines(direct, st.size, 65536, 40);
      }
    }

    const maxAgeMs = 4 * 3600 * 1000;
    const candidates = [];
    for (const id of fs.readdirSync(brainDir)) {
      const tf = path.join(brainDir, id, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (!fs.existsSync(tf)) continue;
      let st;
      try {
        st = fs.statSync(tf);
      } catch {
        continue;
      }
      if (nowMs - st.mtimeMs > maxAgeMs) continue;
      if (startedAtMs > 0 && st.mtimeMs < startedAtMs - 15_000) continue;
      candidates.push({ id, tf, size: st.size, mtimeMs: st.mtimeMs });
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const inspected = candidates.slice(0, 8);

    const hasGameHints = Boolean(repoPath || gameName || gameSlug);
    if (!hasGameHints) {
      const top = inspected[0];
      return top ? readTailLines(top.tf, top.size, 65536, 40) : '';
    }

    const isStartedTooEarly = (head) => {
      if (!(startedAtMs > 0)) return false;
      const firstTs = readFirstEntryTimestampMs(head);
      return firstTs > 0 && Math.abs(nowMs - firstTs) < 24 * 3600 * 1000 && firstTs < startedAtMs - 120_000;
    };

    for (const c of inspected) {
      const head = readFileSlice(c.tf, 0, Math.min(12288, c.size));
      if (isStartedTooEarly(head)) continue;
      if (transcriptMatchesGame(head, { repoPath, gameName, gameSlug })) {
        return readTailLines(c.tf, c.size, 65536, 40);
      }
    }

    if (allowUnmatchedFallback && startedAtMs > 0) {
      for (const top of inspected) {
        if (top.mtimeMs < startedAtMs - 5_000) continue;
        const head = readFileSlice(top.tf, 0, Math.min(12288, top.size));
        if (isStartedTooEarly(head)) continue;
        // Only fall back if it doesn't obviously point to a different repo path
        const repoBase = repoPath ? path.basename(normalizeDir(repoPath)) : '';
        const otherRepoMatch = head.match(/\/(?:repo|games|projects)\/([A-Za-z0-9._-]+)/);
        if (!otherRepoMatch || !repoBase || otherRepoMatch[1] === repoBase) {
          return readTailLines(top.tf, top.size, 65536, 40);
        }
      }
    }
    return '';
  } catch {
    return '';
  }
}

export function readActiveRejection(automationDir) {
  if (!automationDir) return null;
  const runtimeDir = path.join(path.resolve(automationDir), '.runtime');
  if (!fs.existsSync(runtimeDir)) return null;

  let best = null;
  let bestTs = -1;

  try {
    const files = fs.readdirSync(runtimeDir);
    for (const file of files) {
      const m = file.match(/^([a-z0-9_-]+)-watch-state\.json$/i);
      if (!m) continue;
      const platformId = m[1];
      const state = readJsonSafe(path.join(runtimeDir, file), null);
      if (!state?.activeRejection) continue;
      const r = state.activeRejection;
      const ts = Date.parse(r.detectedAt || r.autoFixStartedAt || state.checkedAt || '') || 0;
      if (!best || ts >= bestTs) {
        bestTs = ts;
        best = {
          platformId,
          rejectionKey: r.rejectionKey || null,
          autoFixStatus: r.autoFixStatus || null,
          autoFixAttempts: Number(r.autoFixAttempts || 0),
          versionCode: r.versionCode || null,
          phase: r.phase || state.currentPhase || null,
        };
      }
    }
  } catch {
    // ignore
  }

  if (best) return best;

  const fallbackQueue = readJsonSafe(path.join(runtimeDir, 'gamepix-queue.json'), null);
  if (fallbackQueue?.activeRejection) {
    const r = fallbackQueue.activeRejection;
    return {
      platformId: 'gamepix',
      rejectionKey: r.rejectionKey || null,
      autoFixStatus: r.autoFixStatus || null,
      autoFixAttempts: Number(r.autoFixAttempts || 0),
      versionCode: r.versionCode || null,
      phase: r.phase || null,
    };
  }
  return null;
}

async function listLocalPsLines() {
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,etimes=,args='], {
      timeout: 2000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout
      .split(/\r?\n/)
      .filter(
        (l) =>
          /run-local\.sh|bin\/coinbox\.mjs|\bcoinbox\s+(?:run|watch)|\bagy\b|\bclaude\b|\bcodex\s+exec|\bgemini\b|\bopencode\s+run|(?:playgama|gamepix|gamedistribution)-watch\.mjs/.test(
            l
          ) && !l.includes('node -e ')
      );
  } catch {
    return [];
  }
}

async function readModifiedFiles(repoRoot) {
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, '.git'))) return [];
  try {
    const { stdout } = await execFileAsync('git', ['status', '--short'], {
      cwd: repoRoot,
      timeout: 2000,
      maxBuffer: 1024 * 1024,
    });
    return stdout
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .slice(0, 12)
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function resolveNextSchedule(config) {
  if (config?.schedule?.enabled) {
    return config.schedule.human || config.schedule.cron || 'Scheduled';
  }
  return 'Manual runs';
}

export async function probeLocalGameAgentStatus({
  game,
  paths,
  config = {},
  activeJob = null,
  nowMs = Date.now(),
  psLines = null,
  readCwdImpl = null,
  brainDir = undefined,
} = {}) {
  const repoRoot = paths?.repoRoot || game?.repoPath || '';
  const automationDir = paths?.automationDir || '';
  const checkedAt = new Date(nowMs).toISOString();
  const nextSchedule = resolveNextSchedule(config);

  const pkg = repoRoot ? readJsonSafe(path.join(repoRoot, 'package.json'), null) : null;
  const workingVersion = pkg?.version ? String(pkg.version) : null;
  const [modifiedFiles, rawPsLines] = await Promise.all([
    readModifiedFiles(repoRoot),
    activeJob ? Promise.resolve([]) : psLines !== null ? Promise.resolve(psLines) : listLocalPsLines(),
  ]);
  const activeRejection = readActiveRejection(automationDir);

  let source = 'local';
  let active = false;
  let kind = 'idle';
  let label = 'Agent Idle';
  let detail = '';
  let cliId = null;
  let pid = null;
  let jobId = null;
  let round = undefined;
  let startedAt = null;
  let elapsedSec = 0;
  let rejectionKey = null;
  let baseAction = null;
  let baseNote = null;
  let conversationId = '';

  if (activeJob && activeJob.status === 'running') {
    source = 'coinbox';
    active = true;
    kind = activeJob.kind || 'iteration';
    label = activeJob.title || 'Autonomous Agent';
    cliId = activeJob.cliId || null;
    detail = [activeJob.cliId, activeJob.model].filter(Boolean).join(' · ');
    pid = activeJob.pid || null;
    jobId = activeJob.id || null;
    round = activeJob.round;
    startedAt = activeJob.startedAt || null;
    const startMs = startedAt ? Date.parse(startedAt) : nowMs;
    elapsedSec = Number.isFinite(startMs) ? Math.max(0, Math.floor((nowMs - startMs) / 1000)) : 0;
    baseAction = activeJob.currentAction || 'Working...';
    baseNote = activeJob.latestNote || null;
    conversationId = activeJob.conversationId || '';
  } else {
    const procInfo = classifyAgentProcesses(rawPsLines, {
      repoPath: repoRoot,
      gameId: game?.id || '',
      gameSlug: game?.slug || '',
      readCwdImpl,
    });
    active = procInfo.active;
    source = procInfo.active ? 'process' : 'local';
    kind = procInfo.kind;
    label = procInfo.label;
    detail = procInfo.detail;
    cliId = procInfo.cliId || null;
    pid = procInfo.pid || null;
    elapsedSec = procInfo.elapsedSec || 0;
    rejectionKey = procInfo.rejectionKey || null;
    if (active && elapsedSec > 0) {
      startedAt = new Date(nowMs - elapsedSec * 1000).toISOString();
    }
  }

  let transcriptInfo = {
    currentAction: null,
    latestNote: null,
    inProgressStep: null,
    waitingOnBackgroundTask: false,
    stepCount: 0,
    lastActivityAt: null,
  };

  const shouldReadTranscript =
    active &&
    (cliId === 'agy' ||
      kind === 'agent_process' ||
      kind === 'iteration' ||
      kind === 'dry_run' ||
      kind === 'rejection_autofix' ||
      kind === 'fix_rejection');

  if (shouldReadTranscript) {
    const startedAtMs = startedAt ? Date.parse(startedAt) || 0 : 0;
    const tail = readActiveTranscriptTail({
      brainDir,
      conversationId,
      repoPath: repoRoot,
      gameName: game?.name || '',
      gameSlug: game?.slug || '',
      startedAtMs,
      nowMs,
      allowUnmatchedFallback: Boolean(activeJob && cliId === 'agy'),
    });
    if (tail) {
      transcriptInfo = summarizeAgentTranscript(tail);
    }
  }

  const isGenericAction =
    !baseAction ||
    /^(Starting agent process\.\.\.|Working\.\.\.|Launching\b)/i.test(baseAction);
  const currentAction = active
    ? transcriptInfo.currentAction && (isGenericAction || cliId === 'agy')
      ? transcriptInfo.currentAction
      : baseAction || transcriptInfo.currentAction || transcriptInfo.inProgressStep || 'Working...'
    : null;

  return {
    ok: true,
    reachable: true,
    source,
    host: null,
    checkedAt,
    active,
    kind,
    label,
    detail,
    cliId,
    pid,
    jobId,
    round,
    startedAt,
    elapsedSec,
    currentAction,
    inProgressStep: transcriptInfo.inProgressStep,
    latestNote: transcriptInfo.latestNote || baseNote || null,
    waitingOnBackgroundTask: transcriptInfo.waitingOnBackgroundTask,
    stepCount: transcriptInfo.stepCount,
    lastActivityAt: transcriptInfo.lastActivityAt,
    workingVersion,
    modifiedFiles,
    activeRejection,
    rejectionKey,
    nextSchedule,
  };
}

export async function probeRemoteSshAgentStatus({
  game,
  config = {},
  nowMs = Date.now(),
  execFileImpl = execFileAsync,
} = {}) {
  const host = String(config?.runner?.host || '').trim();
  const repoPath = String(config?.runner?.repoPath || game?.repoPath || '').trim();
  const automationDirName = String(game?.automationDirName || '.coinbox');
  const nextSchedule = resolveNextSchedule(config);
  const checkedAt = new Date(nowMs).toISOString();

  if (!host) {
    return {
      ok: true,
      reachable: false,
      source: 'ssh',
      host: null,
      checkedAt,
      active: false,
      kind: 'offline',
      label: 'Runner Offline',
      detail: '',
      cliId: null,
      pid: null,
      jobId: null,
      startedAt: null,
      elapsedSec: 0,
      currentAction: null,
      inProgressStep: null,
      latestNote: null,
      waitingOnBackgroundTask: false,
      stepCount: 0,
      lastActivityAt: null,
      workingVersion: null,
      modifiedFiles: [],
      activeRejection: null,
      rejectionKey: null,
      error: 'SSH runner host is not configured.',
      nextSchedule,
    };
  }

  const remoteScript = `
const { execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const repo = ${JSON.stringify(repoPath)};
const autoDir = ${JSON.stringify(automationDirName)};
const out = { psLines: [], modifiedFiles: [], workingVersion: null, activeRejection: null, transcriptTail: '' };
try {
  const ps = execSync('ps -eo pid=,etimes=,args=', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  out.psLines = ps.split('\\n').filter((l) => /run-local\\.sh|coinbox\\s+(?:run|watch)|agy\\s+-p|claude\\s+-p|codex\\s+exec|gemini\\s+-p|opencode\\s+run|(?:playgama|gamepix|gamedistribution)-watch\\.mjs/.test(l) && !l.includes('node -e '));
} catch {}
try {
  if (repo) {
    const st = execSync('git status --short', { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (st) out.modifiedFiles = st.split('\\n').slice(0, 12).map((l) => l.slice(3).trim()).filter(Boolean);
  }
} catch {}
try {
  if (repo) out.workingVersion = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version || null;
} catch {}
try {
  const rtDir = path.join(repo, autoDir, '.runtime');
  if (fs.existsSync(rtDir)) {
    for (const f of fs.readdirSync(rtDir)) {
      const m = f.match(/^([a-z0-9_-]+)-watch-state\\.json$/i);
      if (!m) continue;
      const ws = JSON.parse(fs.readFileSync(path.join(rtDir, f), 'utf8'));
      if (ws && ws.activeRejection) {
        out.activeRejection = {
          platformId: m[1],
          rejectionKey: ws.activeRejection.rejectionKey || null,
          autoFixStatus: ws.activeRejection.autoFixStatus || null,
          autoFixAttempts: Number(ws.activeRejection.autoFixAttempts || 0),
          versionCode: ws.activeRejection.versionCode || null,
          phase: ws.activeRejection.phase || ws.currentPhase || null,
        };
        break;
      }
    }
    if (!out.activeRejection) {
      const q = JSON.parse(fs.readFileSync(path.join(rtDir, 'gamepix-queue.json'), 'utf8'));
      if (q && q.activeRejection) {
        out.activeRejection = {
          platformId: 'gamepix',
          rejectionKey: q.activeRejection.rejectionKey || null,
          autoFixStatus: q.activeRejection.autoFixStatus || null,
          autoFixAttempts: Number(q.activeRejection.autoFixAttempts || 0),
          versionCode: q.activeRejection.versionCode || null,
          phase: q.activeRejection.phase || null,
        };
      }
    }
  }
} catch {}
const hasAgent = out.psLines.some((l) => /run-local\\.sh|coinbox\\s+run|agy\\s+-p/.test(l));
if (hasAgent) {
  try {
    const brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
    if (fs.existsSync(brainDir)) {
      const list = [];
      for (const id of fs.readdirSync(brainDir)) {
        const tf = path.join(brainDir, id, '.system_generated', 'logs', 'transcript_full.jsonl');
        if (!fs.existsSync(tf)) continue;
        const st = fs.statSync(tf);
        if (Date.now() - st.mtimeMs > 4 * 3600 * 1000) continue;
        list.push({ tf, size: st.size, mtimeMs: st.mtimeMs });
      }
      list.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of list.slice(0, 6)) {
        const readLen = Math.min(65536, item.size);
        const fd = fs.openSync(item.tf, 'r');
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, item.size - readLen);
        fs.closeSync(fd);
        const text = buf.toString('utf8');
        if (!repo || text.includes(repo)) {
          out.transcriptTail = text.split('\\n').slice(-40).join('\\n');
          break;
        }
      }
    }
  } catch {}
}
process.stdout.write(JSON.stringify(out));
`.trim();

  try {
    const encodedScript = Buffer.from(remoteScript, 'utf8').toString('base64');
    const { stdout } = await execFileImpl(
      'ssh',
      [
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=3',
        host,
        `node -e "eval(Buffer.from('${encodedScript}','base64').toString('utf8'))"`,
      ],
      { timeout: 6500, maxBuffer: 2 * 1024 * 1024 }
    );
    const data = JSON.parse(stdout.trim() || '{}');
    const procInfo = classifyAgentProcesses(data.psLines || [], { repoPath: '' });
    const transcriptInfo = procInfo.active
      ? summarizeAgentTranscript(data.transcriptTail || '')
      : {
          currentAction: null,
          latestNote: null,
          inProgressStep: null,
          waitingOnBackgroundTask: false,
          stepCount: 0,
          lastActivityAt: null,
        };
    return {
      ok: true,
      reachable: true,
      source: 'ssh',
      host,
      checkedAt,
      ...procInfo,
      ...transcriptInfo,
      jobId: null,
      startedAt:
        procInfo.active && procInfo.elapsedSec > 0
          ? new Date(nowMs - procInfo.elapsedSec * 1000).toISOString()
          : null,
      workingVersion: data.workingVersion || null,
      modifiedFiles: Array.isArray(data.modifiedFiles) ? data.modifiedFiles : [],
      activeRejection: data.activeRejection || null,
      nextSchedule,
    };
  } catch (err) {
    return {
      ok: true,
      reachable: false,
      source: 'ssh',
      host,
      checkedAt,
      active: false,
      kind: 'offline',
      label: 'Runner Offline',
      detail: '',
      cliId: null,
      rejectionKey: null,
      pid: null,
      jobId: null,
      startedAt: null,
      elapsedSec: 0,
      currentAction: null,
      inProgressStep: null,
      latestNote: null,
      waitingOnBackgroundTask: false,
      stepCount: 0,
      lastActivityAt: null,
      workingVersion: null,
      modifiedFiles: [],
      activeRejection: null,
      error: (err?.stderr || err?.message || 'SSH unreachable').toString().trim().slice(0, 140),
      nextSchedule,
    };
  }
}

export async function probeGameAgentStatus({
  game,
  paths,
  config = {},
  activeJob = null,
  nowMs = Date.now(),
  psLines = null,
  readCwdImpl = null,
  brainDir = undefined,
  execFileImpl = undefined,
} = {}) {
  if (activeJob && activeJob.status === 'running') {
    return probeLocalGameAgentStatus({
      game,
      paths,
      config,
      activeJob,
      nowMs,
      psLines,
      readCwdImpl,
      brainDir,
    });
  }
  if (config?.runner?.mode === 'ssh' && String(config?.runner?.host || '').trim()) {
    return probeRemoteSshAgentStatus({ game, config, nowMs, execFileImpl });
  }
  return probeLocalGameAgentStatus({
    game,
    paths,
    config,
    activeJob: null,
    nowMs,
    psLines,
    readCwdImpl,
    brainDir,
  });
}
