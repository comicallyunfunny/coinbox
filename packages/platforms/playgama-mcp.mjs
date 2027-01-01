#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getCoinboxHome } from '../core/workspace.mjs';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_MCP_URL = 'https://developer.playgama.com/api/mcp';
const DEFAULT_TOKEN_URL = 'https://developer.playgama.com/api/oauth/token';
const MCP_PROTOCOL_VERSION = '2025-03-26';

function getRuntimeTokenPath(automationDir) {
  const dir = automationDir || process.env.AUTOMATION_DIR || path.join(process.cwd(), '.coinbox');
  return path.join(path.resolve(dir), '.runtime', 'playgama-token.json');
}

function loadCachedToken(automationDir, coinboxHome = null) {
  const localPath = getRuntimeTokenPath(automationDir);
  if (fs.existsSync(localPath)) {
    try {
      return JSON.parse(fs.readFileSync(localPath, 'utf8'));
    } catch {
      return null;
    }
  }
  const sharedPath = path.join(getCoinboxHome(coinboxHome || undefined), 'platform-auth', 'playgama-token.json');
  if (fs.existsSync(sharedPath)) {
    try {
      return JSON.parse(fs.readFileSync(sharedPath, 'utf8'));
    } catch {
      return null;
    }
  }
  return null;
}

function saveCachedToken(data, automationDir) {
  const p = getRuntimeTokenPath(automationDir);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

export function getPlaygamaAuthConfig(automationDir, coinboxHome = null) {
  const cached = loadCachedToken(automationDir, coinboxHome);
  return {
    mcpUrl: process.env.PLAYGAMA_MCP_URL || DEFAULT_MCP_URL,
    tokenUrl: process.env.PLAYGAMA_TOKEN_URL || DEFAULT_TOKEN_URL,
    clientId: process.env.PLAYGAMA_CLIENT_ID || cached?.client_id || '',
    refreshToken: cached?.refresh_token || process.env.PLAYGAMA_REFRESH_TOKEN || '',
    accessToken: process.env.PLAYGAMA_ACCESS_TOKEN || cached?.access_token || '',
    expiresAt: cached?.expires_at || 0,
    hasEnvAccess: Boolean(process.env.PLAYGAMA_ACCESS_TOKEN),
  };
}

export function isPlaygamaConfigured(automationDir, coinboxHome = null) {
  const cfg = getPlaygamaAuthConfig(automationDir, coinboxHome);
  return Boolean(cfg.accessToken || (cfg.clientId && cfg.refreshToken));
}

async function getAccessToken({ forceRefresh = false, automationDir, coinboxHome = null } = {}) {
  const cfg = getPlaygamaAuthConfig(automationDir, coinboxHome);
  const now = Date.now();
  if (!forceRefresh && cfg.hasEnvAccess) return cfg.accessToken;
  if (!forceRefresh && cfg.accessToken && cfg.expiresAt > now + 60_000) return cfg.accessToken;
  if (!cfg.clientId || !cfg.refreshToken) {
    throw new Error('Playgama auth not configured. Set PLAYGAMA_CLIENT_ID and PLAYGAMA_REFRESH_TOKEN.');
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: cfg.clientId,
    refresh_token: cfg.refreshToken,
  });
  const res = await fetch(cfg.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Playgama OAuth refresh failed (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }
  const json = await res.json();
  if (!json.access_token) throw new Error('Playgama OAuth response missing access_token');
  saveCachedToken(
    {
      client_id: cfg.clientId,
      access_token: json.access_token,
      refresh_token: json.refresh_token || cfg.refreshToken,
      expires_at: now + Number(json.expires_in || 3600) * 1000,
      updated_at: new Date().toISOString(),
    },
    automationDir
  );
  return json.access_token;
}

function parseSseOrJson(contentType, rawText) {
  if (!rawText || !rawText.trim()) return null;
  if (contentType && contentType.includes('text/event-stream')) {
    const events = [];
    for (const block of rawText.split(/\r?\n\r?\n/)) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart());
      if (dataLines.length) {
        const joined = dataLines.join('\n').trim();
        if (joined && joined !== '[DONE]') events.push(JSON.parse(joined));
      }
    }
    return events.length === 1 ? events[0] : events;
  }
  return JSON.parse(rawText);
}

export class PlaygamaMcpClient {
  constructor(automationDir, coinboxHome = null) {
    this.automationDir = automationDir;
    this.coinboxHome = coinboxHome;
    this.sessionId = null;
    this.nextId = 1;
    this.initialized = false;
  }

  async sendRaw(payload, { isNotification = false, retriedAuth = false } = {}) {
    const cfg = getPlaygamaAuthConfig(this.automationDir, this.coinboxHome);
    const token = await getAccessToken({
      forceRefresh: retriedAuth,
      automationDir: this.automationDir,
      coinboxHome: this.coinboxHome,
    });
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    const res = await fetch(cfg.mcpUrl, { method: 'POST', headers, body: JSON.stringify(payload) });
    if (res.status === 401 && !retriedAuth && cfg.clientId && cfg.refreshToken) {
      return this.sendRaw(payload, { isNotification, retriedAuth: true });
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Playgama MCP HTTP ${res.status}: ${errBody.slice(0, 300)}`);
    }
    if (isNotification || res.status === 202) return null;
    const parsed = parseSseOrJson(res.headers.get('content-type') || '', await res.text());
    if (Array.isArray(parsed)) return parsed.find((m) => m && m.id === payload.id) || parsed[parsed.length - 1] || null;
    return parsed;
  }

  async ensureInitialized() {
    if (this.initialized) return;
    const resp = await this.sendRaw({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'coinbox-playgama-bridge', version: '1.0.0' },
      },
    });
    if (resp?.error) throw new Error(`MCP initialize error: ${JSON.stringify(resp.error)}`);
    await this.sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, { isNotification: true });
    this.initialized = true;
  }

  async listTools() {
    await this.ensureInitialized();
    const resp = await this.sendRaw({ jsonrpc: '2.0', id: this.nextId++, method: 'tools/list', params: {} });
    if (resp?.error) throw new Error(JSON.stringify(resp.error));
    return resp?.result?.tools ?? [];
  }

  async callTool(name, args = {}) {
    await this.ensureInitialized();
    const resp = await this.sendRaw({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    if (resp?.error) throw new Error(JSON.stringify(resp.error));
    return resp?.result;
  }
}

async function runStdioBridge(automationDir) {
  const client = new PlaygamaMcpClient(automationDir);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const reply = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  const replyError = (id, code, message) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const { id, method, params } = msg;
    try {
      if (method === 'initialize') {
        reply(id, {
          protocolVersion: params?.protocolVersion || MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'playgama-cloud', version: '1.0.0' },
        });
      } else if (method === 'notifications/initialized') {
        // noop
      } else if (method === 'ping') {
        reply(id, {});
      } else if (method === 'tools/list') {
        reply(id, { tools: isPlaygamaConfigured(automationDir) ? await client.listTools() : [] });
      } else if (method === 'tools/call') {
        if (!isPlaygamaConfigured(automationDir)) {
          replyError(id, -32001, 'Playgama bridge is not configured');
        } else {
          reply(id, await client.callTool(params?.name, params?.arguments || {}));
        }
      } else if (id !== undefined) {
        replyError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      if (id !== undefined) replyError(id, -32000, err.message || String(err));
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'status';
  if (cmd === '--stdio-bridge') {
    runStdioBridge().catch((err) => {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    });
  } else if (cmd === 'status') {
    const cfg = getPlaygamaAuthConfig();
    process.stdout.write(
      `${JSON.stringify(
        {
          configured: isPlaygamaConfigured(),
          mcpUrl: cfg.mcpUrl,
          clientIdSet: Boolean(cfg.clientId),
          refreshTokenSet: Boolean(cfg.refreshToken),
          accessTokenSet: Boolean(cfg.accessToken),
          cacheFileExists: fs.existsSync(getRuntimeTokenPath()),
        },
        null,
        2
      )}\n`
    );
  } else if (cmd === 'call') {
    const client = new PlaygamaMcpClient();
    client
      .callTool(args[1], args[2] ? JSON.parse(args[2]) : {})
      .then((res) => process.stdout.write(`${JSON.stringify(res, null, 2)}\n`))
      .catch((err) => {
        process.stderr.write(`Error: ${err.message}\n`);
        process.exit(1);
      });
  } else {
    process.stderr.write('Usage: playgama-mcp.mjs status | call <tool> [json] | --stdio-bridge\n');
    process.exit(1);
  }
}
