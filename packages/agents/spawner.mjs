import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateEffortGate } from '../core/effort-gate.mjs';
import { loadGameConfig } from '../core/game-config.mjs';
import { loadHistoryIndex, listSessionFiles } from '../core/history.mjs';
import { resolveGamePaths } from '../core/workspace.mjs';
import { AGENT_ADAPTERS } from './registry.mjs';

const MAX_LOG_LINES = 500;
const MAX_JOBS_RETAINED = 60;
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const LOG_LINE_RE = /^\[([^\]]+)\]\s+\[([^\]]+)\]\s?(.*)$/;

function stripAnsi(s) {
  return String(s || '').replace(ANSI_RE, '');
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isFinite(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function loadLogsFromFile(logPath, maxLines = MAX_LOG_LINES) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  try {
    const raw = fs.readFileSync(logPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.length > 0).slice(-maxLines);
    return lines.map((line) => {
      const m = line.match(LOG_LINE_RE);
      if (m) {
        return { ts: m[1], stream: m[2], line: m[3] };
      }
      return { ts: new Date().toISOString(), stream: 'stdout', line };
    });
  } catch {
    return [];
  }
}

function parseOutputLine(cliId, line) {
  const trimmed = stripAnsi(line).trim();
  if (!trimmed) return { text: '', action: null, conversationId: null, status: null, isRawJson: false };
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      const convId =
        obj.conversation_id ||
        obj.conversationId ||
        obj.session_id ||
        obj.sessionId ||
        obj.thread_id ||
        null;
      const status = obj.status || null;

      // Claude stream-json
      if (obj.type === 'assistant' && obj.message?.content) {
        const blocks = Array.isArray(obj.message.content) ? obj.message.content : [];
        const toolUse = blocks.find((b) => b.type === 'tool_use');
        const textBlock = blocks.find((b) => b.type === 'text');
        return {
          text: textBlock?.text || (toolUse ? `[tool] ${toolUse.name}` : ''),
          action: toolUse ? `Running ${toolUse.name}` : null,
          conversationId: convId,
          status,
          isRawJson: true,
        };
      }
      if (obj.type === 'result') {
        const resultText = typeof obj.result === 'string' ? obj.result.slice(0, 400) : '';
        return {
          text: resultText,
          action: null,
          conversationId: convId,
          status,
          isRawJson: true,
        };
      }
      if (obj.type === 'system') {
        return {
          text: '',
          action: null,
          conversationId: convId,
          status,
          isRawJson: true,
        };
      }

      // Codex / Gemini / OpenCode structured events
      if (obj.item && typeof obj.item === 'object') {
        const itemType = String(obj.item.type || '');
        if (itemType === 'command_execution') {
          const cmd = String(obj.item.command || '').trim().split(/\s+/)[0] || 'command';
          return {
            text: obj.item.command ? `[cmd] ${String(obj.item.command).slice(0, 200)}` : '',
            action: `Running ${cmd}`,
            conversationId: convId,
            status: obj.item.status || status,
            isRawJson: true,
          };
        }
        if (itemType === 'tool_use' || obj.item.name) {
          const toolName = String(obj.item.name || itemType);
          return {
            text: `[tool] ${toolName}`,
            action: `Running ${toolName}`,
            conversationId: convId,
            status,
            isRawJson: true,
          };
        }
        if (typeof obj.item.text === 'string' && obj.item.text.trim()) {
          return {
            text: obj.item.text.slice(0, 400),
            action: null,
            conversationId: convId,
            status,
            isRawJson: true,
          };
        }
      }

      // Antigravity (agy) JSON output
      if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
        const lastTool = obj.tool_calls[obj.tool_calls.length - 1];
        const tName = lastTool?.name || 'tool';
        return {
          text: `[tool] ${tName}`,
          action: `Running ${tName}`,
          conversationId: convId,
          status,
          isRawJson: true,
        };
      }

      const bodyText =
        typeof obj.response === 'string'
          ? obj.response
          : typeof obj.result === 'string'
          ? obj.result
          : typeof obj.content === 'string'
          ? obj.content
          : '';
      if (bodyText) {
        return {
          text: bodyText.slice(0, 400),
          action: null,
          conversationId: convId,
          status,
          isRawJson: true,
        };
      }

      if (convId || status || cliId === 'claude' || cliId === 'agy') {
        return { text: '', action: null, conversationId: convId, status, isRawJson: true };
      }
    } catch {
      // plain line
    }
  }
  return { text: trimmed, action: null, conversationId: null, status: null, isRawJson: false };
}

export class AgentJobManager extends EventEmitter {
  constructor({ spawnImpl = spawn, storePath = null } = {}) {
    super();
    this.spawnImpl = spawnImpl;
    this.storePath = storePath ? path.resolve(storePath) : null;
    this.jobs = new Map();
    this.processes = new Map();
    this._persistTimer = null;
    if (this.storePath) {
      this._loadFromStore();
    }
  }

  _loadFromStore() {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    let dirty = false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      const list = Array.isArray(raw?.jobs) ? raw.jobs : Array.isArray(raw) ? raw : [];
      for (const entry of list) {
        if (!entry || !entry.id) continue;
        const job = {
          id: entry.id,
          gameId: entry.gameId || '__workspace__',
          kind: entry.kind || 'subagent',
          title: entry.title || 'Subagent Task',
          cliId: entry.cliId || 'claude',
          model: entry.model || '',
          status: entry.status || 'failed',
          startedAt: entry.startedAt || new Date().toISOString(),
          finishedAt: entry.finishedAt || null,
          pid: entry.pid ?? null,
          round: Number(entry.round || 0),
          currentAction: entry.currentAction || '',
          latestNote: entry.latestNote || '',
          conversationId: entry.conversationId || null,
          exitCode: entry.exitCode ?? null,
          logPath: entry.logPath || null,
          logCount: Number(entry.logCount || 0),
          logStream: null,
          logs: [],
          cancelled: false,
        };
        if (job.status === 'running' && !isPidAlive(job.pid)) {
          job.status = 'failed';
          job.finishedAt = new Date().toISOString();
          job.currentAction = 'Interrupted (server restarted)';
          dirty = true;
        }
        this.jobs.set(job.id, job);
      }
      this.pruneJobs();
      if (dirty) this._persistNow();
    } catch {
      // ignore corrupted store file
    }
  }

  _schedulePersist() {
    if (!this.storePath || this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this._persistNow();
    }, 500);
    if (typeof this._persistTimer.unref === 'function') {
      this._persistTimer.unref();
    }
  }

  _persistNow() {
    if (!this.storePath) return;
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true, mode: 0o700 });
      const jobs = Array.from(this.jobs.values())
        .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
        .slice(0, MAX_JOBS_RETAINED)
        .map((j) => this.serializeJob(j, { includeLogs: false }));
      const payload = { version: 1, updatedAt: new Date().toISOString(), jobs };
      const tmp = `${this.storePath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.storePath);
    } catch {
      // ignore persistence errors
    }
  }

  listJobs({ gameId = null } = {}) {
    const arr = Array.from(this.jobs.values()).sort((a, b) =>
      String(b.startedAt).localeCompare(String(a.startedAt))
    );
    const filtered = gameId ? arr.filter((j) => j.gameId === gameId) : arr;
    return filtered.map((j) => this.serializeJob(j, { includeLogs: false }));
  }

  getJob(jobId) {
    const j = this.jobs.get(jobId);
    if (!j) return null;
    if (j.logs.length === 0 && j.logPath && fs.existsSync(j.logPath)) {
      j.logs = loadLogsFromFile(j.logPath, MAX_LOG_LINES);
      j.logCount = Math.max(j.logCount || 0, j.logs.length);
    }
    return this.serializeJob(j, { includeLogs: true });
  }

  getActiveJobForGame(gameId) {
    const active = Array.from(this.jobs.values()).find(
      (j) => j.gameId === gameId && j.status === 'running'
    );
    return active ? this.serializeJob(active, { includeLogs: false }) : null;
  }

  getActiveStatusForGame(gameId) {
    const active = Array.from(this.jobs.values()).find(
      (j) => j.gameId === gameId && j.status === 'running'
    );
    if (!active) {
      return {
        ok: true,
        reachable: true,
        active: false,
        kind: 'idle',
        label: 'Agent Idle',
        detail: '',
        startedAt: null,
        elapsedSec: 0,
        currentAction: null,
        latestNote: null,
        jobId: null,
      };
    }
    const elapsedSec = Math.max(0, Math.floor((Date.now() - Date.parse(active.startedAt)) / 1000));
    return {
      ok: true,
      reachable: true,
      active: true,
      kind: active.kind,
      label: active.title,
      detail: `${active.cliId}${active.model ? ` · ${active.model}` : ''}`,
      startedAt: active.startedAt,
      elapsedSec,
      currentAction: active.currentAction || 'Working...',
      latestNote: active.latestNote || null,
      jobId: active.id,
      round: active.round,
    };
  }

  serializeJob(job, { includeLogs = true } = {}) {
    return {
      id: job.id,
      gameId: job.gameId,
      kind: job.kind,
      title: job.title,
      cliId: job.cliId,
      model: job.model,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      pid: job.pid,
      round: job.round,
      currentAction: job.currentAction,
      latestNote: job.latestNote,
      conversationId: job.conversationId || null,
      exitCode: job.exitCode,
      logPath: job.logPath,
      ...(includeLogs
        ? { logs: job.logs }
        : { logCount: Math.max(job.logCount || 0, job.logs.length) }),
    };
  }

  appendLog(job, line, stream = 'stdout') {
    const clean = stripAnsi(line).slice(0, 1000);
    const entry = { ts: new Date().toISOString(), stream, line: clean };
    job.logs.push(entry);
    job.logCount = Math.max((job.logCount || 0) + 1, job.logs.length);
    if (job.logs.length > MAX_LOG_LINES) job.logs.shift();
    if (job.logStream) {
      try {
        job.logStream.write(`[${entry.ts}] [${stream}] ${entry.line}\n`);
      } catch {
        // ignore
      }
    }
    this.emit('job:log', { jobId: job.id, gameId: job.gameId, entry });
  }

  pruneJobs() {
    if (this.jobs.size <= MAX_JOBS_RETAINED) return;
    const sorted = Array.from(this.jobs.values())
      .filter((j) => j.status !== 'running')
      .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
    while (this.jobs.size > MAX_JOBS_RETAINED && sorted.length > 0) {
      const oldest = sorted.shift();
      this.jobs.delete(oldest.id);
    }
  }

  spawnSubagent({
    game = null,
    logDir = null,
    cliId = 'claude',
    model = '',
    customCommand = '',
    yoloMode = true,
    kind = 'subagent',
    title = 'Subagent Task',
    prompt,
    cwd,
    env = {},
    secrets = {},
    effortGateOpts = null,
  }) {
    const paths = game ? resolveGamePaths(game) : null;
    const logsDir = paths ? paths.logsDir : (logDir || path.join(cwd || os.tmpdir(), 'logs'));
    const jobGameId = game ? game.id : '__workspace__';
    fs.mkdirSync(logsDir, { recursive: true });
    const id = `job-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const logPath = path.join(logsDir, `${id}.log`);
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });

    const job = {
      id,
      gameId: jobGameId,
      kind,
      title,
      cliId,
      model: model || AGENT_ADAPTERS[cliId]?.defaultModel || '',
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      pid: null,
      round: 0,
      currentAction: 'Starting agent process...',
      latestNote: '',
      conversationId: null,
      exitCode: null,
      logPath,
      logCount: 0,
      logStream,
      logs: [],
      cancelled: false,
    };

    this.jobs.set(id, job);
    this.pruneJobs();
    this._persistNow();
    this.emit('job:update', this.serializeJob(job, { includeLogs: false }));

    const mergedEnv = {
      ...process.env,
      ...Object.fromEntries(
        Object.entries(secrets?.agentApiKeys || {}).filter(([, v]) => Boolean(v))
      ),
      ...(secrets?.githubToken ? { GH_TOKEN: secrets.githubToken } : {}),
      ...env,
      ...(game ? { COINBOX_GAME_ID: game.id } : {}),
    };

    const startEpochSec = Math.floor(Date.now() / 1000);
    const beforeSessionsCount = paths ? listSessionFiles(paths.automationDir).length : 0;
    const beforeRuns = paths ? loadHistoryIndex(paths.automationDir).runs || [] : [];
    const startReleaseId = beforeRuns[beforeRuns.length - 1]?.releaseId || '';

    const runAttempt = (attemptPrompt, conversationId = '') => {
      let cmd;
      let args;
      if (cliId === 'custom' && customCommand) {
        cmd = 'bash';
        args = ['-lc', customCommand.replace(/\{\{PROMPT\}\}/g, attemptPrompt)];
      } else {
        const adapter = AGENT_ADAPTERS[cliId];
        if (!adapter) {
          job.status = 'failed';
          job.finishedAt = new Date().toISOString();
          job.currentAction = `Unknown agent CLI: ${cliId}`;
          this.appendLog(job, job.currentAction, 'stderr');
          job.logStream?.end();
          this._persistNow();
          this.emit('job:update', this.serializeJob(job, { includeLogs: false }));
          return;
        }
        cmd = adapter.binary;
        args = adapter.buildArgs({
          prompt: attemptPrompt,
          model: job.model,
          yoloMode,
          conversationId,
        });
      }

      this.appendLog(job, `Launching ${cmd} (round ${job.round})...`, 'system');
      let lastConvId = conversationId;
      let child;
      try {
        child = this.spawnImpl(cmd, args, {
          cwd: cwd || (paths ? paths.repoRoot : process.cwd()),
          env: mergedEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.currentAction = `Spawn failed: ${err.message}`;
        this.appendLog(job, job.currentAction, 'stderr');
        job.logStream?.end();
        this._persistNow();
        this.emit('job:update', this.serializeJob(job, { includeLogs: false }));
        return;
      }

      job.pid = child.pid || null;
      this.processes.set(id, child);
      this._persistNow();
      this.emit('job:update', this.serializeJob(job, { includeLogs: false }));

      const handleChunk = (stream, chunk) => {
        const lines = chunk.toString('utf8').split(/\r?\n/);
        for (const rawLine of lines) {
          if (!rawLine.trim()) continue;
          const parsed = parseOutputLine(cliId, rawLine);
          if (parsed.conversationId) {
            lastConvId = parsed.conversationId;
            job.conversationId = parsed.conversationId;
          }
          if (parsed.action) job.currentAction = parsed.action;
          if (parsed.text) {
            if (!parsed.isRawJson || parsed.text.length > 0) {
              job.latestNote = parsed.text.slice(0, 180);
            }
            this.appendLog(job, parsed.text, stream);
          } else if (!parsed.isRawJson) {
            this.appendLog(job, rawLine, stream);
          }
        }
        this._schedulePersist();
        this.emit('job:update', this.serializeJob(job, { includeLogs: false }));
      };

      child.stdout?.on('data', (d) => handleChunk('stdout', d));
      child.stderr?.on('data', (d) => handleChunk('stderr', d));

      child.on('error', (err) => {
        this.appendLog(job, `Process error: ${err.message}`, 'stderr');
      });

      child.on('close', (code) => {
        this.processes.delete(id);
        job.exitCode = code;
        if (job.cancelled) {
          job.status = 'cancelled';
          job.finishedAt = new Date().toISOString();
          job.currentAction = 'Cancelled';
          job.logStream?.end();
          this._persistNow();
          this.emit('job:update', this.serializeJob(job, { includeLogs: false }));
          return;
        }

        if (paths && effortGateOpts?.enabled && cliId === 'agy' && lastConvId) {
          const afterCount = listSessionFiles(paths.automationDir).length;
          const cfg = loadGameConfig(paths.automationDir);
          const runs = loadHistoryIndex(paths.automationDir).runs || [];
          const latestRun = runs[runs.length - 1] || null;
          const requiredPublishPlatforms = (cfg.platforms || [])
            .filter((p) => p.enabled && p.preAuthorizedPublish)
            .map((p) => p.id);

          const gate = evaluateEffortGate({
            startEpochSec,
            minEffortMinutes: effortGateOpts.minEffortMinutes ?? cfg.runner?.minEffortMinutes ?? 15,
            sessionCreated: afterCount > beforeSessionsCount,
            latestRunClassification: latestRun?.classification || '',
            status: code === 0 ? 'SUCCESS' : 'FAILED',
            round: job.round,
            maxEffortRounds: effortGateOpts.maxEffortRounds ?? cfg.runner?.maxEffortRounds ?? 6,
            requiredPublishPlatforms,
            published: Boolean(latestRun?.published),
            latestReleaseId: latestRun?.releaseId || '',
            startReleaseId,
          });
          if (gate.action.startsWith('continue_')) {
            job.round += 1;
            job.currentAction = `Continuing (round ${job.round}: ${gate.reason})`;
            this._persistNow();
            this.emit('job:update', this.serializeJob(job, { includeLogs: false }));
            runAttempt(gate.prompt, lastConvId);
            return;
          }
        }

        job.status = code === 0 ? 'succeeded' : 'failed';
        job.finishedAt = new Date().toISOString();
        job.currentAction = code === 0 ? 'Completed' : `Exited with code ${code}`;
        job.logStream?.end();
        this._persistNow();
        this.emit('job:update', this.serializeJob(job, { includeLogs: false }));
      });
    };

    runAttempt(prompt);
    return this.serializeJob(job, { includeLogs: false });
  }

  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return { ok: false, error: 'Job not found' };
    job.cancelled = true;
    const proc = this.processes.get(jobId);
    if (proc) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this._persistNow();
    return { ok: true, id: jobId };
  }
}
