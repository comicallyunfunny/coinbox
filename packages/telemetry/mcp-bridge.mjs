#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getCoinboxHome, loadSecrets, loadWorkspace } from '../core/workspace.mjs';
import { TelemetryStore } from './db-sqlite.mjs';
import {
  ALL_COINBOX_MCP_TOOLS,
  handleMcpMessage,
  MCP_PROTOCOL_VERSION,
} from './mcp-tools.mjs';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_LOCAL_MCP_URL = 'http://127.0.0.1:4298/mcp';

async function postMcpHttp(url, msg, token = '', timeoutMs = 15000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(msg),
      signal: ac.signal,
    });
    if (res.status === 202) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function isHttpAlive(url) {
  const healthUrl = url.replace(/\/mcp\/?$/, '/health');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1200);
  try {
    const res = await fetch(healthUrl, { signal: ac.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function detectTelemetryMode(coinboxHome = getCoinboxHome(), gameId = null) {
  const envUrl = String(process.env.COINBOX_TELEMETRY_MCP_URL || '').trim();
  const envToken = String(process.env.COINBOX_TELEMETRY_MCP_TOKEN || '').trim();
  if (envUrl) {
    return { mode: 'http', url: envUrl, token: envToken, source: 'env' };
  }

  const ws = loadWorkspace(coinboxHome);
  const secrets = loadSecrets(coinboxHome);
  if (gameId) {
    const game = ws.games.find((g) => g.id === gameId || g.slug === gameId);
    if (game?.cloudflare?.mcpUrl) {
      return {
        mode: 'http',
        url: game.cloudflare.mcpUrl,
        token: secrets.mcpSecret || '',
        source: 'cloudflare-game',
        workerName: game.cloudflare.workerName || '',
        workerUrl: game.cloudflare.workerUrl || '',
      };
    }
  }
  if ((ws.cloudflare.mode === 'cloudflare' || ws.cloudflare.mode === 'endpoint') && ws.cloudflare.mcpUrl) {
    return {
      mode: 'http',
      url: ws.cloudflare.mcpUrl,
      token: secrets.mcpSecret || '',
      source: ws.cloudflare.mode,
    };
  }

  const dataDir = path.join(getCoinboxHome(coinboxHome), 'telemetry');
  const dbPath = path.join(dataDir, 'telemetry.db');
  if (ws.cloudflare.mode === 'local-sqlite' || fs.existsSync(dbPath)) {
    return { mode: 'sqlite', dataDir, source: 'local-sqlite' };
  }

  if (await isHttpAlive(DEFAULT_LOCAL_MCP_URL)) {
    return { mode: 'http', url: DEFAULT_LOCAL_MCP_URL, token: '', source: 'localhost-fallback' };
  }

  return {
    mode: 'unconfigured',
    message: 'Telemetry is not configured yet. Connect Cloudflare D1 or enable Local SQLite in Coinbox Setup.',
  };
}

export async function callTelemetryTool(toolName, toolArgs = {}, { coinboxHome, gameId = null, timeoutMs = 10000 } = {}) {
  const resolvedGameId = gameId || toolArgs?.gameId || null;
  const modeInfo = await detectTelemetryMode(coinboxHome, resolvedGameId);
  if (modeInfo.mode === 'unconfigured') {
    return { ok: false, mode: 'unconfigured', source: null, error: modeInfo.message };
  }

  const msg = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: toolName, arguments: toolArgs },
  };
  let resp;
  try {
    if (modeInfo.mode === 'http') {
      resp = await postMcpHttp(modeInfo.url, msg, modeInfo.token || '', timeoutMs);
    } else {
      const store = new TelemetryStore(modeInfo.dataDir);
      try {
        resp = handleMcpMessage(store, msg);
      } finally {
        store.close();
      }
    }
  } catch (err) {
    return { ok: false, mode: modeInfo.mode, source: modeInfo.source, error: err?.message || String(err) };
  }

  const text = resp?.result?.content?.[0]?.text;
  let parsed = resp;
  if (typeof text === 'string') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { text };
    }
  }
  if (resp?.result?.isError || resp?.error) {
    return {
      ok: false,
      mode: modeInfo.mode,
      source: modeInfo.source,
      error: parsed?.error || resp?.error?.message || 'Telemetry tool call failed',
    };
  }
  return { ok: true, mode: modeInfo.mode, source: modeInfo.source, data: parsed };
}

export async function runStdioBridge(coinboxHome = getCoinboxHome()) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const line of rl) {
    const t = line.trim();
    if (!t) continue;
    let msg;
    try {
      msg = JSON.parse(t);
    } catch {
      continue;
    }

    try {
      if (msg.method === 'notifications/initialized') continue;

      if (msg.method === 'initialize') {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion || MCP_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: 'coinbox', version: '1.0.0' },
            },
          })}\n`
        );
        continue;
      }

      if (msg.method === 'ping') {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        continue;
      }

      if (msg.method === 'tools/list') {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: ALL_COINBOX_MCP_TOOLS },
          })}\n`
        );
        continue;
      }

      if (msg.method === 'tools/call' && msg.params?.name === 'list_coinbox_games') {
        const ws = loadWorkspace(coinboxHome);
        const payload = {
          ok: true,
          activeGameId: ws.activeGameId,
          cloudflareMode: ws.cloudflare.mode,
          games: ws.games.map((g) => ({
            id: g.id,
            name: g.name,
            slug: g.slug,
            repoPath: g.repoPath,
            workerUrl: g.cloudflare?.workerUrl || null,
            mcpUrl: g.cloudflare?.mcpUrl || null,
          })),
        };
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] },
          })}\n`
        );
        continue;
      }

      if (msg.method === 'tools/call') {
        const ws = loadWorkspace(coinboxHome);
        const resolvedGameId =
          msg.params?.arguments?.gameId ||
          process.env.COINBOX_GAME_ID ||
          ws.activeGameId ||
          null;
        const modeInfo = await detectTelemetryMode(coinboxHome, resolvedGameId);
        if (modeInfo.mode === 'http') {
          const reply = await postMcpHttp(modeInfo.url, msg, modeInfo.token || '');
          if (reply !== null && reply !== undefined) {
            process.stdout.write(`${JSON.stringify(reply)}\n`);
          }
          continue;
        }
        if (modeInfo.mode === 'sqlite') {
          const localStore = new TelemetryStore(modeInfo.dataDir);
          try {
            const reply = handleMcpMessage(localStore, msg);
            if (reply !== null && reply !== undefined) {
              process.stdout.write(`${JSON.stringify(reply)}\n`);
            }
          } finally {
            localStore.close();
          }
          continue;
        }
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ error: modeInfo.message }) }],
            },
          })}\n`
        );
        continue;
      }

      if (msg.id !== undefined) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          })}\n`
        );
      }
    } catch (err) {
      if (msg.id !== undefined) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: err?.message || String(err) },
          })}\n`
        );
      }
    }
  }
}

export async function testStdioMcpBridge({
  coinboxRoot,
  coinboxHome = getCoinboxHome(),
  timeoutMs = 6000,
}) {
  const binPath = path.join(path.resolve(coinboxRoot), 'bin', 'coinbox.mjs');
  return new Promise((resolve) => {
    let settled = false;
    const responses = new Map();
    let stdoutBuf = '';
    let stderrBuf = '';

    const child = spawn(process.execPath, [binPath, 'mcp'], {
      env: { ...process.env, COINBOX_HOME: path.resolve(coinboxHome) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {}
      try {
        child.kill('SIGTERM');
      } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `MCP self-test timed out after ${timeoutMs}ms${stderrBuf ? `: ${stderrBuf.trim().slice(0, 200)}` : ''}`,
      });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.id !== undefined) responses.set(parsed.id, parsed);
        } catch {
          // ignore non-JSON
        }
      }

      if (responses.has(1) && responses.has(2) && responses.has(3)) {
        const initRes = responses.get(1);
        const listRes = responses.get(2);
        const gamesRes = responses.get(3);
        const tools = (listRes?.result?.tools || []).map((tool) => tool.name);
        let gamesCount = 0;
        try {
          const parsedGames = JSON.parse(gamesRes?.result?.content?.[0]?.text || '{}');
          gamesCount = Array.isArray(parsedGames.games) ? parsedGames.games.length : 0;
        } catch {
          gamesCount = 0;
        }
        finish({
          ok: true,
          serverInfo: initRes?.result?.serverInfo || { name: 'coinbox', version: '1.0.0' },
          toolCount: tools.length,
          tools,
          gamesCount,
        });
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      finish({ ok: false, error: err?.message || 'Failed to spawn coinbox mcp' });
    });

    child.on('close', (code) => {
      if (!settled) {
        finish({
          ok: false,
          error: `coinbox mcp exited early with code ${code}${stderrBuf ? `: ${stderrBuf.trim().slice(0, 200)}` : ''}`,
        });
      }
    });

    const messages = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'coinbox-test', version: '1.0.0' },
        },
      },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_coinbox_games', arguments: {} },
      },
    ];
    for (const m of messages) {
      child.stdin.write(`${JSON.stringify(m)}\n`);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'status';
  if (cmd === '--stdio-bridge') {
    runStdioBridge().catch((err) => {
      process.stderr.write(`${err?.message || err}\n`);
      process.exit(1);
    });
  } else if (cmd === 'status') {
    detectTelemetryMode().then((info) => {
      process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
      process.exit(info.mode === 'unconfigured' ? 2 : 0);
    });
  } else if (cmd === 'call') {
    const toolName = args[1];
    const toolArgs = args[2] ? JSON.parse(args[2]) : {};
    callTelemetryTool(toolName, toolArgs).then((res) => {
      process.stdout.write(`${JSON.stringify(res.ok ? res.data : res, null, 2)}\n`);
      process.exit(res.ok ? 0 : 1);
    });
  } else {
    process.stderr.write(`Unknown command: ${cmd}. Use status | call | --stdio-bridge\n`);
    process.exit(1);
  }
}
