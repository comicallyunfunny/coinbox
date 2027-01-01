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

function resolveDispatchGameId(env) {
  const explicit = String(env?.DISPATCH_GAME_ID || '').trim();
  if (explicit) return explicit;
  if (env?.GAME_KEYS) {
    try {
      const map = typeof env.GAME_KEYS === 'string' ? JSON.parse(env.GAME_KEYS) : env.GAME_KEYS;
      const first = map && typeof map === 'object' ? Object.values(map)[0] : '';
      if (first) return String(first);
    } catch {
      // ignore
    }
  }
  return 'default';
}

async function ensureWorkerMetaTable(db) {
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS worker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)'
    )
    .run();
}

export async function getDispatchStatus(env, { nowMs = Date.now() } = {}) {
  const gameId = resolveDispatchGameId(env);
  const configured = Boolean(env?.GITHUB_DISPATCH_REPO && env?.GITHUB_DISPATCH_TOKEN && env?.DB);
  const minPlays = Math.max(1, Number(env?.DISPATCH_MIN_PLAYS || 10));
  const maxDays = Math.max(1, Number(env?.DISPATCH_MAX_DAYS || 5));
  const cooldownHours = Math.max(1, Number(env?.DISPATCH_COOLDOWN_HOURS || 12));

  if (!env?.DB) {
    return { ok: true, configured: false, gameId, playsSinceLastDispatch: 0, lastDispatchAt: null, minPlays, maxDays, cooldownHours };
  }

  await ensureWorkerMetaTable(env.DB);
  const metaKey = `dispatch:${gameId}`;
  const metaRow = await env.DB.prepare('SELECT value, updated_at FROM worker_meta WHERE key = ?')
    .bind(metaKey)
    .first();
  const lastDispatchAt = metaRow?.value ? Number(metaRow.value) || 0 : 0;
  const playRow = await env.DB.prepare('SELECT COUNT(*) AS plays FROM sessions WHERE game_id = ? AND started_at > ?')
    .bind(gameId, lastDispatchAt)
    .first();
  const plays = Number(playRow?.plays || 0);
  const daysSince = lastDispatchAt > 0 ? Math.round(((nowMs - lastDispatchAt) / 86_400_000) * 10) / 10 : 0;

  return {
    ok: true,
    configured,
    gameId,
    githubRepo: env?.GITHUB_DISPATCH_REPO || null,
    playsSinceLastDispatch: plays,
    lastDispatchAt: lastDispatchAt > 0 ? new Date(lastDispatchAt).toISOString() : null,
    daysSinceLastDispatch: daysSince,
    minPlays,
    maxDays,
    cooldownHours,
  };
}

export async function evaluateCronDispatch(env, { nowMs = Date.now(), fetchImpl = fetch, force = false } = {}) {
  if (!env?.GITHUB_DISPATCH_REPO || !env?.GITHUB_DISPATCH_TOKEN || !env?.DB) {
    return { ok: true, dispatched: false, skipped: true, reason: 'dispatch_not_configured' };
  }

  await ensureWorkerMetaTable(env.DB);
  const gameId = resolveDispatchGameId(env);
  const metaKey = `dispatch:${gameId}`;
  const minPlays = Math.max(1, Number(env.DISPATCH_MIN_PLAYS || 10));
  const maxDays = Math.max(1, Number(env.DISPATCH_MAX_DAYS || 5));
  const cooldownHours = Math.max(1, Number(env.DISPATCH_COOLDOWN_HOURS || 12));

  const metaRow = await env.DB.prepare('SELECT value FROM worker_meta WHERE key = ?')
    .bind(metaKey)
    .first();
  const lastDispatchAt = metaRow?.value ? Number(metaRow.value) || 0 : 0;

  if (!force && lastDispatchAt > 0 && nowMs - lastDispatchAt < cooldownHours * 3_600_000) {
    return {
      ok: true,
      dispatched: false,
      skipped: true,
      reason: 'cooldown_active',
      gameId,
      lastDispatchAt,
    };
  }

  const playRow = await env.DB.prepare('SELECT COUNT(*) AS plays FROM sessions WHERE game_id = ? AND started_at > ?')
    .bind(gameId, lastDispatchAt)
    .first();
  const plays = Number(playRow?.plays || 0);
  const daysSince = lastDispatchAt > 0 ? (nowMs - lastDispatchAt) / 86_400_000 : 0;

  let reason = '';
  if (force) reason = 'forced';
  else if (plays >= minPlays) reason = 'play_threshold_met';
  else if (lastDispatchAt > 0 && daysSince >= maxDays) reason = 'max_days_elapsed';

  if (!reason) {
    return {
      ok: true,
      dispatched: false,
      skipped: true,
      reason: 'below_threshold',
      gameId,
      plays,
      minPlays,
      daysSince: Math.round(daysSince * 10) / 10,
      maxDays,
      lastDispatchAt,
    };
  }

  const repo = String(env.GITHUB_DISPATCH_REPO).trim();
  const dispatchRes = await fetchImpl(`https://api.github.com/repos/${repo}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'coinbox-worker',
    },
    body: JSON.stringify({
      event_type: 'coinbox-run',
      client_payload: {
        game_id: gameId,
        plays,
        reason,
        triggered_at: new Date(nowMs).toISOString(),
      },
    }),
  });

  if (!dispatchRes.ok) {
    const errBody = await dispatchRes.text().catch(() => '');
    return {
      ok: false,
      dispatched: false,
      status: dispatchRes.status,
      error: `GitHub dispatch failed (HTTP ${dispatchRes.status}): ${errBody.slice(0, 160)}`,
    };
  }

  await env.DB.prepare(
    'INSERT INTO worker_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  )
    .bind(metaKey, String(nowMs), nowMs)
    .run();

  return {
    ok: true,
    dispatched: true,
    gameId,
    plays,
    reason,
    dispatchedAt: new Date(nowMs).toISOString(),
  };
}

function isAuthorizedBearer(request, env) {
  if (!env?.MCP_SECRET) return false;
  const authHeader = request.headers.get('Authorization') || '';
  const prefix = 'Bearer ';
  const token = authHeader.startsWith(prefix) ? authHeader.slice(prefix.length).trim() : '';
  return Boolean(token && constantTimeEqual(token, env.MCP_SECRET));
}

export default {
  async scheduled(_event, env, ctx) {
    const task = evaluateCronDispatch(env);
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request);

    if (request.method === 'OPTIONS' && url.pathname === '/api/v1/ingest') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true, service: env?.SERVICE_NAME || 'game-diagnostics-server' }, 200, cors);
    }

    if (request.method === 'GET' && url.pathname === '/api/v1/dispatch/status') {
      if (!isAuthorizedBearer(request, env)) {
        return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
      }
      return jsonResponse(await getDispatchStatus(env), 200);
    }

    if (request.method === 'POST' && url.pathname === '/api/v1/dispatch/check') {
      if (!isAuthorizedBearer(request, env)) {
        return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
      }
      const body = await request.json().catch(() => ({}));
      const result = await evaluateCronDispatch(env, { force: Boolean(body?.force) });
      return jsonResponse(result, result.ok ? 200 : 502);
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
      if (!isAuthorizedBearer(request, env)) {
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
