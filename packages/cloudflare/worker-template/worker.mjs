import { handleMcpMessageAsync } from './mcp-tools.mjs';
import { D1TelemetryStore } from './db-d1.mjs';

const MAX_INGEST_BYTES = 256 * 1024;
const MAX_DECOMPRESSED_BYTES = 512 * 1024;
const MAX_MCP_BYTES = 1024 * 1024;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Content-Encoding, X-App-Key',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function jsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function constantTimeEqual(a, b) {
  const ba = TEXT_ENCODER.encode(String(a || ''));
  const bb = TEXT_ENCODER.encode(String(b || ''));
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

function resolveGameIdFromKey(env, providedKey) {
  if (!providedKey) return null;
  if (env.GAME_KEYS) {
    try {
      const map = typeof env.GAME_KEYS === 'string' ? JSON.parse(env.GAME_KEYS) : env.GAME_KEYS;
      if (map && typeof map === 'object') {
        for (const [key, gameId] of Object.entries(map)) {
          if (constantTimeEqual(providedKey, key)) {
            return String(gameId || 'default');
          }
        }
      }
    } catch {
      // fall through
    }
  }
  if (env.INGEST_KEY && constantTimeEqual(providedKey, env.INGEST_KEY)) {
    return 'default';
  }
  return null;
}

async function readBodyWithLimit(request, maxBytes) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > maxBytes) {
    throw Object.assign(new Error('Payload too large'), { status: 413 });
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw Object.assign(new Error('Payload too large'), { status: 413 });
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function maybeGunzip(bytes) {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    return bytes;
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DECOMPRESSED_BYTES) {
      await reader.cancel().catch(() => {});
      throw Object.assign(new Error('Decompressed payload too large'), { status: 413 });
    }
    chunks.push(value);
  }
  await writePromise;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request);

    if (request.method === 'OPTIONS' && url.pathname === '/api/v1/ingest') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true, service: env?.SERVICE_NAME || 'game-diagnostics-server' }, 200, cors);
    }

    if (request.method === 'POST' && url.pathname === '/api/v1/ingest') {
      try {
        if (!env?.TELEMETRY_SALT || !env?.DB) {
          return jsonResponse({ ok: false, error: 'Server misconfigured' }, 503, cors);
        }
        const rawBytes = await readBodyWithLimit(request, MAX_INGEST_BYTES);
        const decodedBytes = await maybeGunzip(rawBytes);
        const payload = JSON.parse(TEXT_DECODER.decode(decodedBytes));
        const providedKey = String(
          request.headers.get('X-App-Key') || payload?.app_key || payload?.meta?.app_key || ''
        );
        const gameId = resolveGameIdFromKey(env, providedKey);
        if (!gameId) {
          return jsonResponse({ ok: false, error: 'Invalid app key' }, 403, cors);
        }
        const store = new D1TelemetryStore(env.DB, env.TELEMETRY_SALT);
        const result = await store.ingestBatch(payload, gameId);
        return jsonResponse(
          { ok: true, accepted: result.acceptedEvents, accepted_errors: result.acceptedErrors },
          202,
          cors
        );
      } catch (err) {
        const status = err?.status || 400;
        return jsonResponse({ ok: false, error: err?.message || 'Invalid payload' }, status, cors);
      }
    }

    if (request.method === 'POST' && url.pathname === '/mcp') {
      if (!env?.MCP_SECRET || !env?.TELEMETRY_SALT || !env?.DB) {
        return jsonResponse({ ok: false, error: 'MCP server misconfigured' }, 503);
      }
      const authHeader = request.headers.get('Authorization') || '';
      const prefix = 'Bearer ';
      const token = authHeader.startsWith(prefix) ? authHeader.slice(prefix.length).trim() : '';
      if (!token || !constantTimeEqual(token, env.MCP_SECRET)) {
        return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
      }
      try {
        const rawBytes = await readBodyWithLimit(request, MAX_MCP_BYTES);
        const body = JSON.parse(TEXT_DECODER.decode(rawBytes));
        const store = new D1TelemetryStore(env.DB, env.TELEMETRY_SALT);
        const reply = await handleMcpMessageAsync(store, body);
        if (reply === null) {
          return new Response(null, { status: 202 });
        }
        return jsonResponse(reply, 200);
      } catch (err) {
        return jsonResponse(
          { jsonrpc: '2.0', id: null, error: { code: -32700, message: err?.message || 'Parse error' } },
          err?.status || 400
        );
      }
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404, cors);
  },
};
