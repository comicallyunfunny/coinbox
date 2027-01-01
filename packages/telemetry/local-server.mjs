#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { getCoinboxHome, loadSecrets } from '../core/workspace.mjs';
import { TelemetryStore } from './db-sqlite.mjs';
import { handleMcpMessage } from './mcp-tools.mjs';

const __filename = fileURLToPath(import.meta.url);
const MAX_BODY_BYTES = 256 * 1024;
const RATE_LIMIT_PER_MIN = 120;

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function corsHeaders(req) {
  const origin = req.headers.origin || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Content-Encoding, X-App-Key',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export function createTelemetryServers({
  dataDir = path.join(getCoinboxHome(), 'telemetry'),
  host = process.env.COINBOX_TELEMETRY_HOST || '127.0.0.1',
  ingestPort = Number(process.env.COINBOX_INGEST_PORT ?? 4299),
  mcpPort = Number(process.env.COINBOX_MCP_PORT ?? 4298),
  appKey = process.env.COINBOX_INGEST_KEY || '',
  gameKeys = null,
} = {}) {
  const store = new TelemetryStore(dataDir);
  const ipBuckets = new Map();

  function resolveGameId(providedKey) {
    const map = gameKeys || loadSecrets().gameKeys || {};
    if (providedKey && map[providedKey]) return map[providedKey];
    if (appKey && providedKey === appKey) return 'default';
    if (!appKey && Object.keys(map).length === 0) return 'default';
    return null;
  }

  function checkRateLimit(ip) {
    const now = Date.now();
    const bucket = ipBuckets.get(ip);
    if (!bucket || now - bucket.start > 60_000) {
      ipBuckets.set(ip, { start: now, count: 1 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= RATE_LIMIT_PER_MIN;
  }

  const ingestServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const cors = corsHeaders(req);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'game-diagnostics-server' }, cors);
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/api/v1/ingest') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
      if (!checkRateLimit(ip)) {
        sendJson(res, 429, { ok: false, error: 'Rate limit exceeded' }, cors);
        return;
      }
      try {
        let raw = await readRawBody(req);
        if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
          raw = zlib.gunzipSync(raw);
        }
        const payload = JSON.parse(raw.toString('utf8'));
        const providedKey = String(req.headers['x-app-key'] || payload?.app_key || payload?.meta?.app_key || '');
        const gameId = resolveGameId(providedKey);
        if (!gameId) {
          sendJson(res, 403, { ok: false, error: 'Invalid app key' }, cors);
          return;
        }
        const result = store.ingestBatch(payload, gameId);
        sendJson(res, 202, { ok: true, accepted: result.acceptedEvents, accepted_errors: result.acceptedErrors }, cors);
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'Invalid payload' }, cors);
      }
      return;
    }
    sendJson(res, 404, { ok: false, error: 'Not found' }, cors);
  });

  const mcpServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'coinbox-telemetry-mcp', ...store.getHealthCounts() });
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/mcp') {
      try {
        const raw = await readRawBody(req, 1024 * 1024);
        const body = JSON.parse(raw.toString('utf8'));
        const reply = handleMcpMessage(store, body);
        if (reply === null) {
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(res, 200, reply);
      } catch (err) {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err?.message || 'Parse error' } });
      }
      return;
    }
    sendJson(res, 404, { ok: false, error: 'Not found' });
  });

  async function listen() {
    await new Promise((resolve) => ingestServer.listen(ingestPort, host, resolve));
    await new Promise((resolve) => mcpServer.listen(mcpPort, host, resolve));
    return {
      host,
      ingestPort: ingestServer.address().port,
      mcpPort: mcpServer.address().port,
      dataDir: store.dataDir,
    };
  }

  async function close() {
    await Promise.all([
      new Promise((resolve) => ingestServer.close(() => resolve())),
      new Promise((resolve) => mcpServer.close(() => resolve())),
    ]);
    store.close();
  }

  return { store, ingestServer, mcpServer, listen, close };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const srv = createTelemetryServers();
  srv
    .listen()
    .then((info) => {
      process.stdout.write(
        `[coinbox-telemetry] ingest=http://${info.host}:${info.ingestPort}/api/v1/ingest mcp=http://${info.host}:${info.mcpPort}/mcp data=${info.dataDir}\n`
      );
    })
    .catch((err) => {
      process.stderr.write(`[coinbox-telemetry] fatal: ${err?.message || err}\n`);
      process.exit(1);
    });
  const shutdown = () => {
    void srv.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
